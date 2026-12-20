// A role's first supervised generation (T2228 slice 3c): a human asks once, the service acts once. The request and its
// outcome are sassato events; nothing else holds them.
import { occupiedSeats, reservations } from './allocation-holds.js';
import { activeStop } from './control.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { providerHold } from './usage-readings.js';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { resolveExecutable } from './launch.js';
import { checkSettings, settings } from './launch-watched.js';
import { check, name } from './errors.js';
import { sessionsGone } from './supervisor-sessions.js';
import { isOwnedUnblockedOpenTask, registeredCheckout } from './checkouts.js';
import { attendedConfiguration } from './attended.js';
import { checkCodexVersion, workspaceSettings } from './workspace-settings.js';
import { SUPERVISED } from './supervisor-kind.js';
import { isModelTier } from './model-needs.js';
import { placementCheck } from './placement.js';

export const START = 'supervisor-start';

/** The Codex executable and its version, as the attended path reads them: refused here, before anything is recorded. */
export function codexCommand(): string {
  const executable = realpathSync(resolveExecutable('codex', true));
  const version = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  check(!version.error && version.status === 0, 'Codex version is unavailable', 4);
  checkCodexVersion(String(version.stdout));
  return executable;
}
/** What no model call can tell until the app server runs: the settings the window would get, compared as the attended path does. */
export async function codexReady(s: Store, role: string): Promise<void> {
  if (s.role(role).provider !== 'codex') return;
  const { args, want } = settings(s, role);
  const human = workspaceSettings(s).default_human;
  check(!!human && s.role(human).kind === 'human', 'A supervised Codex watch needs the workspace default human to tell; none is set: nothing started', 4);
  await checkSettings(codexCommand(), args, want, s.role(role).working_dir);
}
/** A request the service could not act on for this long is refused: it must not start a session long after it was made. */
export const START_FRESH_MS = 15 * 60_000;
export interface Asked { by?: string; provider?: string; id: number; at: string; task: string; checkout: string }

/** The role's request that has no outcome yet. */
export function openStart(s: Store, role: string): Asked | undefined {
  const row = s.get('SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1', s.ws, START, role);
  return row?.action === 'requested' ? { id: row.id as number, at: row.created_at as string, ...JSON.parse(row.detail) } : undefined;
}
const pendingStarts = `SELECT id,entity_id role FROM events WHERE id IN
  (SELECT max(id) FROM events WHERE workspace_id=? AND entity=? GROUP BY entity_id) AND action='requested'`;
export const rolesAsked = (s: Store): string[] =>
  s.all(`${pendingStarts} ORDER BY id`, s.ws, START).map((r) => r.role as string);

/** A launch may already hold its seat while the request awaits an outcome. Require proof of the same launch. */
export function usedStartSeats(s: Store): number {
  return occupiedSeats(s).filter(seat => seat.workspace_id === s.ws).length;
}

// Role names and checkout IDs are machine-wide. Task numbers and policy limits belong to one workspace.
export function startConflict(s: Store, role: string, checkout: string, task?: string): string | undefined {
  const policy = getSupervisorPolicy(s);
  const roles = new Set([role, s.requireActor()]);
  if (policy) roles.add(policy.controller_role);
  if (activeStop(s, [...roles])) return 'A STOP is active';
  return resourceConflict(s, role, checkout, task);
}

// Dynamic aliases do not have a role record. Their controller checks STOP before reserving.
export function resourceConflict(s: Store, role: string, checkout: string, task?: string): string | undefined {
  if (s.get(`SELECT 1 FROM (${reservations}) WHERE json_extract(detail,'$.alias')=? OR json_extract(detail,'$.checkout')=?
    OR (workspace_id=? AND json_extract(detail,'$.task')=?) LIMIT 1`, role, checkout, s.ws, task ?? null))
    return 'A numbered allocation reserves this role, checkout or task';
  if (s.get(`SELECT 1 FROM events WHERE id IN (SELECT max(id) FROM events WHERE entity=? GROUP BY workspace_id,entity_id)
    AND action='requested' AND (entity_id=? OR json_extract(detail,'$.checkout')=?
      OR (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`, START, role, checkout, s.ws, task ?? null))
    return 'A pending start reserves this role, checkout or task';
  if (s.get('SELECT 1 FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)', role, checkout)
    || s.get('SELECT 1 FROM managed_workers WHERE role=? OR checkout_id=?', role, checkout))
    return `${role}'s checkout is bound or reserved by a launch`;
  const maximum = Math.min(16, getSupervisorPolicy(s)?.maximum_workers ?? 16);
  if (usedStartSeats(s) >= maximum) return `the policy's ${maximum} workers are all in use or asked for`;
  return undefined;
}

export function recordStartRequest(s: Store, role: string, detail: Row): number {
  return s.tx(() => {
    const conflict = startConflict(s, role, detail.checkout, detail.task);
    check(!conflict, conflict ?? 'Start reservation refused', 4);
    return s.event(START, role, 'requested', detail);
  });
}

type StartCheck = (condition: string, verify: () => void, fix: string) => void;

/** A start still stops at the first refusal. The diagnostic can read the remaining predicates. */
export function startable(s: Store, role: string, task: string | undefined, checkout: string | undefined, codexChecked = false,
  verify: StartCheck = (_condition, run) => run()): void {
  const settings = workspaceSettings(s);
  for (const [list, flag] of [[settings.supervised_roles, 'supervised'], [settings.replace_roles, 'replace-roles'], [settings.actuate_roles, 'actuate-roles'], [settings.real_roles, 'real-roles']] as const)
    verify(flag, () => check(list?.includes(role), `The role is not in --${flag}`, 4), `Have a human add the role to workspace set --${flag}.`);
  // The managed record and sessions are read across workspaces: the role name is reserved in all of them.
  const provider = s.role(role).provider;
  verify('provider', () => check(provider === 'claude' || provider === 'codex', 'Only a claude or a codex role can be started supervised', 4), 'Configure the role for Claude or Codex.');
  if (provider === 'codex' && !codexChecked)
    verify('codex-version', () => { codexCommand(); }, 'Check that Codex is on PATH and its version is accepted by sassato codex versions.');
  if (provider === 'claude' || provider === 'codex')
    verify('provider-hold', () => {
      const held = providerHold(s, provider);
      check(!held, `Held: ${held}. A first start refused now is not retried by itself: ask again after the reset`, 4);
    }, 'Wait for the provider limit to reset before asking again.');
  verify('managed-generation', () => check(!s.get('SELECT id FROM managed_workers WHERE role=?', role), 'The role has a managed generation already; a first start is the first only', 4), 'Have a human reconcile or retire the existing generation.');
  verify('waiter-enrollment', () => {
    const enrolled = s.get("SELECT id,action FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
    check(enrolled?.action !== 'opened', `The role has an open waiter enrollment E${enrolled?.id}; once its launcher is gone a human closes it: sas watch-close ${role} --epoch ${enrolled?.id} --as HUMAN`, 4);
  }, 'Once the launcher is gone, have a human close the waiter enrollment with watch-close.');
  verify('task', () => {
    check(task, 'Choose a task with --task');
    const t = s.task(task);
    check(t.owner === role && ['open', 'doing', 'review'].includes(t.status) && !t.human_only, 'The task must be assigned to the role and open, doing or in review', 4);
    if (t.status === 'open') check(isOwnedUnblockedOpenTask(s, t, role), 'The open task has an unresolved blocker', 4);
    if (isModelTier(t.needs) || t.scope === 'architecture' || t.scope === 'business') {
      const refusal = placementCheck(s, { act: 'take', role, task: t }).find(f => f.level === 'refuse');
      check(!refusal, `Placement refuses ${role} for ${task}: ${refusal?.text}`, 4);
    }
  }, 'Assign the role an eligible task, resolve its blockers, and use --task to select it if needed.');
  verify('registered-checkout', () => {
    check(checkout, 'Choose a registered checkout with --checkout');
    registeredCheckout(s, checkout);
  }, 'Register a checkout in this workspace and use --checkout if needed.');
  verify('sessions', () => check(sessionsGone(s, role), 'The role has a live or unknown session', 4), 'End the existing session and verify its recorded process identity.');
}

/** As the attended mode captures it, for the supervised kind: runs the provider's --version. */
export const startConfiguration = (s: Store, role: string): Row =>
  ({ evidence_kind: SUPERVISED, ...attendedConfiguration(s, role), role_settings: s.role(role) });

export function requestStart(s: Store, role: string, task: string, checkout: string): Row {
  return s.tx(() => {
    s.requireHuman(true);
    name(role);
    check(!openStart(s, role), 'A start is asked for already and has no outcome yet', 4);
    startable(s, role, task, checkout);
    recordStartRequest(s, role, { task, checkout });
    return { role, task, checkout, asked: true, instruction: 'The supervisor service acts on this at its next round and records the outcome in its log.' };
  });
}
