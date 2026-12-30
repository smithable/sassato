import { awaitingVerification, installedRelease, supervisorUnit, verifyRelease } from './supervisor-release.js';
import { reservations, type Observation } from './supervisor-isolation.js';
// A read-only view of the first-start gates. The actual request and round recheck them.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Row, Store } from './storage.js';
import { AppError, check, name } from './errors.js';
import { inspectCheckout, listCheckouts, registeredCheckout } from './checkouts.js';
import { probeRepositoryIdentity } from './repository-identity.js';
import { processIdentity } from './coordination.js';
import { activeStop } from './control.js';
import { holdActive } from './install-hold.js';
import { assertNoOrdinaryLauncher } from './launch-admission.js';
import { resolveExecutable } from './launch.js';
import { effectiveClaude } from './claude-model.js';
import { getNotificationProgress } from './notification-progress.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { heldLocks } from './supervisor-service.js';
import { noPlace, openStart, startable } from './supervisor-start.js';
import { blockedRole } from './supervisor-successor.js';
import { systemdUnits } from './supervisor-unit.js';
import { roleAdvisor, workspaceSettings } from './workspace-settings.js';

interface ServiceObservation { matchingExecutable: boolean; locks: string[]; role?: string; workspace?: string }
interface CheckHost extends Observation { service: () => ServiceObservation; runtime: string | undefined }

export function serviceProcess() {
  const unit = systemdUnits.show(supervisorUnit);
  const pid = unit.mainPid, identity = processIdentity(pid);
  check(unit.active === 'active' && identity, 'The supervisor service has no verified running process');
  const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  const command = argv.findIndex((arg, index) => arg === 'supervise' && argv[index + 1] === 'run');
  check(command === 2 && realpathSync('/proc/'+pid+'/exe') === realpathSync(process.execPath), 'The supervisor process command could not be verified');
  const executable = realpathSync(resolve(realpathSync(`/proc/${pid}/cwd`), argv[command - 1]));
  check(identity === processIdentity(pid), 'The supervisor process changed during the check');
  const args = argv.slice(command + 2);
  const option = (flag: string): string | undefined => {
    const index = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
    const arg = args[index];
    return arg === flag ? args[index + 1] : arg?.slice(flag.length + 1);
  };
  return {
    pid, identity, executable, unit,
    locks: (option('--locks') ?? '').split(',').filter(Boolean),
    role: option('--as'), workspace: option('--workspace'),
  };
}

function runningService(s: Store): ServiceObservation {
  const service = serviceProcess();
  check(!awaitingVerification(s,service.role ?? ''), 'Supervisor post-install verification is pending', 4);
  verifyRelease(s, service.pid, service.identity, service.role ?? '', service.executable);
  return { ...service, matchingExecutable: service.executable === realpathSync(process.argv[1]) };
}

/** A human request sent to an older daemon would otherwise be consumed before it can check itself. */
export function checkInstalledService(s: Store): void {
  if (!installedRelease()) return;
  const service = runningService(s);
  check(service.matchingExecutable && service.role === getSupervisorPolicy(s)?.controller_role && service.workspace === s.workspace,
    'The running supervisor differs from the installed controller or workspace', 4);
}

interface Condition { condition: string; state: 'met' | 'unmet' | 'warning'; reason?: string; fix?: string }
interface FirstStartCheck { role: string; task: string | null; checkout: string | null; ready: boolean; checks: Condition[] }

/** `directory`: reads the checks as if the role's folder were this one (T6717: a folder that is still to be set). */
export function checkFirstStart(s: Store, target: string, input: { task?: string; checkout?: string; directory?: string },
  host: CheckHost = { service: () => runningService(s), runtime: process.env.XDG_RUNTIME_DIR }): FirstStartCheck {
  const role = name(target);
  return s.snapshot(() => {
    const config: Row = { ...s.role(role), ...(input.directory ? { working_dir: input.directory } : {}) }, settings = workspaceSettings(s), policy = getSupervisorPolicy(s), checks: Condition[] = [];
    const verify = (condition: string, run: () => void, fix: string): void => {
      try { run(); checks.push({ condition, state: 'met' }); }
      catch (error) { checks.push({ condition, state: 'unmet', reason: error instanceof AppError ? error.message : 'Could not verify this condition.', fix }); }
    };
    const need = (condition: string, test: () => unknown, reason: string, fix: string): void =>
      verify(condition, () => check(test(), reason), fix);
    need('agent-role', () => config.kind === 'agent', 'The role is not an agent.', 'Select an agent role.');
    const tasks = input.task === undefined ? s.all("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND human_only=0 AND status IN ('open','doing','review') ORDER BY id LIMIT 2", s.ws, role) : [];
    const task = input.task ?? (tasks.length === 1 ? `T${tasks[0].id}` : undefined);
    let directory: string | undefined;
    verify('working-directory', () => {
      check(config.working_dir && statSync(config.working_dir).isDirectory(), 'The role needs an existing working directory.');
      directory = realpathSync(config.working_dir);
    }, 'Set the role working directory to its registered checkout or a directory inside it.');
    let checkout = input.checkout;
    if (!checkout && directory) {
      try {
        const identity = probeRepositoryIdentity(directory);
        checkout = listCheckouts(s).find(row => row.root === identity.checkout_root)?.checkout_id;
      } catch { /* The checkout and its identity are reported below. */ }
    }
    startable(s, role, task, checkout, false, verify);
    need('model', () => config.model, 'The role has no model configured.', 'Set the model with role set --model.');
    if (config.provider === 'codex') {
      need('sandbox', () => config.sandbox_mode, 'Codex sandbox mode is missing.', 'Set the sandbox with role set --sandbox.');
      need('approval', () => config.approval_policy, 'Codex approval policy is missing.', 'Set the approval policy with role set --approval.');
      need('default-human', () => settings.default_human && s.role(settings.default_human).kind === 'human', 'Codex supervision needs a default human.', 'Have a human configure the workspace default human.');
    }
    // A Claude role starts only on full model ids it names itself (T4624): never on Claude Code's own pick.
    if (config.provider === 'claude') verify('model-id', () => {
      const problems = effectiveClaude(role, config, roleAdvisor(settings, role) ?? null).problems;
      check(!problems.length, problems.join(' '));
    }, 'Have a human set full model ids with role set --model and --advisor.');
    if (config.provider === 'claude') checks.push(config.permission_mode
      ? { condition: 'permission-mode', state: 'met' }
      : { condition: 'permission-mode', state: 'warning', reason: 'Claude will use its default permission mode.', fix: 'Set an explicit mode with role set --permission-mode if needed.' });
    if (config.provider === 'claude') verify('claude-executable', () => { resolveExecutable('claude', true); }, 'Make Claude Code available on the supervisor host.');
    verify('checkout-identity', () => {
      check(checkout && directory, 'The role directory and registered checkout are required.');
      inspectCheckout(s, checkout, directory);
    }, 'Use the checkout that contains the role working directory and verify its registered identity.');
    need('checkout-reservation', () => checkout && !s.get('SELECT id FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)', role, checkout)
      && !s.get('SELECT id FROM managed_workers WHERE checkout_id=?', checkout), 'A checkout is missing or already reserved.', 'Select a free registered checkout and reconcile any old reservation.');
    verify('ordinary-launcher', () => assertNoOrdinaryLauncher(s, role), 'Let the ordinary launcher finish or have its owner reconcile it.');
    need('start-request', () => !openStart(s, role), 'A first-start request is already open.', 'Wait for the recorded start outcome before asking again.');
    need('supervisor-block', () => !blockedRole(s, role), 'The supervisor has blocked the role.', 'Resolve the reason and have a human run supervise unblock.');
    need('stop-file', () => settings.stop_file, 'The workspace has no configured stop file.', 'Have a human configure the workspace stop file.');
    need('stop-clear', () => !activeStop(s, policy ? [role, policy.controller_role] : [role]), 'A STOP is active.', 'Wait for the human to resume the role or controller.');
    need('install-hold', () => !holdActive(s), 'An install hold is active.', 'Wait for the install hold to end.');
    need('job-inventory', () => !s.get("SELECT id FROM jobs WHERE status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]') LIMIT 1"), 'Jobs are waiting, running or have unresolved descendants.', 'Allow jobs to finish and settle unknown job state.');
    need('busy-checks', () => settings.busy_checks.length, 'No protected-job checks are configured.', 'Have a human configure positive busy checks in the workspace.');
    for (const busy of settings.busy_checks) {
      const condition = `busy-check/${busy.name}`;
      if (busy.type === 'command') checks.push({ condition, state: 'warning', reason: 'The service will run this configured command at start time.' });
      else need(condition, () => !heldLocks([busy.path], '/proc/locks', true).length, 'The protected lock is held.', 'Allow the protected job to finish.');
    }
    need('runtime-directory', () => host.runtime && statSync(host.runtime).isDirectory(), 'XDG_RUNTIME_DIR does not name an existing directory in this CLI environment.', 'Check the runtime directory in the supervisor user environment.');
    need('policy-role', () => policy?.worker_roles.includes(role), 'The supervisor policy does not include this role.', 'Have a human configure the supervisor policy or add this worker role.');
    need('policy-repository', () => policy && checkout && policy.repository_ids.includes(registeredCheckout(s, checkout).repository_id), 'The supervisor policy does not include the checkout repository.', 'Have a human check the repository IDs in the supervisor policy.');
    need('policy-capacity', () => policy && !noPlace(s, role),
      'The policy is missing or its worker limit has been reached.', 'Check the supervisor policy and wait for a worker slot.');
    if (policy && checkout && task) verify('controller-reservations', () => {
      reservations(s, role, checkout!, task, host);
    }, 'Keep blocked workers reserved and have the operator verify process exit and checkout separation.');
    let cursorSaved = false;
    verify('notification-cursor', () => {
      cursorSaved = Boolean(getNotificationProgress(s, role));
      check(cursorSaved || !s.get('SELECT 1 FROM sessions WHERE role=? LIMIT 1', role), 'A role with session history has no saved handled notification cursor.');
    }, 'Have the role save its verified handled notification cursor.');
    const cursor = checks.at(-1)!;
    if (cursor.state === 'met' && !cursorSaved)
      cursor.reason = 'No cursor is saved. A verified first start of a role with no session history can seed cursor zero.';
    let service: ServiceObservation | undefined;
    verify('supervisor-executable', () => {
      service = host.service();
      check(service.matchingExecutable, 'The supervisor service runs from a different executable path than this CLI.');
    }, 'Have the operator verify the running release and both bootstraps using the supervisor post-install procedure.');
    need('supervisor-controller', () => policy && service?.role === policy.controller_role && service.workspace === s.workspace,
      'The service controller role or workspace is missing or differs from the policy.', 'Check the running service --as and --workspace options against the policy.');
    need('supervisor-locks', () => service?.locks.length && !heldLocks(service.locks, '/proc/locks', true).length,
      'The service protected locks are missing or held.', 'Check the service --locks configuration and allow protected jobs to finish.');
    return { role, task: task ?? null, checkout: checkout ?? null, ready: checks.every(row => row.state !== 'unmet'), checks };
  });
}

export function renderFirstStartCheck(result: FirstStartCheck): string {
  return [
    `First start for ${result.role} · task ${result.task ?? 'unset'} · checkout ${result.checkout ?? 'unset'}`,
    ...result.checks.map(row => `${row.state.padEnd(7)} ${row.condition}${row.reason ? ` · ${row.reason}` : ''}${row.fix ? ` ${row.fix}` : ''}`),
  ].join('\n');
}
