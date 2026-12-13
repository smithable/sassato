// A role's first supervised generation (T2228 slice 3c): a human asks once, the service acts once. The request and its
// outcome are sassato events; nothing else holds them.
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
export interface Asked { id: number; at: string; task: string; checkout: string }

/** The role's request that has no outcome yet. */
export function openStart(s: Store, role: string): Asked | undefined {
  const row = s.get('SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1', s.ws, START, role);
  return row?.action === 'requested' ? { id: row.id as number, at: row.created_at as string, ...JSON.parse(row.detail) } : undefined;
}
export const rolesAsked = (s: Store): string[] =>
  s.all("SELECT entity_id role FROM events WHERE id IN (SELECT max(id) FROM events WHERE workspace_id=? AND entity=? GROUP BY entity_id) AND action='requested' ORDER BY id", s.ws, START).map((r) => r.role as string);

/** What has to be true for a first start, read when it is asked for and again when it is acted on. */
export function startable(s: Store, role: string, task: string, checkout: string, codexChecked = false): void {
  const settings = workspaceSettings(s);
  for (const [list, flag] of [[settings.supervised_roles, 'supervised'], [settings.replace_roles, 'replace-roles'], [settings.actuate_roles, 'actuate-roles'], [settings.real_roles, 'real-roles']] as const)
    check(list?.includes(role), `The role is not in --${flag}`, 4);
  // The managed record and the sessions are read across workspaces on purpose: a role's name is reserved in all of them.
  // A start that can only fail after its intent blocks the role for good, so what a Codex generation needs is read before it.
  const provider = s.role(role).provider;
  check(provider === 'claude' || provider === 'codex', 'Only a claude or a codex role can be started supervised', 4);
  if (provider === 'codex' && !codexChecked) codexCommand();
  const held = providerHold(s, provider as string);
  check(!held, `Held: ${held}. A first start refused now is not retried by itself: ask again after the reset`, 4);
  check(!s.get('SELECT id FROM managed_workers WHERE role=?', role), 'The role has a managed generation already; a first start is the first only', 4);
  // A wake enrollment left open by a hand-started watcher would refuse the generation's own sidecar after everything else was started (T2517).
  const enrolled = s.get("SELECT id,action FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  check(enrolled?.action !== 'opened', `The role has an open waiter enrollment E${enrolled?.id}; once its launcher is gone a human closes it: sas watch-close ${role} --epoch ${enrolled?.id} --as HUMAN`, 4);
  const t = s.task(task);
  check(t.owner === role && ['open', 'doing', 'review'].includes(t.status) && !t.human_only, 'The task must be assigned to the role and open, doing or in review', 4);
  if (t.status === 'open') check(isOwnedUnblockedOpenTask(s, t, role), 'The open task has an unresolved blocker', 4);
  registeredCheckout(s, checkout);
  check(sessionsGone(s, role), 'The role has a live or unknown session', 4);
}

/** As the attended mode captures it, for the supervised kind: runs the provider's --version. */
export const startConfiguration = (s: Store, role: string): Row =>
  ({ evidence_kind: SUPERVISED, ...attendedConfiguration(s, role), role_settings: s.role(role) });

export function requestStart(s: Store, role: string, task: string, checkout: string): Row {
  return s.tx(() => {
    s.requireHuman();
    name(role);
    check(!openStart(s, role), 'A start is asked for already and has no outcome yet', 4);
    startable(s, role, task, checkout);
    s.event(START, role, 'requested', { task, checkout });
    return { role, task, checkout, asked: true, instruction: 'The supervisor service acts on this at its next round and records the outcome in its log.' };
  });
}
