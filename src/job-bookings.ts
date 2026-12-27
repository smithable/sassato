import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeStop } from './control.js';
import { processIdentity } from './coordination.js';
import { check, now } from './errors.js';
import { holdActive, holdReason } from './install-hold.js';
import { admit, insertWaitingJob, machine, parentOfStat, releaseStale, validateJob, type Estimate } from './jobs.js';
import { Store, type Row } from './storage.js';

const CLAIM_MS = 3 * 60_000;
const CLEANUP_RETRY_MS = 60_000;
const MAX_FILE = 256 * 1024;
const EXPIRED = 'the detached booking expired before start';
const bookingId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const runner = fileURLToPath(new URL('./job-booking-runner.js', import.meta.url));

export interface BookingRequest {
  db: string;
  workspace: string;
  role: string;
  kind: string;
  command: string[];
  estimate: Estimate;
  cwd: string;
  payloadPath: string;
  maxMinutes?: string;
}

interface Claim {
  id: string;
  secret: string;
  expires: number;
  request: BookingRequest;
}

type BookingOptions = Pick<BookingRequest, 'kind' | 'command' | 'estimate'> & { log: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sameHash = (stored: unknown, value: string) =>
  typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored) &&
  timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(digest(value), 'hex'));

function assertCanStart(s: Store, role: string): void {
  check(!activeStop(s, [role]), 'STOP requested; the detached job was not started', 4);
  const hold = holdActive(s);
  check(!hold, `Job not started: ${hold ? holdReason(hold) : ''}`, 4);
}

function claimPath(db: string, id: string): string {
  check(bookingId.test(id), 'Invalid detached job booking identifier', 4);
  return join(dirname(db), '.job-claims', id, 'claim');
}

function privateDirectory(path: string): void {
  const stat = lstatSync(path);
  check(stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
    'Invalid detached job claim directory', 4);
}

/** Reap in the supervised round even if systemd never reached the claim runner. */
export function reapJobBookings(s: Store, at = Date.now()): number {
  const due = `workspace_id=? AND claim_removed_at IS NULL AND (status<>'waiting' OR expires_at<=?)
    AND (claim_retry_at IS NULL OR claim_retry_at<=?)`;
  if (!s.get(`SELECT 1 FROM job_bookings WHERE ${due} LIMIT 1`, s.ws, at, at)) return 0;
  const ids = s.tx(() => {
    s.run(`UPDATE job_bookings SET status='refused', reason=?
      WHERE workspace_id=? AND status='waiting' AND expires_at<=?`, EXPIRED, s.ws, at);
    return s.all(`SELECT id FROM job_bookings WHERE ${due}
      ORDER BY coalesce(claim_retry_at,created_at),id LIMIT 32`, s.ws, at, at);
  });
  let deferred = 0;
  for (const { id } of ids) {
    try { removeClaim(claimPath(s.path, id)); }
    catch {
      s.run('UPDATE job_bookings SET claim_retry_at=? WHERE workspace_id=? AND id=? AND claim_removed_at IS NULL',
        at + CLEANUP_RETRY_MS, s.ws, id);
      deferred++;
      continue;
    }
    s.run('UPDATE job_bookings SET claim_removed_at=?,claim_retry_at=NULL WHERE workspace_id=? AND id=?', at, s.ws, id);
  }
  return deferred;
}

export function bookJob(s: Store, request: BookingRequest, at = Date.now()): Claim {
  check(!s.relay && s.path !== ':memory:', 'Detached jobs require a direct role and a file-backed database');
  check(request.db === s.path && request.workspace === s.workspace && request.role === s.requireActor(),
    'Detached job booking is for a different worker', 4);
  validateJob(request.kind, request.command, request.estimate);
  const claim: Claim = { id: randomUUID(), secret: randomBytes(32).toString('hex'), expires: at + CLAIM_MS, request };
  s.tx(() => {
    assertCanStart(s, request.role);
    const worker = s.get('SELECT id,generation FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, request.role);
    check(worker, 'Detached job booking requires a supervised worker', 4);
    releaseStale(s);
    s.run(`INSERT INTO job_bookings(id,workspace_id,role,worker_id,generation,claim_hash,request_hash,created_at,expires_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,'waiting')`, claim.id, s.ws, request.role, worker.id, worker.generation,
      digest(claim.secret), digest(JSON.stringify(request)), at, claim.expires);
  });
  return claim;
}

/** Stage a claim outside unit arguments and environment. The directory is private as well as the file. */
export function writeClaim(claim: Claim): string {
  const path = claimPath(claim.request.db, claim.id), dir = dirname(path), root = dirname(dir);
  mkdirSync(root, { mode: 0o700, recursive: true });
  privateDirectory(root);
  mkdirSync(dir, { mode: 0o700 });
  try {
    const bytes = JSON.stringify(claim);
    check(Buffer.byteLength(bytes) <= MAX_FILE, 'Detached job request is too large');
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    return path;
  } catch (error) {
    removeClaim(path);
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
    check(claim && typeof claim.id === 'string' && bookingId.test(claim.id) &&
      typeof claim.secret === 'string' && /^[a-f0-9]{64}$/.test(claim.secret) &&
      Number.isSafeInteger(claim.expires) &&
      typeof claim.request?.db === 'string' && isAbsolute(claim.request.db) &&
      typeof claim.request.workspace === 'string' && typeof claim.request.role === 'string',
    'Invalid detached job claim file', 4);
    return claim;
  } finally { closeSync(fd); }
}

export function removeClaim(path: string): void {
  const dir = dirname(path), root = dirname(dir);
  check(basename(path) === 'claim' && bookingId.test(basename(dir)) && basename(root) === '.job-claims',
    'Invalid detached job claim location', 4);
  try { privateDirectory(root); privateDirectory(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  rmSync(path, { force: true });
  try { rmdirSync(dir); }
  catch (error) { if (!['ENOENT','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
}

/** No workspace actor is assigned to the unit. This connection cannot migrate or register a worker. */
export function bookingStore(claim: Claim, busyTimeout?: number): Store {
  const store = new Store(claim.request.db, undefined, { existingSchema: true, managedCredentials: {}, busyTimeout });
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
      s.run("UPDATE job_bookings SET status='refused',reason=? WHERE id=? AND status='waiting'", EXPIRED, row.id);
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
export function claimJob(s: Store, claim: Claim, role: string, assertLease: () => void, consumeFile: () => void): { id: number; reason?: string } {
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
    let reason = decision.start ? undefined : decision.reason;
    try { consumeFile(); } catch { reason = 'the admitted claim file could not be removed'; }
    if (reason) {
      s.run("UPDATE jobs SET status='refused',reason=?,ended_at=? WHERE id=?", reason, now(), id);
      s.run("UPDATE job_bookings SET status='refused',job_id=?,reason=? WHERE id=?", id, reason, row.id);
      return { id, reason };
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

type DispatchExpiry = 'refused' | 'settled' | 'retry';

/** Reconcile the live dispatch even when the supervisor committed the expiry first. */
export function reconcileDispatchExpiry(s: Store, claim: Claim, role: string, at?: number): DispatchExpiry {
  return s.tx(() => {
    const row = lookup(s, claim, role);
    check(row.dispatch_pid === process.pid && processIdentity(process.pid) === row.dispatch_start,
      'Detached job expiry does not belong to this dispatch', 4);
    if (row.status === 'started' || row.job_id !== null) return 'settled';
    if (row.expires_at > (at ?? Date.now())) return 'retry';
    if (row.status === 'waiting') {
      s.run("UPDATE job_bookings SET status='refused',reason=? WHERE id=?", EXPIRED, row.id);
      return 'refused';
    }
    return row.reason === EXPIRED ? 'refused' : 'settled';
  });
}

/** Retry an uncertain result while the gate is live. Only a confirmed refusal may signal it. */
export function watchDispatchExpiry(expires: number, reconcile: () => DispatchExpiry, onRefused: () => void): () => void {
  const retryMs = 1000;
  const attempt = () => {
    let result: DispatchExpiry = 'retry';
    try { result = reconcile(); } catch { /* a locked or unavailable store proves no refusal */ }
    if (result === 'refused') onRefused();
    else if (result === 'retry') timer = setTimeout(attempt, Math.max(retryMs, expires - Date.now()));
  };
  let timer = setTimeout(attempt, Math.max(0, expires - Date.now()));
  return () => clearTimeout(timer);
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

function launchUnit(args: string[]): boolean {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_')));
  return spawnSync('/usr/bin/systemd-run', args, { timeout: 20_000, stdio: 'ignore', env }).status === 0;
}

export function startBookedJob(s: Store, options: BookingOptions, launch = launchUnit): string {
  check(process.platform === 'linux', 'Detached heavy jobs require the Linux user service manager');
  const role = s.requireActor();
  const request: BookingRequest = {
    db: s.path, workspace: s.workspace!, role, kind: options.kind, command: options.command,
    estimate: options.estimate, cwd: process.cwd(), payloadPath: process.env.PATH ?? '',
    maxMinutes: process.env.HEAVY_JOB_MAX_MINUTES,
  };
  const claim = bookJob(s, request);
  let path: string | undefined;
  try {
    path = writeClaim(claim);
    check(launch(unitArguments(path, claim.id, role, resolve(options.log))), 'The detached job service did not start', 4);
  } catch (error) {
    const store = bookingStore(claim);
    try {
      const cancelled = cancelBooking(store, claim, role, 'the detached job service did not start');
      if (path) removeClaim(path);
      if (cancelled || lookup(store, claim, role).status !== 'started') throw error;
    } finally { store.close(); }
  }
  return claim.id;
}
