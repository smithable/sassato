import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inspectCheckout, registeredCheckout } from './checkouts.js';
import { activeStop } from './control.js';
import { check, id, integer, name } from './errors.js';
import { holdActive } from './install-hold.js';
import { assertNoOrdinaryLauncher, launchLockPath } from './launch-admission.js';
import { acquireLaunchLock, resolveExecutable } from './launch.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import type { Store } from './storage.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { assertRawSessionsGone, sessionsGone } from './supervisor-sessions.js';
import { supervisorDigest } from './supervisor-snapshot.js';
import { openStart } from './supervisor-start.js';
import { workspaceSettings } from './workspace-settings.js';

interface AlternateProfile {
  version: 1;
  workspace: string;
  role: string;
  task: string;
  taskVersion: number;
  checkout: string;
  model: string;
  effort: string;
  sandbox: string;
  approval: string;
}

function readProfile(path: string): AlternateProfile {
  check(isAbsolute(path), 'Use an absolute alternate profile path', 4);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size <= 8192, 'The alternate profile must be a regular file of at most 8 KiB', 4);
    const bytes = Buffer.alloc(8193);
    const length = readSync(fd, bytes);
    check(length === stat.size, 'The alternate profile changed during the read', 4);
    let value;
    try { value = JSON.parse(bytes.toString('utf8', 0, length)); }
    catch { check(false, 'The alternate profile must contain valid JSON', 4); }
    const keys = ['version', 'workspace', 'role', 'task', 'taskVersion', 'checkout', 'model', 'effort', 'sandbox', 'approval'];
    check(value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
      value.version === 1, 'Invalid alternate profile', 4);
    name(value.workspace);
    name(value.role);
    id(value.task, 'T');
    integer(value.taskVersion, 'task version', 1);
    check(typeof value.checkout === 'string' && /^[a-f0-9-]{36}$/.test(value.checkout), 'Invalid alternate checkout', 4);
    check(typeof value.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(value.model), 'Invalid alternate model', 4);
    check(['low', 'medium', 'high', 'xhigh', 'max'].includes(value.effort), 'Invalid alternate effort', 4);
    check(['read-only', 'workspace-write', 'danger-full-access'].includes(value.sandbox), 'Invalid alternate sandbox', 4);
    check(['untrusted', 'on-failure', 'on-request', 'never'].includes(value.approval), 'Invalid alternate approval policy', 4);
    return value;
  } finally { closeSync(fd); }
}

/** The role's launch lock as it stands, or undefined: whose it is, by its token. */
function launchLock(s: Store, role: string): string | undefined {
  try { return readFileSync(launchLockPath(s, role), 'utf8'); } catch { return undefined; }
}

/** Everything the store holds against the start. Asked before the slow probes, and again when they are done. */
function admission(s: Store, profile: AlternateProfile) {
  const { role } = profile, current = s.role(role), policy = getSupervisorPolicy(s), settings = workspaceSettings(s);
  check(current.kind === 'agent' && current.provider === 'claude', 'The alternate profile must target a Claude agent role', 4);
  check(policy && policy.worker_roles.includes(role), 'The role is outside the supervisor policy', 4);
  check(!activeStop(s, [role, policy.controller_role]), 'STOP prevents alternate admission', 4);
  check(!holdActive(s), 'An install hold prevents alternate admission', 4);
  check(!openStart(s, role) && !s.get('SELECT id FROM managed_workers WHERE role=?', role),
    'The role already has a managed generation or start request', 4);
  const enrollment = s.get("SELECT action FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  check(enrollment?.action !== 'opened', 'The role already has an open waiter enrollment', 4);
  const task = s.task(profile.task);
  check(task.owner === role && ['open', 'doing', 'review'].includes(task.status) && !task.human_only &&
    task.version === profile.taskVersion, 'The alternate profile task, owner or version changed', 4);
  const registered = registeredCheckout(s, profile.checkout);
  check(policy.repository_ids.includes(registered.repository_id), 'The checkout is outside the supervisor policy', 4);
  check(!s.get('SELECT id FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)', role, profile.checkout) &&
    !s.get('SELECT id FROM managed_workers WHERE checkout_id=?', profile.checkout), 'The role or checkout already has a reservation', 4);
  check(sessionsGone(s, role), 'The role has a live or uncertain registered session', 4);
  return { current, policy, settings, registered };
}

/** Stage a Claude role's one-time Codex profile for review. The same lock gates ordinary native
 * and watched launches, and a managed start checks for this reservation before admitting a worker.
 * The check returns evidence only: it records no request and starts no provider or watcher. */
export function checkAlternateStart(s: Store, file: string, expected?: string) {
  s.requireHuman();
  const profile = readProfile(file);
  const { role, workspace } = profile;
  check(s.workspace === workspace, 'The alternate profile belongs to another workspace', 4);
  if (expected !== undefined) check(/^[0-9a-f]{64}$/.test(expected), 'Invalid alternate configuration digest', 4);
  // The slow probes (Git, every process) run between two short transactions, never under the writer lock (T6683).
  // The launch lock is held from the first to the last, and must still be this one then: no other launch comes in between.
  const { release, first, lock } = s.tx(() => {
    assertNoOrdinaryLauncher(s, role);
    const first = admission(s, profile);
    return { release: acquireLaunchLock(s, role), first, lock: launchLock(s, role) };
  });
  try {
    const checkout = inspectCheckout(s, profile.checkout, first.current.working_dir);
    assertRawSessionsGone(checkout.checkout_root);
    return s.tx(() => {
      check(lock && launchLock(s, role) === lock, 'The launch lock was removed or replaced during the check', 4);
      const { current, policy, settings, registered } = admission(s, profile);
      check(current.working_dir === first.current.working_dir && supervisorDigest(registered) === supervisorDigest(first.registered),
        'The role or checkout changed during the check', 4);
      assertPhysicalIdentity(checkout);
      const executable = realpathSync(resolveExecutable('codex', true));
      const stat = statSync(executable, { bigint: true });
      const configuration = { profile, current, policy, settings, checkout,
        executable, device: String(stat.dev), inode: String(stat.ino), changed: String(stat.ctimeNs) };
      const digest = supervisorDigest(configuration);
      check(expected === undefined || digest === expected, 'Alternate configuration changed after review', 4);
      check(!activeStop(s, [role, policy.controller_role]), 'STOP prevents alternate admission', 4);
      return { role, task: profile.task, provider: 'codex', checkout: profile.checkout,
        configuration_digest: digest, state: 'offline-only' as const };
    });
  } finally { release(); }
}
