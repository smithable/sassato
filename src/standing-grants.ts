import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { AppError, check, id, integer, name, now, safe } from './errors.js';
import { activeStop } from './control.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { currentBinding, releaseCheckout } from './checkouts.js';
import { sessionsGone } from './supervisor-sessions.js';
import { releaseInterruptedClaim } from './tasks.js';
import { geminiChildGone } from './gemini-spawn.js';
import { bootOf, endSession, processIdentity } from './coordination.js';
import { positivelyGone } from './supervisor-monitor.js';
import { launchLockPath } from './launch-admission.js';
import { permitsSaidLink } from './said.js';
import { RELAY_FLAGS, type Command } from './relay-approval.js';
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';
import { parseReviewProfile, profileScopeDigest, type ReviewProfile } from './gemini-review-profile.js';
import { readGeminiFile } from './gemini-review-runtime.js';
import { buildOrigin, checkOrdinaryBuild, coversBuild, parseBuildAction, type BuildAction } from './gemini-build-grant.js';
import type { WorkerProfile } from './gemini-worker-profile.js';
import { coordinationIdentity, installedPackage, readInstalled, SASSATO_INSTALL_REPOSITORY } from './standing-install-identity.js';

const GRANT = /^G[1-9][0-9]{0,11}$/;
const USE = /^GU[1-9][0-9]{0,11}$/;
const CHECKOUT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.-]*$/;
const COMMIT = /^[a-f0-9]{40}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

interface GeminiAction {
  kind: 'gemini-review'; role: string; task: number; checkout: string; model: string;
  mode: 'plain' | 'namespace'; inputDigest: string; bundleDigest: string; profileScope: string; maxProfileMinutes: number;
}
interface InstallAction { kind: 'reviewed-install'; repository: string; checkout: string }
interface UpkeepAction { kind: 'upkeep'; step: string }
type Action = GeminiAction | BuildAction | InstallAction | UpkeepAction;
type Exclusion = { kind: 'gemini-review'; role: string; task: number }
  | { kind: 'reviewed-install'; repository: string; commit: string };
interface Scope { database: string; expiresAt: string | null; actions: Action[]; exclusions: Exclusion[] }
export type EffectiveAction = { kind: 'gemini-review'; profile: ReviewProfile }
  | { kind: 'gemini-build'; profile: Readonly<WorkerProfile> }
  | { kind: 'reviewed-install'; repository: string; checkout: string; commit: string } | UpkeepAction;

/** T6979: every step an upkeep action can name, with the options it takes. A step that is not here is in no grant. */
const UPKEEP: Record<string, string[]> = {
  'supervise start': ['task', 'checkout'],
  'supervise retire': ['reason', 'task'],
  'supervise unblock': ['reason', 'task'],
  'supervise rebind-checkout': ['checkout', 'retirement', 'fingerprint', 'reason', 'task'],
  'brief cancel-handoff': ['reason'],
};
export const isUpkeep = (command: string): boolean => Object.hasOwn(UPKEEP, command);
/** The one step this process was let in for, kept on the store until the step is done. */
export interface UpkeepUse { grant: string; step: string; task: string; argv: string[] }
export type GrantRefusal = 'command' | 'profile' | 'admission' | 'scope' | 'state';

export const isStandingGrant = (value: string): boolean => GRANT.test(value);
const grantKey = (value: string) => integer(match(value, GRANT, 'grant ID').slice(1), 'grant ID', 1);
const useKey = (value: string) => integer(match(value, USE, 'use ID').slice(2), 'use ID', 1);
const actionTarget = (action: Action) => action.kind === 'gemini-review' ? `${action.role} on T${action.task}`
  : action.kind === 'gemini-build' ? action.role : action.kind === 'upkeep' ? action.step : action.repository;
const actionEnd = { 'gemini-review': 'first verified advisory', 'gemini-build': 'expired or revoked', 'reviewed-install': 'authenticated beta end', upkeep: 'revoked' };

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

function readSpec(file: string): Row {
  const contents = readGeminiFile(file, 64 * 1024);
  let value: unknown;
  try { value = JSON.parse(contents.toString('utf8')); }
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
  if (item.kind === 'reviewed-install') {
    exact(item, ['kind', 'repository', 'checkout']);
    check(relay === 'hassist', 'Only hassist can use a reviewed installation grant', 3);
    check(item.repository === SASSATO_INSTALL_REPOSITORY, 'This installer supports only the Sassato repository', 4);
    return { kind: 'reviewed-install', repository: item.repository, checkout: match(item.checkout, CHECKOUT, 'registered checkout ID') };
  }
  if (item.kind === 'upkeep') {
    exact(item, ['kind', 'step']);
    check(typeof item.step === 'string' && isUpkeep(item.step), `An upkeep action names one of these steps: ${Object.keys(UPKEEP).join(', ')}`, 4);
    return { kind: 'upkeep', step: item.step };
  }
  if (item.kind === 'gemini-build') {
    exact(item, ['kind', 'profile', 'models', 'maxProfileMinutes']);
    check(relay === 'hassist', 'Only hassist can use a Gemini build grant', 3);
    check(typeof item.profile === 'string', 'Gemini build grant needs a worker profile', 2);
    return parseBuildAction(s, readGeminiFile(item.profile, 16 * 1024), item.models, item.maxProfileMinutes);
  }
  check(item.kind === 'gemini-review', 'Unknown standing grant action type', 2);
  exact(item, ['kind', 'profile', 'maxProfileMinutes']);
  check(typeof item.profile === 'string', 'Gemini grant needs a live review profile', 2);
  const p = parseReviewProfile(readGeminiFile(item.profile, 16 * 1024), true);
  check(p.workspace === s.workspace && p.claimOpen, 'Gemini grant needs a named open claim in this workspace', 4);
  const current = s.task(p.task);
  check(current.work_type === 'review' && current.for_role === p.role && s.role(p.role).provider === 'gemini',
    'Gemini grant needs a named Gemini review target', 4);
  return { kind: 'gemini-review', role: p.role, task: id(p.task, 'T'), checkout: p.checkout, model: p.model,
    mode: p.runtimeMode ?? 'namespace', inputDigest: p.inputDigest, bundleDigest: p.bundleDigest,
    profileScope: profileScopeDigest(p), maxProfileMinutes: integer(item.maxProfileMinutes, 'profile lifetime in minutes', 1, 1440) };
}

function parseExclusion(raw: unknown): Exclusion {
  const item = object(raw);
  if (item.kind === 'gemini-review') {
    exact(item, ['kind', 'role', 'task']);
    return { kind: 'gemini-review', role: name(item.role), task: id(match(item.task, /^T[1-9]\d*$/, 'excluded task'), 'T') };
  }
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
  check(scope.expiresAt || !scope.actions.some(action => action.kind === 'gemini-build'), 'A Gemini build grant needs an end date in expiresAt', 2);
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

function actionEnded(s: Store, row: Row, action: Action, index: number): boolean {
  if (action.kind === 'reviewed-install') return betaEnded(s);
  if (action.kind === 'upkeep' || action.kind === 'gemini-build') return false;
  return !!s.get(`SELECT 1 FROM standing_grant_uses WHERE grant_id=? AND action_index=? AND outcome='succeeded'`, row.id, index)
    || !!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='gemini-review' AND action='advisory-verified'
      AND json_extract(detail,'$.task')=? AND json_extract(detail,'$.role')=?`,s.ws,`T${action.task}`,action.role);
}

function grantView(s: Store, row: Row): Row {
  const scope = JSON.parse(row.scope) as Scope, grant = `G${row.id}`;
  let state = grantState(s, row, scope);
  const actions = scope.actions.map((action, index) => ({ ...action, target: actionTarget(action),
    end: actionEnd[action.kind], ended: actionEnded(s, row, action, index) }));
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
    const operation = action.kind === 'gemini-review'
      ? `Gemini ${action.mode} review by ${actionTarget(action)} on checkout ${action.checkout}, pinned ${action.model} packet ${action.inputDigest}, profile lifetime up to ${action.maxProfileMinutes} minutes`
      : action.kind === 'gemini-build' ? `Gemini building jobs by ${action.role} in ${action.origin} (${action.repository}), folder ${action.worktree} (checkout ${action.checkout}), on ordinary tasks, models ${action.models.join(', ')}, with exactly ${action.guards.length} guard(s) ${action.guards.map(digest => digest.slice(0, 12)).join(', ')}, setup ${action.setup.slice(0, 12)}, each up to ${action.maxProfileMinutes} minutes`
      : action.kind === 'upkeep' ? `Upkeep step ${action.step}`
      : `Reviewed Sassato installation for ${action.repository} from checkout ${action.checkout}`;
    lines.push(`${operation} · ${action.ended ? 'ended' : `until ${action.end}`}`);
  }
  for (const exclusion of result.exclusions as Exclusion[]) {
    lines.push(exclusion.kind === 'gemini-review' ? `Excludes ${exclusion.role} on T${exclusion.task}` : `Excludes ${exclusion.repository} commit ${exclusion.commit}`);
  }
  if (result.issue) lines.push(`Approve this exact preview by issuing ${result.issue}`);
  for (const use of result.uses as Row[]) lines.push(`${use.id} · ${use.target} · ${use.outcome}`);
  for (const event of result.history ?? []) if (event.action === 'refused') lines.push(`Refused ${event.at} · ${event.reason}`);
  return lines.join('\n');
}

function covered(s: Store, scope: Scope, requested: EffectiveAction, profileAdmissionTime?: number): number {
  if (requested.kind === 'gemini-build') return scope.actions.findIndex(action => action.kind === 'gemini-build' &&
    coversBuild(s, action, requested.profile, scope.expiresAt, profileAdmissionTime));
  if (requested.kind === 'gemini-review') {
    const p = requested.profile, task = id(p.task, 'T'), profileScope = profileScopeDigest(p);
    check(!scope.exclusions.some(exclusion => exclusion.kind === 'gemini-review' && exclusion.role === p.role && exclusion.task === task),
      'Gemini review is explicitly excluded by the standing grant', 4);
    return scope.actions.findIndex(action => action.kind === 'gemini-review' && action.role === p.role && action.task === task
      && action.profileScope === profileScope && (profileAdmissionTime === undefined ||
        p.expiresAt > profileAdmissionTime && p.expiresAt <= profileAdmissionTime + action.maxProfileMinutes * 60_000)
      && (!scope.expiresAt || p.expiresAt <= Date.parse(scope.expiresAt)));
  }
  if (requested.kind === 'upkeep') return scope.actions.findIndex(action => action.kind === 'upkeep' && action.step === requested.step);
  check(!scope.exclusions.some(exclusion => exclusion.kind === 'reviewed-install' && exclusion.repository === requested.repository && exclusion.commit === requested.commit),
    'Installation commit is explicitly excluded by the standing grant', 4);
  return scope.actions.findIndex(action => action.kind === 'reviewed-install' && action.repository === requested.repository && action.checkout === requested.checkout);
}

function admit(s: Store, value: string, requested: EffectiveAction, phase: 'launch' | 'running' = 'launch'): { row: Row; index: number } {
  const human = s.requireHuman(true), row = grantRow(s, value), scope = JSON.parse(row.scope) as Scope, at = now();
  check(row.human === human && s.relay && row.relay === s.relay && s.relay === process.env.SASSATO_ROLE,
    'Only the named relay in its own session can use this standing grant', 3);
  matchRelay(s, human, s.relay);
  check(grantState(s, row, scope, at) === 'issued', 'Standing grant is not active', 4);
  const index = covered(s, scope, requested, phase === 'launch' ? Date.parse(at) : undefined);
  check(index >= 0, 'Effective action is outside the standing grant', 4);
  check(!actionEnded(s, row, scope.actions[index], index), 'Standing grant action has reached its terminal condition', 4);
  if (requested.kind === 'gemini-build') {
    // The worker's own STOP is asked with its other authority; these two started it.
    check(!activeStop(s, [row.human, row.relay]), 'A STOP is active; a standing grant starts and keeps no building job until a human resumes the work', 4);
    checkOrdinaryBuild(s, s.task(requested.profile.task));
  }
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

export function checkRunningStandingUse(s: Store, value: string, use: number, requested: EffectiveAction): void {
  const { row, index } = admit(s, value, requested, 'running');
  check(s.get(`SELECT 1 FROM standing_grant_uses WHERE id=? AND grant_id=? AND action_index=? AND pid=? AND process_identity=?
    AND started_at IS NOT NULL AND finished_at IS NULL`,use,row.id,index,process.pid,processIdentity(process.pid)),
  'Standing grant use is no longer active',4);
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

export function reconcileStandingUse(s: Store, value: string, useRef: string, outcome: string, locate = installedPackage): Row {
  const human = s.requireHuman(), use = useKey(useRef);
  check(!s.relay, 'An unknown effect requires reconciliation from the human’s own terminal', 3);
  check(outcome === 'failed' || outcome === 'succeeded', 'Reconcile with failed or succeeded', 2);
  const admitted = () => {
    const row = grantRow(s, value);
    check(row.human === human, 'Only the approving human can reconcile this grant', 3);
    const attempt = s.get('SELECT * FROM standing_grant_uses WHERE id=? AND grant_id=? AND finished_at IS NULL', use, row.id);
    check(attempt && positivelyGone(attempt.pid, attempt.process_identity),
      'Standing grant use is missing, finished, still running or its exit is uncertain', 4);
    const action = (JSON.parse(row.scope) as Scope).actions[attempt.action_index];
    check(action, 'Standing grant use target is missing', 4);
    check(outcome !== 'succeeded' || attempt.started_at, 'An action that never started cannot be reconciled as successful', 4);
    if (outcome === 'failed' && action.kind === 'gemini-review') {
      const task = s.task(`T${action.task}`);
      check(task.status === 'open' && task.for_role === action.role && !task.lease_until
        && !existsSync(launchLockPath(s,action.role)),
        'Reconcile the role lock and task claim before allowing another review attempt', 4);
    }
    let evidence: Row | undefined;
    if (action.kind === 'reviewed-install') {
      evidence = s.get(`SELECT u.*,r.baseline_commit,r.baseline_build,r.replay_build FROM standing_install_uses u
        JOIN standing_install_reviews r ON r.id=u.receipt WHERE u.use_id=?`, use);
      check(evidence && (evidence.child_pid === null || positivelyGone(evidence.child_pid, evidence.child_identity)),
        'Installation evidence is missing, the installer is still running or its exit is uncertain', 4);
    }
    return { row, evidence };
  };
  // npm is asked before the writer lock, once all else allows the outcome; under the lock all of it is checked again,
  // and the installed build is read from its files as it stands then (T6683).
  const path = s.snapshot(admitted).evidence && locate();
  return s.tx(() => {
    const { row, evidence } = admitted();
    if (evidence) {
      check(path, 'The installed Sassato package was not located', 4);
      const build = readInstalled(path);
      check(build.coordination === coordinationIdentity(s.path),'This is not the installed Sassato coordination database',4);
      check(outcome === 'failed' ? build.commit === evidence.baseline_commit && build.build === evidence.baseline_build
        : !!evidence.switching_at && build.commit === evidence.merge_commit && build.build === evidence.replay_build,
      'Installed revision and build do not match the reconciled outcome', 4);
    }
    finish(s, row, use, outcome, true);
    return grantView(s, row);
  });
}

// A digest is consumed once. The binding and session are recorded together by that launch.
// A later job may already own the same folder and task, even under the same role.
function releaseInterruptedBinding(s: Store, role: string, task: string, binding: string, session: string): void {
  if (!s.get('SELECT 1 FROM checkout_bindings WHERE workspace_id=? AND id=? AND released_at IS NULL', s.ws, binding)) return;
  const actor = s.actor;
  s.actor = role;
  try {
    const current = currentBinding(s, task);
    check(current.id === binding && current.provider_session_id === session, 'Interrupted Gemini binding changed', 4);
    if (!s.get('SELECT ended_at FROM sessions WHERE id=?', current.session_row_id)?.ended_at) endSession(s, session);
    releaseCheckout(s);
  } finally { s.actor = actor; }
}

// The next authorized build for this role can settle even an expired or revoked grant.
// Older launchers without the start barrier still need manual reconciliation.
function settleInterruptedBuilds(s: Store, role: string): void {
  for (const use of s.all(`SELECT u.*,g.scope FROM standing_grant_uses u JOIN standing_grants g ON g.id=u.grant_id
    WHERE g.workspace_id=? AND u.finished_at IS NULL ORDER BY u.id`, s.ws)) {
    const action = (JSON.parse(use.scope) as Scope).actions[use.action_index];
    if (action?.kind !== 'gemini-build' || action.role !== role) continue;
    const written = (what: string) => {
      const row = s.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='gemini-worker' AND entity_id=? AND action=?`,
        s.ws, use.request_digest, what);
      return row && JSON.parse(row.detail);
    };
    const launch = written('consumed');
    check(launch?.gated === true && launch.role === role && bootOf(use.process_identity) && positivelyGone(use.pid, use.process_identity)
      && geminiChildGone(s, role, use.pid, use.process_identity, use.request_digest) && sessionsGone(s, role),
      'Gemini role has an in-flight or unreconciled use', 4);
    const bound = written('bound');
    if (bound) releaseInterruptedBinding(s, role, launch.task, bound.binding, bound.session);
    releaseInterruptedClaim(s, launch.task, role, launch.claim_version);
    const grant = `G${use.grant_id}`;
    finish(s, grantRow(s, grant), use.id, 'failed', true);
    s.event('task', launch.task, 'gemini-build', { grant, use: `GU${use.id}`, profile_digest: use.request_digest,
      model: launch.model, outcome: 'failed', interrupted: true });
  }
}

export interface BuildUse { begin(): void; check(): void; end(outcome: 'succeeded' | 'failed'): void; begun(): boolean }
/**
 * Lets one building job in on a standing grant (T7055). The launch then runs on the human's word, as one approved by its exact
 * command does. Each use is on the grant and on the task, from its start.
 */
export function admitBuild(s: Store, grant: string, profile: Readonly<WorkerProfile>, digest: string): BuildUse {
  const action = { kind: 'gemini-build', profile } as const;
  let use: number | undefined;
  // The record decides: a start or an end whose transaction was taken back did not happen.
  const open = () => use !== undefined && !!s.get('SELECT 1 FROM standing_grant_uses WHERE id=? AND request_digest=? AND finished_at IS NULL', use, digest);
  const { row, index } = s.snapshot(() => admit(s, grant, action)), approved = (JSON.parse(row.scope) as Scope).actions[index] as BuildAction;
  check(buildOrigin(s, profile) === approved.origin, `The repository's origin is no longer ${approved.origin}, which the grant names`, 4);
  s.relayApproval = { workspace: s.ws, human: row.human, relay: row.relay, entry: row.source_entry, words: '' };
  // Commit recovery separately: giving a claim back invalidates a profile for that same task.
  s.tx(() => { admit(s, grant, action); settleInterruptedBuilds(s, profile.role); });
  s.snapshot(() => checkStandingGrant(s, grant, action));
  const onTask = (outcome: string) => s.event('task', profile.task, 'gemini-build', { grant, use: `GU${use}`, profile_digest: digest, model: profile.model, outcome });
  return {
    begin: () => s.tx(() => {
      // Another launch could have run between admission and acquiring the role lock.
      admit(s, grant, action);
      settleInterruptedBuilds(s, profile.role);
      const n = reserveStandingUse(s, grant, action, digest);
      startStandingUse(s, grant, n, action);
      use = n;
      onTask('started');
    }),
    check: () => { if (use !== undefined) checkRunningStandingUse(s, grant, use, action); },
    end: outcome => s.tx(() => { finishStandingUse(s, grant, use!, outcome); onTask(outcome); }),
    begun: open,
  };
}

function admitUpkeep(s: Store, { grant, step }: UpkeepUse, workers: string[]): { row: Row; index: number } {
  const admitted = admit(s, grant, { kind: 'upkeep', step }), controller = getSupervisorPolicy(s)?.controller_role;
  check(!activeStop(s, [...new Set([admitted.row.human, admitted.row.relay, ...(controller ? [controller] : []), ...workers])]),
    'A STOP is active; a standing grant does no upkeep until a human resumes the work', 4);
  return admitted;
}

/** A finished use, on the grant and on the task. No use is ever left open: a step does all it does in one transaction. */
function recordUpkeep(s: Store, { grant, step, task, argv }: UpkeepUse, row: Row, index: number, outcome: 'succeeded' | 'failed'): void {
  const at = now(), digest = createHash('sha256').update(JSON.stringify(argv)).digest('hex');
  const use = `GU${s.run(`INSERT INTO standing_grant_uses(grant_id,action_index,request_digest,pid,process_identity,reserved_at,started_at,finished_at,outcome)
    VALUES(?,?,?,?,?,?,?,?,?)`, row.id, index, digest, process.pid, processIdentity(process.pid) ?? 'unknown', at, at, at, outcome).lastInsertRowid}`;
  audit(s, row.id, outcome, { use, step, task });
  s.event('task', task, 'upkeep', { grant, use, step, outcome, command: ['sassato', ...argv] });
}

/** Lets one upkeep step in on a standing grant (T6979). The parsed command must have the step's own shape. */
export function beginUpkeep(s: Store, grant: string, { name: step, args, options, argv }: Command): void {
  const given = Object.keys(options).filter(key => !RELAY_FLAGS.has(key));
  const outside = given.find(key => !UPKEEP[step].includes(key));
  check(!outside, `--${outside} is not part of what a standing grant allows for ${step}`, 4);
  const task = step === 'brief cancel-handoff' ? args[0] : options.task;
  check(typeof task === 'string', step === 'brief cancel-handoff' ? 'Missing task' : 'Name the task this upkeep belongs to with --task T1: the use is written there');
  safe(argv);
  const upkeep: UpkeepUse = { grant, step, task: `T${s.task(task).id}`, argv };
  const { row } = s.snapshot(() => admitUpkeep(s, upkeep, step === 'brief cancel-handoff' ? [] : args.slice(0, 1)));
  s.relayApproval = { workspace: s.ws, human: row.human, relay: row.relay, entry: row.source_entry, words: '', upkeep };
}

/**
 * The last statement of the transaction in which a step makes its change; nothing without a standing grant. The grant and
 * STOP are asked again, since a step may have waited for a lock, and a refusal here takes the change back. So a use is on
 * record when, and only when, its change is.
 */
export function upkeepDone(s: Store, step: string, workers: string[]): void {
  const upkeep = s.approvedRelay()?.upkeep;
  if (!upkeep) return;
  check(upkeep.step === step, 'This is not the step the standing grant let in', 4);
  const { row, index } = admitUpkeep(s, upkeep, workers);
  recordUpkeep(s, upkeep, row, index, 'succeeded');
}

/** The step was let in and refused or cut off afterwards: a failed use, unless its change is on record after all. */
export function upkeepFailed(s: Store): void {
  const upkeep = s.relayApproval?.upkeep;
  if (!upkeep) return;
  s.tx(() => {
    const row = grantRow(s, upkeep.grant), index = covered(s, JSON.parse(row.scope) as Scope, { kind: 'upkeep', step: upkeep.step });
    if (!s.get('SELECT 1 FROM standing_grant_uses WHERE grant_id=? AND pid=? AND process_identity=?', row.id, process.pid, processIdentity(process.pid) ?? 'unknown'))
      recordUpkeep(s, upkeep, row, index, 'failed');
  });
}

/** Runs what asks for an approval of an upkeep step; a refusal then names the standing grant that covers it, or how to get one. */
export function withUpkeepHint<T>(s: Store, step: string, ask: () => T): T {
  try { return ask(); }
  catch (error) {
    if (!(error instanceof AppError) || !isUpkeep(step) || ![3, 4].includes(error.code)) throw error;
    const active = s.all('SELECT * FROM standing_grants WHERE workspace_id=? AND human=? AND relay=? AND issued_at IS NOT NULL AND revoked_at IS NULL ORDER BY id DESC', s.ws, s.actor, s.relay)
      .find(row => { const scope = JSON.parse(row.scope) as Scope; return grantState(s, row, scope) === 'issued' && covered(s, scope, { kind: 'upkeep', step }) >= 0; });
    const task = step === 'supervise start' || step === 'brief cancel-handoff' ? '' : ' --task T1';
    throw new AppError(`${error.message}. ${active ? `Standing grant G${active.id} covers this step: use --approved-by-human G${active.id}${task}`
      : `A standing grant with {"kind":"upkeep","step":"${step}"} would cover it: see sassato grant preview`}`, error.code);
  }
}

/** A relay records words that sound like a standing approval: they are spent like any others, and it says so (T6979). A hint, no authority. */
export function standingWords(s: Store, entries: number[]): string[] {
  return entries.filter(entry => /\b(?:standing|stående)\b/iu.test(String(s.get('SELECT text FROM said WHERE workspace_id=? AND id=?', s.ws, entry)?.text ?? '')))
    .map(entry => `Message #${entry} speaks of something standing. It approves one action, once, or the commands named on its question. A standing approval is a grant the human issues: sassato grant preview`);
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
