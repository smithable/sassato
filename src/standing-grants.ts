import { assertPhysicalIdentity } from './repository-identity.js';
import { registeredCheckout } from './checkouts.js';
import { activeStop } from './control.js';
import { existsSync } from 'node:fs';
import { check, id, integer, name, now } from './errors.js';
import { processIdentity } from './coordination.js';
import { launchLockPath } from './launch-admission.js';
import { permitsSaidLink } from './said.js';
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';
import { parseReviewProfile, profileScopeDigest, type ReviewProfile } from './gemini-review-profile.js';
import { readGeminiFile } from './gemini-review-runtime.js';
import { coordinationIdentity, installedSassato, SASSATO_INSTALL_REPOSITORY } from './standing-install-identity.js';

const GRANT = /^G[1-9][0-9]{0,11}$/;
const USE = /^GU[1-9][0-9]{0,11}$/;
const CHECKOUT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.-]*$/;
const COMMIT = /^[a-f0-9]{40}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

interface GeminiAction {
  kind: 'gemini-review'; role: string; task: number; checkout: string; model: string;
  directory?: string;
  mode: 'plain' | 'namespace'; inputDigest: string; bundleDigest: string; profileScope: string; maxProfileMinutes: number;
}
interface InstallAction { kind: 'reviewed-install'; repository: string; checkout: string }
type Action = GeminiAction | InstallAction;
type Exclusion = { kind: 'gemini-review'; role: string; task: number }
  | { kind: 'reviewed-install'; repository: string; commit: string };
interface Scope { database: string; expiresAt: string | null; actions: Action[]; exclusions: Exclusion[] }
export type EffectiveAction = { kind: 'gemini-review'; profile: ReviewProfile }
  | { kind: 'reviewed-install'; repository: string; checkout: string; commit: string };
export type GrantRefusal = 'command' | 'profile' | 'admission' | 'scope' | 'state';

export const isStandingGrant = (value: string): boolean => GRANT.test(value);
const grantKey = (value: string) => integer(match(value, GRANT, 'grant ID').slice(1), 'grant ID', 1);
const useKey = (value: string) => integer(match(value, USE, 'use ID').slice(2), 'use ID', 1);
const actionTarget = (action: Action) => action.kind === 'gemini-review'
  ? `${action.role} on T${action.task}` : action.repository;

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
  check(item.kind === 'gemini-review', 'Unknown standing grant action type', 2);
  exact(item, ['kind', 'profile', 'maxProfileMinutes']);
  check(typeof item.profile === 'string', 'Gemini grant needs a live review profile', 2);
  const p = parseReviewProfile(readGeminiFile(item.profile, 16 * 1024), true);
  check(p.workspace === s.workspace && p.claimOpen, 'Gemini grant needs a named open claim in this workspace', 4);
  const current = s.task(p.task);
  check(current.work_type === 'review' && current.for_role === p.role && s.role(p.role).provider === 'gemini',
    'Gemini grant needs a named Gemini review target', 4);
  const directory = s.role(p.role).working_dir === p.worktree ? undefined : p.worktree;
  if (directory) check(!/[\p{Cc}\p{Cf}]/u.test(directory) && registeredCheckout(s, p.checkout).root === directory,
    'The preview directory must match the registered checkout', 4);
  return { kind: 'gemini-review', directory, role: p.role, task: id(p.task, 'T'), checkout: p.checkout, model: p.model,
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
    if (approval) previewSteps(s, value, human, approval.relay, approval.entry);
    const source = approval?.entry ?? null, question = approval?.question ? id(approval.question, 'H') : null;
    check(validSource(s, { ...row, source_entry: source, source_question: question }), 'The human approval source was withdrawn', 4);
    check(question === null || s.get(`SELECT 1 FROM questions q WHERE workspace_id=? AND id=?
      AND (created_at>=? OR EXISTS(SELECT 1 FROM events_all WHERE workspace_id=q.workspace_id AND entity='question'
        AND entity_id='H'||q.id AND action='command-added' AND created_at>=?))`, s.ws, question, row.previewed_at, row.previewed_at),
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
  return !!s.get(`SELECT 1 FROM standing_grant_uses WHERE grant_id=? AND action_index=? AND outcome='succeeded'`, row.id, index)
    || !!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='gemini-review' AND action='advisory-verified'
      AND json_extract(detail,'$.task')=? AND json_extract(detail,'$.role')=?`,s.ws,`T${action.task}`,action.role);
}

// Freeze any missing directory in the preview. It is a separate, one-use
// command, never an ambient permission of the issued standing grant.
function prerequisites(s: Store, row: Row, scope: Scope): string[] {
  const commands = new Set<string>();
  for (const [index, action] of scope.actions.entries()) {
    if (action.kind !== 'gemini-review' || !action.directory || actionEnded(s, row, action, index)) continue;
    if (scope.exclusions.some(e => e.kind === action.kind && e.role === action.role && e.task === action.task)) continue;
    const directory = action.directory.replaceAll("'", "'\\''");
    commands.add(`sassato role set ${action.role} --dir '${directory}' --as ${row.human} --workspace ${s.workspace}`);
  }
  return [...commands];
}

export function previewSteps(s: Store, grant: string, human: string, relay: string, entry: number): string[] {
  const row = grantRow(s, grant), scope = JSON.parse(row.scope) as Scope;
  const state = grantState(s, row, scope);
  check(row.human === human && row.relay === relay && (state === 'preview' || state === 'issued' && row.source_entry === entry)
    && (!scope.expiresAt || scope.expiresAt > now()), 'The selected preview is unavailable or revoked', 4);
  const roles = scope.actions.flatMap(a => a.kind === 'gemini-review' ? [a.role] : []);
  check(!activeStop(s, [...new Set([relay, ...roles])]), 'STOP requested for the relay or preview target', 4);
  return prerequisites(s, row, scope);
}

// The reservation and role write are separate transactions. Recheck the
// source, STOP and checkout inside the write, including setup before issue.
export function checkPreviewDirectory(s: Store, grant: string, role: string, directory: string): void {
  const approval = s.approvedRelay();
  check(approval?.question && approval.setupGrant === grant, 'Missing setup approval', 4);
  const row = grantRow(s, grant), scope = JSON.parse(row.scope) as Scope;
  previewSteps(s, grant, approval.human, approval.relay, approval.entry);
  matchRelay(s, approval.human, approval.relay);
  check(validSource(s, { ...row, source_entry: approval.entry, source_question: id(approval.question, 'H') }),
    'The human approval source was withdrawn', 4);
  const eligible = scope.actions.some((action, index) => {
    if (action.kind !== 'gemini-review' || action.directory !== directory || action.role !== role ||
        scope.exclusions.some(e => e.kind === action.kind && e.role === role && e.task === action.task) ||
        actionEnded(s, row, action, index)) return false;
    const checkout = registeredCheckout(s, action.checkout), target = s.task(`T${action.task}`);
    assertPhysicalIdentity(JSON.parse(checkout.identity));
    return checkout.root === directory && target.status === 'open' && target.for_role === role
      && target.work_type === 'review' && s.role(role).provider === 'gemini' && s.role(role).model === action.model;
  });
  check(eligible, 'The preview target or checkout changed', 4);
}

function grantView(s: Store, row: Row): Row {
  const scope = JSON.parse(row.scope) as Scope, grant = `G${row.id}`;
  let state = grantState(s, row, scope);
  const actions = scope.actions.map((action, index) => ({ ...action, target: actionTarget(action),
    end: action.kind === 'gemini-review' ? 'first verified advisory' : 'authenticated beta end', ended: actionEnded(s, row, action, index) }));
  if (state === 'issued' && actions.every(action => action.ended)) state = 'ended';
  const uses = s.all(`SELECT id,action_index,request_digest,reserved_at,started_at,finished_at,outcome,pid,process_identity
    FROM standing_grant_uses WHERE grant_id=? ORDER BY id DESC`, row.id).map(use => ({
      id: `GU${use.id}`, target: actions[use.action_index].target, digest: use.request_digest, reservedAt: use.reserved_at,
      startedAt: use.started_at, finishedAt: use.finished_at,
      outcome: use.outcome ?? (processIdentity(use.pid) === use.process_identity ? 'in-flight' : 'unknown'),
    }));
  return { grant, state, human: row.human, relay: row.relay, expiresAt: scope.expiresAt, actions, exclusions: scope.exclusions,
    ...(state === 'preview' ? { prerequisites: prerequisites(s, row, scope), issue: `sassato grant issue ${grant} --as ${row.human} --workspace ${s.workspace}` } : {}), uses };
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
      : `Reviewed Sassato installation for ${action.repository} from checkout ${action.checkout}`;
    lines.push(`${operation} · ${action.ended ? 'ended' : `until ${action.end}`}`);
  }
  for (const exclusion of result.exclusions as Exclusion[]) {
    lines.push(exclusion.kind === 'gemini-review' ? `Excludes ${exclusion.role} on T${exclusion.task}` : `Excludes ${exclusion.repository} commit ${exclusion.commit}`);
  }
  for (const command of result.prerequisites ?? []) lines.push(`Separate approval required for setup · ${command}`);
  if (result.issue) lines.push(`Approve this exact preview by issuing ${result.issue}`);
  for (const use of result.uses as Row[]) lines.push(`${use.id} · ${use.target} · ${use.outcome}`);
  for (const event of result.history ?? []) if (event.action === 'refused') lines.push(`Refused ${event.at} · ${event.reason}`);
  return lines.join('\n');
}

function covered(scope: Scope, requested: EffectiveAction, profileAdmissionTime?: number): number {
  if (requested.kind === 'gemini-review') {
    const p = requested.profile, task = id(p.task, 'T'), profileScope = profileScopeDigest(p);
    check(!scope.exclusions.some(exclusion => exclusion.kind === 'gemini-review' && exclusion.role === p.role && exclusion.task === task),
      'Gemini review is explicitly excluded by the standing grant', 4);
    return scope.actions.findIndex(action => action.kind === 'gemini-review' && action.role === p.role && action.task === task
      && action.profileScope === profileScope && (profileAdmissionTime === undefined ||
        p.expiresAt > profileAdmissionTime && p.expiresAt <= profileAdmissionTime + action.maxProfileMinutes * 60_000)
      && (!scope.expiresAt || p.expiresAt <= Date.parse(scope.expiresAt)));
  }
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
  const index = covered(scope, requested, phase === 'launch' ? Date.parse(at) : undefined);
  check(index >= 0, 'Effective action is outside the standing grant', 4);
  check(!actionEnded(s, row, scope.actions[index], index), 'Standing grant action has reached its terminal condition', 4);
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
    if (outcome === 'failed' && action.kind === 'gemini-review') {
      const task = s.task(`T${action.task}`);
      check(task.status === 'open' && task.for_role === action.role && !task.lease_until
        && !existsSync(launchLockPath(s,action.role)),
        'Reconcile the role lock and task claim before allowing another review attempt', 4);
    }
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
