import { readIsOf, readsPassTo } from './supervisor-reads.js';
import { assignedSubmission, submissionOf } from './submission.js';
import { settingRefusal } from './workers.js';
import { strictInstant } from './instant.js';
import { delayText, TASK_DUE_SQL, type TaskDelay } from './task-readiness.js';
import { assignmentEstimate, MACHINE_DEMANDS, MAX_EXPECTED_ACTIVE_MINUTES, recordTaskRuntime, taskRuntime } from './task-runtime.js';
import { mayHoldSecret, plain } from './withhold.js';
import { similarQuestions } from './similar.js';
import { markWork, openTopicsOf, requireWordsCleared } from './words.js';
import { assertHasLevel, assertSetsLevel, assertStillWaits, carriesMark, levelSql, toPlace, waitsForLevel } from './level-gate.js';
import { builds, closingNote, closingNotes, evidenceOf, handoverOf, missingPaths, requireLines, verifyOf, type ClosingLines } from './verify-line.js';
import { guardedFacts, guardReason } from './fact-guards.js';
import { pullName, type PullState } from './pull-requests.js';
import { type Store, type Row, type Param } from './storage.js';
import { askEffort, changeFor, settleEffort } from './effort-change.js';
import { AppError, check, fail, text, safe, integer, id, now } from './errors.js';
import { assertWorkAllowed } from './control.js';
import { checkQuestionNextSteps, humanRole, questionNextSteps } from './humans.js';
import { once } from './look.js';
import { coordinators, workspaceSettings } from './workspace-settings.js';
import { isRelay } from './said.js';
import { marksPatch, pendingReassign, settleReassign } from './reassign.js';
import { levelText, mustOf, taskLevels } from './task-levels.js';
import { assertKeepsLevel, withLevel } from './category-levels.js';
import { categoryBySigns } from './category-signs.js';
import { decideRuleProposal, exportRules, requireRulesLoaded, withdrawnRuleProposal } from './rules.js';
import { recordClosing } from './stats.js';
import { mergesOf, pullRef } from './merges.js';
import { isModelTier, isUiSpecialistWork, TASK_NEEDS, type ModelTier } from './model-needs.js';
import { enforcePlacement, isCritical, placementCheck, reportLine, snapshotOf, SCOPES, UI_STAGES, type Act } from './placement.js';
import { currentReservation, holdOf, isKind, kindCannot, kindRefusal, kindSubject, kindValue, launchedBy, namedSlot, requireSlots, slotOf, tierKindSubject } from './kinds.js';
import { createHash, randomBytes } from 'node:crypto';
import { verifyAnswerAssertion, type AnswerAssertion, type AnswerCredential } from './page-answer-proof.js';

export const STATUSES = ['open', 'doing', 'blocked', 'review', 'done', 'dropped'] as const;
export type TaskStatus = typeof STATUSES[number];
export const terminal = (row: Row): boolean => row.status === 'done' || row.status === 'dropped';
/** T3105: done by an agent and not yet confirmed by a second session; shown as closing. */
export const closing = (row: Row): boolean => row.status === 'done' && Boolean(row.closing_since);
export const human = (s: Store): boolean => s.acts(s.requireActor());
export const taskId = (row: Row): string => `T${row.id}`;
export const AREAS = ['studio', 'ui', 'spec', 'apps', 'ai', 'service', 'security', 'workflow', 'docs'];
export const TYPES = ['feature', 'bug', 'test', 'chore', 'research', 'design', 'review', 'decision'];
/** `--area a,b` to the stored ',a,b,' (sorted, no repeats); an unknown word is refused with the list (T2634). */
export function areaValue(value: string): string {
  const words = [...new Set(String(value).split(',').map(v => v.trim()).filter(Boolean))].sort();
  check(words.length > 0, `Area is empty; use one or more of: ${AREAS.join(', ')}`, 2);
  const bad = words.filter(w => !AREAS.includes(w)); check(!bad.length, `Unknown area ${bad.join(', ')}; use one or more of: ${AREAS.join(', ')}`, 2);
  return `,${words.join(',')},`;
}
/** T3033: what kind of work a task is and how big, for the sums of closed tasks; one value each, unset allowed. */
export const CATEGORIES = ['engine', 'studio', 'service', 'scripts', 'sassato', 'docs', 'review', 'diagnosis', 'research', 'design'];
export const SIZES = ['small', 'medium', 'large'];
export function categoryValue(value: string): string { check(CATEGORIES.includes(value), `Unknown category ${value}; use one of: ${CATEGORIES.join(', ')}`, 2); return value; }
export function sizeValue(value: string): string { check(SIZES.includes(value), `Unknown size ${value}; use one of: ${SIZES.join(', ')}`, 2); return value; }
export function typeValue(value: string): string { check(TYPES.includes(value), `Unknown type ${value}; use one of: ${TYPES.join(', ')}`, 2); return value; }
export const taskView = (row: Row): Row => ({ ...row, status: closing(row) ? 'closing' : row.status, area: String(row.area ?? '').split(',').filter(Boolean), type: row.work_type ?? null, id: taskId(row), human_only: Boolean(row.human_only), johan_feedback: Boolean(row.johan_feedback), review_required: Boolean(row.review_required), spare: Boolean(row.spare), needs: row.needs ?? 'opus', effort: row.effort ?? null, must: mustOf(row) ? `${row.needs}/${row.must_effort}` : null, should: row.should_model ? `${row.should_model}/${row.effort}` : null, category: row.category ?? null, size: row.size ?? null, heavy: Boolean(row.heavy), stale: Boolean(row.lease_until && row.lease_until < now() && !terminal(row)) });
const blockerView = (row: Row): Row => ({ ...row, id: `B${row.id}`, task_id: `T${row.task_id}` });
const questionView = (row: Row): Row => ({ ...row, id: `H${row.id}`, task_id: `T${row.task_id}`, blocker_id: `B${row.blocker_id}`, options: JSON.parse(row.options), seen: row.seen ? JSON.parse(row.seen) : null });
// What to ask for when a task is another role's: who can pass it on, and the command they run (T972).
/** T4316: what the refused role was doing and the command that does it, so a refusal names who may do it and how. */
export interface Attempt { what: string; command: string }
function retarget(row: Row, actor: string, attempt?: Attempt): string {
  const id = taskId(row);
  if (attempt) {
    if (row.owner) return `Only ${row.owner}, who holds it, or a human may ${attempt.what}: ask ${row.owner} to run \`${attempt.command}\`, or to hand it over (sassato handoff ${id} ${actor} SUMMARY) and do it yourself.`;
    const who = [...new Set([row.creator, row.for_role].filter(Boolean))].join(' or ');
    return `${id} has no owner: only its creator or target (${who || 'none named'}) or a human may ${attempt.what}. Ask ${who || 'a human'} to run \`${attempt.command}\`, or to retarget it to you (sassato update ${id} --for ${actor} --expect ${row.version}) and then take it.`;
  }
  if (row.owner) return `It is held by ${row.owner}: ask ${row.owner} to hand it over (sassato handoff ${id} ${actor} SUMMARY), or a human.`;
  const who = [...new Set([row.creator, row.for_role].filter(Boolean))].join(' or ');
  return `Ask ${who || 'a human'} to retarget it to you (sassato update ${id} --for ${actor} --expect ${row.version}), then take it.`;
}
// A human-only task is edited by a human or its holder: an agent that made it, or ticked it, may not, but may still ask the human a question on it (T2966).
const unownedEditor = (row: Row, actor: string, asking = false): boolean => !row.owner && (row.creator === actor ? asking || !row.human_only : !row.human_only && row.for_role === actor);
export function writable(s: Store, row: Row, asking = false, attempt?: Attempt): string {
  const actor = s.requireActor();
  // A human's own line run in a relay's session (a ! line in HA's chat) is the relay's: the human's rights need recorded approval (T4181).
  const relayed = s.relay && s.role(actor).kind === 'human' && !s.acts(actor);
  check(human(s) || row.owner === actor || unownedEditor(row, actor, asking), relayed
    ? `${s.relay} relays for ${actor}: this line runs in ${s.relay}'s session, so it counts as the relay's and ${actor}'s rights to change this task need recorded approval. Add --approved-by-human with the said entry number (sassato said list --limit 5 ${actor}), or have ${actor} run it from their own session.`
    : `Only the owner, an unowned task's creator or target, or a human role may modify this task. ${retarget(row, actor, attempt)}`, 3);
  return actor;
}
// Each disposition clears only the pending event it names.
const handoffs = (of: string): string => `SELECT p.* FROM events p WHERE p.workspace_id=? AND p.entity='task-handoff'${of} AND p.action='pending'
  AND NOT EXISTS (SELECT 1 FROM events f WHERE f.workspace_id=p.workspace_id AND f.entity=p.entity AND f.entity_id=p.entity_id
    AND f.action IN ('finalized','cancelled','superseded') AND f.id>p.id
    AND CASE WHEN json_valid(f.detail) THEN json_extract(f.detail,'$.pending_event') END='E'||p.id)`;
const unresolvedHandoffs = handoffs(' AND p.entity_id=?');
/** T6687: the tasks with a hand-over open, for a look at many tasks. */
export const allHandedOff = (s: Store): Set<string> => once(s, ['handed-off'], () => new Set(s.all(handoffs(''), s.ws).map((e) => String(e.entity_id))));
export function pendingHandoff(s: Store, row: Row): boolean {
  return Boolean(s.get(`${unresolvedHandoffs} LIMIT 1`, s.ws, taskId(row)));
}
export function pendingBoundHandoffEvents(s: Store, task: string): Row[] {
  return s.all(`${unresolvedHandoffs} ORDER BY p.id DESC`, s.ws, task)
    .filter(event => JSON.parse(event.detail).mode === undefined);
}
// A topic (T1419) is never work: it is noted, linked and closed with sas topic close, never taken.
export const isTopic = (row: Row): boolean => row.kind === 'topic';
export function workOnly(row: Row): void { check(!isTopic(row), `${taskId(row)} is a topic: note it, link it, or close it with sas topic close`, 4); }
function active(row: Row): void { check(!terminal(row), 'Task is closed; reopen it before changing work state', 4); }
function executable(row: Row, person: boolean): void { check(!row.human_only || person, 'Human-only work cannot be claimed or completed by an agent', 3); }
function indexTask(s: Store, row: Row): void { s.index('task', taskId(row), row.title, row.body, { role: row.owner ?? row.for_role, status: row.status, updated_at: row.updated_at }); }
export function change(s: Store, row: Row, patch: Row, action: string, detail: Row = {}): Row {
  safe(patch); safe(detail);
  // T6781: a reassignment that lapses with this write is over for good: nothing later brings it back.
  const lapsed = row.reassign_event && patch.reassign_event === undefined && !pendingReassign(s, { ...row, ...patch });
  const values = { ...patch, ...(lapsed ? { reassign_event: null } : {}), version: row.version + 1, updated_at: now() };
  const keys = Object.keys(values);
  // Keys only come from the module's fixed patches, never from user input.
  const result = s.run(`UPDATE tasks SET ${keys.map(k => `${k}=?`).join(',')} WHERE workspace_id=? AND id=? AND version=?`, ...Object.values(values) as Param[], s.ws, row.id, row.version);
  check(result.changes === 1, 'Task changed; reload it and retry', 4);
  const after = s.task(taskId(row));
  const before = Object.fromEntries(keys.map(k => [k, row[k]]));
  const runtime = recordTaskRuntime(s, row, after, values.updated_at);
  s.event('task', taskId(row), action, { before, after: values, ...detail, ...runtime }, values.updated_at);
  indexTask(s, after); return taskView(after);
}
// What clears a task's hold: each blocker resolved by its own id, and what it depends on finished.
function clearing(s: Store, task: Row, held: Row[]): string {
  const explicit = held.filter(b => b.kind !== 'dependency'), steps: string[] = [];
  // T4201: each blocker's own way out. A hold with a pending human question is answered, resolve refuses it until then;
  // another is resolved by the roles the rule allows (resolveBlocker), named here so a refused take says whom to ask.
  const role = (name: string) => s.get('SELECT kind FROM roles WHERE workspace_id=? AND name=?', s.ws, name) as Row | undefined;
  const answered: string[] = [], resolvable: Row[] = [];
  for (const b of explicit) {
    if (exportHold(s, taskId(task), b.id)) { steps.push(`a PC has it: sas remote import lifts ${b.id} once the report is read or the issue is closed`); continue; }
    const q = s.get("SELECT id FROM questions WHERE workspace_id=? AND blocker_id=? AND status='pending'", s.ws, Number(String(b.id).slice(1)));
    if (q) answered.push(`${b.id}: answer H${q.id} (sas answer H${q.id} ANSWER; resolve refuses it until then)`); else resolvable.push(b);
  }
  if (resolvable.length) {
    const ids = resolvable.map(b => b.id), who = (b: Row) => {
      const heldByHuman = role(b.created_by)?.kind === 'human';
      const names = [b.waiting_on, b.created_by, ...(heldByHuman ? [] : [task.owner])].filter((n): n is string => Boolean(n) && Boolean(role(n)));
      const roles = [...new Set(names)];
      return `${b.id}: ${roles.length ? `${roles.join(', ')} or ` : ''}a human`;
    };
    steps.push(`when ${ids.length > 1 ? 'they no longer hold' : 'it no longer holds'}, sas resolve ${ids.length > 1 ? 'each of ' : ''}${ids.join(', ')} REASON (resolved by ${resolvable.map(who).join('; ')})`);
  }
  steps.push(...answered);
  if (explicit.length < held.length) steps.push('finish what it depends on');
  return steps.join('; ');
}
// Why a task cannot be taken or completed in its state (T1417): a blocked one names what holds it and how to clear it.
function notWorkable(s: Store, row: Row, doing: string): string {
  const id = taskId(row);
  if (row.status === 'blocked') {
    // A PC that has the task is named first, before the list is cut.
    const held = blocking(s, row).sort((a, b) => Number(exportHold(s, id, b.id)) - Number(exportHold(s, id, a.id)));
    if (!held.length) return `${id} is blocked with no open blocker, which should not happen: run sas show ${id} and put its output in a sassato issue`;
    return `${id} is blocked by ${held.slice(0,3).map(b => b.kind === 'dependency' ? `${b.waiting_on} (not done)` : `${b.id} (${b.kind}, waiting on ${b.waiting_on})`).join(', ')}${held.length > 3 ? ` and ${held.length - 3} more` : ''}: ${clearing(s, row, held)}, then ${doing}`;
  }
  return `${id} is ${row.status}`;
}
export function blocking(s: Store, row: Row): Row[] {
  const explicit = s.all('SELECT * FROM blockers WHERE workspace_id=? AND task_id=? AND status=? ORDER BY id', s.ws, row.id, 'open').map(blockerView);
  const dependencies = s.all('SELECT t.id,t.title,t.status,t.owner FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.depends_on WHERE d.workspace_id=? AND d.task_id=? AND t.status!=? ORDER BY t.id', s.ws, row.id, 'done').map(r => ({ id: `D${row.id}-${r.id}`, kind: 'dependency', task_id: taskId(row), waiting_on: `T${r.id}`, body: r.title, status: 'open', dependency_status: r.status, owner: r.owner }));
  return [...explicit, ...dependencies];
}
function unblocked(s: Store, row: Row): void {
  const reasons = blocking(s, row); check(reasons.length === 0, `Task has unresolved blockers: ${reasons.map(r => r.kind === 'dependency' ? r.id : `${r.id} (made by ${r.created_by}, waiting on ${r.waiting_on})`).join(', ')}`, 4);
}
export function notify(s: Store, recipients: string[], body: string, task: Row, extra: Row = {}): void {
  const at = now(), sender = s.requireActor(); text(body);
  const to = [...new Set(recipients)].filter(r => r !== sender);
  if (!to.length) return;
  for (const recipient of to) s.role(recipient);
  const n = s.run('INSERT INTO messages(workspace_id,sender,body,task_id,created_at) VALUES(?,?,?,?,?)', s.ws, sender, body, task.id, at).lastInsertRowid;
  for (const recipient of to) s.run('INSERT INTO receipts(workspace_id,message_id,recipient) VALUES(?,?,?)', s.ws, n, recipient);
  s.index('message', `M${n}`, `${sender} → ${to.join(', ')}`, body, { role: sender, updated_at: at });
  s.event('message', `M${n}`, 'sent', { recipients: to, task_id: taskId(task), body, workflow_mirror:true, ...extra });
}
export function lease(hours = 4): string { return new Date(Date.now() + integer(hours, 'lease hours', 1, 168) * 3_600_000).toISOString(); }
export const priorityValue = (value: number): number => priority(value);
function priority(value = 0): number { return integer(value, 'priority', 0, 100); }
/** Priority NOW and above is a human's word: only a human role puts a task there or takes it out. */
export const NOW = 90;
export const nowRule = 'Only a human sets or lowers priority ' + NOW + ' and above (now)';

// T2834: the model class a task needs; core is Opus with Fable's read before merge.
export const NEEDS = TASK_NEEDS;
// T2848: the effort level a start uses; unset means the model's own default.
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const effortValue = (v: string) => { check(EFFORTS.includes(v), `--effort takes ${EFFORTS.join(', ')}, or none to clear it`, 2); return v; };
const activeEstimate = (v: number) => integer(v, '--expected-active-minutes', 1, MAX_EXPECTED_ACTIVE_MINUTES);
const demandEstimate = (v: string) => { check(MACHINE_DEMANDS.some(demand => demand === v), `--expected-machine-demand takes ${MACHINE_DEMANDS.join(', ')}, or none to clear it`, 2); return v; };
const needsValue = (v: string) => { check(NEEDS.includes(v), `--needs takes ${NEEDS.join(', ')}`, 2); return v; };
// T4154: the placement signals; unset is allowed and a check warns where it needs one.
const uiValue = (v: string) => { check(UI_STAGES.includes(v), `--ui takes ${UI_STAGES.join(', ')}, or none to clear it`, 2); return v; };
const scopeValue = (v: string) => { check(SCOPES.includes(v), `--scope takes ${SCOPES.join(', ')}, or none to clear it`, 2); return v; };
/** A placement check on the task as the write leaves it; a refusal throws inside the write's transaction, so nothing is written. */
export function placed(s: Store, task: Row, role: string | null | undefined, act: Act, reason?: string, extra: { pending?: string; ran?: string; allowHumanOverride?: boolean } = {}): Row {
  if (!role) { check(reason === undefined, '--placement-reason applies only when a role is checked', 2); return {}; }
  const { allowHumanOverride, ...input } = extra;
  const result = enforcePlacement(s, { act, role, task, ...input }, reason, allowHumanOverride);
  return result ? { placement: result } : {};
}
/** Both of a task's targets, its owner and the role it is for, each checked when they differ (all in the write's transaction). */
function placedTargets(s: Store, task: Row, reason?: string): Row {
  const roles = [...new Set([task.for_role, task.owner].filter((r): r is string => !!r))];
  if (!roles.length) return placed(s, task, null, 'route', reason);
  const results = roles.map(r => placed(s, task, r, 'route', reason).placement).filter(Boolean);
  return results.length ? { placement: results.length === 1 ? results[0] : results } : {};
}
/** T4155: a kind is checked as the would-be worker it stands for (its family and advisor). */
export function placedKind(s: Store, task: Row, kind: string, act: Act, reason?: string, extra: { pending?: string } = {}): Row {
  if (act !== 'read') task = withLevel(s, task);
  let tier: ModelTier | undefined;
  if (act === 'read' ? isCritical(task) : isUiSpecialistWork(task.ui, task.work_type)) {
    tier = 'tier-1';
  } else if (act !== 'read' && isModelTier(task.needs)) {
    tier = task.needs;
  }
  const subject = tier ? tierKindSubject(s, kind, task, tier, act === 'read') : kindSubject(kind);
  const result = enforcePlacement(s, { act, role: kind, task, subject, ...extra }, reason);
  // T4783: written all the same, as for a named role, but the one who writes it hears that nothing will take it.
  if (act === 'route' && kindCannot(s, kind, task)) reportLine(`T${task.id} is for '${kind}', and no worker of that kind does it: it asks for ${mustOf(task) ? levelText(mustOf(task)) : task.needs ?? 'opus, as --needs is not set'}. It waits until its --needs or --must, or the kind, is changed`);
  return result ? { placement: result } : {};
}
/** T4155 D5: the slots of a kind named by role, each asked what context it brings; --context needs one of them. */
function contextOf(s: Store, task: Row, roles: (string | null | undefined)[], context: string | undefined, act: string, allowHumanOverride = true): Row {
  const found = [...new Set(roles.filter((r): r is string => !!r))].map(r => namedSlot(s, task, r, context, act, allowHumanOverride).context).filter(Boolean);
  check(context === undefined || found.length > 0, '--context goes with a slot of a kind named by role (such as astra-3)', 2);
  return found.length ? { context: found.length === 1 ? found[0] : found } : {};
}
/** T4155: a task for a kind is open work: never human-only, spare or a topic. */
export function kindWork(row: Row): void {
  check(!row.for_kind || (!row.human_only && !row.spare && !isTopic(row)), `A task for a kind is open work for any fresh slot: not human-only, spare or a topic`, 2);
}
const withModel = (s: Store, detail: Row): Row => ({ ...detail, actor_model: snapshotOf(s, s.requireActor()) });
export interface AddTaskOptions { title: string; body?: string; owner?: string; forRole?: string; priority?: number; humanOnly?: boolean; reviewRequired?: boolean; spare?: boolean; johanFeedback?: boolean; area?: string; type?: string; /** T6781: TIER/EFFORT and MODEL[+ADVISOR]/EFFORT */ must?: string; should?: string; needs?: string; effort?: string; heavy?: boolean; category?: string; size?: string; causedBy?: string; ui?: string; scope?: string; critical?: boolean; notBefore?: string; expectedActiveMinutes?: number; expectedMachineDemand?: string; placementReason?: string; /** T4155: what a named slot of a kind brings */ context?: string }
/** `from.watcher` marks a task a waiter's tick issued (T1805): the role did not write it. */
/** `from.unplaced` is for a task sassato makes for its own record, such as a rule proposal's for its proposer: no placement check applies. `from.question` is for one made to carry a question to a human (T7350). */
export function addTask(s: Store, options: AddTaskOptions, from: { watcher?: boolean; creator?: string; unplaced?: boolean; question?: boolean } = {}): Row {
  return s.tx(() => {
    const actor = s.requireActor(), at = now();
    if ([options.must, options.should, options.needs, options.effort].some((level) => level !== undefined)) assertSetsLevel(s);
    text(options.title, 'title', 500); safe(options.body ?? '');
    if (options.body !== undefined) check(typeof options.body === 'string' && options.body.length <= 100_000 && !options.body.includes('\0'), 'Body must be at most 100000 characters without NUL');
    if (options.owner) s.workRole(options.owner);
    check(priority(options.priority) < NOW || human(s), nowRule, 3);
    // T4155: --for 'astra-*' is for any fresh slot of the kind: no owner, no role.
    const kind = isKind(options.forRole) ? kindValue(options.forRole) : null;
    if (kind) { check(!options.owner, `A task for ${kind} has no owner: a slot of it takes it`, 2); kindWork({ human_only: options.humanOnly ? 1 : 0, spare: options.spare ? 1 : 0, for_kind: kind }); requireSlots(s, kind); }
    const target = kind ? null : options.forRole ?? (options.humanOnly ? humanRole(s, options.owner) : null);
    if (target) s.workRole(target);
    check(!options.humanOnly || !options.owner || s.role(options.owner).kind === 'human', 'Human-only items can only be assigned to a human', 3);
    check(!options.humanOnly || !target || s.role(target).kind === 'human', 'Human-only items must be for a human', 3);
    const n = s.run('INSERT INTO tasks(workspace_id,title,body,owner,priority,human_only,for_role,creator,review_required,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', s.ws, options.title, options.body ?? '', options.owner ?? null, priority(options.priority), options.humanOnly ? 1 : 0, target, from.creator ?? actor, options.reviewRequired ? 1 : 0, at, at).lastInsertRowid;
    if (options.spare) s.run('UPDATE tasks SET spare=1 WHERE workspace_id=? AND id=?', s.ws, n);
    if (kind) s.run('UPDATE tasks SET for_kind=? WHERE workspace_id=? AND id=?', kind, s.ws, n);
    if (options.johanFeedback) s.run('UPDATE tasks SET johan_feedback=1 WHERE workspace_id=? AND id=?', s.ws, n);
    if (options.area !== undefined) s.run('UPDATE tasks SET area=? WHERE workspace_id=? AND id=?', areaValue(options.area), s.ws, n);
    if (options.type !== undefined) s.run('UPDATE tasks SET work_type=? WHERE workspace_id=? AND id=?', typeValue(options.type), s.ws, n);
    if (options.needs !== undefined) s.run('UPDATE tasks SET needs=? WHERE workspace_id=? AND id=?', needsValue(options.needs), s.ws, n);
    if (options.effort !== undefined) s.run('UPDATE tasks SET effort=? WHERE workspace_id=? AND id=?', effortValue(options.effort), s.ws, n);
    if (options.must !== undefined || options.should !== undefined) {
      check(options.needs === undefined && options.effort === undefined, '--must and --should say what --needs and --effort would: give one pair', 2);
      const marks = marksPatch(s.task(`T${n}`), options.must, options.should);
      for (const key of ['needs', 'must_effort', 'should_model', 'effort']) if (key in marks) s.run(`UPDATE tasks SET ${key}=? WHERE workspace_id=? AND id=?`, marks[key], s.ws, n);
    }
    if (options.heavy) s.run('UPDATE tasks SET heavy=1 WHERE workspace_id=? AND id=?', s.ws, n);
    if (options.category !== undefined) s.run('UPDATE tasks SET category=? WHERE workspace_id=? AND id=?', categoryValue(options.category), s.ws, n);
    if (options.size !== undefined) s.run('UPDATE tasks SET size=? WHERE workspace_id=? AND id=?', sizeValue(options.size), s.ws, n);
    if (options.causedBy !== undefined) s.run('UPDATE tasks SET caused_by=? WHERE workspace_id=? AND id=?', pullName(pullRef(s, options.causedBy)), s.ws, n);
    if (options.ui !== undefined) s.run('UPDATE tasks SET ui=? WHERE workspace_id=? AND id=?', uiValue(options.ui), s.ws, n);
    if (options.scope !== undefined) s.run('UPDATE tasks SET scope=? WHERE workspace_id=? AND id=?', scopeValue(options.scope), s.ws, n);
    if (options.critical) s.run('UPDATE tasks SET critical=1 WHERE workspace_id=? AND id=?', s.ws, n);
    if (options.notBefore !== undefined) s.run('UPDATE tasks SET not_before=? WHERE workspace_id=? AND id=?', strictInstant(options.notBefore, '--not-before'), s.ws, n);
    if (options.expectedActiveMinutes !== undefined) s.run('UPDATE tasks SET expected_active_minutes=? WHERE workspace_id=? AND id=?', activeEstimate(options.expectedActiveMinutes), s.ws, n);
    if (options.expectedMachineDemand !== undefined) s.run('UPDATE tasks SET expected_machine_demand=? WHERE workspace_id=? AND id=?', demandEstimate(options.expectedMachineDemand), s.ws, n);
    const filled = categoryBySigns(s, s.task(`T${n}`));
    if (filled) s.run('UPDATE tasks SET category=? WHERE workspace_id=? AND id=?', filled.category, s.ws, n);
    const row: Row = { ...s.task(`T${n}`), ...filled }, placement = from.unplaced ? {} : kind ? placedKind(s, row, kind, 'route', options.placementReason) : placedTargets(s, row, options.placementReason);
    const named = contextOf(s, row, [row.owner, row.for_role], options.context, 'add');
    s.event('task', `T${n}`, 'created', { ...taskView(row), ...(from.watcher ? { watcher: true } : {}), ...(from.question ? carriesMark(s) : {}), ...placement, ...named, ...assignmentEstimate(undefined, row) }); indexTask(s, row);
    if (!row.owner && target && /^Feedback/i.test(row.title))
      notify(s, [target], `T${n}: ${row.title}`, row, { daily_feedback: true });
    return taskView(row);
  });
}
// spare: true lists only spare tasks, false only the others; unset lists both (T1102).
export interface ListTaskOptions { status?: string; owner?: string; forRole?: string; available?: boolean; limit?: number; after?: string; spare?: boolean; kind?: string; area?: string; type?: string; uncategorised?: boolean; johanFeedback?: boolean; /** T7350: only those that nothing but a missing level holds back */ noLevel?: boolean }
function queryTasks(s: Store, options: ListTaskOptions, fetchLimit: number, at = now(), future = false): Row[] {
  const clauses = ['t.workspace_id=?'], params: Param[] = [s.ws];
  if (options.status && options.status !== 'all') {
    const statuses = options.status.split(','); check(statuses.every(v => STATUSES.includes(v as TaskStatus) || v === 'closing'), 'Invalid task status');
    // T3105: done means a confirmed close; closing, a done one that waits for its second session.
    const plain = statuses.filter((v) => v !== 'done' && v !== 'closing');
    const parts = [...(plain.length ? [`t.status IN (${plain.map(() => '?').join(',')})`] : []), ...(statuses.includes('done') ? ["(t.status='done' AND t.closing_since IS NULL)"] : []), ...(statuses.includes('closing') ? ["(t.status='done' AND t.closing_since IS NOT NULL)"] : [])];
    clauses.push(`(${parts.join(' OR ')})`); params.push(...plain);
  } else if (!options.status) clauses.push("t.status NOT IN ('done','dropped')");
  if (options.owner) { s.role(options.owner); clauses.push('t.owner=?'); params.push(options.owner); }
  if (options.forRole) { s.role(options.forRole); clauses.push('t.for_role=?'); params.push(options.forRole); }
  if (options.spare !== undefined) clauses.push(options.spare ? 't.spare=1' : 't.spare=0');
  if (options.johanFeedback) clauses.push('t.johan_feedback=1');
  if (options.area !== undefined) { const words = areaValue(options.area).split(',').filter(Boolean); clauses.push(`(${words.map(() => 't.area LIKE ?').join(' OR ')})`); params.push(...words.map(w => `%,${w},%`)); }
  if (options.type !== undefined) { clauses.push('t.work_type=?'); params.push(typeValue(options.type)); }
  if (options.uncategorised) { check(!options.area && !options.type, '--uncategorised lists tasks with no area and no type; it takes neither --area nor --type', 2); clauses.push("t.area='' AND t.work_type IS NULL"); }
  if (options.noLevel) clauses.push(`t.id IN (${toPlace(s).map((row) => Number(row.id)).join(',') || 'NULL'})`);
  // Topics are listed only when asked for (T1419); available work is never a topic.
  const kind = options.available ? 'work' : options.kind ?? 'work'; check(['work', 'topic', 'all'].includes(kind), 'Kind must be work, topic or all');
  if (kind !== 'all') { clauses.push('t.kind=?'); params.push(kind); }
  if (options.after) { const cursor = s.task(options.after); clauses.push('(t.priority<? OR (t.priority=? AND t.id>?))'); params.push(cursor.priority, cursor.priority, cursor.id); }
  if (options.available) {
    const actor = s.requireActor();
    clauses.push("t.status='open'", '(t.owner IS NULL OR t.owner=?)', '(t.for_role IS NULL OR t.for_role=?)', future ? 't.not_before>?' : TASK_DUE_SQL); params.push(actor, actor, at);
    // T4155: work for a kind is listed for a slot that could take it now; take checks again.
    if (!human(s)) { const kinds = [...new Set((s.all("SELECT DISTINCT for_kind k FROM tasks WHERE workspace_id=? AND for_kind IS NOT NULL AND owner IS NULL AND status='open'", s.ws)).map(r => String(r.k)))], ids = kinds.length ? s.all(`SELECT id FROM tasks WHERE workspace_id=? AND owner IS NULL AND status='open' AND for_kind IN (${kinds.map(() => '?').join(',')})`, s.ws, ...kinds).filter(r => !kindRefusal(s, s.task(`T${r.id}`), actor)).map(r => Number(r.id)) : [];
      clauses.push(`(t.for_kind IS NULL OR t.owner IS NOT NULL OR t.id IN (${ids.map(() => '?').join(',') || 'NULL'}))`); params.push(...ids); }
    if (!human(s)) clauses.push('t.human_only=0', levelSql(s));
    clauses.push('t.spare=0');
    clauses.push("NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')", "NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')");
  }
  params.push(fetchLimit);
  return s.all(`SELECT t.* FROM tasks t WHERE ${clauses.join(' AND ')} ORDER BY t.priority DESC,t.id LIMIT ?`, ...params).map(taskView);
}
export function listTasks(s: Store, options: ListTaskOptions = {}): Row[] {
  const limit = integer(options.limit ?? 50, 'limit', 1, 1000);
  return s.snapshot(() => queryTasks(s, options, limit));
}
export interface TaskPage { items: Row[]; has_more: boolean; next_after: string | null; spare?: Row[]; deferred?: TaskDelay[] }
const SPARE_LIST_LIMIT = 50;
export function listTaskPage(s: Store, options: ListTaskOptions = {}): TaskPage {
  const limit = integer(options.limit ?? 50, 'limit', 1, 1000);
  return s.snapshot(() => {
    // Without --spare, spare tasks are listed apart from the rest, so they never pass for ready work (T1102).
    check(!(options.available && options.spare), 'Spare tasks are never available work; list them with --spare alone', 2);
    const at = now(), split = options.spare === undefined && !options.available, rows = queryTasks(s, split ? { ...options, spare: false } : options, limit + 1, at), items = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const page: TaskPage = { items, has_more: hasMore, next_after: hasMore ? items[items.length - 1].id as string : null };
    const spare = split && !options.after ? queryTasks(s, { ...options, spare: true }, SPARE_LIST_LIMIT) : [];
    if (spare.length) page.spare = spare;
    if (options.available && !options.after) {
      const deferred = queryTasks(s, options, 3, at, true).map(r => ({ task: r.id, not_before: r.not_before }));
      if (deferred.length) page.deferred = deferred;
    }
    return page;
  });
}
export function showTask(s: Store, task: string, options: { historyLimit?: number; beforeEvent?: number } = {}): Row {
  return s.snapshot(() => {
    const row = s.task(task), limit = integer(options.historyLimit ?? 100, 'history limit', 1, 1000);
    const history = s.all('SELECT * FROM events_all WHERE workspace_id=? AND entity=? AND entity_id=? AND id<? ORDER BY id DESC LIMIT ?', s.ws, 'task', task, integer(options.beforeEvent ?? Number.MAX_SAFE_INTEGER, 'before event', 1), limit).map(r => ({ ...r, id: `E${r.id}`, detail: JSON.parse(r.detail) }));
    return { ...taskView(row), ...(!terminal(row) && waitsForLevel(s, row) ? { waits: 'waits for its level' } : {}), ...(isTopic(row) ? {} : { runtime: taskRuntime(s, row) }), ...(pendingReassign(s, row) ? { reassigning: pendingReassign(s, row) } : {}), blockers: blocking(s, row), dependencies: s.all('SELECT t.* FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.depends_on WHERE d.workspace_id=? AND d.task_id=? ORDER BY t.id', s.ws, row.id).map(taskView), questions: s.all('SELECT * FROM questions WHERE workspace_id=? AND task_id=? ORDER BY id', s.ws, row.id).map(questionView), merges: mergesOf(s, Number(row.id)), history };
  });
}
const claimPatch = (role: string, hours?: number) => ({
  owner: role, status: 'doing', lease_until: lease(hours), reviewed_by: null, review_note: null,
});

/**
 * T4554: everything a take asks of the task and the role before the placement check, the same for the take and for
 * `placement check --act take`: it throws the take's own refusal and writes nothing. The answer is what the take would write,
 * a renewal of the role's own lapsed claim or a claim. It reads `role`, never who asks.
 */
export function assertTakes(s: Store, row: Row, role: string, hours?: number): { action: 'claimed' | 'renewed'; patch: Row } {
  const task = taskId(row), person = s.acts(role); workOnly(row); assertWorkAllowed(s, role); executable(row, person);
  // The owner whose lease ran out takes it again: the claim is renewed, not made anew (T1915).
  const mine = row.status === 'doing' && row.owner === role;
  const expired = mine && taskView(row).stale;
  check(row.status === 'open' || expired, `Task is not open for claiming: ${notWorkable(s, row, 'take it')}${mine ? ', and you already hold it' : ''}`, 4);
  if (!expired && row.not_before && row.not_before > now()) check(false, delayText({ task, not_before: row.not_before }), 4);
  requireRulesLoaded(s, role);
  if (expired) return { action: 'renewed', patch: { lease_until: lease(hours) } };
  check(!row.owner || row.owner === role, 'Task is assigned to another role', 4);
  check(!row.for_role || row.for_role === role, `Task is for ${row.for_role}. ${retarget(row, role)}`, 3);
  if (row.for_kind && !person) {
    if (row.owner === role && holdOf(s, row)) {
      // T4155: a start's reservation is claimed only by the generation that start launched, while it stands; a refusal writes nothing.
      const r = currentReservation(s, row);
      check(r, `${task} was held for a start of ${role} that no longer stands; the supervisor gives it back to ${row.for_kind}`, 4);
      check(launchedBy(s, role, r!.request), `${task} is held for the session that the supervisor's start request ${r!.request} launches; this session of ${role} is not it`, 4);
      check(slotOf(s, role, r!.kind), `${task} is for ${r!.kind}, and ${role} is no longer a slot of it; the supervisor gives it back`, 4);
    } else if (row.owner !== role) { const why = kindRefusal(s, row, role); check(!why, why ?? '', 3); }
  }
  if (!row.owner && !row.for_role && !person) { const why = settingRefusal(s, role); check(!why, why ?? '', 4); }
  unblocked(s, row);
  if (!person) assertHasLevel(s, row);
  return { action: 'claimed', patch: claimPatch(role, hours) };
}
/** `effort`: the level the asking session's own command shows it runs at (T6227). */
export function takeTask(s: Store, task: string, options: { hours?: number; placementReason?: string; effort?: string } = {}): Row {
  if (options.effort) s.tx(() => settleEffort(s, s.requireActor(), options.effort));
  const taken = s.tx(() => {
    const row = s.task(task), actor = s.requireActor(), { action, patch } = assertTakes(s, row, actor, options.hours);
    const placement = placed(s, { ...row, ...patch }, actor, 'take', options.placementReason, { ran: options.effort }), wants = action === 'claimed' ? changeFor(s, actor, row, options.effort) : undefined;
    // The request is kept and the take is not: refused below, outside this transaction, or nothing would be written.
    return wants ? askEffort(s, actor, row, wants) : change(s, row, patch, action, withModel(s, placement));
  });
  if (typeof taken === 'string') fail(taken, 4);
  return taken;
}
export function checkGeminiReviewClaim(s: Store, row: Row, role: string, version: number, authorizeStanding?: () => void) {
  s.requireHuman(authorizeStanding !== undefined);
  authorizeStanding?.();
  const worker = s.workRole(role);
  check(worker.kind === 'agent' && worker.provider === 'gemini', 'The advisory must name a Gemini worker', 3);
  assertWorkAllowed(s, role);
  workOnly(row);
  check(row.version === version && row.status === 'open' && row.for_role === role &&
    (!row.owner || row.owner === role) && !row.lease_until && !row.for_kind &&
    !row.human_only && row.work_type === 'review' && !pendingHandoff(s, row),
    'Gemini claim requires the current open named review assignment', 4);
  requireRulesLoaded(s, role);
  unblocked(s, row);
  const proposed = { ...row, owner: role, status: 'doing' };
  return (['take','read'] as const).map(act => {
    const findings = placementCheck(s, { act, task: proposed, role });
    const refused = findings.filter(finding => finding.level === 'refuse');
    check(!refused.length, `Gemini review placement refused: ${refused.map(finding => finding.text).join('; ')}`, 4);
    return { act, role, findings };
  });
}

// The audit actor remains the human operator. A failed launch can return only
// the claim it created, and only while no later task write has superseded it.
function launcherClaim(s: Store, row: Row, role: string, launch: 'gemini-review' | 'gemini-worker', placement: Row[], standing = false) {
  const renamed = row.for_role !== role;
  const claimed = change(s, row, { ...claimPatch(role), ...(renamed ? { for_role: role } : {}) }, `${launch}-claimed`, { role, placement });
  return {
    version: Number(claimed.version),
    release: (advisoryEvent?: string) => s.tx(() => {
      s.requireHuman(standing);
      const current = s.task(taskId(row));
      if (current.version !== claimed.version || current.status !== 'doing' || current.owner !== role) return;
      change(s, current, {
        owner: row.owner, status: 'open', lease_until: null,
        reviewed_by: row.reviewed_by, review_note: row.review_note,
        ...(renamed ? { for_role: row.for_role } : {}),
      }, `${launch}-claim-released`, { role, claimed_version: claimed.version,
        ...(advisoryEvent ? { advisory_event: advisoryEvent } : {}) });
    }),
  };
}
export function claimGeminiReview(s: Store, task: string, role: string, version: number, authorizeStanding?: () => void) {
  return s.tx(() => {
    const row = s.task(task);
    const placement = checkGeminiReviewClaim(s, row, role, version, authorizeStanding);
    return launcherClaim(s, row, role, 'gemini-review', placement, authorizeStanding !== undefined);
  });
}

/**
 * T6879: whether a builder's launch may claim its open task: what a take by the role asks, and the placement check. The
 * claim names a task that is for no role, since Gemini takes only named work, so that one is checked as a route too.
 */
export function checkGeminiWorkerClaim(s: Store, row: Row, role: string, version: number): Row[] {
  s.requireHuman();
  const worker = s.workRole(role);
  check(worker.kind === 'agent' && worker.provider === 'gemini', 'The launch must name a Gemini worker', 3);
  check(row.version === version && row.status === 'open' && !row.lease_until && !row.for_kind && !row.human_only &&
    row.work_type !== 'review' && !pendingHandoff(s, row), 'Gemini builder claim requires the current open build assignment', 4);
  assertTakes(s, row, role);
  const named = { ...row, for_role: role };
  return (row.for_role === role ? ['take'] as const : ['route', 'take'] as const).map(act => {
    const findings = placementCheck(s, { act, role, task: act === 'take' ? { ...named, owner: role, status: 'doing' } : named });
    const refused = findings.filter(finding => finding.level === 'refuse');
    check(!refused.length, `Gemini builder placement refused: ${refused.map(finding => finding.text).join('; ')}`, 4);
    return { act, role, findings };
  });
}
// A renewal changes the version but keeps the original claim. Require an unbroken
// sequence of renewals. An edit, a missing version or a later take leaves it alone.
export function releaseInterruptedClaim(s: Store, task: string, role: string, version: number): void {
  s.requireHuman();
  const current = s.task(task);
  if (current.status !== 'doing' || current.owner !== role) return;
  const claim = s.get(`SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND action='gemini-worker-claimed' AND json_extract(detail,'$.after.version')=?`, s.ws, task, version);
  check(claim, 'Missing Gemini worker claim record', 4);
  const { before, after } = JSON.parse(claim.detail);
  check(after.owner === role && after.status === 'doing' && before.status === 'open', 'Gemini worker claim changed', 4);
  const changes = s.all(`SELECT action,json_extract(detail,'$.after.version') AS version FROM events_all
    WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>? AND json_type(detail,'$.after.version') IS NOT NULL ORDER BY id`,
    s.ws, task, claim.id);
  if (version + changes.length !== current.version ||
    changes.some((row, i) => row.action !== 'renewed' || row.version !== version + i + 1)) return;
  const { owner, reviewed_by, review_note, for_role } = before;
  change(s, current, { owner, status: 'open', lease_until: null, reviewed_by, review_note, ...(for_role === undefined ? {} : { for_role }) },
    'gemini-worker-claim-released', { role, claimed_version: version, interrupted: true });
}

export function claimGeminiWorker(s: Store, task: string, role: string, version: number) {
  return s.tx(() => {
    const row = s.task(task);
    return launcherClaim(s, row, role, 'gemini-worker', checkGeminiWorkerClaim(s, row, role, version));
  });
}

export function renewTask(s: Store, task: string, options: { hours?: number; placementReason?: string } = {}): Row {
  return s.tx(() => {
    const row = s.task(task); workOnly(row); writable(s, row); executable(row, human(s)); active(row);
    check(row.owner && row.lease_until, 'Task has no claim to renew', 4);
    return change(s, row, { lease_until: lease(options.hours) }, 'renewed', withModel(s, placed(s, row, row.owner, 'take', options.placementReason)));
  });
}
// A note is appended and attributed, never an edit, so any role may add one (T2251). One from a role
// that is not the holder, creator, target or a human is marked `aside`: it is shown like any note, but
// never read as what the task led to, that it merged, or which pull request is its own.
export function noteTask(s: Store, task: string, note: string, options: { words?: boolean } = {}): Row {
  return s.tx(() => {
    const row = s.task(task), actor = s.requireActor();
    // Any role could always note an open topic, so only a closed one marks it.
    const aside = !(isTopic(row) && !terminal(row)) && ![row.owner, row.creator, row.for_role].includes(actor) && !human(s);
    text(note, 'note');
    // Newer words mark a topic's open work, so only a human, the task's owner or creator, or a relay of a human's words may write them (T2990).
    if (options.words) check(human(s) || [row.owner, row.creator].includes(actor) || isRelay(s, actor), 'Words are recorded by a human, the task\'s owner or creator, or a workspace relay', 3);
    const result = change(s, row, {}, 'note', { note, ...(aside ? { aside } : {}), ...(options.words ? { words: true } : {}) });
    if (options.words) {
      // A relayed comment reaches its own task too, in a topic or not.
      const event = s.get("SELECT max(id) AS id FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note'", s.ws, `T${row.id}`)!;
      markWork(s, isTopic(row) ? (terminal(row) ? [] : [Number(row.id)]) : openTopicsOf(s, `T${row.id}`), `E${event.id}`, row);
    }
    return result;
  });
}

/**
 * A decision recorded as a fact marks the human task it answers (T707): any role may do this, as
 * the human's answer is often made in chat; closing the task stays with a human.
 */
export function markFactAnswer(s: Store, task: string, fact: { id: string; key: string }): Row {
  return s.tx(() => {
    const row = s.task(task); active(row);
    check(Boolean(row.human_only) || [row.for_role, row.owner].some(r => r && s.role(r).kind === 'human'), '--answers takes a task for a human', 4);
    return change(s, row, {}, 'answered-in-fact', { fact: fact.id, key: fact.key });
  });
}
export interface UpdateTaskOptions { version: number; title?: string; body?: string; priority?: number; forRole?: string | null; humanOnly?: boolean; reviewRequired?: boolean; spare?: boolean; johanFeedback?: boolean; area?: string | null; type?: string | null; needs?: string | null; effort?: string | null; heavy?: boolean; category?: string | null; size?: string | null; causedBy?: string | null; ui?: string | null; scope?: string | null; critical?: boolean; notBefore?: string | null; expectedActiveMinutes?: number | null; expectedMachineDemand?: string | null; placementReason?: string; /** T4155: what a named slot of a kind brings */ context?: string }
// T4181: the orchestrator and HA retarget any open, unowned work task (a topic's keeper stays its own), also one a script made or one for a role that is gone, and nothing else of it; the update's event keeps who did it. A human-only task stays with its own editors.
function retargetsOnly(s: Store, row: Row, options: UpdateTaskOptions): boolean {
  const actor = s.requireActor();
  return options.forRole !== undefined && !isTopic(row) && !row.owner && row.status === 'open' && !row.human_only && coordinators(workspaceSettings(s).orchestrator).includes(actor)
    && Object.entries(options).every(([key, value]) => value === undefined || ['version', 'forRole', 'placementReason', 'context'].includes(key));
}
// The command-line form of one update option, with the switch that was asked for: a yes/no option has a flag for each way (T4316).
const SWITCHES: Record<string, [string, string]> = { humanOnly: ['--human-only', '--agent-allowed'], reviewRequired: ['--review-required', '--no-review'], spare: ['--spare', '--no-spare'], johanFeedback: ['--johan-feedback', '--no-johan-feedback'], heavy: ['--heavy', '--no-heavy'], critical: ['--critical', '--no-critical'] };
function updateFlag(key: string, value: unknown): string {
  const pair = SWITCHES[key];
  if (pair && typeof value === 'boolean') return pair[value ? 0 : 1];
  const flag = `--${key === 'forRole' ? 'for' : key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`;
  return `${flag} ${value === null ? 'none' : '…'}`;
}
export function updateTask(s: Store, task: string, options: UpdateTaskOptions, relayAction?: number): Row {
  return s.tx(() => {
    const row = s.task(task);
    if (retargetsOnly(s, row, options)) {
      // T6781 (Johan, H959): whoever moves another's task says why.
      check([row.creator, row.for_role].includes(s.requireActor()) || human(s) || options.placementReason, `Say why ${taskId(row)} moves: sassato reassign ${taskId(row)} --to ${options.forRole ?? 'none'} --reason TEXT --expect ${row.version}, or --placement-reason TEXT here`, 2);
    } else {
      const given = Object.entries(options).filter(([key, value]) => value !== undefined && key !== 'version');
      writable(s, row, false, { what: `change its ${given.map(([key]) => key === 'forRole' ? 'for' : key).join(', ') || 'fields'}`, command: `sassato update ${taskId(row)} --expect ${row.version} ${given.map(([key, value]) => updateFlag(key, value)).join(' ')}`.trim() });
    }
    active(row);
    check(row.version === integer(options.version, 'version', 1), 'Task changed; reload it and retry with its current version', 4);
    const patch: Row = {};
    if (options.title !== undefined) patch.title = text(options.title, 'title', 500);
    if (options.body !== undefined) { check(typeof options.body === 'string' && options.body.length <= 100_000 && !options.body.includes('\0'), 'Body must be at most 100000 characters without NUL'); safe(options.body); patch.body = options.body; }
    if (options.priority !== undefined) {
      patch.priority = priority(options.priority);
      check((patch.priority < NOW && row.priority < NOW) || patch.priority === row.priority || human(s), nowRule, 3);
    }
    if (isKind(options.forRole)) {
      // T4155: retargeted to a kind, only while nobody holds it; a role it was for is cleared.
      const kind = kindValue(options.forRole);
      check(!row.owner && row.status === 'open', `${task} is ${row.owner ? `held by ${row.owner}` : row.status}: only open, unowned work is retargeted to ${kind}; the holder hands it over (sassato handoff ${task} '${kind}' SUMMARY)`, 4);
      requireSlots(s, kind); patch.for_kind = kind; patch.for_role = null;
    } else if (options.forRole !== undefined) { if (options.forRole !== null) s.workRole(options.forRole); patch.for_role = options.forRole; if (row.for_kind) patch.for_kind = null; }
    if (options.humanOnly !== undefined) {
      check(options.humanOnly || !row.human_only || human(s), 'Only a human may remove human-only classification', 3);
      check(!options.humanOnly || row.status === 'open', 'Release work before making it human-only', 4);
      patch.human_only = options.humanOnly ? 1 : 0;
      if (options.humanOnly) { patch.owner = null; patch.lease_until = null; if (row.for_kind) patch.for_kind = null; patch.for_role = humanRole(s, options.forRole ?? (row.for_role && s.role(row.for_role).kind === 'human' ? row.for_role : undefined)); }
    }
    if (options.reviewRequired !== undefined) { check(options.reviewRequired || !row.review_required || human(s), 'Only a human may remove a required review', 3); patch.review_required = options.reviewRequired ? 1 : 0; }
    // T2497: the mark is set by anyone who may write the task and cleared only by a human; the history keeps who and when.
    if (options.johanFeedback !== undefined && (options.johanFeedback ? 1 : 0) !== row.johan_feedback) {
      check(options.johanFeedback || human(s), 'Only a human may clear the Johan feedback mark', 3);
      patch.johan_feedback = options.johanFeedback ? 1 : 0;
    }
    // Setting or clearing spare is an ordinary update: the task's history keeps who changed it, before and after (T1102).
    if (options.spare !== undefined && (options.spare ? 1 : 0) !== row.spare) patch.spare = options.spare ? 1 : 0;
    if (options.area !== undefined) patch.area = options.area === null ? '' : areaValue(options.area);
    if (options.type !== undefined) patch.work_type = options.type === null ? null : typeValue(options.type);
    if (options.needs !== undefined || options.effort !== undefined) assertSetsLevel(s);
    // T6781: marks were set on purpose, with a reason; they change the same way.
    check(human(s) || options.needs === undefined && options.effort === undefined || !taskLevels(row).marked && !row.should_model, `${task} has a MUST or a SHOULD: the orchestrator changes them with a reason (sassato reassign ${task} --must … --should … --reason …)`, 3);
    if (options.needs !== undefined) patch.needs = options.needs === null ? null : needsValue(options.needs);
    if (options.needs !== undefined && !isModelTier(patch.needs)) patch.must_effort = null;
    if (options.effort !== undefined) patch.effort = options.effort === null ? null : effortValue(options.effort);
    if (options.heavy !== undefined && (options.heavy ? 1 : 0) !== row.heavy) patch.heavy = options.heavy ? 1 : 0;
    if (options.category !== undefined) patch.category = options.category === null ? null : categoryValue(options.category);
    if (options.size !== undefined) patch.size = options.size === null ? null : sizeValue(options.size);
    if (options.causedBy !== undefined) patch.caused_by = options.causedBy === null ? null : pullName(pullRef(s, options.causedBy));
    if (options.ui !== undefined) patch.ui = options.ui === null ? null : uiValue(options.ui);
    if (options.scope !== undefined) patch.scope = options.scope === null ? null : scopeValue(options.scope);
    if (options.notBefore !== undefined) patch.not_before = options.notBefore === null ? null : strictInstant(options.notBefore, '--not-before');
    if (options.expectedActiveMinutes !== undefined) patch.expected_active_minutes = options.expectedActiveMinutes === null ? null : activeEstimate(options.expectedActiveMinutes);
    if (options.expectedMachineDemand !== undefined) patch.expected_machine_demand = options.expectedMachineDemand === null ? null : demandEstimate(options.expectedMachineDemand);
    if (options.critical !== undefined && (options.critical ? 1 : 0) !== row.critical) { check(options.critical || human(s), 'Only a human may clear the critical mark', 3); patch.critical = options.critical ? 1 : 0; }
    const target = patch.for_role !== undefined ? patch.for_role : row.for_role;
    const onlyHuman = patch.human_only ?? row.human_only;
    check(!onlyHuman || !target || s.role(target).kind === 'human', 'Human-only items must be for a human', 3);
    check(Object.keys(patch).length > 0, 'No task changes provided');
    // The check runs when the target or a signal it reads changes, on the values the update leaves.
    const final = { ...row, ...patch }, signals = ['for_role', 'for_kind', 'human_only', 'category', 'work_type', 'needs', 'ui', 'scope', 'critical'].some(k => k in patch);
    kindWork(final); assertKeepsLevel(s, row, final, s.requireActor()); assertStillWaits(s, row, final);
    const placement = signals || options.placementReason !== undefined ? (final.for_kind && !final.owner ? placedKind(s, final, final.for_kind, 'route', options.placementReason) : placedTargets(s, final, options.placementReason)) : {};
    const named = contextOf(s, final, [isKind(options.forRole) ? null : options.forRole], options.context, 'update');
    return change(s, row, { ...patch, reviewed_by: null, review_note: null }, 'updated', { ...placement, ...named, ...(relayAction === undefined ? {} : { relay_action: relayAction }) });
  });
}
// T4201: a blocker the assigner made on itself (it waits on the assigner) is the assigner's own hold, not the next holder's:
// it is resolved with the handover, so the next holder's take is not refused (T4173). A hold on anybody else stays, and an external one
// always does (its condition is still pending, whoever is its contact).
function clearOwnBlockers(s: Store, row: Row, to: string, note: string, actor = s.requireActor()): boolean {
  let cleared = false;
  for (const b of s.all("SELECT * FROM blockers WHERE workspace_id=? AND task_id=? AND status='open' AND kind!='external' AND created_by=? AND waiting_on=?", s.ws, row.id, actor, actor)) {
    if (s.get("SELECT 1 FROM questions WHERE workspace_id=? AND blocker_id=? AND status='pending'", s.ws, b.id)) continue;
    resolve(s, b, `handed over to ${to} by ${actor}: ${note}`); cleared = true;
  }
  return cleared;
}
export function handoffTask(s: Store, task: string, to: string, note: string, options: { placementReason?: string; context?: string } = {}): Row {
  return s.tx(() => {
    let row = s.task(task); workOnly(row); writable(s, row); active(row); text(note, 'handoff summary');
    check(!pendingHandoff(s,row) && !s.get('SELECT id FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL',s.ws,row.id),'Registered checkout handoff requires --brief-file FILE and --expect VERSION; ownership stays pending verified retirement',4);
    check(human(s) || !pendingReassign(s, row), `${task} is reassigned already: give it up with your hand-over note, and it goes where it was given (sassato release ${task} NOTE)`, 4);
    if (isKind(to)) {
      // T4155: given back to a kind: nobody holds it, any fresh slot of the kind takes it.
      const kind = kindValue(to); check(options.context === undefined, '--context goes with a slot named by role', 2);
      if (clearOwnBlockers(s, row, to, note)) row = s.task(task);
      const status = blocking(s, row).some(b => b.kind !== 'dependency') ? 'blocked' : 'open';
      const patch = { owner: null, for_role: null, for_kind: kind, lease_until: null, status, reviewed_by: null, review_note: null, ...(row.reassign_event ? { reassign_event: null } : {}) };
      kindWork({ ...row, ...patch }); requireSlots(s, kind);
      return change(s, row, patch, 'handed-off', withModel(s, { note, ...placedKind(s, { ...row, ...patch }, kind, 'route', options.placementReason) }));
    }
    return applyNamedHandoff(s, row, to, note, options, undefined, task);
  });
}
/** The checked state change shared by plain handoff and a verified retirement, inside their transactions. */
export function applyNamedHandoff(s: Store, row: Row, to: string, note: string, options: { placementReason?: string; context?: string }, retirement?: Row & { from: string }, task = taskId(row)): Row {
  const target = s.workRole(to); check(!row.human_only || target.kind === 'human', 'Human-only work cannot be handed to an agent', 3);
  check(to !== row.owner, 'Task already belongs to this role', 4);
  // Each resolved blocker changes the task's version.
  if (clearOwnBlockers(s, row, to, note, retirement?.from)) row = s.task(task);
  const status = blocking(s, row).some(b => b.kind !== 'dependency') ? 'blocked' : 'open';
  const patch = { ...(row.for_kind ? { for_kind: null } : {}), owner: to, for_role: to, lease_until: null, status, reviewed_by: null, review_note: null };
  const final = { ...row, ...patch };
  // A verified retirement gives effect to the worker's request, with the worker's placement restrictions.
  const allowHumanOverride = !retirement;
  const result = change(s, row, patch, 'handed-off', withModel(s, { ...retirement, note, ...placed(s, final, to, 'route', options.placementReason, { allowHumanOverride }), ...contextOf(s, final, [to], options.context, 'handoff', allowHumanOverride) }));
  notify(s, [to], `${task} handed to you: ${note}`, row);
  return result;
}
export function releaseTask(s: Store, task: string, note: string): Row {
  return s.tx(() => { const row = s.task(task); workOnly(row); writable(s, row); active(row); text(note, 'release reason');
    check(!pendingHandoff(s,row) && !s.get('SELECT id FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL',s.ws,row.id),'Bound work cannot be released before verified retirement and handoff reconciliation',4);
    if (pendingReassign(s, row)) {
      check(!row.owner || !s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running')", s.ws, row.owner), `${task} changes hands when your job has ended: release it then`, 4);
      assertWorkAllowed(s, s.requireActor());
      return settleReassign(s, row, { note })!;
    }
    return change(s, row, { owner: null, lease_until: null, status: blocking(s, row).some(b => b.kind !== 'dependency') ? 'blocked' : 'open', reviewed_by: null, review_note: null }, 'released', { note }); });
}
/** Submits work for review, or again while it is in review (a new head, another reader): the earlier verdict falls away and
 *  the read starts over. reviewers names the roles a review is asked of (their waiters wake);
 *  without it the task's creator is asked, or every role when the owner created it. */
export function submitTask(s: Store, task: string, note: string, reviewers?: string[], options: { placementReason?: string; context?: string } = {}): Row {
  return s.tx(() => {
    const row = s.task(task); workOnly(row); writable(s, row); executable(row, human(s)); text(note, 'submission summary');
    check(row.status === 'doing' || row.status === 'review', 'Only doing work, or work in review, can be submitted for review', 4); unblocked(s, row);
    requireWordsCleared(s, row);
    // T6719: a session that has declared ready gives no read; its kind is asked in its place.
    const passed: Row[] = [], named = [...new Set((reviewers ?? []).map(r => r.trim()).filter(Boolean))], all = named.map(r => {
      const kind = isKind(r) ? undefined : readsPassTo(s, r);
      // Two reads asked are two reads given: a kind that is asked already takes no second one, and the name keeps it.
      if (!kind || named.includes(kind) || passed.some(p => p.kind === kind)) return r;
      reportLine(`${r} has declared ready and ends: the read of ${task} is asked of '${kind}' instead`);
      passed.push({ from: r, kind }); return kind;
    }), kinds = all.filter(isKind).map(kindValue), asked = all.filter(r => !isKind(r));
    // T4155: a kind's read is given by one slot of it per submission (reviewTask).
    for (const k of kinds) requireSlots(s, k);
    for (const r of asked) { s.role(r); check(r !== row.owner || s.acts(r), `${r} owns ${task} and cannot review it`, 3); }
    // Each reader asked is checked against the authors, the submitter of this very write among them.
    check(options.placementReason === undefined || all.length > 0, '--placement-reason applies only when a role is checked', 2);
    const checks = [...asked.map(r => placed(s, row, r, 'read', options.placementReason, { pending: s.requireActor() }).placement), ...kinds.map(k => placedKind(s, row, k, 'read', options.placementReason, { pending: s.requireActor() }).placement)].filter(Boolean);
    const placement = checks.length ? { placement: checks } : {};
    // T6294: a reader named before and not now is told, so nobody reads a version that is no longer asked about.
    // With nobody named the task's creator is asked, or everyone who may read: then nobody is left out.
    const asksCreator = !all.length && !!row.creator && row.creator !== row.owner && s.role(String(row.creator)).kind !== 'human';
    if (row.status === 'review' && (all.length || asksCreator)) {
      const dropped = readersOf(s, row).filter(r => !(asked as string[]).includes(r) && !(asksCreator && r === row.creator) && !kinds.some(k => slotOf(s, r, k)));
      if (dropped.length) notify(s, dropped, `${task} was submitted again and its read is no longer asked of you.`, row);
    }
    return change(s, row, { status: 'review', lease_until: null, reviewed_by: null, review_note: null }, 'submitted', withModel(s, { note, ...(asked.length ? { reviewers: asked } : {}), ...(kinds.length ? { reviewer_kinds: kinds } : {}), ...(passed.length ? { passed_on: passed } : {}), ...placement, ...contextOf(s, row, asked, options.context, 'submit') }));
  });
}
/** Whose the latest submission's read is: the roles it names, and the slots of its kinds that were told of it or gave it. */
function readersOf(s: Store, row: Row): string[] {
  const id = taskId(row), e = submissionOf(s, id);
  if (!e || e.malformed) return [];
  const named = e.reviewers ?? (e.reviewer_kinds || !row.creator || row.creator === row.owner || s.role(String(row.creator)).kind === 'human' ? [] : [row.creator]), slots = s.all(`SELECT CASE entity WHEN 'task' THEN actor ELSE entity_id END role FROM events_all WHERE workspace_id=? AND id>?
    AND (entity='task' AND entity_id=? AND action='review-kind-claimed' OR entity='supervisor-read' AND action='given' AND json_extract(detail,'$.task')=?)`, s.ws, e.id, id, id);
  return [...new Set([...named.map(String), ...slots.map(r => String(r.role))])];
}
/** A refused review says what has to happen before the verdict can be recorded (and by whom). */
function notAwaitingReview(row: Row, actor: string): string {
  const id = `T${row.id}`, said = `${id} is ${row.status}, not awaiting review.`;
  if (row.status === 'done' || row.status === 'dropped') return `${said} No verdict can be recorded on closed work: send it by mail.`;
  const first = row.status === 'doing' && row.owner ? `Its owner ${row.owner} submits it first` : 'Its owner takes it and submits it first';
  const reviewer = actor === row.owner ? 'ROLE' : actor;
  return `${said} ${first}: sassato submit ${id} "summary" --reviewer ${reviewer}. Then read the new version (sassato show ${id}) and review with --expect.`;
}
export const REVIEW_SEVERITIES = ['none', 'low', 'medium', 'high', 'critical'];
export const CLOSE_DISPOSITIONS = ['work', 'administrative'];

export function reviewTask(s: Store, task: string, options: { approve: boolean; note: string; expected_version: number; placementReason?: string; shadowCommit?: string; shadowEffort?: string; severity?: string }): Row {
  return s.tx(() => {
    const row = s.task(task), actor = s.requireActor(); workOnly(row); text(options.note, 'review explanation');
    const expected = integer(options.expected_version, 'expected version', 1);
    check(row.version === expected, 'Task changed; reload it and review the current version', 4);
    check(row.status === 'review', notAwaitingReview(row, actor), 4);
    check(human(s) || actor !== row.owner, 'The owner cannot approve or reject their own review', 3);
    const { shadowCommit, shadowEffort } = options;
    let shadow: Row = {};
    if (shadowCommit !== undefined || shadowEffort !== undefined) {
      check(options.approve && shadowCommit && /^[0-9a-f]{40}$/i.test(shadowCommit) && shadowEffort,
        'Shadow credit requires an approval with --commit FULL_SHA and --effort LEVEL', 2);
      shadow = { shadow_commit: shadowCommit.toLowerCase(), shadow_effort: shadowEffort === 'ultra' ? shadowEffort : effortValue(shadowEffort) };
    }
    check(options.severity === undefined || REVIEW_SEVERITIES.includes(options.severity), `--severity takes ${REVIEW_SEVERITIES.join(', ')}`, 2);
    const detail = withModel(s, { note: options.note, ...(options.severity === undefined ? {} : { severity: options.severity }),
      ...shadow, ...placed(s, row, actor, 'read', options.placementReason) }), claim = human(s) ? undefined : kindRead(s, row, actor);
    if (claim) s.event('task', task, 'review-kind-claimed', claim);
    if (options.approve) { unblocked(s, row); return change(s, row, { reviewed_by: actor, review_note: options.note }, 'review-approved', detail); }
    const result = change(s, row, { status: 'doing', lease_until: row.owner ? lease() : null, reviewed_by: null, review_note: options.note }, 'review-rejected', detail);
    if (row.owner) notify(s, [row.owner], `${task} review rejected: ${options.note}`, row); return result;
  });
}
/**
 * T4155 D6: the verdict of a slot of a kind asked on the latest submission, and not named on it, is the kind's read,
 * given once per submission: a second one, the same slot's retry included, is refused. A new submission opens it again.
 */
function kindRead(s: Store, row: Row, actor: string): Row | undefined {
  const sub = assignedSubmission(s, taskId(row));
  if (!sub) return undefined;
  const kind = sub.reviewer_kinds?.find(k => slotOf(s, actor, k));
  if (!kind || sub.reviewers?.includes(actor)) return undefined;
  // T4727: among names under the workers setting the read has one reader.
  const reader = readIsOf(s, `T${row.id}`, actor);
  check(!reader, `The ${kind} read of T${row.id} is ${reader}'s: its reader is chosen by the workers setting`, 4);
  const given = s.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-kind-claimed' AND json_extract(detail,'$.submission')=? AND json_extract(detail,'$.kind')=? LIMIT 1", s.ws, taskId(row), sub.id, kind);
  check(!given, given ? `The ${kind} read of this submission was given by ${JSON.parse(String(given.detail)).slot} (E${given.id}); a new submission asks again` : '', 4);
  return { submission: sub.id, kind, slot: actor };
}
interface CompletionOptions { ref?: string; evidence?: boolean; disposition?: string }
interface AdvisoryCompletion { role: string; claimVersion: number; event: string }

function checkCompletion(s: Store, row: Row, options: CompletionOptions, allowOpen: boolean, advisory = false): void {
  // Every way to finish work (done, answer --close) refuses a topic: it closes with topic close.
  workOnly(row);
  if (!advisory) writable(s, row);
  executable(row, human(s));
  check(row.status === 'doing' || row.status === 'review' || (allowOpen && row.status === 'open' && !row.lease_until), row.status === 'blocked' ? `Cannot complete: ${notWorkable(s, row, 'take it and complete it')}` : row.status === 'done' || row.status === 'dropped' ? `Cannot complete: ${taskId(row)} is already ${row.status}` : 'Claim the task before completing it, or reconcile eligible imported/human-only work', 4);
  unblocked(s, row);
  if (advisory || !human(s)) requireWordsCleared(s, row);
  // T2436: a human's feedback is closed with a line that says where he can check it. T2835: beside it, an agent's own closing
  // note holds an Evidence or No evidence line (asked by the done command). A human is never refused.
  if (advisory || !human(s)) requireLines(taskId(row), {
    evidence: !advisory && Boolean(options.evidence) && !evidenceOf(closingNotes(s, taskId(row), s.requireActor())),
    verify: Boolean(row.johan_feedback) && !verifyOf(closingNotes(s, taskId(row))),
    handover: !advisory && Boolean(options.evidence) && Boolean(workspaceSettings(s).handover_lines) && builds(row)
      && !handoverOf(closingNotes(s, taskId(row), s.requireActor())),
  });
  check(!row.review_required || row.reviewed_by, 'This task needs an approved review before completion', 4);
  if (options.ref !== undefined) text(options.ref, 'reference', 1000);
  check(options.disposition === undefined || CLOSE_DISPOSITIONS.includes(options.disposition), `--disposition takes ${CLOSE_DISPOSITIONS.join(' or ')}`, 2);
}

function writeCompletion(s: Store, row: Row, options: CompletionOptions, advisory?: AdvisoryCompletion): Row {
  // T3105: with close confirmers named, an agent's done is a proposal: the task is done (its role is free, the tasks
  // after it are released) and closing until a second session confirms it. A human's done is the close itself.
  const at = now(), proposed = workspaceSettings(s).close_confirmers.length > 0 && (advisory || !human(s));
  const done = change(s, row, { status: 'done', lease_until: null, completed_at: at, closing_since: proposed ? at : null, closed_by: advisory?.role ?? s.requireActor(), confirmed_at: null }, 'completed', {
    ref: options.ref ?? null, ...(proposed ? { closing: true } : {}), ...(options.disposition === undefined ? {} : { disposition: options.disposition }),
    ...(advisory ? { advisory_event: advisory.event, claimed_version: advisory.claimVersion, role: advisory.role } : {}),
  });
  // T3033: the figures of this closing, in the same transaction as the done itself.
  recordClosing(s, s.task(taskId(row)));
  return done;
}

function completeTask(s: Store, row: Row, options: CompletionOptions, allowOpen: boolean): Row {
  checkCompletion(s, row, options, allowOpen);
  return writeCompletion(s, row, options);
}

/** Called under the writer lock after the launcher or reconciler verifies acceptance for this claim. */
export function completeGeminiReviewClaim(s: Store, task: string, advisory: AdvisoryCompletion, followUp?: string, allowRelease = false): Row | undefined {
  const row = s.task(task);
  check(row.version === advisory.claimVersion && row.status === 'doing' && row.owner === advisory.role &&
    row.for_role === advisory.role && row.lease_until && row.work_type === 'review' && !row.human_only &&
    !pendingHandoff(s, row), 'Gemini advisory claim changed; inspect the task', 4);
  const options = { ref: followUp ?? advisory.event, disposition: 'work' };
  try { checkCompletion(s, row, options, false, true); }
  catch (error) {
    if (allowRelease && error instanceof AppError && error.code === 4) return;
    throw error;
  }
  // Keep the operator as the audit actor and the Gemini worker as the closer for confirmation.
  change(s, row, {}, 'note', { note: closingNote({
    result: followUp ? `Gemini advisory completed for ${followUp}.` : 'Gemini advisory completed.',
    evidence: `Accepted Gemini advisory recorded in ${advisory.event}.`,
  }) });
  return writeCompletion(s, s.task(task), options, advisory);
}
/** T2835: the warnings of the Evidence line a done task was closed with: paths in it that are not on disk. */
export function evidenceWarnings(s: Store, task: string): string[] {
  const line = evidenceOf(closingNotes(s, taskId(s.task(task)), s.requireActor()));
  return line ? missingPaths(line).map((p) => `the Evidence line names ${p}, which is not on disk`) : [];
}
/** With lines, the closing note is written first in the same transaction (T3758): a refused close leaves no note. */
export function doneTask(s: Store, task: string, options: { ref?: string; evidence?: boolean; lines?: ClosingLines; disposition?: string } = {}): Row {
  return s.tx(() => {
    workOnly(s.task(task));
    const note = closingNote(options.lines ?? {}); if (note) noteTask(s, task, note);
    const row = s.task(task), actor = s.requireActor(), isHuman = human(s);
    // Imported status is historical: an authorized editor may reconcile finished work without
    // manufacturing a new claim. Ordinary open agent work still requires take.
    const imported = s.get("SELECT 1 FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='imported' LIMIT 1", s.ws, task);
    const allowOpen = Boolean((imported && (isHuman || row.owner === actor || unownedEditor(row, actor))) || (row.human_only && isHuman));
    return completeTask(s, row, options, allowOpen);
  });
}
export function dropTask(s: Store, task: string, note: string): Row {
  return s.tx(() => {
    const row = s.task(task); workOnly(row); const actor = writable(s, row); active(row); text(note, 'drop reason');
    const at = now(), cancelled = cancelPending(s, row, actor, note, at);
    return change(s, row, { status: 'dropped', lease_until: null, completed_at: at }, 'dropped', { note, cancelled_questions: cancelled });
  });
}
/** Closing work or a topic cancels its pending questions and resolves their blockers. */
export function cancelPending(s: Store, row: Row, actor: string, note: string, at: string): string[] {
    const normalizedTask = taskId(row), cancelled: string[] = [];
    for (const question of s.all("SELECT q.*,b.waiting_on,b.body AS blocker_body FROM questions q JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id WHERE q.workspace_id=? AND q.task_id=? AND q.status='pending' ORDER BY q.id", s.ws, row.id)) {
      const questionId = `H${question.id}`, blockerId = `B${question.blocker_id}`;
      s.run("UPDATE questions SET status='cancelled',cancelled_at=?,cancelled_by=?,cancel_reason=? WHERE workspace_id=? AND id=?", at, actor, note, s.ws, question.id);
      s.run("UPDATE blockers SET status='resolved',resolved_at=? WHERE workspace_id=? AND id=? AND status='open'", at, s.ws, question.blocker_id);
      withdrawnRuleProposal(s, question.id, note, actor);
      s.index('blocker', blockerId, `${normalizedTask} waits on ${question.waiting_on}`, question.blocker_body, { role: question.waiting_on, status: 'resolved', updated_at: at });
      s.index('question', questionId, question.question, JSON.stringify({ options: JSON.parse(question.options), recommendation: question.recommendation, command: question.command, cancel_reason: note }), { role: question.waiting_on, status: 'cancelled', updated_at: at });
      s.event('question', questionId, 'cancelled', { task: normalizedTask, blocker: blockerId, reason: note });
      cancelled.push(questionId);
    }
    return cancelled;
}
export function reopenTask(s: Store, task: string, note: string): Row {
  return s.tx(() => {
    const row = s.task(task); writable(s, row); check(terminal(row), 'Task is already open', 4); text(note, 'reopen reason');
    // A topic is never blocked: reopened, it is open again.
    return change(s, row, { status: !isTopic(row) && blocking(s, row).some(b => b.kind !== 'dependency') ? 'blocked' : 'open', lease_until: null, completed_at: null, closing_since: null, confirmed_at: null, reviewed_by: null, review_note: null }, 'reopened', { note });
  });
}
export function addDependency(s: Store, task: string, after: string): Row {
  return s.tx(() => {
    const row = s.task(task), dependency = s.task(after); workOnly(row); workOnly(dependency); writable(s, row, false, { what: 'change its dependencies', command: `sassato after ${taskId(row)} ${taskId(dependency)}` }); active(row);
    check(row.id !== dependency.id, 'A task cannot depend on itself', 4);
    const cycle = s.get('WITH RECURSIVE ancestors(id) AS (SELECT depends_on FROM dependencies WHERE workspace_id=? AND task_id=? UNION SELECT d.depends_on FROM dependencies d JOIN ancestors a ON d.task_id=a.id WHERE d.workspace_id=?) SELECT 1 FROM ancestors WHERE id=? LIMIT 1', s.ws, dependency.id, s.ws, row.id);
    check(!cycle, 'Dependency would create a cycle', 4);
    const inserted = s.run('INSERT OR IGNORE INTO dependencies(workspace_id,task_id,depends_on) VALUES(?,?,?)', s.ws, row.id, dependency.id);
    check(inserted.changes === 1, 'Dependency already exists', 4);
    return change(s, row, { reviewed_by: null, review_note: null }, 'dependency-added', { depends_on: after });
  });
}
export function removeDependency(s: Store, task: string, after: string): Row {
  return s.tx(() => {
    const row = s.task(task), dependency = s.task(after); workOnly(row); workOnly(dependency); writable(s, row, false, { what: 'change its dependencies', command: `sassato unafter ${taskId(row)} ${taskId(dependency)}` }); active(row);
    check(s.run('DELETE FROM dependencies WHERE workspace_id=? AND task_id=? AND depends_on=?', s.ws, row.id, dependency.id).changes === 1, 'Dependency does not exist', 4);
    return change(s, row, { reviewed_by: null, review_note: null }, 'dependency-removed', { depends_on: after });
  });
}
export interface BlockOptions { kind: string; waitingOn: string; body: string }
export function blockTask(s: Store, task: string, options: BlockOptions): Row {
  return s.tx(() => { const row = s.task(task); workOnly(row); return block(s, row, options, writable(s, row)); });
}
/** A hold a command puts on a task by itself, whoever may edit the task (T4938: an export to a PC). The caller checks who may run it. */
export function holdTask(s: Store, row: Row, waitingOn: string, body: string): string {
  workOnly(row);
  return String(block(s, row, { kind: 'other', waitingOn, body }, s.requireActor()).id);
}
const openHold = (s: Store, hold: string | undefined): Row | undefined => hold ? s.get("SELECT * FROM blockers WHERE workspace_id=? AND id=? AND status='open'", s.ws, id(hold, 'B')) : undefined;
export const holdOpen = (s: Store, hold: string | undefined): boolean => !!openHold(s, hold);
/** Whether a blocker is an export's hold: a PC may be doing the task, so only the import or a human ends it. */
const exportHold = (s: Store, task: string, hold: string): boolean => !!s.get("SELECT 1 FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-export-start' AND json_extract(detail,'$.hold')=? LIMIT 1", s.ws, task, hold);
/** What an open hold waits on, once that has a name of its own. */
export function nameHold(s: Store, hold: string, waitingOn: string): void {
  const b = openHold(s, hold);
  if (!b) return;
  text(waitingOn, 'waiting on', 500);
  s.run('UPDATE blockers SET waiting_on=? WHERE workspace_id=? AND id=?', waitingOn, s.ws, b.id);
  s.index('blocker', hold, `T${b.task_id} waits on ${waitingOn}`, b.body, { role: waitingOn, status: 'open', updated_at: now() });
}
/** Lifts a hold of holdTask's; false when somebody has resolved it already. */
export function liftHold(s: Store, hold: string | undefined, note: string): boolean {
  const b = openHold(s, hold);
  if (b) resolve(s, b, note);
  return !!b;
}
// A question on a topic keeps its blocker for the human queue, but the topic stays open (T1419).
function block(s: Store, row: Row, options: BlockOptions, actor: string): Row {
  const task = taskId(row);
  active(row);
  check(['agent', 'human', 'external', 'other'].includes(options.kind), 'Blocker kind must be agent, human, external or other; use after for dependencies');
  text(options.waitingOn, 'waiting on', 500); text(options.body, 'blocker');
  if (options.kind === 'agent' || options.kind === 'human') {
    const role = s.role(options.waitingOn);
    check(role.kind === options.kind, `Waiting role must be ${options.kind}`);
  }
  const at = now(), n = s.run('INSERT INTO blockers(workspace_id,task_id,kind,waiting_on,body,created_by,created_at) VALUES(?,?,?,?,?,?,?)', s.ws, row.id, options.kind, options.waitingOn, options.body, actor, at).lastInsertRowid;
  s.index('blocker', `B${n}`, `${task} waits on ${options.waitingOn}`, options.body, { role: options.waitingOn, status: 'open', updated_at: at });
  change(s, row, isTopic(row) ? {} : { status: 'blocked', reviewed_by: null, review_note: null }, isTopic(row) ? 'topic-question' : 'blocked', { blocker: `B${n}`, ...options });
  return blockerView(s.get('SELECT * FROM blockers WHERE workspace_id=? AND id=?', s.ws, n)!);
}
function restoredState(s: Store, task: Row, at: string): Row {
  // Existing transition events retain the status before the first blocker. Skip
  // additional blockers; release/handoff/reopen deliberately start a new open phase.
  const transition = s.get(`SELECT action,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND json_extract(detail,'$.after.status')='blocked'
    AND (json_extract(detail,'$.before.status')!='blocked' OR action IN ('released','handed-off','reopened'))
    ORDER BY id DESC LIMIT 1`, s.ws, taskId(task));
  const before = transition && !['released', 'handed-off', 'reopened'].includes(transition.action)
    ? JSON.parse(transition.detail).before.status : transition ? 'open' : null;
  if (before === 'review') return { status: 'review', lease_until: null, reviewed_by: null, review_note: null };
  // Imports predating transition history may only have their retained claim.
  const claimed = task.owner && task.lease_until && task.lease_until > at;
  return (before === 'doing' || before === null) && claimed
    ? { status: 'doing' } : { status: 'open', lease_until: null };
}
function resolve(s: Store, blocker: Row, note: string): Row {
  check(blocker.status === 'open', 'Blocker is already resolved', 4);
  const at = now();
  s.run('UPDATE blockers SET status=?,resolved_at=? WHERE workspace_id=? AND id=?', 'resolved', at, s.ws, blocker.id);
  s.index('blocker', `B${blocker.id}`, `T${blocker.task_id} waits on ${blocker.waiting_on}`, blocker.body, { role: blocker.waiting_on, status: 'resolved', updated_at: at });
  const task = s.task(`T${blocker.task_id}`);
  const remaining = s.get("SELECT 1 FROM blockers WHERE workspace_id=? AND task_id=? AND status='open' LIMIT 1", s.ws, task.id);
  const patch = task.status === 'blocked' && !remaining ? restoredState(s, task, at) : {};
  const after = change(s, task, patch, 'blocker-resolved', { blocker: `B${blocker.id}`, note });
  // T4201: where the task stands now, so nobody mails 'then take it' for a task that is already in doing.
  return { ...blockerView({ ...blocker, status: 'resolved', resolved_at: at }), task_status: after.status, task_owner: after.owner ?? null, held_by_you: after.owner === s.requireActor(), still_blocked_by: blocking(s, task).map(b => b.id) };
}
export function resolveBlocker(s: Store, blockerId: string, note: string): Row {
  return s.tx(() => {
    text(note, 'resolution');
    const blocker = s.get('SELECT * FROM blockers WHERE workspace_id=? AND id=?', s.ws, id(blockerId, 'B')); check(blocker, 'Blocker not found in this workspace', 3);
    const task = s.task(`T${blocker.task_id}`), actor = s.requireActor();
    // A hold a human placed is cleared by a human or the role it waits on, not by the task's holder (T2989).
    // The role that made a blocker knows what it waited for, so it may clear it after the task went on to others (T3124).
    const heldByHuman = s.role(blocker.created_by).kind === 'human';
    check(human(s) || !exportHold(s, taskId(task), `B${blocker.id}`), `${taskId(task)} is with a PC (${blocker.waiting_on}): sassato remote import lifts this block once the report is read. To take the work back, close the issue on GitHub and have the import run; only a human may resolve it here`, 3);
    check(human(s) || blocker.waiting_on === actor || blocker.created_by === actor || (!heldByHuman && (task.owner === actor || unownedEditor(task, actor))), heldByHuman ? 'A hold a human placed is resolved by a human or the role it waits on' : 'Only a task editor, the role that made the blocker, the waiting role or a human can resolve this blocker', 3);
    check(!s.get("SELECT 1 FROM questions WHERE workspace_id=? AND blocker_id=? AND status='pending'", s.ws, blocker.id), 'Answer the linked human question instead of resolving its blocker directly', 4);
    return resolve(s, blocker, note);
  });
}
/**
 * T3482: an open blocker whose exact target is a task that is done or dropped is marked for its owner to triage
 * (`stale` says which, `triage` is the held task's owner). Nothing is resolved: that stays a person's call.
 */
function flagStale(s: Store, rows: Row[]): Row[] {
  return rows.map((b) => {
    if (b.kind === 'dependency' || b.status !== 'open') return b;
    const targetId = Number(String(b.waiting_on).slice(1));
    if (!Number.isSafeInteger(targetId) || targetId < 1 || b.waiting_on !== `T${targetId}`) return b;
    const target = s.get('SELECT status FROM tasks WHERE workspace_id=? AND id=?', s.ws, targetId);
    if (!target || !['done', 'dropped'].includes(target.status)) return b;
    const held = s.get('SELECT owner FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(String(b.task_id).slice(1)));
    return { ...b, stale: `${b.waiting_on} is ${target.status}`, triage: held?.owner ?? null };
  });
}
export function listBlockers(s: Store, options: { task?: string; chain?: string; open?: boolean; limit?: number } = {}): Row[] {
  return flagStale(s, listBlockerRows(s, options));
}
function listBlockerRows(s: Store, options: { task?: string; chain?: string; open?: boolean; limit?: number } = {}): Row[] {
  const limit = integer(options.limit ?? 100, 'limit', 1, 1000);
  if (options.chain) {
    const row = s.task(options.chain);
    const related = s.all(`WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT d.depends_on FROM dependencies d JOIN chain c ON d.task_id=c.id JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=? AND p.status!='done') SELECT t.* FROM tasks t JOIN chain c ON t.id=c.id WHERE t.workspace_id=? ORDER BY t.id LIMIT ?`, row.id, s.ws, s.ws, limit);
    return related.flatMap(r => blocking(s, r).map(b => ({ ...b, root: b.kind !== 'dependency' || !blocking(s, s.task(b.waiting_on)).length }))).slice(0, limit);
  }
  if (options.task) {
    const row = s.task(options.task);
    if (options.open !== false) return blocking(s, row).slice(0, limit);
    return s.all('SELECT * FROM blockers WHERE workspace_id=? AND task_id=? ORDER BY id LIMIT ?', s.ws, row.id, limit).map(blockerView);
  }
  const explicit = s.all(`SELECT * FROM blockers WHERE workspace_id=? ${options.open === false ? '' : "AND status='open'"} ORDER BY id LIMIT ?`, s.ws, limit).map(blockerView);
  const dependencies = s.all("SELECT d.task_id,p.id,p.title,p.status,p.owner FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id WHERE d.workspace_id=? AND p.status!='done' AND t.status NOT IN ('done','dropped') ORDER BY d.task_id,p.id LIMIT ?", s.ws, limit).map(r => ({ id: `D${r.task_id}-${r.id}`, kind: 'dependency', task_id: `T${r.task_id}`, waiting_on: `T${r.id}`, body: r.title, status: 'open', dependency_status: r.status, owner: r.owner }));
  return [...explicit, ...dependencies].slice(0, limit);
}
// guard: refuse until every earlier question that looks like this one is named in seen, and every
// merged or closed pull request the task names (pulls, looked up by the caller) in seenPulls (the
// ask-human command; a rule proposal and an answer recorded after the fact are never refused).
export interface AskOptions { question: string; options?: string[]; recommendation?: string; command?: string; nextSteps?: string; forRole?: string; guard?: boolean; seen?: string[]; pulls?: PullState[]; seenPulls?: number[]; seenFacts?: string[]; seenNotes?: boolean }
// Printed to a terminal: no control or direction characters from anybody's text.
const brief = (value: string) => { const line = value.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim(); return line.length > 300 ? `${line.slice(0, 300)}…` : line; };
function seenQuestions(s: Store, values: string[] = []): string[] {
  return values.map(value => {
    const question = s.get('SELECT id FROM questions WHERE workspace_id=? AND id=?', s.ws, id(value.trim(), 'H'));
    check(question, `Question ${value.trim()} not found in this workspace`, 3);
    return `H${question.id}`;
  });
}
/** T2296: what an asker reads on the task before a question: its last three notes and its pending questions. newer: another
 * role's note, or a question asked or answered by another, came after the asker's own last write there (or they never wrote there). */
export function taskReading(s: Store, task: Row): { lines: string[]; newer: boolean } {
  const key = `T${task.id}`;
  const notes = s.all("SELECT id,actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' ORDER BY id DESC LIMIT 3", s.ws, key).reverse();
  // Questions are judged by their own events: each ask, answer or withdrawal has its actor, and ids order what stamps cannot.
  const ofTask = "FROM events e JOIN questions q ON q.workspace_id=e.workspace_id AND e.entity_id='H'||q.id WHERE e.workspace_id=? AND e.entity='question' AND q.task_id=?";
  const own = Number(s.get("SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND actor=?", s.ws, key, s.actor)?.id ?? 0);
  const ownAsked = Number(s.get(`SELECT max(e.id) AS id ${ofTask} AND e.actor=?`, s.ws, task.id, s.actor)?.id ?? 0);
  const since = Math.max(own, ownAsked);
  const changed = new Set(s.all(`SELECT DISTINCT q.id AS id ${ofTask} AND e.actor!=? AND e.id>?`, s.ws, task.id, s.actor, since).map(row => Number(row.id)));
  const questions = s.all('SELECT * FROM questions WHERE workspace_id=? AND task_id=? ORDER BY id', s.ws, task.id).filter(question => question.status === 'pending' || changed.has(question.id));
  const newer = changed.size > 0 || notes.some(note => note.actor !== s.actor && note.id > since);
  const lines = [...notes.map(note => `note ${note.actor} ${String(note.created_at).slice(0, 16)}: ${brief(String(JSON.parse(note.detail).note ?? ''))}`), ...questions.map(question => `H${question.id} ${question.status === 'pending' ? 'open' : question.status} (${question.asked_by}): ${brief(question.question)}${question.answer ? ` | answer: ${brief(question.answer)}` : ''}`)];
  return { lines: lines.length ? [`${key}, read before asking:`, ...lines.map(line => `  ${line}`)] : [], newer };
}
/** T3756: a closed task as it is called: closing while it waits for its second session. */
export const closedAs = (task: Row): string => closing(task) ? 'closing' : String(task.status);
/** What --seen-closed named: true for every task shown, or the numbers it was given. */
export type SeenClosed = boolean | number[];
const seenTask = (seen: SeenClosed | undefined, task: Row): boolean => seen === true || Array.isArray(seen) && seen.includes(Number(task.id));
/** Whether a mail or handoff reaches a session that could start on the task: not for a relay or a human, the sender or the task's own owner. Each recipient is judged on its own: one human or relay among them does not excuse an agent session beside it. */
export function reachesWorker(s: Store, task: Row, recipients: string[] | 'all'): boolean {
  const relays = workspaceSettings(s).guard_relays;
  const named = recipients === 'all' ? s.all('SELECT name FROM roles WHERE workspace_id=?', s.ws).map(row => String(row.name)) : recipients;
  return named.some(role => isKind(role) || role !== s.actor && role !== task.owner && !relays.includes(role) && s.role(role).kind !== 'human');
}
function closedLine(s: Store, task: Row): string {
  const last = s.get("SELECT actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' ORDER BY id DESC LIMIT 1", s.ws, `T${task.id}`);
  const note = last ? String(JSON.parse(last.detail).note ?? "").replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300) : "";
  return `T${task.id} is ${closedAs(task)}${note ? `; last note (${last!.actor}, ${String(last!.created_at).slice(0, 10)}): ${note}` : ""}`;
}
const refuseClosed = (s: Store, why: string, closed: Row[]): never => check(false, `Not sent: ${why}. Check that there is still something to do.\n  ${closed.map(task => closedLine(s, task)).join("\n  ")}\nIf it is still needed, repeat it with --seen-closed ${closed.map(taskId).join(",")}`, 4) as never;
/** The refusal of a mail or handoff about a task that is closed, sent to a session that could start on it. A merged pull request or another closed task it only mentions holds nothing (T3756): the sender reads their state after sending (closedNotes). */
export function guardHandOn(s: Store, task: Row, recipients: string[] | 'all', seen: { closed?: SeenClosed }): void {
  if (!terminal(task) || seenTask(seen.closed, task) || !reachesWorker(s, task, recipients)) return;
  refuseClosed(s, `this hands work on to a session, and the task is ${closing(task) ? "closing" : "closed"}`, [task]);
}
/** T2819: a send about a task the sender owns, or closed, reports on their own work: it is delivered. */
export function ownsOrClosed(s: Store, task: Row): boolean {
  if (task.owner === s.actor) return true;
  if (!terminal(task)) return false;
  return s.get("SELECT actor FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('completed','dropped') ORDER BY id DESC LIMIT 1", s.ws, `T${task.id}`)?.actor === s.actor;
}
/** A line for each closed task and merged or closed pull request a sent mail names. */
export function closedNotes(named: Row[], re: Row | undefined, pulls: PullState[]): string[] {
  return [...(re && terminal(re) ? [re] : []), ...named.filter(terminal)].map(task => closing(task) ? `Note: T${task.id} is closing (done, not yet confirmed)` : `Note: T${task.id} is closed (${task.status})`)
    .concat(pulls.filter(pull => pull.state !== "OPEN").map(pull => `Note: PR ${pullName(pull)} is ${pull.state.toLowerCase()}${pull.via === "task" && re ? ` (named by T${re.id}'s text)` : ""}`));
}
const TASK_LIST = String.raw`T\d+(?:\s*\([^)]{0,40}\))?(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+|\s*&\s*)T\d+(?:\s*\([^)]{0,40}\))?)*`, NOT_STARTED = String.raw`(?:unstarted|not\s+(?:yet\s+)?started)`;
const CALLED_OPEN = [
  new RegExp(String.raw`\b(${TASK_LIST})\s+(?:(?:is|are|remains?|stays?)\s+(?:still\s+)?(?:open|${NOT_STARTED})|still\s+(?:open|${NOT_STARTED})|${NOT_STARTED})\b`, 'gi'),
  new RegExp(String.raw`\b(?:still\s+open|${NOT_STARTED})\s*:\s*(${TASK_LIST})`, 'gi'),
];
/** The tasks a text itself says are open or not started: "T1 is still open", "T1 and T2 are not started", "still open: T1". Not a question or a condition ("is T1 still open", "if T1 is open"), the past ("T1 was still open") or a denial ("T1 is not open"); another task in the same sentence is not meant. */
export function calledOpen(text: string): number[] {
  const ids: number[] = [];
  for (const form of CALLED_OPEN) for (const found of text.matchAll(form)) {
    if (/\b(?:is|are|was|were|if|whether|when|while|until|once|unless|after|since)\s+$/i.test(text.slice(0, found.index))) continue;
    for (const id of found[1].match(/\bT\d+/gi) ?? []) ids.push(Number(id.slice(1)));
  }
  return [...new Set(ids)];
}
/** T3756: of the closed tasks a mail names (T2166), one is held: the one the text calls open or not started, since the sender does not know that it is over. The rest are told after sending. */
export function guardNamedClosed(s: Store, text: string, named: Row[], recipients: string[] | 'all', seen: { closed?: SeenClosed }): void {
  const claimed = calledOpen(text);
  const closed = named.filter(task => terminal(task) && !seenTask(seen.closed, task) && claimed.includes(Number(task.id)) && reachesWorker(s, task, recipients));
  if (closed.length) refuseClosed(s, `the text calls ${closed.length === 1 ? "a task" : "tasks"} open that ${closed.length === 1 ? "is" : "are"} closed`, closed);
}
function guardAsk(s: Store, task: Row, options: AskOptions): { seen: string[]; seenPulls: string[] } {
  const seen = seenQuestions(s, options.seen);
  const named = options.seenPulls ?? [];
  if (!options.guard) return { seen, seenPulls: [] };
  const facts = human(s) ? [] : guardedFacts(s, [task.title, options.question, ...(options.options ?? []), options.recommendation ?? '', options.command ?? ''].join('\n'), options.seenFacts);
  const over = (options.pulls ?? []).filter(pull => pull.state !== 'OPEN');
  const matches = similarQuestions(s, { id: task.id, title: task.title }, options.question);
  const unreadQuestions = !matches.every(m => seen.includes(`H${m.id}`)), unreadPulls = !over.every(pull => named.includes(pull.number));
  const reading = human(s) ? undefined : taskReading(s, task);
  const unreadNotes = Boolean(reading?.newer) && !options.seenNotes;
  if (!unreadQuestions && !unreadPulls && !facts.length && !unreadNotes) return { seen, seenPulls: over.map(pullName) };
  const lines = matches.map(m => `H${m.id} on T${m.task_id} (${m.status === 'pending' ? `pending since ${m.created_at.slice(0, 10)}` : `answered ${m.answered_at.slice(0, 10)}`}): ${brief(m.question)}${m.answer ? `\n    answer: ${brief(m.answer)}` : ''}`);
  // kept: the same reasons as the refusals table keeps them, by their ids alone.
  const reasons: string[] = [], flags: string[] = [], kept: string[] = [];
  if (unreadQuestions) kept.push(`earlier questions look alike: ${matches.map(m => `H${m.id}`).join(', ')}`);
  if (unreadNotes) kept.push(`a newer note or question on T${task.id}`);
  if (unreadPulls) kept.push(`no longer open: ${over.map(pullName).join(', ')}`);
  if (facts.length) kept.push(`facts that guard a word: ${facts.map(fact => fact.key).join(', ')}`);
  if (reading?.newer) {
    if (unreadNotes) reasons.push(`the task has a note or question newer than your last write on it. Check that yours is not answered there.\n${reading.lines.join('\n')}`);
    flags.push('--seen-notes');
  }
  if (matches.length) {
    if (unreadQuestions) reasons.push(`earlier questions look like this one. Read them first.\n  ${lines.join('\n  ')}`);
    flags.push(`--seen ${matches.map(m => `H${m.id}`).join(',')}`);
  }
  if (over.length) {
    if (unreadPulls) reasons.push(`a pull request this task or question names is no longer open. Check that there is still something to ask.\n  ${over.map(pull => `${pullName(pull)}: ${pull.state}${pull.date ? ` ${pull.date}` : ''}`).join('\n  ')}`);
    flags.push(`--seen-pr ${[...new Set(over.map(pull => pull.number))].join(',')}`);
  }
  if (facts.length) reasons.push(guardReason(facts));
  const named_facts = [...(options.seenFacts ?? []), ...facts.map(fact => fact.key)];
  if (named_facts.length) flags.push(`--seen-facts ${named_facts.join(',')}`);
  throw new AppError(`Not recorded: ${reasons.join('\nAlso, ')}\nIf yours is still needed, repeat it with ${flags.join(' ')}`, 4, kept.join('; '));
}
// askedBy: the role that asked, when a human records a question relayed for it (recordAnswered).
// Every refusal that needs no lookup. The command line runs it before it looks pull requests
// up (task undefined: --new), and askHuman again inside its transaction.
export function checkAsk(s: Store, task: string | undefined, options: AskOptions, title?: string) {
  if (task === undefined && title !== undefined) text(title, 'title', 500);
  const row = task === undefined ? undefined : s.task(task), actor = row === undefined || isTopic(row) ? s.requireActor() : writable(s, row, true);
  if (row) active(row);
  text(options.question, 'question');
  const choices = options.options ?? []; check(Array.isArray(choices) && choices.length <= 20, 'At most 20 options are allowed'); for (const choice of choices) text(choice, 'option', 2000);
  if (options.recommendation !== undefined) text(options.recommendation, 'recommendation', 5000);
  if (options.command !== undefined) text(options.command, 'command', 10_000);
  if (options.nextSteps !== undefined) checkQuestionNextSteps(s, actor, options.nextSteps);
  const recipient = humanRole(s, options.forRole);
  seenQuestions(s, options.seen);
  return { row, actor, choices, recipient };
}
export function askHuman(s: Store, task: string, options: AskOptions, askedBy?: string): Row {
  return s.tx(() => {
    const checked = checkAsk(s, task, options), row = checked.row!, { actor, choices, recipient } = checked;
    const { seen, seenPulls } = guardAsk(s, row, options);
    const blocker = block(s, row, { kind: 'human', waitingOn: recipient, body: options.question }, actor);
    const at = now(), n = s.run('INSERT INTO questions(workspace_id,task_id,blocker_id,asked_by,question,options,recommendation,command,created_at,seen) VALUES(?,?,?,?,?,?,?,?,?,?)', s.ws, row.id, id(blocker.id, 'B'), askedBy ?? actor, options.question, JSON.stringify(choices), options.recommendation ?? null, options.command ?? null, at, seen.length ? JSON.stringify(seen) : null).lastInsertRowid;
    if (options.nextSteps) {
      check(askedBy === undefined || askedBy === actor, 'Only the question’s asker can set its next steps', 3);
      s.run('INSERT INTO question_next_steps(question_id,next_steps,version) VALUES(?,?,1)', n, options.nextSteps);
    }
    const question = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, n)!;
    s.index('question', `H${n}`, options.question, JSON.stringify({ options: choices, recommendation: options.recommendation, command: options.command }), { role: recipient, status: 'pending', updated_at: at });
    s.event('task', task, 'human-question', questionView(question));
    s.event('question', `H${n}`, 'asked', { task, question: options.question, ...(seenPulls.length ? { seen_pr: seenPulls } : {}) });
    notify(s, [recipient], `${task} / H${n}: ${options.question}`, row);
    return { ...questionView(question), for_role: recipient, ...(options.nextSteps ? questionNextSteps(s, n) : {}) };
  });
}
// A question with no task yet (T1085): one transaction makes the task, owned by and for the
// asker, with the question as its body, and asks the question on it.
export function askHumanNew(s: Store, title: string, options: AskOptions): Row {
  return s.tx(() => {
    const actor = s.requireActor(); text(options.question, 'question');
    const task = addTask(s, { title, body: options.question, owner: actor, forRole: actor }, { question: true });
    return { ...askHuman(s, task.id, options), task_title: task.title };
  });
}
export function answerQuestion(s: Store, questionOrTask: string, answer: string, options: { close?: boolean; relayedBy?: string } = {}): Row {
  return s.tx(() => {
    const actor = s.requireHuman(true); text(answer, 'answer');
    // T2950: a session that relays is the relay of record; naming another is refused.
    if (s.relay) { check(options.relayedBy === undefined || options.relayedBy === s.relay, `This session relays as ${s.relay}; --relayed-by names it or nothing`, 3); options = { ...options, relayedBy: s.relay }; }
    if (options.relayedBy !== undefined) s.role(options.relayedBy);
    const attribution = options.relayedBy === undefined ? {} : { relayed_by: options.relayedBy };
    let question: Row | undefined;
    if (questionOrTask.startsWith('T')) {
      const row = s.task(questionOrTask), questions = s.all("SELECT * FROM questions WHERE workspace_id=? AND task_id=? AND status='pending' ORDER BY id", s.ws, row.id);
      check(questions.length === 1, questions.length ? 'This task has several pending questions; answer a specific H<number>' : 'No pending question for this task', 4); question = questions[0];
    } else question = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, id(questionOrTask, 'H'));
    check(question, 'Question not found in this workspace', 3); check(question.status === 'pending', `Question is ${question.status}; ask a new question if needed`, 4);
    const task = s.task(`T${question.task_id}`);
    active(task);
    if (options.close && task.human_only && s.relay && !human(s)) {
      throw new AppError(`--said N links the answer but cannot close human-only ${taskId(task)}. If ${actor} approved closure in that message, repeat answer with --said N --approved-by-human N --close using the same unused chat-hook entry from this relay within the last day. Otherwise omit --close to record only the answer.`, 3);
    }
    const choices = JSON.parse(question.options) as string[];
    let recorded = answer;
    if (/^[1-9][0-9]*$/.test(answer) && choices.length) { const choice = integer(answer, 'option number', 1, choices.length); recorded = `${choice}: ${choices[choice - 1]}`; }
    return writeQuestionAnswer(s, question, recorded, actor, choices, options, attribution);
  });
}

function writeQuestionAnswer(s: Store, question: Row, recorded: string, actor: string, choices: string[],
  options: { close?: boolean; relayedBy?: string; pageProof?: number }, attribution: Record<string, unknown>): Row {
  const at = now();
  s.run('UPDATE questions SET status=?,answer=?,answered_by=?,answered_at=? WHERE workspace_id=? AND id=?', 'answered', recorded, actor, at, s.ws, question.id);
  const blocker = s.get('SELECT * FROM blockers WHERE workspace_id=? AND id=?', s.ws, question.blocker_id)!;
  if (question.status === 'pending') resolve(s, blocker, `H${question.id}: ${recorded}`);
  const row = s.task(`T${question.task_id}`);
  // An answer is newer words for the open work of its topics.
  markWork(s, [...(isTopic(row) && !terminal(row) ? [Number(row.id)] : openTopicsOf(s, `T${row.id}`)), ...openTopicsOf(s, `H${question.id}`)], `H${question.id}`);
  s.index('question', `H${question.id}`, question.question, JSON.stringify({ options: choices, recommendation: question.recommendation, command: question.command, answer: recorded }), { role: blocker.waiting_on, status: 'answered', updated_at: at });
  s.event('task', taskId(row), 'human-answered', { question: `H${question.id}`, answer: recorded, answered_by: actor, ...attribution });
  s.event('question', `H${question.id}`, 'answered', { task: taskId(row), answer: recorded, answered_by: actor, ...attribution });
  // A rule proposal's question puts the rule in force or not (T1276); a refused relay rolls back the answer.
  const rule = options.pageProof === undefined ? decideRuleProposal(s, question.id, recorded, actor, options.relayedBy) : undefined;
  // Explicit human closure shares this transaction: any remaining blocker or review
  // requirement rolls back the answer, blocker resolution, events and notification.
  // A rule proposal's task is done once its question is answered.
  if (options.close || rule) completeTask(s, row, { ref: `H${question.id}` }, true);
  const outcome = rule === undefined ? '' : rule.status === 'approved' ? ` Rule ${rule.key}: ${rule.rule_status} at version ${rule.version} (set version ${rule.set_version}).` : ` Rule proposal ${rule.proposal} ${rule.status}${rule.status === 'refused' ? `: ${rule.decision}` : ''}.`;
  // The role that relayed the answer already knows it (T1103); the waiter delivers the answer as its H entry,
  // so this notice is marked for the inbox only (T1099).
  notify(s, [row.owner, question.asked_by].filter((r): r is string => Boolean(r) && r !== options.relayedBy), `H${question.id} on ${taskId(row)} answered by ${actor}: ${recorded}${options.close || rule ? ' Task closed.' : ''}${outcome}`, row, { answer: `H${question.id}` });
  // The export is written last, so nothing after it in this transaction can refuse the approval.
  if (rule?.status === 'approved') rule.export = exportRules(s);
  const result = { ...questionView({ ...question, status: 'answered', answer: recorded, answered_by: actor, answered_at: at, ...attribution }), ...(rule ? { rule } : {}) };
  return options.close || rule ? { ...result, task_status: 'done' } : result;
}

export interface PageAnswerInput {
  question: string;
  choice?: number;
  notes?: string;
  commandTick?: boolean;
}

/** A fixed diagnostic and a database-derived ID. Never carry the rejected text. */
export class InvisibleReviewText extends AppError {
  constructor(readonly questionId: string, readonly fixed: boolean) {
    super('Review contains withheld text (invisible formatting)', 3);
  }
}

// Both offline proofs check every field for withholding before giving any
// question-specific guidance. The combined answer includes the selection and notes,
// so classify the original fields, never the derived answer.
export function checkSyntheticReviewText(rows: readonly {
  id: string; title: string; question: string; options: string[]; prior: string | null;
  recommendation: string | null; command: string | null; notes: string; answer: string;
}[]): void {
  let issue: InvisibleReviewText | undefined;
  for (const row of rows) {
    const fixed = [row.title, row.question, ...row.options, row.prior, row.recommendation, row.command];
    check([...fixed, row.notes, row.answer].every(value => value === null ||
      (typeof value === 'string' && !mayHoldSecret(value))), 'Review contains withheld text', 3);
    const cannotEdit = fixed.some(value => value !== null && plain(value) !== value);
    if (cannotEdit || plain(row.notes) !== row.notes) {
      issue ??= new InvisibleReviewText(row.id, cannotEdit);
    }
  }
  if (issue) throw issue;
  for (const row of rows) if (row.notes !== '') text(row.notes, 'notes');
}

/** Internal proof exercise. A file-backed store is ineligible, even if a credential is supplied. */
export function syntheticPageAnswerBatch(s: Store, credential: AnswerCredential, clock = () => performance.timeOrigin + performance.now()) {
  check(s.path === ':memory:' && !s.relay, 'Page answer proof requires an isolated in-memory store', 3);
  const key = { ...credential };
  const workspace = s.ws;
  const workspaceName = s.workspace;
  const pending = new Map<string, { expires: number; nonce: string; inputs: PageAnswerInput[] }>();

  function snapshot(input: PageAnswerInput) {
    const question = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', workspace, id(input.question, 'H'));
    check(question, 'Question not found in the bound workspace', 3);
    const blocker = s.get('SELECT * FROM blockers WHERE workspace_id=? AND id=?', workspace, question.blocker_id);
    check(blocker?.waiting_on === key.human, 'This question belongs to another human', 3);
    const task = s.task(`T${question.task_id}`);
    active(task);
    check(!s.get('SELECT 1 FROM rule_proposals WHERE workspace_id=? AND question_id=?', workspace, question.id), 'Rule decisions stay in chat', 3);
    const lastAnswer = s.get("SELECT id,actor,json_extract(detail,'$.source') AS source FROM events WHERE workspace_id=? AND entity='question' AND entity_id=? AND action='answered' ORDER BY id DESC LIMIT 1", workspace, input.question);
    const previous = lastAnswer?.actor === key.human && lastAnswer.source === 'page-proof' ? lastAnswer.id : null;
    check(question.status === 'pending' || (question.status === 'answered' && question.answered_by === key.human && previous), 'The question cannot be answered or corrected here', 4);
    const version = s.get("SELECT MAX(id) AS revision FROM events WHERE workspace_id=? AND entity='question' AND entity_id=?", workspace, input.question)?.revision ?? null;
    const commandRan = Boolean(s.get("SELECT 1 FROM relay_actions WHERE workspace_id=? AND json_extract(action,'$[4]')=? AND exit_code=0", workspace, input.question));
    const choices = JSON.parse(question.options) as string[];
    const choice = input.choice === undefined ? null : integer(input.choice, 'option number', 1, choices.length);
    const notes = input.notes ?? '';
    check(typeof notes === 'string' && notes.length <= 100_000, 'Invalid notes');
    const tick = input.commandTick ?? false;
    check(typeof tick === 'boolean' && (!tick || (choice !== null && question.command && !commandRan)), 'Command tick is not available for this answer', 4);
    check(choice !== null || notes !== '', 'Choose an option or write a note');
    const option = choice === null ? null : choices[choice - 1];
    const recorded = [choice === null ? '' : `${choice}: ${option}`, notes].filter(Boolean).join('\n');
    const display = {
      id: input.question, revision: version, task: task.id, title: task.title, taskVersion: task.version,
      question: question.question, status: question.status, options: choices, prior: question.answer,
      recommendation: question.recommendation, command: question.command, commandRan,
      choice, option, notes, commandTick: tick, answer: recorded,
    };
    const bound = [input.question, version, task.id, task.title, task.version, question.question, question.status, choices,
      question.answer, question.answered_by, question.answered_at, question.recommendation, question.command,
      previous, commandRan, choice, option, notes, tick];
    return { question, choices, recorded, bound, tick, commandRan, previous, display };
  }

  function freeze(nonce: string, expires: number, inputs: PageAnswerInput[]) {
    check(s.ws === workspace && s.workspace === workspaceName && !s.relay, 'The answer workspace or caller changed', 3);
    humanRole(s, key.human);
    const rows = inputs.map(snapshot);
    checkSyntheticReviewText(rows.map(row => row.display));
    const payload = JSON.stringify(['sassato-synthetic-page-answer-v1', nonce, expires, workspace, workspaceName, key.human, key.id, rows.map(row => row.bound)]);
    const challenge = createHash('sha256').update(payload).digest('base64url');
    return { rows, payload, challenge };
  }

  return {
    begin(inputs: readonly PageAnswerInput[]) {
      check(inputs.length > 0 && inputs.length <= 20, 'Submit one to twenty answers');
      check(new Set(inputs.map(input => input.question)).size === inputs.length, 'A batch cannot list a question twice');
      const current = clock();
      for (const [challenge, record] of pending) if (record.expires <= current) pending.delete(challenge);
      check(pending.size < 64, 'Too many outstanding answer batches', 4);
      const nonce = randomBytes(32).toString('base64url');
      const expires = current + 300_000;
      const saved = inputs.map(({ question, choice, notes, commandTick }) => ({ question, choice, notes, commandTick }));
      const { challenge, rows } = s.snapshot(() => freeze(nonce, expires, saved));
      pending.set(challenge, { expires, nonce, inputs: saved });
      return { challenge, expires, credentialId: key.id, display: structuredClone(rows.map(row => row.display)) };
    },
    save(challenge: string, assertion: AnswerAssertion) {
      const record = pending.get(challenge);
      pending.delete(challenge);
      check(record && clock() < record.expires, 'Answer challenge is unknown, expired or already used', 4);
      const caller = s.actor;
      try {
        return s.tx(() => {
          check(clock() < record.expires, 'Answer challenge expired while waiting', 4);
          const batch = freeze(record.nonce, record.expires, record.inputs);
          check(batch.challenge === challenge, 'A question changed after the answer was prepared', 4);
          verifyAnswerAssertion(assertion, key, challenge);
          s.actor = key.human;
          const proof = s.event('page-answer-proof', challenge, 'verified', {
            payload: batch.payload, assertion, public_key: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
          });
          return batch.rows.map(row => writeQuestionAnswer(s, row.question, row.recorded, key.human, row.choices, { pageProof: proof }, {
            source: 'page-proof', page_proof: proof, command_tick: row.tick,
            supersedes: row.previous, command_already_ran: row.commandRan,
          }));
        });
      } finally { s.actor = caller; }
    },
  };
}
// A question a human answered in a chat before anyone recorded it (T1085): the human records
// the question, asked by the role that relays it, and its answer in one transaction, on a task
// or on a new one owned by and for that role, with the same events and notices as ask then answer.
export function recordAnswered(s: Store, options: { question: string; answer: string; relayedBy: string; task?: string; title?: string; close?: boolean }): Row {
  return s.tx(() => {
    const actor = s.requireHuman(true); s.role(options.relayedBy);
    check(!s.relay || options.relayedBy === s.relay, `This session relays as ${s.relay}; --relayed-by names it`, 3); text(options.question, 'question'); text(options.answer, 'answer');
    check((options.task === undefined) !== (options.title === undefined), 'Give the task the question was about (--on T1) or a title for a new one (--new TITLE)');
    const task = options.task ?? addTask(s, { title: options.title!, body: options.question, owner: options.relayedBy, forRole: options.relayedBy }).id;
    const asked = askHuman(s, task, { question: options.question, forRole: actor }, options.relayedBy);
    s.event('question', asked.id, 'recorded', { task, relayed_by: options.relayedBy, with_answer: true });
    return { ...answerQuestion(s, asked.id, options.answer, { close: options.close, relayedBy: options.relayedBy }), recorded_with_answer: true };
  });
}
// A pending question its asker no longer needs (a reworded one asked again, a decision made
// elsewhere): the asker, the task's creator or a human withdraws it with a reason, so the human's
// queue stops showing it. Its blocker is resolved with the reason, as an answer would.
export function withdrawQuestion(s: Store, questionId: string, reason: string): Row {
  return s.tx(() => {
    const actor = s.requireActor(); text(reason, 'withdraw reason');
    const question = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, id(questionId, 'H'));
    check(question, 'Question not found in this workspace', 3); check(question.status === 'pending', `Question is ${question.status}; only a pending question can be withdrawn`, 4);
    const row = s.task(`T${question.task_id}`);
    check(human(s) || question.asked_by === actor || row.creator === actor, 'Only the question\'s asker, the task\'s creator or a human may withdraw it', 3);
    const at = now(), name = `H${question.id}`;
    s.run("UPDATE questions SET status='cancelled',cancelled_at=?,cancelled_by=?,cancel_reason=? WHERE workspace_id=? AND id=?", at, actor, reason, s.ws, question.id);
    withdrawnRuleProposal(s, question.id, reason, actor);
    const blocker = s.get('SELECT * FROM blockers WHERE workspace_id=? AND id=?', s.ws, question.blocker_id)!;
    if (blocker.status === 'open') resolve(s, blocker, `${name} withdrawn: ${reason}`);
    s.index('question', name, question.question, JSON.stringify({ options: JSON.parse(question.options), recommendation: question.recommendation, command: question.command, cancel_reason: reason }), { role: blocker.waiting_on, status: 'cancelled', updated_at: at });
    s.event('question', name, 'cancelled', { task: taskId(row), blocker: `B${blocker.id}`, reason, withdrawn: true });
    return questionView({ ...question, status: 'cancelled', cancelled_at: at, cancelled_by: actor, cancel_reason: reason });
  });
}
// What waits on a human, aged: who asked, days since asked, and untouched once neither the
// question nor its task has changed for UNTOUCHED_DAYS (T1085).
export const UNTOUCHED_DAYS = 7;
export function aged(row: Row, askedAt: string, touchedAt: string, at = Date.now()): Row {
  const day = 86_400_000, age = Math.max(0, Math.floor((at - Date.parse(askedAt)) / day));
  return { ...row, age_days: age, touched_at: touchedAt, untouched: at - Date.parse(touchedAt) > UNTOUCHED_DAYS * day };
}
// A human's queue is shown whole unless --limit asks for fewer, and a cut says how many it left out:
// a silent default of 50 hid three of a human's 53 questions (T1379).
export function humanQueue(s: Store, options: { limit?: number; forRole?: string; untouched?: boolean; agentNextSteps?: boolean; workTasksOnly?: boolean; cut?: (hidden: number) => void } = {}): Row[] {
  const limit = options.limit === undefined ? null : integer(options.limit, 'limit', 1, 1000);
  return s.snapshot(() => {
    const recipient = options.forRole === undefined ? null : humanRole(s, options.forRole);
    const at = Date.now(), cutoff = options.untouched ? new Date(at - UNTOUCHED_DAYS * 86_400_000).toISOString() : null;
    const questions = s.all("SELECT q.*,b.waiting_on AS for_role,t.title,t.owner,t.priority,t.human_only,t.status AS task_status,max(q.created_at,t.updated_at) AS touched FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id WHERE q.workspace_id=? AND q.status='pending' AND t.status NOT IN ('done','dropped') AND (? IS NULL OR b.waiting_on=?) AND (? IS NULL OR max(q.created_at,t.updated_at)<?) ORDER BY t.priority DESC,q.created_at,q.id", s.ws, recipient, recipient, cutoff, cutoff).map((q): Row => { const { touched, ...rest } = q; return aged({ ...questionView(rest), kind: 'question' }, q.created_at, touched, at); });
    const tasks = s.all("SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.status NOT IN ('done','dropped') AND (?=0 OR t.kind='work') AND (t.human_only=1 OR EXISTS (SELECT 1 FROM roles r WHERE r.workspace_id=t.workspace_id AND r.kind='human' AND r.name IN (t.for_role,t.owner))) AND (? IS NULL OR t.for_role=? OR t.owner=?) AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending') AND (? IS NULL OR t.updated_at<?) ORDER BY t.priority DESC,t.created_at,t.id", s.ws, options.workTasksOnly ? 1 : 0, recipient, recipient, recipient, cutoff, cutoff).map((t): Row => aged({ ...taskView(t), kind: 'task', asked_by: t.creator }, t.created_at, t.updated_at, at));
    const all = [...questions, ...tasks].sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    if (limit !== null && all.length > limit) options.cut?.(all.length - limit);
    const shown = limit === null ? all : all.slice(0, limit);
    // A task a fact answers says so, so the human closes it instead of being asked again (T707).
    for (const row of shown) {
      if (row.kind === 'question' && options.agentNextSteps) {
        Object.assign(row, questionNextSteps(s, id(row.id, 'H')));
      }
      if (row.kind !== 'task') continue;
      const mark = s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='answered-in-fact' ORDER BY id DESC LIMIT 1", s.ws, row.id);
      if (mark) { const d = JSON.parse(mark.detail); row.answered_in = `${d.fact} (${d.key}): close the task if it settles it`; }
    }
    return shown;
  });
}

// One look at what waits on a human (T1411): the queue above, split into what holds work back (an
// agent holds or is meant for the question's task, or an open task depends on the item's task,
// `block T --on T`) and what can wait, oldest first in each, with what each holds back.
export function humanBrief(s: Store, options: { forRole?: string } = {}): { for_role: string | null; blocks_work: Row[]; can_wait: Row[] } {
  return s.snapshot(() => {
    const recipient = options.forRole === undefined ? null : humanRole(s, options.forRole);
    const agents = new Set(s.all("SELECT name FROM roles WHERE workspace_id=? AND kind!='human'", s.ws).map((r) => r.name));
    const holds = (taskNumber: number, question: boolean): string[] => {
      const held: string[] = [];
      if (question) {
        const t = s.get("SELECT id,owner,for_role,kind FROM tasks WHERE workspace_id=? AND id=? AND status NOT IN ('done','dropped')", s.ws, taskNumber);
        // No work waits on a topic: its question can wait.
        const who = t?.kind === 'topic' ? undefined : [t?.owner, t?.for_role].find((r) => r && agents.has(r));
        if (who) held.push(`T${taskNumber} (${who})`);
      }
      for (const d of s.all("SELECT t.id,t.owner,t.for_role FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id WHERE d.workspace_id=? AND d.depends_on=? AND t.status NOT IN ('done','dropped') ORDER BY t.id", s.ws, taskNumber)) {
        const who = d.owner ?? d.for_role;
        held.push(who ? `T${d.id} (${who})` : `T${d.id}`);
      }
      return held;
    };
    const rows = humanQueue(s, { forRole: options.forRole }).map((row): Row => {
      const question = row.kind === 'question';
      const task = Number(String(question ? row.task_id : row.id).slice(1));
      return { id: row.id, kind: row.kind, age_days: row.age_days, created_at: row.created_at, text: question ? row.question : row.title, task_id: `T${task}`, holds_back: holds(task, question) };
    }).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.kind.localeCompare(b.kind) || Number(a.id.slice(1)) - Number(b.id.slice(1)));
    return { for_role: recipient, blocks_work: rows.filter((r) => r.holds_back.length > 0), can_wait: rows.filter((r) => r.holds_back.length === 0) };
  });
}
export function renderHumanBrief(data: { for_role: string | null; blocks_work: Row[]; can_wait: Row[] }, lineLength = 160): string {
  const who = data.for_role ?? 'a human';
  if (data.blocks_work.length + data.can_wait.length === 0) return `Nothing waits on ${who}.`;
  const line = (r: Row) => {
    const held = r.holds_back.length > 3 ? [...r.holds_back.slice(0, 3), `${r.holds_back.length - 3} more`] : r.holds_back;
    const tail = held.length ? ` · holds back ${held.join(', ')}` : '';
    const head = `${r.id}${r.kind === 'question' ? ` on ${r.task_id}` : ''} · ${r.age_days}d · `;
    const room = Math.max(20, lineLength - head.length - tail.length);
    const text = String(r.text).replace(/\s+/g, ' ').trim();
    return `${head}${text.length > room ? `${text.slice(0, room - 1)}…` : text}${tail}`;
  };
  return [
    `Blocks work (${data.blocks_work.length}), oldest first:`, ...data.blocks_work.map(line),
    `Can wait (${data.can_wait.length}), oldest first:`, ...data.can_wait.map(line),
  ].join('\n');
}

/** A take, note, done, ask-human or add that sassato refused writes nothing, so the refusal is kept apart for `stats` (T1387).
 * Only a refusal (code 3, not allowed, or 4, not in a state for it) by a known role is kept, not a usage error;
 * when even that write is refused, the original refusal still stands. A refused ask-human or add can quote a question, a
 * note or a title, so its reason is the one the guard gave for keeping, or none (T3068). Neither has a task when it would
 * have made one. */
export function recordRefusal(s: Store, verb: 'take' | 'note' | 'done' | 'ask-human' | 'add', task: string | null, error: unknown): void {
  if (!(error instanceof AppError) || (error.code !== 3 && error.code !== 4) || !s.actor) return;
  const reason = error.kept ?? (verb === 'ask-human' || verb === 'add' ? `another reason (exit ${error.code})` : error.message);
  try {
    s.role(s.actor);
    s.tx(() => s.run('INSERT INTO refusals(workspace_id,role,verb,task,reason,code,created_at) VALUES(?,?,?,?,?,?,?)', s.ws, s.actor, verb, task?.slice(0, 32) ?? null, reason.slice(0, 500), error.code, now()));
  } catch { /* the refusal itself is what the caller reports */ }
}
