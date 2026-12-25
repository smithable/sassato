import { reservations, type Reservation, type Observation } from './supervisor-isolation.js';
// A role's first supervised generation (T2228 slice 3c): a human asks once, the service acts once. The request and its
// outcome are sassato events; nothing else holds them.
import { providerHold } from './usage-readings.js';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { recognisedProgram, resolveExecutable } from './launch.js';
import { checkSettings, settings } from './launch-watched.js';
import { check, name } from './errors.js';
import { sessionsGone } from './supervisor-sessions.js';
import { isOwnedUnblockedOpenTask, registeredCheckout } from './checkouts.js';
import { attendedConfiguration } from './attended.js';
import { canBeWoken, programOf, startedProviders, titles } from './providers.js';
import { programFor, providersOf, coordinators, roleAdvisor, workspaceSettings } from './workspace-settings.js';
import { SUPERVISED } from './supervisor-kind.js';
import { placementCheck } from './placement.js';
import { startEffort } from './task-effort.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { assertRead, type ReadRef } from './supervisor-reads.js';
import { isModelTier } from './models.js';

export const START = 'supervisor-start';

/** The provider's executable, its version read where it has a floor: refused here, before anything is recorded. */
export function checkedCommand(provider: string): string | undefined {
  const program = programOf(provider);
  if (!program?.checkVersion) return undefined;
  const executable = realpathSync(resolveExecutable(program.command, true));
  const version = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  check(!version.error && version.status === 0, `${program.title} version is unavailable`, 4);
  program.checkVersion(String(version.stdout));
  return executable;
}
/** What no model call can tell until the app server runs: the settings the window would get, compared as the attended path does. */
export async function providerReady(s: Store, role: string): Promise<void> {
  const { provider } = s.role(role), program = programOf(provider);
  if (program?.waits !== 'beside') return;
  const { args, want } = settings(s, role);
  const human = workspaceSettings(s).default_human;
  check(!!human && s.role(human).kind === 'human', `A supervised ${program.title} watch needs the workspace default human to tell; none is set: nothing started`, 4);
  await checkSettings(checkedCommand(provider)!, args, want, s.role(role).working_dir);
}
/** A request the service could not act on for this long is refused: it must not start a session long after it was made. */
export const START_FRESH_MS = 15 * 60_000;
export interface Asked extends Partial<RunsOn> { /** T4727: a start for the read of `task`, which its author keeps */ read?: ReadRef; reservations?: Reservation[]; by?: string; id: number; at: string; task: string; checkout: string }

/** What a start runs on (T4726). No effort here: the task's is one the provider does not know, which the start refuses. */
export interface RunsOn { provider: string; model: string | null; advisor: string | null; effort?: string | null }
export function runsOn(s: Store, role: string, task: string): RunsOn {
  const { provider, model } = s.role(role);
  let effort: string | null | undefined;
  try { effort = startEffort(s, role, task).effort; } catch { /* said by the start itself, with its reason */ }
  return { provider, model: model ?? null, advisor: roleAdvisor(workspaceSettings(s), role), ...(effort === undefined ? {} : { effort }) };
}

/** The one writer of a request, for every route that asks for a start: inside the caller's transaction. Returns its id. */
export const askStart = (s: Store, role: string, detail: Row & { task: string; checkout: string }): number =>
  s.event(START, role, 'requested', { ...detail, ...runsOn(s, role, detail.task) });

/** What a captured configuration and the effort chosen for it really launch: a later read of the role says nothing of them. */
export function launchesOn(configuration: Row, effort: string | null): RunsOn {
  const args = configuration.argv_template as string[], at = args.indexOf('--advisor');
  return { provider: configuration.provider, model: configuration.model ?? null, advisor: at < 0 ? null : args[at + 1], effort };
}

/** The start runs on what its request says, or it is refused: by the records, or by what was captured. A request of an older
 * build does not say. */
export function assertRunsOn(s: Store, role: string, asked: Asked, now = runsOn(s, role, asked.task)): void {
  if (asked.advisor === undefined) return;
  for (const key of ['provider', 'model', 'advisor', 'effort'] as const)
    check(now[key] === asked[key], `The start was asked for with ${key} ${asked[key] ?? 'not set'}, and ${role} would now run with ${now[key] ?? 'not set'}: ask again`, 4);
}

/** The role's request that has no outcome yet. */
export function openStart(s: Store, role: string): Asked | undefined {
  const row = s.get('SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1', s.ws, START, role);
  return row?.action === 'requested' ? { id: row.id as number, at: row.created_at as string, ...JSON.parse(row.detail) } : undefined;
}
export const rolesAsked = (s: Store): string[] =>
  s.all("SELECT entity_id role FROM events WHERE id IN (SELECT max(id) FROM events WHERE workspace_id=? AND entity=? GROUP BY entity_id) AND action='requested' ORDER BY id", s.ws, START).map((r) => r.role as string);

/**
 * T4728: the orchestrator and the coordinators are not workers: they take no place of `maximum_workers` and wait for none.
 * Every count against that ceiling asks this one; whether a record is sound is asked of every record all the same.
 */
export function takesPlace(s: Store): (role: string) => boolean {
  const out = coordinators(workspaceSettings(s));
  return (role) => !out.includes(role);
}

/**
 * The roles that hold a place (T4726): a managed record in any state, or a start asked for with no outcome. One place a
 * role, so a start being made is not counted twice. It is given back when the refusal is recorded or the record is retired.
 */
export function placesTaken(s: Store): Set<string> {
  const records = s.all('SELECT role FROM managed_workers WHERE workspace_id=? OR controller_id=?', s.ws, getSupervisorPolicy(s)?.controller_id ?? '');
  return new Set([...records.map((r) => r.role as string), ...rolesAsked(s)].filter(takesPlace(s)));
}
/** Why `role` can have no place now; its own does not count. Asked in the transaction that writes, so that two never get the last. */
export function noPlace(s: Store, role: string): string | undefined {
  const policy = getSupervisorPolicy(s), others = placesTaken(s);
  others.delete(role);
  return policy && takesPlace(s)(role) && others.size >= policy.maximum_workers ? `the policy's ${policy.maximum_workers} workers are all in use or asked for` : undefined;
}

type StartCheck = (condition: string, verify: () => void, fix: string) => void;

/** A start still stops at the first refusal. The diagnostic can read the remaining predicates. */
export function startable(s: Store, role: string, task: string | undefined, checkout: string | undefined, versionChecked = false,
  verify: StartCheck = (_condition, run) => run(), asked?: Asked): void {
  const settings = workspaceSettings(s);
  for (const [list, flag] of [[settings.supervised_roles, 'supervised'], [settings.replace_roles, 'replace-roles'], [settings.actuate_roles, 'actuate-roles'], [settings.real_roles, 'real-roles']] as const)
    verify(flag, () => check(list?.includes(role), `The role is not in --${flag}`, 4), `Have a human add the role to workspace set --${flag}.`);
  // The managed record and sessions are read across workspaces: the role name is reserved in all of them.
  const provider = s.role(role).provider, program = programFor(s, provider), known = providersOf(s);
  verify('provider', () => check(program && canBeWoken(program), `Only a role of ${startedProviders(known, canBeWoken).join(' or ')} can be started supervised`, 4), `Configure the role for ${titles(canBeWoken, ' or ', known)}.`);
  if (program?.checkVersion && !versionChecked)
    verify(`${provider}-version`, () => { checkedCommand(provider); }, `Check that ${program.title} is on PATH and its version is not older than the oldest sassato starts.`);
  if (program && !programOf(provider))
    verify(`${provider}-program`, () => { recognisedProgram(provider, program); }, `Try it with sassato provider check ${provider}.`);
  if (program)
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
    if (asked?.read) return assertRead(s, role, task, asked.read, { model: asked.model ?? null, advisor: asked.advisor ?? null });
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

export function requestStart(s: Store, role: string, task: string, checkout: string, io: Observation = {}): Row {
  s.requireHuman(true);
  name(role);
  const proof = reservations(s,role,checkout,task,io);
  return s.tx(() => {
    s.requireHuman(true);
    name(role);
    check(!openStart(s, role), 'A start is asked for already and has no outcome yet', 4);
    startable(s, role, task, checkout);
    const full = noPlace(s, role);
    check(!full, `No place for ${role}: ${full}`, 4);
    const held = reservations(s,role,checkout,task,io,proof);
    askStart(s, role, { task, checkout, ...(held.length ? { reservations: held } : {}) });
    return { role, task, checkout, asked: true, instruction: 'The supervisor service acts on this at its next round and records the outcome in its log.' };
  });
}
