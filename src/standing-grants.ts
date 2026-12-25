import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { check, id, integer, name, now } from './errors.js';
import { processIdentity } from './coordination.js';
import { permitsSaidLink } from './said.js';
import type { Row, Store } from './storage.js';
import { assistantWords, isAssistant, workspaceSettings } from './workspace-settings.js';
import { coordinationIdentity, installedSassato, SASSATO_INSTALL_REPOSITORY } from './standing-install-identity.js';

const GRANT = /^G[1-9][0-9]{0,11}$/;
const USE = /^GU[1-9][0-9]{0,11}$/;
const CHECKOUT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.-]*$/;
const COMMIT = /^[a-f0-9]{40}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

interface InstallAction { kind: 'reviewed-install'; repository: string; checkout: string }
/** An action or exclusion of an earlier version, which grants nothing any more. */
interface FormerAction { kind: 'former'; role?: string; task?: number }
type Action = InstallAction | FormerAction;
type Exclusion = { kind: 'reviewed-install'; repository: string; commit: string } | FormerAction;
interface Scope { database: string; expiresAt: string | null; actions: Action[]; exclusions: Exclusion[] }
export interface EffectiveAction { kind: 'reviewed-install'; repository: string; checkout: string; commit: string }
export type GrantRefusal = 'command' | 'admission';

export const isStandingGrant = (value: string): boolean => GRANT.test(value);
const grantKey = (value: string) => integer(match(value, GRANT, 'grant ID').slice(1), 'grant ID', 1);
const useKey = (value: string) => integer(match(value, USE, 'use ID').slice(2), 'use ID', 1);
const former = (each: Action | Exclusion): each is FormerAction => each.kind !== 'reviewed-install';
const actionTarget = (action: Action) => former(action) ? `${action.role} on T${action.task}` : action.repository;

function match(value: unknown, pattern: RegExp, label: string): string {
  check(typeof value === 'string' && pattern.test(value), `Invalid ${label}`, 2);
  return value;
}

function object(value: unknown): Row {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a standing grant object', 2);
  return value as Row;
}

function exact(value: Row, fields: string[]): void {
  check(Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)), 'Unexpected standing grant fields', 2);
}

function readScope(path: string, limit: number): string {
  check(isAbsolute(path), 'Give the whole path of the grant file', 4);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { size } = fstatSync(fd);
    check(fstatSync(fd).isFile() && size <= limit, 'The grant file is not a regular file of at most 64 KB', 4);
    const bytes = Buffer.alloc(size + 1);
    let read = 0;
    for (let count; read < bytes.length && (count = readSync(fd, bytes, read, bytes.length - read, null)); read += count);
    check(read === size, 'The grant file changed while reading', 4);
    return bytes.toString('utf8', 0, read);
  } finally { closeSync(fd); }
}

function readSpec(file: string): Row {
  const contents = readScope(file, 64 * 1024);
  let value: unknown;
  try { value = JSON.parse(contents); }
  catch { check(false, 'Invalid standing grant JSON', 2); }
  return object(value);
}

function expiry(value: unknown, at: string): string | null {
  if (value === null) return null;
  const raw = match(value, UTC, 'grant expiry in UTC');
  check(Date.parse(raw) > Date.parse(at), 'Grant expiry must be in the future', 2);
  return new Date(raw).toISOString();
}

function matchRelay(s: Store, human: string, relay: string): void {
  check(s.role(human).kind === 'human' && !s.role(human).viewer, 'Standing grants require a human approver', 3);
  const writer = s.role(relay);
  check(writer.kind === 'agent' && !writer.viewer && (workspaceSettings(s).human_relays[human] ?? []).includes(relay),
    'Standing grants require the human’s current named relay', 3);
}

function parseAction(s: Store, raw: unknown, relay: string): Action {
  const item = object(raw);
  check(item.kind === 'reviewed-install', 'Unknown standing grant action type', 2);
  exact(item, ['kind', 'repository', 'checkout']);
  check(isAssistant(s, relay), `Only ${assistantWords(s)} can use a reviewed installation grant`, 3);
  check(item.repository === SASSATO_INSTALL_REPOSITORY, 'This installer supports only the Sassato repository', 4);
  return { kind: 'reviewed-install', repository: item.repository, checkout: match(item.checkout, CHECKOUT, 'registered checkout ID') };
}

function parseExclusion(raw: unknown): Exclusion {
  const item = object(raw);
  check(item.kind === 'reviewed-install', 'Unknown standing grant exclusion type', 2);
  exact(item, ['kind', 'repository', 'commit']);
  return { kind: 'reviewed-install', repository: match(item.repository, REPOSITORY, 'excluded repository'),
    commit: match(item.commit, COMMIT, 'excluded installation commit') };
}

function audit(s: Store, grant: number, event: string, detail: Row = {}): void {
  s.event('standing-grant', `G${grant}`, event, { relay: s.relay, ...detail });
}

function grantRow(s: Store, value: string): Row {
  const row = s.get('SELECT * FROM standing_grants WHERE id=? AND workspace_id=?', grantKey(value), s.ws);
  check(row, 'Standing grant was not found in this workspace', 4);
  return row;
}

function betaEnded(s: Store): boolean {
  return !!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='standing-grant-policy' AND entity_id='beta' AND action='ended'`, s.ws);
}

export function endStandingGrantBeta(s: Store): Row {
  s.requireHuman();
  check(!s.relay, 'Only the human’s own terminal can end beta installation grants', 3);
  return s.tx(() => {
    check(!betaEnded(s), 'Beta installation grants already ended', 4);
    s.event('standing-grant-policy', 'beta', 'ended');
    return { betaEnded: true };
  });
}

export function previewStandingGrant(s: Store, file: string): Row {
  const createdBy = s.requireActor(), input = readSpec(file);
  exact(input, ['human', 'relay', 'expiresAt', 'actions', 'exclusions']);
  const human = name(input.human), relay = name(input.relay);
  matchRelay(s, human, relay);
  check(s.caller === relay || createdBy === human && !s.relay, 'Only this human or named relay can preview the grant', 3);
  check(Array.isArray(input.actions) && input.actions.length > 0 && input.actions.length <= 16
    && Array.isArray(input.exclusions) && input.exclusions.length <= 32, 'Provide one to sixteen actions and at most thirty-two exclusions', 2);
  const at = now(), scope: Scope = { database:coordinationIdentity(s.path), expiresAt: expiry(input.expiresAt, at),
    actions: input.actions.map((action: unknown) => parseAction(s, action, relay)), exclusions: input.exclusions.map(parseExclusion) };
  const targets = scope.actions.map(action => `${action.kind}:${actionTarget(action)}`);
  check(new Set(targets).size === targets.length, 'A grant must name each action target once', 2);
  return s.tx(() => {
    matchRelay(s, human, relay);
    check(!scope.actions.some(action => action.kind === 'reviewed-install') || !betaEnded(s), 'Beta installation grants already ended', 4);
    const key = s.run(`INSERT INTO standing_grants(workspace_id,human,relay,scope,previewed_by,previewed_at) VALUES(?,?,?,?,?,?)`,
      s.ws, human, relay, JSON.stringify(scope), s.caller, at).lastInsertRowid;
    audit(s, key, 'previewed');
    return grantView(s, grantRow(s, `G${key}`));
  });
}

function validSource(s: Store, row: Row): boolean {
  if (row.source_entry === null) return true;
  const source = s.get(`SELECT e.* FROM said e JOIN questions q ON q.workspace_id=e.workspace_id AND q.id=?
    JOIN said_links l ON l.workspace_id=e.workspace_id AND l.said_id=e.id AND l.kind='question' AND l.ref=('H' || q.id)
    WHERE e.id=? AND e.workspace_id=? AND e.human=? AND e.relayed_by=? AND e.from_hook=1 AND e.removed_at IS NULL
    AND q.status='answered' AND q.answered_by=e.human
    AND NOT EXISTS(SELECT 1 FROM removals r WHERE r.workspace_id=q.workspace_id AND r.ref=('H' || q.id))`,
    row.source_question, row.source_entry, s.ws, row.human, row.relay);
  return !!source && permitsSaidLink(source);
}

export function issueStandingGrant(s: Store, value: string): Row {
  const human = s.requireHuman(), approval = s.approvedRelay();
  return s.tx(() => {
    const row = grantRow(s, value), scope = JSON.parse(row.scope) as Scope, at = now();
    check(row.human === human && (!s.relay || row.relay === s.relay && approval?.question),
      'Issue requires this human or the exact issue command approved on a recorded answer', 3);
    matchRelay(s, row.human, row.relay);
    check(row.issued_at === null && row.revoked_at === null, 'Standing grant is already issued or revoked', 4);
    check(scope.database === coordinationIdentity(s.path), 'Standing grant preview belongs to a different coordination database', 4);
    check(!scope.expiresAt || scope.expiresAt > at, 'Standing grant expired before issuance', 4);
    check(!scope.actions.some(action => action.kind === 'reviewed-install') || !betaEnded(s), 'Beta installation grants already ended', 4);
    const source = approval?.entry ?? null, question = approval?.question ? id(approval.question, 'H') : null;
    check(validSource(s, { ...row, source_entry: source, source_question: question }), 'The human approval source was withdrawn', 4);
    check(question === null || s.get('SELECT 1 FROM questions WHERE workspace_id=? AND id=? AND created_at>=?', s.ws, question, row.previewed_at),
      'The approval question must follow the grant preview', 4);
    check(source === null || !s.get('SELECT 1 FROM standing_grants WHERE source_entry=?', source), 'This decision already issued a standing grant', 4);
    s.run('UPDATE standing_grants SET issued_at=?,source_entry=?,source_question=? WHERE id=?', at, source, question, row.id);
    audit(s, row.id, 'issued', { sourceEntry: source, sourceQuestion: question });
    return grantView(s, grantRow(s, value));
  });
}

export function revokeStandingGrant(s: Store, value: string): Row {
  const human = s.requireHuman();
  return s.tx(() => {
    const row = grantRow(s, value);
    check(row.human === human, 'Only the approving human can revoke this grant', 3);
    check(row.revoked_at === null, 'Standing grant is already revoked', 4);
    s.run('UPDATE standing_grants SET revoked_at=?,revoked_by=? WHERE id=?', now(), human, row.id);
    audit(s, row.id, 'revoked');
    return grantView(s, grantRow(s, value));
  });
}

function grantState(s: Store, row: Row, scope: Scope, at = now()): string {
  if (row.revoked_at) return 'revoked';
  if (scope.database !== coordinationIdentity(s.path)) return 'database-changed';
  if (!row.issued_at) return 'preview';
  if (!validSource(s, row)) return 'source-withdrawn';
  if (scope.expiresAt && scope.expiresAt <= at || s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='standing-grant'
    AND entity_id=? AND action='expired'`, s.ws, `G${row.id}`)) return 'expired';
  return 'issued';
}

function actionEnded(s: Store, action: Action): boolean {
  return former(action) || betaEnded(s);
}

function grantView(s: Store, row: Row): Row {
  const scope = JSON.parse(row.scope) as Scope, grant = `G${row.id}`;
  let state = grantState(s, row, scope);
  const actions = scope.actions.map((action, index) => ({ ...action, target: actionTarget(action),
    end: former(action) ? 'no longer supported' : 'authenticated beta end', ended: actionEnded(s, action) }));
  if (state === 'issued' && actions.every(action => action.ended)) state = 'ended';
  const uses = s.all(`SELECT id,action_index,request_digest,reserved_at,started_at,finished_at,outcome,pid,process_identity
    FROM standing_grant_uses WHERE grant_id=? ORDER BY id DESC`, row.id).map(use => ({
      id: `GU${use.id}`, target: actions[use.action_index].target, digest: use.request_digest, reservedAt: use.reserved_at,
      startedAt: use.started_at, finishedAt: use.finished_at,
      outcome: use.outcome ?? (processIdentity(use.pid) === use.process_identity ? 'in-flight' : 'unknown'),
    }));
  return { grant, state, human: row.human, relay: row.relay, expiresAt: scope.expiresAt, actions, exclusions: scope.exclusions,
    ...(state === 'preview' ? { issue: `sassato grant issue ${grant} --as ${row.human} --workspace ${s.workspace}` } : {}), uses };
}

export function listStandingGrants(s: Store): Row[] {
  const caller = s.requireActor();
  return s.all('SELECT * FROM standing_grants WHERE workspace_id=? AND (human=? OR relay=?) ORDER BY id DESC', s.ws, caller, s.caller)
    .map(row => grantView(s, row));
}

export function showStandingGrant(s: Store, value: string): Row {
  const caller = s.requireActor(), row = grantRow(s, value);
  check(caller === row.human || s.caller === row.relay, 'Only the human and named relay can view this grant', 3);
  const history = s.all(`SELECT action,created_at,detail FROM events_all WHERE workspace_id=? AND entity='standing-grant' AND entity_id=?
    ORDER BY id DESC LIMIT 100`, s.ws, value).map(event => ({ action: event.action, at: event.created_at, ...JSON.parse(event.detail) }));
  return { ...grantView(s, row), history };
}

export function renderStandingGrants(result: Row | Row[]): string {
  if (Array.isArray(result)) return result.length ? result.map(renderStandingGrants).join('\n\n') : 'No standing grants.';
  if (result.configurationFingerprint) return `F484 configuration ${result.configurationFingerprint}. Use --json to export the configuration.`;
  if (result.use && result.commit) return `${result.use} · ${result.switchAuthorized ? 'Switch authorized for' : 'Installed'} ${result.commit} (build ${result.build})`;
  if (!result.grant) return 'Beta installation grants ended.';
  const lines = [`${result.grant} · ${result.state} · ${result.human} via ${result.relay}`];
  if (result.expiresAt) lines.push(`Expires ${result.expiresAt}`);
  for (const action of result.actions as (Action & { end: string; ended: boolean })[]) {
    const operation = former(action) ? `Review by ${actionTarget(action)}`
      : `Reviewed Sassato installation for ${action.repository} from checkout ${action.checkout}`;
    lines.push(`${operation} · ${action.ended ? 'ended' : `until ${action.end}`}`);
  }
  for (const exclusion of result.exclusions as Exclusion[]) {
    lines.push(former(exclusion) ? `Excludes ${exclusion.role} on T${exclusion.task}` : `Excludes ${exclusion.repository} commit ${exclusion.commit}`);
  }
  if (result.issue) lines.push(`Approve this exact preview by issuing ${result.issue}`);
  for (const use of result.uses as Row[]) lines.push(`${use.id} · ${use.target} · ${use.outcome}`);
  for (const event of result.history ?? []) if (event.action === 'refused') lines.push(`Refused ${event.at} · ${event.reason}`);
  return lines.join('\n');
}

function covered(scope: Scope, requested: EffectiveAction): number {
  check(!scope.exclusions.some(exclusion => exclusion.kind === 'reviewed-install' && exclusion.repository === requested.repository && exclusion.commit === requested.commit),
    'Installation commit is explicitly excluded by the standing grant', 4);
  return scope.actions.findIndex(action => action.kind === 'reviewed-install' && action.repository === requested.repository && action.checkout === requested.checkout);
}

function admit(s: Store, value: string, requested: EffectiveAction): { row: Row; index: number } {
  const human = s.requireHuman(true), row = grantRow(s, value), scope = JSON.parse(row.scope) as Scope, at = now();
  check(row.human === human && s.relay && row.relay === s.relay && s.relay === process.env.SASSATO_ROLE,
    'Only the named relay in its own session can use this standing grant', 3);
  matchRelay(s, human, s.relay);
  check(grantState(s, row, scope, at) === 'issued', 'Standing grant is not active', 4);
  const index = covered(scope, requested);
  check(index >= 0, 'Effective action is outside the standing grant', 4);
  check(!actionEnded(s, scope.actions[index]), 'Standing grant action has reached its terminal condition', 4);
  return { row, index };
}

export function checkStandingGrant(s: Store, value: string, requested: EffectiveAction): void {
  const { row } = admit(s, value, requested);
  check(!s.get('SELECT 1 FROM standing_grant_uses WHERE grant_id=? AND finished_at IS NULL', row.id),
    'Standing grant already has an in-flight or unreconciled use', 4);
}

export function reserveStandingUse(s: Store, value: string, requested: EffectiveAction, digest: string): number {
  return s.tx(() => {
    const { row, index } = admit(s, value, requested);
    check(!s.get('SELECT 1 FROM standing_grant_uses WHERE grant_id=? AND finished_at IS NULL', row.id),
      'Standing grant already has an in-flight or unreconciled use', 4);
    const identity = processIdentity(process.pid);
    check(identity, 'Cannot verify the launcher process identity', 4);
    const use = s.run(`INSERT INTO standing_grant_uses(grant_id,action_index,request_digest,pid,process_identity,reserved_at) VALUES(?,?,?,?,?,?)`,
      row.id, index, digest, process.pid, identity, now()).lastInsertRowid;
    audit(s, row.id, 'reserved', { use: `GU${use}`, index, digest });
    return use;
  });
}

export function startStandingUse(s: Store, value: string, use: number, requested: EffectiveAction, launcherPid = process.pid): void {
  s.tx(() => {
    const { row, index } = admit(s, value, requested);
    check(s.run(`UPDATE standing_grant_uses SET started_at=? WHERE id=? AND grant_id=? AND action_index=? AND pid=? AND process_identity=?
      AND started_at IS NULL AND finished_at IS NULL`, now(), use, row.id, index, launcherPid, processIdentity(launcherPid)).changes === 1,
      'Standing grant use is no longer reserved by this process', 4);
    audit(s, row.id, 'started', { use: `GU${use}` });
  });
}

function finish(s: Store, row: Row, use: number, outcome: 'succeeded' | 'failed', reconciled = false): void {
  check(s.run('UPDATE standing_grant_uses SET outcome=?,finished_at=? WHERE id=? AND grant_id=? AND finished_at IS NULL', outcome, now(), use, row.id).changes === 1,
    'Standing grant use already has an outcome', 4);
  audit(s, row.id, reconciled ? 'reconciled' : outcome, { use: `GU${use}`, outcome });
}

export function finishStandingUse(s: Store, value: string, use: number, outcome: 'succeeded' | 'failed'): void {
  s.tx(() => {
    const row = grantRow(s, value);
    const attempt = s.get(`SELECT started_at FROM standing_grant_uses WHERE id=? AND grant_id=? AND pid=? AND process_identity=?`,
      use, row.id, process.pid, processIdentity(process.pid));
    check(attempt && (outcome === 'failed' || attempt.started_at), 'Standing grant outcome has no matching process use', 4);
    // A verified result still ends the action if the grant was revoked, expired or withdrawn during execution.
    finish(s, row, use, outcome);
  });
}

export function reconcileStandingUse(s: Store, value: string, useRef: string, outcome: string, installed = installedSassato): Row {
  const human = s.requireHuman(), use = useKey(useRef);
  check(!s.relay, 'An unknown effect requires reconciliation from the human’s own terminal', 3);
  check(outcome === 'failed' || outcome === 'succeeded', 'Reconcile with failed or succeeded', 2);
  return s.tx(() => {
    const row = grantRow(s, value);
    check(row.human === human, 'Only the approving human can reconcile this grant', 3);
    const attempt = s.get('SELECT * FROM standing_grant_uses WHERE id=? AND grant_id=? AND finished_at IS NULL', use, row.id);
    check(attempt && processIdentity(attempt.pid) !== attempt.process_identity, 'Standing grant use is missing, finished or still running', 4);
    const action = (JSON.parse(row.scope) as Scope).actions[attempt.action_index];
    check(action, 'Standing grant use target is missing', 4);
    check(outcome !== 'succeeded' || attempt.started_at, 'An action that never started cannot be reconciled as successful', 4);
    if (action.kind === 'reviewed-install') {
      const evidence = s.get(`SELECT u.*,r.baseline_commit,r.baseline_build,r.replay_build FROM standing_install_uses u
        JOIN standing_install_reviews r ON r.id=u.receipt WHERE u.use_id=?`, use);
      check(evidence && (!evidence.child_pid || processIdentity(evidence.child_pid) !== evidence.child_identity),
        'Installation evidence is missing or its installer is still running', 4);
      const build = installed();
      check(build.coordination === coordinationIdentity(s.path),'This is not the installed Sassato coordination database',4);
      check(outcome === 'failed' ? build.commit === evidence.baseline_commit && build.build === evidence.baseline_build
        : !!evidence.switching_at && build.commit === evidence.merge_commit && build.build === evidence.replay_build,
      'Installed revision and build do not match the reconciled outcome', 4);
    }
    finish(s, row, use, outcome, true);
    return grantView(s, row);
  });
}

export function recordStandingRefusal(s: Store, value: string, reason: GrantRefusal, code: number): void {
  try {
    const key = grantKey(value);
    s.tx(() => {
      const row = s.get('SELECT * FROM standing_grants WHERE id=? AND workspace_id=?', key, s.ws);
      if (row?.human === s.actor) {
        const scope = JSON.parse(row.scope) as Scope;
        if (scope.expiresAt && scope.expiresAt <= now() && !s.get(`SELECT 1 FROM events_all WHERE workspace_id=?
          AND entity='standing-grant' AND entity_id=? AND action='expired'`, s.ws, value)) audit(s, key, 'expired');
        audit(s, key, 'refused', { reason, code });
      }
    });
  } catch { /* Preserve the original refusal if the store cannot audit it. */ }
}
