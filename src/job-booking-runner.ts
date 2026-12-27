import { spawn } from 'node:child_process';
import { rmdirSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, check } from './errors.js';
import { bookingStore, cancelBooking, claimJob, dispatchBooking, readClaim, removeClaim } from './job-bookings.js';
import { maintenancePolicy, REFUSED, runStartedJob } from './jobs.js';
import { acquireSupervisorLock, type SupervisorLease } from './supervisor-locks.js';

const script = fileURLToPath(import.meta.url);

function cleanup(path: string): void {
  removeClaim(path);
  const parent = dirname(path);
  if (basename(parent).startsWith('sassato-job-')) try { rmdirSync(parent); } catch { /* only an empty directory */ }
}

async function gate(path: string, role: string): Promise<number> {
  const claim = readClaim(path);
  const s = bookingStore(claim);
  try {
    if (!dispatchBooking(s, claim, role)) {
      cleanup(path);
      check(false, 'Detached job booking expired before start', 4);
    }
  } catch (error) { s.close(); throw error; }
  let guard: NodeJS.Timeout | undefined;
  try {
    const request = claim.request;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_')));
    const child = spawn(request.gate, [process.execPath, script, 'start', path, role], {
      cwd: request.cwd, stdio: 'inherit',
      env: { ...env, PATH: request.path, SESSION: role, SASSATO_DB: request.db,
        HEAVY_JOB_REPO: request.heavyRepo, HEAVY_JOB_MAX_MINUTES: request.maxMinutes },
    });
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const signals = (['SIGINT','SIGTERM','SIGHUP'] as const).map(signal => [signal, forward(signal)] as const);
    for (const [signal, handler] of signals) process.on(signal, handler);
    try {
      guard = setTimeout(() => {
        try {
          if (cancelBooking(s, claim, role, 'the detached booking expired before start')) {
            removeClaim(path);
            child.kill('SIGTERM');
          }
        } catch { child.kill('SIGTERM'); }
      }, Math.max(0, claim.expires - Date.now()));
      return await new Promise<number>(done => {
        child.once('error', () => done(127));
        child.once('exit', (code, signal) => done(code ?? (signal ? 128 + constants.signals[signal] : 1)));
      });
    } finally { for (const [signal, handler] of signals) process.off(signal, handler); }
  } finally {
    clearTimeout(guard);
    try { cancelBooking(s, claim, role, 'the detached job exited before admission'); }
    finally { s.close(); cleanup(path); }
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
    });
    removeClaim(path);
    if (job.reason) {
      console.error(`sassato: J${job.id} not started: ${job.reason}`);
      return REFUSED;
    }
    const { kind, command, estimate } = claim.request;
    delete process.env.SASSATO_DB;
    return await runStartedJob(s, job.id, { kind, command, estimate, wait: false }, role);
  } finally {
    for (const lease of leases.reverse()) lease.close();
    s.close();
  }
}

try {
  const [mode, path, role] = process.argv.slice(2);
  check((mode === 'gate' || mode === 'start') && path && role, 'Invalid detached job dispatch', 4);
  process.exitCode = await (mode === 'gate' ? gate : start)(path, role);
} catch (error) {
  console.error(`sassato: ${error instanceof AppError ? error.message : 'The detached job did not start'}`);
  process.exitCode = error instanceof AppError ? error.code : 2;
}
