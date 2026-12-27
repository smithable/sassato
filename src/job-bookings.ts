import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeStop } from './control.js';
import { processIdentity } from './coordination.js';
import { check, now } from './errors.js';
import { holdActive, holdReason } from './install-hold.js';
import { admit, insertWaitingJob, machine, parentOfStat, releaseStale, validateJob, type Estimate } from './jobs.js';
import { Store, type Row } from './storage.js';

const CLAIM_MS = 3 * 60_000;
const MAX_FILE = 256 * 1024;
const runner = fileURLToPath(new URL('./job-booking-runner.js', import.meta.url));

export interface BookingRequest {
  db: string;
  workspace: string;
  role: string;
  kind: string;
  command: string[];
  estimate: Estimate;
  gate: string;
  cwd: string;
  path: string;
  heavyRepo?: string;
  maxMinutes?: string;
}

interface Claim {
  id: string;
  secret: string;
  expires: number;
  request: BookingRequest;
}

type BookingOptions = Pick<BookingRequest, 'kind' | 'command' | 'estimate' | 'gate'> & { log: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sameHash = (stored: unknown, value: string) =>
  typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored) &&
  timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(digest(value), 'hex'));

function assertCanStart(s: Store, role: string): void {
  check(!activeStop(s, [role]), 'STOP requested; the detached job was not started', 4);
  const hold = holdActive(s);
  check(!hold, `Job not started: ${hold ? holdReason(hold) : ''}`, 4);
}

function expireJobBookings(s: Store, at: number): void {
  s.run(`UPDATE job_bookings SET status='refused', reason='the detached booking expired before start'
    WHERE status='waiting' AND expires_at <= ?`, at);
}

export function bookJob(s: Store, request: BookingRequest, at = Date.now()): Claim {
  check(!s.relay && s.path !== ':memory:', 'Detached jobs require a direct role and a file-backed database');
  check(request.db === s.path && request.workspace === s.workspace && request.role === s.requireActor(),
    'Detached job booking is for a different worker', 4);
  check(isAbsolute(request.gate), 'Use the absolute path of the heavy-job gate wrapper');
  validateJob(request.kind, request.command, request.estimate);
  const claim: Claim = { id: randomUUID(), secret: randomBytes(32).toString('hex'), expires: at + CLAIM_MS, request };
  s.tx(() => {
    assertCanStart(s, request.role);
    const worker = s.get('SELECT id,generation FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, request.role);
    check(worker, 'Detached job booking requires a supervised worker', 4);
    releaseStale(s);
    expireJobBookings(s, at);
    s.run(`INSERT INTO job_bookings(id,workspace_id,role,worker_id,generation,claim_hash,request_hash,created_at,expires_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,'waiting')`, claim.id, s.ws, request.role, worker.id, worker.generation,
      digest(claim.secret), digest(JSON.stringify(request)), at, claim.expires);
  });
  return claim;
}

/** Stage a claim outside unit arguments and environment. The directory is private as well as the file. */
export function writeClaim(claim: Claim): string {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-job-'));
  const path = join(dir, 'claim');
  try {
    const bytes = JSON.stringify(claim);
    check(Buffer.byteLength(bytes) <= MAX_FILE, 'Detached job request is too large');
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    return path;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function readClaim(path: string): Claim {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600 &&
      stat.nlink === 1 && stat.size <= MAX_FILE, 'Invalid detached job claim file', 4);
    let claim: Claim;
    try { claim = JSON.parse(readFileSync(fd, 'utf8')); }
    catch { throw new Error('Invalid detached job claim file'); }
    check(claim && typeof claim.id === 'string' && /^[a-f0-9-]{36}$/.test(claim.id) &&
      typeof claim.secret === 'string' && /^[a-f0-9]{64}$/.test(claim.secret) &&
      Number.isSafeInteger(claim.expires) &&
      typeof claim.request?.db === 'string' && isAbsolute(claim.request.db) &&
      typeof claim.request.workspace === 'string' && typeof claim.request.role === 'string',
    'Invalid detached job claim file', 4);
    return claim;
  } finally { closeSync(fd); }
}

export function removeClaim(path: string): void {
  rmSync(path, { force: true });
}

/** No workspace actor is assigned to the unit. This connection cannot migrate or register a worker. */
export function bookingStore(claim: Claim): Store {
  const store = new Store(claim.request.db, undefined, { existingSchema: true, managedCredentials: {} });
  try { store.use(claim.request.workspace); return store; }
  catch (error) { store.close(); throw error; }
}

function lookup(s: Store, claim: Claim, role: string): Row {
  const row = s.get('SELECT * FROM job_bookings WHERE id=? AND workspace_id=? AND role=?', claim.id, s.ws, role);
  check(row && role === claim.request.role &&
    sameHash(row.claim_hash, claim.secret) && sameHash(row.request_hash, JSON.stringify(claim.request)) &&
    row.expires_at === claim.expires, 'Detached job claim does not match this booking and worker', 4);
  return row;
}

function waiting(row: Row, at: number): void {
  check(row.status === 'waiting', 'Detached job booking was already used or ended', 4);
  check(row.expires_at > at, 'Detached job booking expired before start', 4);
}

/** Register the service before it queues. A second service cannot take over an accepted dispatch. */
export function dispatchBooking(s: Store, claim: Claim, role: string): boolean {
  return s.tx(() => {
    const row = lookup(s, claim, role);
    const at = Date.now();
    if (row.expires_at <= at && !row.dispatch_pid && row.status !== 'started') {
      s.run("UPDATE job_bookings SET status='refused',reason='the detached booking expired before start' WHERE id=? AND status='waiting'", row.id);
      return false;
    }
    waiting(row, at);
    check(!row.dispatch_pid, 'Detached job booking is already dispatched', 4);
    const identity = processIdentity(process.pid);
    check(identity, 'Detached job service identity could not be verified', 4);
    s.run('UPDATE job_bookings SET dispatch_pid=?,dispatch_start=? WHERE id=?', process.pid, identity, row.id);
    return true;
  });
}

function fromDispatch(row: Row): boolean {
  if (!row.dispatch_pid || processIdentity(row.dispatch_pid) !== row.dispatch_start) return false;
  for (let at = process.ppid, depth = 0; at > 1 && depth < 64; depth++) {
    if (at === row.dispatch_pid) return true;
    try { at = parentOfStat(readFileSync(`/proc/${at}/stat`, 'utf8')); }
    catch { return false; }
  }
  return false;
}

/** Called under the heavy-job gate. Claim, resource admission and current authorization are atomic. */
export function claimJob(s: Store, claim: Claim, role: string, assertLease: () => void): { id: number; reason?: string } {
  return s.tx(() => {
    const row = lookup(s, claim, role);
    waiting(row, Date.now());
    check(fromDispatch(row), 'Detached job start did not come through its gate service', 4);
    const worker = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    check(worker && worker.id === row.worker_id && worker.generation === row.generation &&
      ['running','draining'].includes(worker.state), 'Detached job worker generation is stale', 4);
    assertCanStart(s, role);
    assertLease();
    const { kind, command, estimate } = claim.request;
    const capacity = machine();
    const id = insertWaitingJob(s, role, kind, command, capacity, process.pid, estimate);
    const decision = admit(s, id, capacity);
    if (!decision.start) {
      s.run("UPDATE jobs SET status='refused',reason=?,ended_at=? WHERE id=?", decision.reason, now(), id);
      s.run("UPDATE job_bookings SET status='refused',job_id=?,reason=? WHERE id=?", id, decision.reason, row.id);
      return { id, reason: decision.reason };
    }
    s.run("UPDATE jobs SET status='running',started_at=? WHERE id=?", now(), id);
    s.run("UPDATE job_bookings SET status='started',job_id=? WHERE id=?", id, row.id);
    return { id };
  });
}

/** Refusing a pending booking requires the claim but does not confer any job or worker authority. */
export function cancelBooking(s: Store, claim: Claim, role: string, reason: string): boolean {
  return s.tx(() => {
    lookup(s, claim, role);
    return s.run("UPDATE job_bookings SET status='refused',reason=? WHERE id=? AND status='waiting'", reason, claim.id).changes === 1;
  });
}

const workerEnvironment = [
  'SASSATO_ROLE', 'SASSATO_DB', 'SASSATO_WORKSPACE', 'SASSATO_WORKER_GENERATION', 'SASSATO_WORKER_TOKEN',
  'SASSATO_ATTENDED_LAUNCH_TOKEN', 'SASSATO_ATTENDED_TRANSITION', 'SASSATO_SERVER', 'SASSATO_API_KEY_FILE',
  'SASSATO_SUCCESSOR_LAUNCH_TOKEN', 'SASSATO_SUCCESSOR_TRANSITION', 'SASSATO_SUCCESSOR_DB',
];

export function unitArguments(claimPath: string, id: string, role: string, log: string): string[] {
  return ['--user', '--quiet', '--collect', '--service-type=exec', `--unit=sassato-job-${id}`,
    '-p', `UnsetEnvironment=${workerEnvironment.join(' ')}`,
    '-p', `StandardOutput=append:${log.replaceAll('%', '%%')}`, '-p', 'StandardError=inherit',
    '--', process.execPath, runner, 'gate', claimPath, role];
}

export function startBookedJob(s: Store, options: BookingOptions): string {
  check(process.platform === 'linux', 'Detached heavy jobs require the Linux user service manager');
  const role = s.requireActor();
  const request: BookingRequest = {
    db: s.path, workspace: s.workspace!, role, kind: options.kind, command: options.command,
    estimate: options.estimate, gate: resolve(options.gate), cwd: process.cwd(), path: process.env.PATH ?? '',
    heavyRepo: process.env.HEAVY_JOB_REPO, maxMinutes: process.env.HEAVY_JOB_MAX_MINUTES,
  };
  const claim = bookJob(s, request);
  let path: string | undefined;
  try {
    path = writeClaim(claim);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_')));
    const result = spawnSync('systemd-run', unitArguments(path, claim.id, role, resolve(options.log)),
      { timeout: 20_000, stdio: 'ignore', env });
    check(result.status === 0, 'The detached job service did not start', 4);
  } catch (error) {
    const store = bookingStore(claim);
    try {
      const cancelled = cancelBooking(store, claim, role, 'the detached job service did not start');
      if (path) {
        removeClaim(path);
        rmSync(dirname(path), { force: true, recursive: true });
      }
      if (cancelled || lookup(store, claim, role).status !== 'started') throw error;
    } finally { store.close(); }
  }
  return claim.id;
}
