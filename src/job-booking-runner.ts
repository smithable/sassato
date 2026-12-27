import { spawn } from 'node:child_process';
import { constants, userInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, check } from './errors.js';
import { bookingStore, cancelBooking, claimJob, dispatchBooking, readClaim, reconcileDispatchExpiry, removeClaim, watchDispatchExpiry } from './job-bookings.js';
import { maintenancePolicy, REFUSED, runStartedJob } from './jobs.js';
import { acquireSupervisorLock, type SupervisorLease } from './supervisor-locks.js';

const script = fileURLToPath(import.meta.url);

export async function runGate(path: string, role: string,
  gateCommand = join(userInfo().homedir, 'repos', '.session-scripts', 'heavy-job.sh')): Promise<number> {
  const claim = readClaim(path);
  const s = bookingStore(claim);
  try {
    if (!dispatchBooking(s, claim, role)) {
      removeClaim(path);
      check(false, 'Detached job booking expired before start', 4);
    }
  } catch (error) { s.close(); throw error; }
  let probe: ReturnType<typeof bookingStore> | undefined;
  try {
    // Keep an expiry probe from blocking gate signal handling behind the usual writer timeout.
    const expiry = probe = bookingStore(claim, 250);
    const request = claim.request;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith('SASSATO_') && !key.startsWith('GATE_') && !key.startsWith('HEAVY_JOB_')));
    const child = spawn(gateCommand, [process.execPath, script, 'start', path, role], {
      cwd: request.cwd, stdio: 'inherit',
      env: { ...env, HOME: userInfo().homedir, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        SESSION: role, SASSATO_DB: request.db, HEAVY_JOB_MAX_MINUTES: request.maxMinutes,
        HEAVY_JOB_SASSATO_BIN: fileURLToPath(new URL('../bin/sassato.js', import.meta.url)) },
    });
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const signals = (['SIGINT','SIGTERM','SIGHUP'] as const).map(signal => [signal, forward(signal)] as const);
    for (const [signal, handler] of signals) process.on(signal, handler);
    const stopExpiry = watchDispatchExpiry(claim.expires, () => reconcileDispatchExpiry(expiry, claim, role),
      () => child.kill('SIGTERM'));
    try {
      return await new Promise<number>(done => {
        child.once('error', () => done(127));
        child.once('exit', (code, signal) => done(code ?? (signal ? 128 + constants.signals[signal] : 1)));
      });
    } finally {
      stopExpiry();
      for (const [signal, handler] of signals) process.off(signal, handler);
    }
  } finally {
    try {
      probe?.close();
      cancelBooking(s, claim, role, 'the detached job exited before admission');
    } finally { s.close(); removeClaim(path); }
  }
}

async function start(path: string, role: string): Promise<number> {
  const claim = readClaim(path);
  const s = bookingStore(claim);
  const leases: SupervisorLease[] = [];
  try {
    const policy = maintenancePolicy(s);
    for (const lock of policy.paths) leases.push(acquireSupervisorLock(lock, 'shared'));
    const job = claimJob(s, claim, role, () => {
      for (const lease of leases) lease.assertHeld();
      check(maintenancePolicy(s).version === policy.version, 'Supervisor maintenance policy changed before job admission', 4);
    }, () => removeClaim(path));
    if (job.reason) {
      console.error(`sassato: J${job.id} not started: ${job.reason}`);
      return REFUSED;
    }
    const { kind, command, estimate } = claim.request;
    delete process.env.SASSATO_DB;
    delete process.env.HEAVY_JOB_SASSATO_BIN;
    process.env.PATH = claim.request.payloadPath;
    return await runStartedJob(s, job.id, { kind, command, estimate, wait: false }, role);
  } finally {
    for (const lease of leases.reverse()) lease.close();
    s.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    const [mode, path, role] = process.argv.slice(2);
    check((mode === 'gate' || mode === 'start') && path && role, 'Invalid detached job dispatch', 4);
    process.exitCode = await (mode === 'gate' ? runGate : start)(path, role);
  } catch (error) {
    console.error(`sassato: ${error instanceof AppError ? error.message : 'The detached job did not start'}`);
    process.exitCode = error instanceof AppError ? error.code : 2;
  }
}
