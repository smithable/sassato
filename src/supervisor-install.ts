// Operator step after migration and doctor. Never part of automatic start or controller recovery.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { observeBusyChecks } from './busy-checks.js';
import { activeStop } from './control.js';
import { processIdentity } from './coordination.js';
import { AppError, check } from './errors.js';
import { holdActive } from './install-hold.js';
import type { Row, Store } from './storage.js';
import { serviceProcess } from './supervisor-check.js';
import { acquireSupervisorLock } from './supervisor-locks.js';
import { positivelyGone } from './supervisor-monitor.js';
import { getSupervisorPolicy, type SupervisorPolicy } from './supervisor-policy.js';
import { fenced, installFence, publishRecord, readRelease, recordVerification, supervisorUnit, verifyRelease } from './supervisor-release.js';
import { coordinationIdentity, INSTALL_BUILD, INSTALL_COMMIT } from './standing-install-identity.js';
import { heldLocks } from './supervisor-service.js';
import { rolesAsked, takesPlace } from './supervisor-start.js';
import { systemdUnits, unitName, type UnitHost } from './supervisor-unit.js';
import { workspaceSettings } from './workspace-settings.js';

type Service = ReturnType<typeof serviceProcess>;
type Intended = { root: string; commit: string; build: string };
/** Same-user origin check for the separate operator script. Approval is still external. */
export function checkInstallOperator(s: Store, inherited: string | undefined, explicit: string | undefined, terminal: boolean) {
  const role = inherited || explicit;
  check(!inherited || !explicit || inherited === explicit,'Conflicting operator origins',3);
  if (!role) {
    check(terminal,'A direct operator needs a controlling terminal',3);
    return;
  }
  const row = s.role(role);
  check(!row.viewer && ((row.kind === 'human' && terminal) ||
    (row.kind === 'agent' && inherited === 'hassist')), 'A human terminal or the install assistant is required',3);
}

interface InstallHost {
  units: UnitHost;
  service(): Service;
  preflight(): void;
  restart(): void;
  start(): void;
  verify: typeof verifyRelease;
  identity: typeof processIdentity;
  gone: typeof positivelyGone;
  retries: number;
}

const run = (...args: string[]) => execFileSync('/usr/bin/systemctl', ['--user', ...args], {encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
const operator: InstallHost = {
  units: systemdUnits, service: serviceProcess, verify: verifyRelease, identity: processIdentity, gone: positivelyGone, retries: 50,
  preflight() {
    const properties = ['ConsistsOf','BoundBy','PropagatesStopTo','RequiredBy','RequisiteOf'];
    const related = run('show',supervisorUnit,'--property='+properties.join(',')).split('\n');
    check(properties.every(p => related.includes(p+'=')), 'Supervisor stop propagation is unknown or affects another unit', 4);
  },
  restart() { run('restart',supervisorUnit); },
  start() { run('start',supervisorUnit); },
};

function inventory(s: Store, policy: SupervisorPolicy, groupOfService: string, io: InstallHost, proc?: Service) {
  check(JSON.stringify(getSupervisorPolicy(s)) === JSON.stringify(policy), 'Controller policy changed', 4);
  check(workspaceSettings(s).stop_file && !activeStop(s,[policy.controller_role,...policy.worker_roles]), 'STOP or missing stop file', 4);
  check(!holdActive(s) && !rolesAsked(s).length, 'Install hold or pending start', 4);
  check(!s.get("SELECT 1 FROM jobs WHERE status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]') LIMIT 1"), 'Job inventory is busy', 4);
  const c = s.get('SELECT * FROM managed_controllers WHERE id=?',policy.controller_id);
  if (c) check(c.workspace_id === s.ws && c.role === policy.controller_role && c.lock_path === realpathSync(policy.controller_lock) &&
    c.pid && c.process_start && ((proc && c.pid === proc.pid && c.process_start === proc.identity) || io.gone(c.pid,c.process_start)), 'Controller ownership uncertain', 4);
  const workers = s.all('SELECT * FROM managed_workers WHERE workspace_id=? OR controller_id=? ORDER BY role',s.ws,policy.controller_id);
  settledCapacity(s, policy, !!c, workers);
  return workers.map(w => settledWorker(s, policy, groupOfService, io, w));
}

function settledCapacity(s: Store, policy: SupervisorPolicy, controller: boolean, workers: Row[]): void {
  check(!workers.length || controller && workers.map(w => w.role as string).filter(takesPlace(s)).length <= policy.maximum_workers,'Missing controller or inconsistent capacity',4);
}

/** The worker as the restart keeps it, or a refusal that names it (T6716). */
function settledWorker(s: Store, policy: SupervisorPolicy, groupOfService: string, io: Pick<InstallHost, 'units' | 'identity' | 'gone'>, w: Row) {
  const who = `${w.role} generation ${w.generation} (${w.state})`;
  check(w.workspace_id === s.ws && w.controller_id === policy.controller_id && policy.worker_roles.includes(w.role),`${who}: Unrecognized worker`,4);
  const unit = unitName(w.id,w.generation), state = io.units.show(unit), group = io.units.cgroup(unit);
  const t = s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY rowid DESC LIMIT 1',w.id,w.generation);
  check(t && group !== groupOfService,`${who}: Missing transition or shared supervisor group`,4);
  if (w.state === 'running') {
    check(t.state === 'complete' && t.bootstrap_released_at && t.bootstrap_pid === w.pid && t.bootstrap_start === w.process_start &&
      Number.isSafeInteger(w.pid) && w.pid > 0 && w.process_start, `${who}: Uncertain worker identity`,4);
    // The worker can exit before the operator runs or during the restart.
    // Its record and reservation stay intact for controller reconciliation.
    const live = io.identity(w.pid) === w.process_start;
    check(live ? state.active === 'active' && state.cgroup === group &&
      io.units.cgroupOf(w.pid) === group && io.units.members(group).includes(w.pid)
      : io.gone(w.pid,w.process_start) && ['inactive','failed'].includes(state.active) &&
        state.mainPid === 0 && (state.cgroup === '' || state.cgroup === group) && !io.units.members(group).length,
    `${who}: Running worker identity or separation uncertain`,4);
  } else {
    const payload = JSON.parse(t.payload);
    check(w.state === 'blocked' && t.state === 'blocked' && payload.cancelled === true && payload.suspended_from === 'starting' &&
      !t.launch_token_hash && !t.bootstrap_released_at && !w.pid && !w.process_start && !t.bootstrap_pid && !t.bootstrap_start &&
      ['inactive','failed'].includes(state.active) && !io.units.members(group).length,
      `${who}${w.pid && !io.gone(w.pid, w.process_start) ? `, its program ${w.pid} not known to be gone` : ''}: Pending or uncertain worker transition. Leave it reserved and reconcile before restart`,4);
  }
  return [w.id,w.generation,w.state,w.pid,w.process_start,w.checkout_id,t.id,t.state];
}

/** What would refuse the supervisor's restart after an install, worker by worker: asked before anything is changed (T6716). */
export function restartBlockers(s: Store, io: Pick<InstallHost, 'units' | 'identity' | 'gone'> = operator): string[] {
  const policy = getSupervisorPolicy(s);
  if (!policy) return [];
  const group = io.units.cgroup(supervisorUnit);
  const refused = (ask: () => unknown): string[] => {
    try { ask(); return []; } catch (error) { if (error instanceof AppError) return [error.message]; throw error; }
  };
  return s.snapshot(() => {
    const workers = s.all('SELECT * FROM managed_workers WHERE workspace_id=? OR controller_id=? ORDER BY role', s.ws, policy.controller_id);
    const controller = !!s.get('SELECT 1 FROM managed_controllers WHERE id=?', policy.controller_id);
    return [...refused(() => settledCapacity(s, policy, controller, workers)), ...workers.flatMap(w => refused(() => settledWorker(s, policy, group, io, w)))];
  });
}

/** With both leases, restart only the supervisor. Failure leaves a durable inhibition for explicit recovery.
 * A service starting under that inhibition skips the boot-time automatic start sweep. */
export async function finishSupervisorInstall(s: Store, intended: Intended, action: 'restart' | 'verify' | 'recover' | 'start', io: InstallHost = operator) {
  check(['restart','verify','recover','start'].includes(action),'Unknown supervisor install action',4);
  const policy = getSupervisorPolicy(s);
  check(policy,'Supervisor policy is missing',4);
  const lock = acquireSupervisorLock(policy.controller_lock,'exclusive');
  try {
    const maintenance = acquireSupervisorLock(policy.maintenance_lock,'exclusive');
    try {
      const observe = () => {
        lock.assertHeld(); maintenance.assertHeld();
        const release = readRelease(intended.root), proc = io.service();
        check(release.commit === intended.commit && release.build === intended.build && proc.executable === join(intended.root,'bin/sassato.js'),
          'Installed CLI or bootstrap differs from intended release',4);
        check(proc.role === policy.controller_role && proc.workspace === s.workspace && proc.locks.length &&
          !heldLocks(proc.locks,'/proc/locks',true).length,'Wrong service or protected locks busy',4);
        const members = io.units.members(proc.unit.cgroup);
        check(proc.unit.cgroup.endsWith('/'+supervisorUnit) && members.length === 1 && members[0] === proc.pid &&
          io.units.cgroupOf(proc.pid) === proc.unit.cgroup && io.identity(proc.pid) === proc.identity,
          'Supervisor is not alone in its verified service group',4);
        const workers = s.snapshot(() => inventory(s,policy,proc.unit.cgroup,io,proc));
        return {proc,workers};
      };
      const path = installFence(s);
      const busy = workspaceSettings(s).busy_checks;
      check(!activeStop(s,[policy.controller_role,...policy.worker_roles]),'STOP prevents supervisor maintenance',4);
      check(busy.length && (await observeBusyChecks(busy)).every(check => check.state === 'idle'),'Busy or unknown protected job',4);
      const scope = {db:coordinationIdentity(s.path),workspace:s.workspace,controller:policy.controller_id,role:policy.controller_role};
      const record = (proc: Service, workers: unknown) =>
        ({scope,intended,pid:proc.pid,start:proc.identity,group:proc.unit.cgroup,locks:proc.locks,workers});
      if (!fenced(s)) {
        check(action === 'restart','No pending supervisor restart to verify',4);
        io.preflight();
        const old = observe();
        publishRecord(path,record(old.proc,old.workers),true);
      }
      let stat = lstatSync(path);
      check(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size < 65536,'Invalid supervisor install record',4);
      let prior = JSON.parse(readFileSync(path,'utf8'));
      check(JSON.stringify(prior.scope) === JSON.stringify(scope) && Number.isSafeInteger(prior.pid) && prior.pid > 0 &&
        typeof prior.start === 'string' && prior.start && INSTALL_COMMIT.test(prior.intended?.commit) &&
        INSTALL_BUILD.test(prior.intended?.build) && typeof prior.intended.root === 'string' && prior.intended.root.startsWith('/'),
      'Invalid supervisor install identity',4);
      const same = JSON.stringify(prior.intended) === JSON.stringify(intended);
      if (action === 'recover') check(!same,'Use restart or verify for the same build',4);
      else check(same,'Pending verification is for a different build',4);
      const unchanged = (workers: unknown) => {
        const current = lstatSync(path);
        check(current.dev === stat.dev && current.ino === stat.ino,'Supervisor install record changed',4);
        check(JSON.stringify(workers) === JSON.stringify(prior.workers),'Worker inventory changed during restart',4);
      };
      const stable = () => {
        const {proc,workers} = observe();
        unchanged(workers);
        check(proc.unit.cgroup === prior.group && JSON.stringify(proc.locks) === JSON.stringify(prior.locks),
          'Supervisor group or locks changed',4);
        return proc;
      };
      if (action === 'recover') {
        const proc = stable();
        check((proc.pid === prior.pid && proc.identity === prior.start) || io.gone(prior.pid,prior.start),
          'Original supervisor exit is uncertain',4);
        // Retarget atomically. A failed restart always leaves a complete fence.
        prior = record(proc,prior.workers);
        publishRecord(path,prior);
        stat = lstatSync(path);
      }
      if (action === 'start') {
        // A restart can stop the original and fail before the replacement exists.
        // Never use a failed observation of a live unit as evidence of absence.
        io.preflight();
        const release = readRelease(intended.root);
        check(release.commit === intended.commit && release.build === intended.build,'Installed release changed',4);
        check(Array.isArray(prior.locks) && prior.locks.length && !heldLocks(prior.locks,'/proc/locks',true).length,
          'Missing or busy protected locks',4);
        const state = io.units.show(supervisorUnit), group = prior.group;
        check(typeof group === 'string' && group.endsWith('/'+supervisorUnit) &&
          ['inactive','failed'].includes(state.active) && state.mainPid === 0 &&
          (state.cgroup === '' || state.cgroup === group) && !io.units.members(group).length &&
          io.gone(prior.pid,prior.start),'No proof the fenced supervisor stopped',4);
        unchanged(s.snapshot(() => inventory(s,policy,group,io)));
        lock.assertHeld(); maintenance.assertHeld();
        io.start();
      } else if (action !== 'verify') {
        io.preflight();
        const proc = stable();
        check(proc.pid === prior.pid && proc.identity === prior.start,'Supervisor changed. Verify the replacement instead of restarting it again',4);
        io.restart();
      }
      for (let attempt=0;;attempt++) {
        const proc = stable();
        check((prior.pid !== proc.pid || prior.start !== proc.identity) && io.gone(prior.pid,prior.start),'Previous supervisor has not verifiably exited',4);
        let release;
        try { release = io.verify(s,proc.pid,proc.identity,policy.controller_role,proc.executable); }
        catch (error) {
          if (attempt >= io.retries) throw error;
          await delay(100);
          continue;
        }
        check(release.root === intended.root && release.commit === intended.commit && release.build === intended.build,
          'Replacement loaded a different release',4);
        const last = stable(), current = lstatSync(path);
        check(last.pid === proc.pid && last.identity === proc.identity && current.dev === stat.dev && current.ino === stat.ino,
          'Supervisor or install record changed during verification',4);
        recordVerification(s,policy.controller_role,release);
        unlinkSync(path);
        return { unit:supervisorUnit, pid:proc.pid, ...release, workers:prior.workers.length };
      }
    } finally { maintenance.close(); }
  } finally { lock.close(); }
}
