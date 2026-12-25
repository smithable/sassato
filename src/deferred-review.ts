import { send } from './coordination.js';
import { check, id, integer, safe, text } from './errors.js';
import { modelKey, familyOf, providerOfFamily } from './models.js';
import { isCritical, placementCheck, snapshotOf } from './placement.js';
import { REPOSITORY } from './pull-requests.js';
import type { Row, Store } from './storage.js';
import { providersOf, assistantWords, coordinators, isAssistant, workspaceSettings, modelsOf } from './workspace-settings.js';

const SHA = /^[a-f0-9]{40}$/i;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ELIGIBILITY_FRESH_MS = 5 * 60_000;
const VERDICTS = ['none', 'low', 'medium', 'high', 'reject'];

function exact(value: unknown, fields: string[]): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field)), 'Use only the documented deferred-review fields', 2);
  safe(value);
  return value as Record<string, unknown>;
}
function match(value: unknown, pattern: RegExp, label: string): string {
  check(typeof value === 'string' && pattern.test(value), `Invalid deferred-review ${label}`, 2);
  return value;
}
function expires(value: unknown, now: Date): string {
  const date = match(value, UTC_TIMESTAMP, 'expiry');
  check(Date.parse(date) > now.getTime(), 'The expiry must be in the future', 2);
  return new Date(date).toISOString();
}
const sha = (value: unknown) => match(value, SHA, 'commit').toLowerCase();
const taskNumber = (value: unknown) => id(match(value, /^T[1-9]\d*$/, 'task'), 'T');
const itemId = (value: string) => integer(match(value, /^DR[1-9]\d*$/, 'review ID').slice(2), 'review ID', 1);
const shortageId = (value: unknown) => integer(match(value, /^DS[1-9]\d*$/, 'shortage notice').slice(2), 'shortage notice ID', 1);
const providerName = (s: Store, value: unknown) => {
  check(typeof value === 'string' && Object.hasOwn(providersOf(s), value), 'Unknown deferred-review provider', 2);
  return value;
};
const normalizedModel = (value: unknown) => modelKey(match(value, /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/, 'model'));
const family = (s: Store, model: string | null) => familyOf(modelsOf(s), model);
/** By the workspace's tiers. A family of no tier of its own is as strong as the last one. */
function strength(s: Store, name: string): number {
  const known = modelsOf(s).families[name];
  return !known ? 0 : known.tier === 'tier-1' ? 3 : known.tier === 'tier-2' ? 2 : 1;
}
const repoNumber = (row: Row) => `${row.repository}#${row.pull}`;

function caller(s: Store): string {
  const actor = s.requireActor();
  check(actor === s.caller && !s.role(actor).viewer, 'Deferred reviews require the acting workspace role', 3);
  return actor;
}
function orchestrator(s: Store): string {
  const actor = caller(s);
  check(actor === workspaceSettings(s).orchestrator, 'Only the workspace orchestrator manages deferred reads', 3);
  return actor;
}
function assistant(s: Store): string {
  const actor = caller(s);
  check(isAssistant(s, actor), `Only ${assistantWords(s)} records or ends a provider shortage`, 3);
  return actor;
}
function audit(s: Store, subject: 'mode' | 'shortage' | 'review', key: number, action: string, actor: string, now: string, detail: Row = {}): void {
  safe(detail);
  s.run('INSERT INTO deferred_review_audit(workspace_id,subject,subject_id,action,actor,recorded_at,detail) VALUES(?,?,?,?,?,?,?)',
    s.ws, subject, key, action, actor, now, JSON.stringify(detail));
}

function activeMode(s: Store, now: Date): Row {
  const mode = s.get('SELECT * FROM deferred_review_modes WHERE workspace_id=? ORDER BY id DESC LIMIT 1', s.ws);
  check(mode?.beta === 1 && mode.fast_mode === 1 && mode.expires_at > now.toISOString(), 'Verified beta and fast mode are required', 4);
  return mode;
}
function activeNotice(s: Store, notice: number, provider: string, now: Date): Row {
  const mode = activeMode(s, now), found = s.get('SELECT * FROM deferred_review_shortages WHERE workspace_id=? AND id=?', s.ws, notice);
  check(found && found.provider === provider && found.mode_id === mode.id && found.expires_at > now.toISOString() && !found.recovered_at,
    'No live matching provider shortage notice', 4);
  return found;
}

export function recordReviewMode(s: Store, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    caller(s);
    const actor = s.requireHuman(), input = exact(raw, ['beta', 'fast_mode', 'expires_at', 'evidence']);
    check(typeof input.beta === 'boolean' && typeof input.fast_mode === 'boolean', 'State both beta and fast mode explicitly', 2);
    const on = input.beta && input.fast_mode;
    check(on || input.expires_at === null, 'An inactive review mode has no expiry', 2);
    const expiry = on ? expires(input.expires_at, now) : null, evidence = text(input.evidence, 'mode evidence', 2000);
    const at = now.toISOString(), key = s.run(`INSERT INTO deferred_review_modes(workspace_id,beta,fast_mode,expires_at,evidence,recorded_by,recorded_at)
      VALUES(?,?,?,?,?,?,?)`, s.ws, Number(input.beta), Number(input.fast_mode), expiry, evidence, actor, at).lastInsertRowid;
    audit(s, 'mode', key, 'recorded', actor, at, { beta: input.beta, fast_mode: input.fast_mode, expires_at: expiry, evidence });
    return { mode: key, active: on, expires_at: expiry };
  });
}

export function recordReviewShortage(s: Store, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const actor = assistant(s), mode = activeMode(s, now), input = exact(raw, ['provider', 'expires_at', 'evidence']);
    const provider = providerName(s, input.provider), expiry = expires(input.expires_at, now), at = now.toISOString();
    const evidence = text(input.evidence, 'shortage evidence', 2000);
    check(!s.get(`SELECT 1 FROM deferred_review_shortages WHERE workspace_id=? AND mode_id=? AND provider=? AND recovered_at IS NULL AND expires_at>?`,
      s.ws, mode.id, provider, at), 'That provider already has an active notice', 4);
    const key = s.run(`INSERT INTO deferred_review_shortages(workspace_id,mode_id,provider,evidence,expires_at,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?)`,
      s.ws, mode.id, provider, evidence, expiry, actor, at).lastInsertRowid;
    audit(s, 'shortage', key, 'recorded', actor, at, { mode: mode.id, provider, expires_at: expiry, evidence });
    return { notice: `DS${key}`, provider, expires_at: expiry };
  });
}

export function recoverReviewProvider(s: Store, notice: string, why: string, now = new Date()): Row {
  return s.tx(() => {
    const actor = assistant(s), key = shortageId(notice), at = now.toISOString(), evidence = text(why, 'recovery evidence', 2000);
    check(s.run('UPDATE deferred_review_shortages SET recovered_at=?,recovery_evidence=? WHERE workspace_id=? AND id=? AND recovered_at IS NULL',
      at, evidence, s.ws, key).changes === 1, 'No unrecovered shortage with that ID in this workspace', 4);
    audit(s, 'shortage', key, 'recovered', actor, at, { evidence });
    return { notice, recovered_at: at };
  });
}

function identity(s: Store, role: string) {
  const config = s.workRole(role), snapshot = snapshotOf(s, role), model = normalizedModel(config.model);
  const modelFamily = family(s, model), advisor = snapshot.advisor ? family(s, normalizedModel(snapshot.advisor)) : null;
  check(config.kind === 'agent' && modelFamily && providerOfFamily(modelsOf(s), modelFamily) === config.provider && (!snapshot.advisor || advisor),
    'Unverified model or advisor family', 4);
  return { role, model, family: modelFamily, advisor, provider: config.provider, session: snapshot.session };
}

function independent(s: Store, reader: ReturnType<typeof identity>, author: ReturnType<typeof identity>): boolean {
  return reader.role !== author.role && (!reader.session || reader.session !== author.session) &&
    [reader.family, reader.advisor].filter(Boolean).every(own => own !== author.family && own !== author.advisor) &&
    (reader.provider !== author.provider || strength(s, reader.family) > strength(s, author.family));
}

const SUBJECT_FIELDS = ['repository', 'pull', 'task', 'base', 'head'];
function subject(input: Record<string, unknown>) {
  const repository = match(input.repository, REPOSITORY, 'repository').toLowerCase(), base = sha(input.base), head = sha(input.head);
  check(base !== head, 'The base and head must differ', 2);
  return { repository, pull: integer(input.pull, 'pull request', 1), task_id: taskNumber(input.task), base_sha: base, head_sha: head };
}
function sameSubject(entry: Row, input: Record<string, unknown>): void {
  check(Object.entries(subject(input)).every(([key, value]) => entry[key] === value), 'Deferred-review subject or commit changed', 4);
}

function ordinary(s: Store, row: Row): Row {
  const task = s.task(`T${row.task_id}`), setting = workspaceSettings(s);
  check(Object.values(setting.pull_repositories).some(repo => repo.toLowerCase() === row.repository) && !row.repository.endsWith('/sassato'),
    'The repository is outside eligible deferred reviews', 4);
  const areas = String(task.area ?? '').split(',');
  check(task.status === 'review' && task.owner && task.kind === 'work' && !task.human_only && !isCritical(s, task) &&
    task.scope !== 'architecture' && task.scope !== 'business' && task.category !== 'design' && task.work_type !== 'design' &&
    !areas.includes('security') && !areas.includes('design'), 'The task is not eligible ordinary work in review', 4);
  check(!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND (action IN ('review-rejected','close-rejected') OR (action='review-approved' AND
      CASE WHEN json_valid(detail) THEN json_extract(detail,'$.severity') IN ('medium','high','critical') END)) LIMIT 1`,
    s.ws, `T${task.id}`), 'A rejected read, reread or unresolved finding cannot be deferred', 4);
  return task;
}

function eligibility(raw: unknown, now: Date) {
  const input = exact(raw, ['version', 'checked_at', 'classification', 'required_read_count', 'reread', 'open_findings', 'eligible_alternatives', 'evidence']);
  check(input.version === 1 && input.classification === 'ordinary' && input.required_read_count === 1 && input.reread === false &&
    Array.isArray(input.open_findings) && !input.open_findings.length && Array.isArray(input.eligible_alternatives) && !input.eligible_alternatives.length,
    'Ordinary scope, one missing read, and exhausted independent alternatives must be verified', 4);
  const checkedAt = match(input.checked_at, UTC_TIMESTAMP, 'eligibility time'), age = now.getTime() - Date.parse(checkedAt);
  check(age >= 0 && age <= ELIGIBILITY_FRESH_MS, 'The eligibility observation is stale or unverified', 4);
  return { checked_at: new Date(checkedAt).toISOString(), evidence: text(input.evidence, 'eligibility evidence', 2000) };
}

export function reserveDeferredReview(s: Store, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const actor = orchestrator(s), input = exact(raw, [...SUBJECT_FIELDS, 'notice', 'provider', 'author_model', 'requirement', 'responsible', 'reason', 'eligibility']);
    const target = subject(input), task = ordinary(s, target), provider = providerName(s, input.provider), notice = shortageId(input.notice);
    activeNotice(s, notice, provider, now);
    const author = identity(s, task.owner), model = normalizedModel(input.author_model), responsible = text(input.responsible, 'responsible role', 100);
    s.workRole(responsible);
    check(author.model === model, 'The recorded author does not match the task holder', 4);
    const requirement = match(input.requirement, /^[a-z0-9][a-z0-9._:-]{0,79}$/, 'review requirement');
    const reason = text(input.reason, 'deferral reason', 2000), proof = eligibility(input.eligibility, now), at = now.toISOString();
    check(!s.get(`SELECT 1 FROM deferred_reviews WHERE workspace_id=? AND repository=? AND pull=?
      AND (head_sha=? OR merged_head_sha=?) AND state<>'cancelled'`,
      s.ws, target.repository, target.pull, target.head_sha, target.head_sha), 'That head already has a deferred read', 4);
    const key = s.run(`INSERT INTO deferred_reviews(workspace_id,shortage_id,provider,repository,pull,task_id,base_sha,head_sha,author_role,
      author_model,author_identity,requirement,responsible,reason,alternatives_evidence,reserved_by,reserved_at,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved')`, s.ws, notice, provider, target.repository, target.pull, target.task_id,
      target.base_sha, target.head_sha, author.role, model, JSON.stringify(author), requirement, responsible, reason, proof.evidence, actor, at).lastInsertRowid;
    audit(s, 'review', key, 'reserved', actor, at, { ...target, notice: input.notice, provider, author, requirement, responsible, reason, eligibility: proof });
    return { id: `DR${key}`, state: 'reserved' };
  });
}

function entryOf(s: Store, value: string): Row {
  const row = s.get('SELECT * FROM deferred_reviews WHERE workspace_id=? AND id=?', s.ws, itemId(value));
  check(row, 'Deferred review unavailable', 4);
  return row;
}

function mergeActor(s: Store, row: Row): string {
  const actor = caller(s), task = s.task(`T${row.task_id}`);
  check(actor === task.owner || actor === workspaceSettings(s).orchestrator, 'Deferred review unavailable to this merge actor', 3);
  return actor;
}

/** A read-only check for the reviewed merge tool. Fresh classification and CI come from that tool. */
export function verifyDeferredReview(s: Store, value: string, raw: unknown, now = new Date()): Row {
  return s.snapshot(() => {
    const row = entryOf(s, value);
    mergeActor(s, row);
    const input = exact(raw, [...SUBJECT_FIELDS, 'provider', 'author_model', 'requirement', 'eligibility', 'ci']);
    sameSubject(row, input);
    check(row.state === 'reserved' && input.provider === row.provider && input.requirement === row.requirement &&
      normalizedModel(input.author_model) === row.author_model, 'Deferred-review reservation is ineligible or changed', 4);
    const ci = exact(input.ci, ['head', 'state']);
    check(sha(ci.head) === row.head_sha && ci.state === 'green', 'Green CI on the exact head is required', 4);
    const task = ordinary(s, row), author = identity(s, task.owner), recorded = JSON.parse(row.author_identity);
    check(author.role === recorded.role && author.model === recorded.model && author.advisor === recorded.advisor && author.provider === recorded.provider,
      'The recorded author identity changed', 4);
    eligibility(input.eligibility, now);
    const shortage = activeNotice(s, row.shortage_id, row.provider, now);
    return { id: value, deferred: true, repository: row.repository, pull: row.pull, task: `T${row.task_id}`, base: row.base_sha, head: row.head_sha,
      provider: row.provider, requirement: row.requirement, notice: `DS${shortage.id}`, verified_at: now.toISOString() };
  });
}

function pullMerge(s: Store, row: Row): Row | undefined {
  return s.get(`SELECT g.commit_sha,g.merged_at,EXISTS(SELECT 1 FROM merge_tasks t
    WHERE t.merge_id=g.id AND t.workspace_id=g.workspace_id AND t.task_id=?) AS task_linked
    FROM merges g WHERE g.workspace_id=? AND g.repository=? AND g.number=?`,
  row.task_id, s.ws, row.repository, row.pull);
}

export function cancelDeferredReview(s: Store, value: string, why: string, now = new Date()): Row {
  return s.tx(() => {
    const actor = orchestrator(s), row = entryOf(s, value), reason = text(why, 'cancellation reason', 2000);
    check(row.state === 'reserved', 'Only a reservation without a recorded merge can be cancelled', 4);
    const merge = pullMerge(s, row);
    // The ledger identifies a merge, but only reconciliation binds it to a deferred head.
    check(!merge || s.get(`SELECT 1 FROM deferred_reviews WHERE workspace_id=? AND repository=? AND pull=?
      AND task_id=? AND coalesce(merged_head_sha,head_sha)<>? AND merge_sha=?`, s.ws, row.repository, row.pull, row.task_id, row.head_sha, merge.commit_sha),
    'A pull request merge is pending reconciliation; reconcile the exact merged head before cancellation', 4);
    s.run("UPDATE deferred_reviews SET state='cancelled' WHERE workspace_id=? AND id=?", s.ws, row.id);
    audit(s, 'review', row.id, 'cancelled', actor, now.toISOString(), { reason });
    return { id: value, state: 'cancelled' };
  });
}

/** Record what actually merged, including after a crash or a shortage expiry. It still owes its read. */
export function reconcileDeferredMerge(s: Store, value: string, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const row = entryOf(s, value), actor = mergeActor(s, row);
    const parents = raw && typeof raw === 'object' && (Object.hasOwn(raw, 'actual_base') || Object.hasOwn(raw, 'actual_head'));
    const input = exact(raw, [...SUBJECT_FIELDS, 'merge', 'evidence', ...(parents ? ['actual_base', 'actual_head'] : [])]);
    sameSubject(row, input);
    const commit = sha(input.merge), evidence = text(input.evidence, 'merge evidence', 2000);
    const base = parents ? sha(input.actual_base) : row.base_sha, head = parents ? sha(input.actual_head) : row.head_sha;
    check(base !== head && base !== commit && head !== commit, 'The merge and its parents must name different commits', 4);
    const mismatch = base !== row.base_sha || head !== row.head_sha;
    const result = (state: string) => ({ id: value, state, merge: commit, ...(mismatch ? { mismatch, base, head } : {}) });
    if (row.merge_sha) {
      check(row.merge_sha === commit && (row.merged_base_sha ?? row.base_sha) === base && (row.merged_head_sha ?? row.head_sha) === head,
        'A different merge or parent is already recorded', 4);
      return result(row.state);
    }
    const merge = pullMerge(s, row);
    const mergedAt = Date.parse(merge?.merged_at), reservedAt = Date.parse(row.reserved_at);
    // GitHub reports whole seconds, which the merge ledger stores with zero milliseconds.
    const sameReportedSecond = mergedAt % 1000 === 0 && Math.floor(reservedAt / 1000) === mergedAt / 1000;
    check(merge?.commit_sha === commit && merge.task_linked === 1 && mergedAt <= now.getTime() &&
      (mergedAt >= reservedAt || sameReportedSecond),
      'The exact task-linked merge ledger record is required', 4);
    check(!s.get(`SELECT 1 FROM deferred_reviews WHERE workspace_id=? AND repository=? AND pull=?
      AND (head_sha=? OR merge_sha=?) AND requirement=? AND id<>? AND state<>'cancelled'`,
      s.ws, row.repository, row.pull, head, commit, row.requirement, row.id), 'A different reservation is authoritative for that head or merge', 4);
    s.run("UPDATE deferred_reviews SET state='merged',merge_sha=?,merged_at=?,merge_evidence=?,merged_base_sha=?,merged_head_sha=? WHERE workspace_id=? AND id=?",
      commit, merge.merged_at, evidence, base, head, s.ws, row.id);
    audit(s, 'review', row.id, mismatch ? 'merge-mismatch' : 'merge-recorded', actor, now.toISOString(), {
      previous_state: row.state, reserved_base: row.base_sha, reserved_head: row.head_sha, base, head,
      merge: commit, merged_at: merge.merged_at, evidence,
    });
    if (mismatch) {
      const recipients = [...new Set([row.author_role, ...coordinators(workspaceSettings(s))].filter(role => role && role !== actor))];
      send(s, recipients, `${value} on ${repoNumber(row)} merged with a different base or head. The actual diff is outstanding review debt. See the private record.`,
        { task: `T${row.task_id}`, urgent: true });
    }
    return result('merged');
  });
}

function catchupReviewer(s: Store, row: Row, role: string) {
  const reader = identity(s, role), author = JSON.parse(row.author_identity), task = s.task(`T${row.task_id}`);
  check(independent(s, reader, author) && !placementCheck(s, { act: 'read', role, task }).some(finding => finding.level === 'refuse'),
    'The reviewer is not eligible and independent for this read', 4);
  return reader;
}

export function assignDeferredReview(s: Store, provider: string, role: string, why: string, now = new Date()): Row {
  return s.tx(() => {
    const actor = orchestrator(s), available = text(why, 'availability evidence', 2000), at = now.toISOString();
    providerName(s, provider);
    const row = s.get(`SELECT * FROM deferred_reviews WHERE workspace_id=? AND provider=? AND state='merged' AND reviewer IS NULL
      ORDER BY merged_at,id LIMIT 1`, s.ws, provider);
    check(row, 'No unassigned deferred read for that provider', 4);
    const reader = catchupReviewer(s, row, role);
    check(!(s.role(role).usage_until > at) && !s.get(`SELECT 1 FROM deferred_review_shortages n JOIN deferred_review_modes m ON m.id=n.mode_id AND m.workspace_id=n.workspace_id
      WHERE n.workspace_id=? AND n.provider=? AND n.recovered_at IS NULL AND n.expires_at>? AND m.beta=1 AND m.fast_mode=1 AND m.expires_at>?
      AND m.id=(SELECT max(id) FROM deferred_review_modes WHERE workspace_id=n.workspace_id)`, s.ws, reader.provider, at, at),
    'The assigned reviewer has an active usage restriction', 4);
    s.run('UPDATE deferred_reviews SET reviewer=?,reviewer_identity=? WHERE workspace_id=? AND id=?', role, JSON.stringify(reader), s.ws, row.id);
    audit(s, 'review', row.id, 'assigned', actor, at, { reviewer: reader, evidence: available });
    return { id: `DR${row.id}`, reviewer: role, repository: row.repository, pull: row.pull,
      base: row.merged_base_sha ?? row.base_sha, head: row.merged_head_sha ?? row.head_sha, merge: row.merge_sha };
  });
}

export function unassignDeferredReview(s: Store, value: string, why: string, now = new Date()): Row {
  return s.tx(() => {
    const actor = orchestrator(s), reason = text(why, 'reassignment reason', 2000), row = entryOf(s, value);
    check(row.state === 'merged' && row.reviewer, 'Only an outstanding assigned read can be returned', 4);
    s.run('UPDATE deferred_reviews SET reviewer=NULL,reviewer_identity=NULL WHERE workspace_id=? AND id=?', s.ws, row.id);
    audit(s, 'review', row.id, 'unassigned', actor, now.toISOString(), { reviewer: row.reviewer, reason });
    return { id: value, state: 'merged', reviewer: null };
  });
}

export function recordDeferredVerdict(s: Store, value: string, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const actor = caller(s), row = entryOf(s, value);
    check(row.state === 'merged' && row.reviewer === actor, 'Only the assigned reviewer records the outstanding verdict', 3);
    const reader = catchupReviewer(s, row, actor), assigned = JSON.parse(row.reviewer_identity);
    check(reader.model === assigned.model && reader.advisor === assigned.advisor && reader.provider === assigned.provider,
      'The assigned reviewer identity changed', 4);
    const input = exact(raw, ['base', 'head', 'merge', 'verdict', 'evidence']);
    const base = row.merged_base_sha ?? row.base_sha, head = row.merged_head_sha ?? row.head_sha;
    check(sha(input.base) === base && sha(input.head) === head && sha(input.merge) === row.merge_sha,
      'The read must cover the recorded diff and merged result', 4);
    const verdict = input.verdict, evidence = text(input.evidence, 'review evidence', 2000);
    check(typeof verdict === 'string' && VERDICTS.includes(verdict), 'Invalid deferred-review verdict', 2);
    s.run("UPDATE deferred_reviews SET state='reviewed',verdict=?,read_evidence=? WHERE workspace_id=? AND id=?", verdict, evidence, s.ws, row.id);
    audit(s, 'review', row.id, 'verdict', actor, now.toISOString(), { reviewer: reader, base, head, merge: row.merge_sha, verdict, evidence });
    if (verdict !== 'none') {
      const recipients = [...new Set([row.author_role, workspaceSettings(s).orchestrator].filter(role => role && role !== actor))];
      if (recipients.length) send(s, recipients, `${value} has a ${verdict} finding on ${repoNumber(row)}. Read the private deferred-review record.`,
        { task: `T${row.task_id}`, urgent: verdict !== 'low' });
    }
    return { id: value, state: 'reviewed', verdict };
  });
}

function followups(s: Store, row: Row, value: unknown): string[] {
  check(Array.isArray(value) && value.length <= 20, 'Use up to 20 linked follow-up tasks', 2);
  return [...new Set(value.map(task => {
    const key = taskNumber(task);
    check(key !== row.task_id && s.task(`T${key}`).kind === 'work', 'Link a separate fix or tracking task', 4);
    return `T${key}`;
  }))];
}

export function verifyDeferredFix(s: Store, value: string, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const actor = caller(s), row = entryOf(s, value);
    check(actor === row.reviewer || actor === workspaceSettings(s).orchestrator, 'Only the assigned reviewer or orchestrator verifies fixes', 3);
    check(row.state === 'reviewed' && ['medium', 'high', 'reject'].includes(row.verdict) && !row.fix_evidence,
      'No outstanding fix verification for this read', 4);
    const input = exact(raw, ['fixes', 'evidence']), evidence = text(input.evidence, 'fix verification evidence', 2000);
    check(Array.isArray(input.fixes) && input.fixes.length > 0 && input.fixes.length <= 20, 'Name the tasks and full commit SHAs that fixed the findings', 2);
    const reader = identity(s, actor);
    check(independent(s, reader, JSON.parse(row.author_identity)), 'Fix verification must be independent from the original author', 4);
    const records = input.fixes.map(fix => exact(fix, ['task', 'merge']));
    const tasks = followups(s, row, records.map(fix => fix.task));
    const fixes = records.map(fix => {
      const task = taskNumber(fix.task), commit = sha(fix.merge);
      const authors = s.all(`SELECT a.role,a.model FROM merge_tasks t JOIN merges g ON g.id=t.merge_id AND g.workspace_id=t.workspace_id
        JOIN merge_authors a ON a.merge_id=g.id WHERE t.workspace_id=? AND t.task_id=? AND g.commit_sha=? AND g.merged_at>=?`,
      s.ws, task, commit, row.merged_at);
      check(authors.length > 0 && authors.every(author => {
        const known = family(s, author.model), holder = author.role && s.get('SELECT name FROM roles WHERE workspace_id=? AND name=?', s.ws, author.role);
        if (!known || !holder) return false;
        const recorded = s.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='merge' AND action IN ('recorded','updated')
          AND json_valid(detail) AND json_extract(detail,'$.commit')=? ORDER BY id DESC LIMIT 1`, s.ws, commit);
        const model = recorded && JSON.parse(recorded.detail).author_models?.[author.role];
        return model && Object.hasOwn(model, 'advisor_family') && independent(s, reader, {
          role: author.role, model: author.model, family: known, advisor: model.advisor_family, provider: providerOfFamily(modelsOf(s), known), session: model.session,
        });
      }), 'A verified, independently authored, task-linked fix merge is required', 4);
      return { task: `T${task}`, merge: commit };
    });
    s.run('UPDATE deferred_reviews SET followups=?,fix_evidence=?,fix_verified_by=? WHERE workspace_id=? AND id=?',
      JSON.stringify(tasks), evidence, actor, s.ws, row.id);
    audit(s, 'review', row.id, 'fix-verified', actor, now.toISOString(), { fixes, evidence });
    return { id: value, verified_fixes: fixes };
  });
}

export function closeDeferredReview(s: Store, value: string, raw: unknown, now = new Date()): Row {
  return s.tx(() => {
    const actor = orchestrator(s), row = entryOf(s, value), input = exact(raw, ['followups']);
    check(row.state === 'reviewed' && row.read_evidence, 'An actual deferred verdict is required', 4);
    const tasks = followups(s, row, input.followups);
    check(row.verdict !== 'low' || tasks.length > 0, 'Low findings require linked follow-up tasks', 4);
    check(!['medium', 'high', 'reject'].includes(row.verdict) || row.fix_evidence, 'The recorded findings still need an independently verified fix', 4);
    const linked = [...new Set([...JSON.parse(row.followups ?? '[]'), ...tasks])];
    s.run("UPDATE deferred_reviews SET state='closed',followups=? WHERE workspace_id=? AND id=?", JSON.stringify(linked), s.ws, row.id);
    audit(s, 'review', row.id, 'closed', actor, now.toISOString(), { followups: linked });
    return { id: value, state: 'closed', followups: linked };
  });
}

/** Coordinators see the workspace queue. Other roles see only their own reads and responsibilities. */
export function listDeferredReviews(s: Store, options: { all?: boolean; id?: string; limit?: number } = {}): Row {
  return s.snapshot(() => {
    const actor = caller(s), coordinator = coordinators(workspaceSettings(s)).includes(actor);
    const visible = `(? OR responsible=? OR reviewer=? OR author_role=?)`, params = [Number(coordinator), actor, actor, actor] as const;
    if (options.id) {
      const row = s.get(`SELECT * FROM deferred_reviews WHERE workspace_id=? AND id=? AND ${visible}`, s.ws, itemId(options.id), ...params);
      check(row, 'Deferred review unavailable', 4);
      const history = s.all("SELECT action,actor,recorded_at,detail FROM deferred_review_audit WHERE workspace_id=? AND subject='review' AND subject_id=? ORDER BY id", s.ws, row.id)
        .map(event => ({ ...event, detail: JSON.parse(event.detail) }));
      return { item: { ...row, id: options.id }, history };
    }
    const limit = options.limit === undefined ? -1 : integer(options.limit, 'limit', 1, 200);
    const reviews = s.all(`SELECT id,repository,pull,task_id,base_sha,head_sha,provider,requirement,state,responsible,reviewer,reserved_at,merged_at,merge_sha,merged_base_sha,merged_head_sha
      FROM deferred_reviews WHERE workspace_id=? AND ${visible} AND (? OR state NOT IN ('cancelled','closed'))
      ORDER BY coalesce(merged_at,reserved_at),id LIMIT ?`, s.ws, ...params, Number(!!options.all), limit).map(row => ({ ...row, id: `DR${row.id}` }));
    if (!coordinator) return { reviews };
    const mode = s.get('SELECT * FROM deferred_review_modes WHERE workspace_id=? ORDER BY id DESC LIMIT 1', s.ws) ?? null;
    const notices = s.all('SELECT * FROM deferred_review_shortages WHERE workspace_id=? ORDER BY id DESC LIMIT ?', s.ws, limit)
      .map(row => ({ ...row, id: `DS${row.id}` }));
    return { mode, notices, reviews };
  });
}
