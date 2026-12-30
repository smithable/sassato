// Heavy jobs on a shared machine (T753): a job asks before it starts, waits its turn while the
// machine has no room for it, and its memory and CPU are measured, so the next run of its kind
// asks for what it really used. Jobs are machine-wide: every workspace in this database counts.
import { holdActive, holdReason } from './install-hold.js';
import { fork, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { availableParallelism, constants } from 'node:os';
import { basename,isAbsolute, join } from 'node:path';
import type { Row, Store } from './storage.js';
import { AppError,check, name, now, safe } from './errors.js';
import { activeStop, assertWorkAllowed } from './control.js';
import { bootOf, processIdentity } from './coordination.js';
import { acquireSupervisorLock,type SupervisorLease } from './supervisor-locks.js';
import { systemdUnits } from './supervisor-unit.js';
import { isSqliteBusy, retryBusy, withoutBusyWait } from './sqlite-busy.js';
import { assertPhysicalIdentity, insideCheckout } from './repository-identity.js';

const MB = 1024 * 1024;
/** Until a kind has been measured: what it may need (MB) and how many cores it keeps busy. */
export const DEFAULTS: Record<string, { mb: number; cpus: number | 'all' }> = {
  gate: { mb: 6144, cpus: 'all' },
  evolution: { mb: 4096, cpus: 2 },
  benchmark: { mb: 3072, cpus: 1 },
  'container-tests': { mb: 4096, cpus: 4 },
  other: { mb: 2048, cpus: 1 },
};
/** Memory kept free for everything that is not a job (the sessions, editors, the desktop). */
export const RESERVE_MB = 3072;
/** A refused or never-fitting job exits 75 (EX_TEMPFAIL), as scripts/gate.sh does. */
export const REFUSED = 75;
const SAMPLE_MS = 2000;
const DRAIN_MS = 5000;

export interface Machine { availableMb: number; totalMb: number; cores: number; reserveMb: number }
function machineMemory(): { availableMb: number | null; totalMb: number | null } {
  check(process.platform === 'linux' || process.env.SASSATO_JOB_MEMINFO, 'Jobs need Linux: memory is read from /proc/meminfo');
  // SASSATO_JOB_MEMINFO points at a meminfo-shaped file, for tests.
  const info = readFileSync(process.env.SASSATO_JOB_MEMINFO ?? '/proc/meminfo', 'utf8');
  const mib = (key: string) => {
    const kb = Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(info)?.[1]);
    return Number.isSafeInteger(kb) ? Math.floor(kb / 1024) : null;
  };
  return { availableMb: mib('MemAvailable'), totalMb: mib('MemTotal') };
}
export function availableMemoryMiB(): number | null { return machineMemory().availableMb; }
export function machine(): Machine {
  const { availableMb, totalMb } = machineMemory();
  const reserve = process.env.SASSATO_JOB_RESERVE_MB;
  return {
    availableMb: availableMb ?? 0,
    totalMb: totalMb ?? 0,
    cores: Number(process.env.SASSATO_JOB_CORES) || availableParallelism(),
    reserveMb: reserve === undefined ? RESERVE_MB : Number(reserve),
  };
}

export interface Estimate { version?: string; load?: 'more' | 'same' | 'less'; mem?: number }
export interface Need { mb: number; cpus: number; margin: number; measured: number | null }
/**
 * What a kind asks for. The last five runs that ended with exit 0, of the same version when there
 * are two or more of those: their highest peak plus a fifth; fewer, of any version plus half, until
 * the new version has passed twice. Any peak among the kind's latest five rows (of that version, when it is the one measured) of any end (failed,
 * released, still going) can only raise that, so a run cut off in its first seconds never lowers
 * the need. Nothing measured: the kind's default. The session's estimate may raise the need
 * ('more' takes the half margin, --mem a floor), never lower it; 'less' is only recorded.
 */
export function needOf(s: Store, kind: string, cores: number, estimate: Estimate = {}): Need {
  const passed = "kind=? AND peak_mb IS NOT NULL AND status='done' AND exit_code=0";
  const same = s.all(`SELECT peak_mb,cpu_s,wall_s FROM jobs WHERE ${passed} AND version IS ? ORDER BY id DESC LIMIT 5`, kind, estimate.version ?? null);
  const runs = same.length >= 2 ? same : s.all(`SELECT peak_mb,cpu_s,wall_s FROM jobs WHERE ${passed} ORDER BY id DESC LIMIT 5`, kind);
  // The latest rows of any end, of the same version when that version is measured, as the passed runs are.
  const recent = same.length >= 2
    ? s.all("SELECT peak_mb FROM jobs WHERE kind=? AND peak_mb IS NOT NULL AND version IS ? ORDER BY id DESC LIMIT 5", kind, estimate.version ?? null)
    : s.all("SELECT peak_mb FROM jobs WHERE kind=? AND peak_mb IS NOT NULL ORDER BY id DESC LIMIT 5", kind);
  const fallback = DEFAULTS[kind] ?? DEFAULTS.other;
  const cpusDefault = fallback.cpus === 'all' ? cores : fallback.cpus;
  const margin = same.length >= 2 && estimate.load !== 'more' ? 1.2 : 1.5;
  const peaks = [...runs, ...recent].map(r => r.peak_mb as number);
  const peak = peaks.length ? Math.max(...peaks) : null;
  let mb = peak === null ? fallback.mb : Math.ceil(peak * margin);
  if (peak === null && estimate.load === 'more') mb = Math.ceil(mb * 1.5 / 1.2);
  if (estimate.mem !== undefined) mb = Math.max(mb, estimate.mem);
  const loads = runs.filter(r => r.wall_s > 0 && r.cpu_s !== null).map(r => r.cpu_s / r.wall_s);
  const cpus = loads.length ? Math.min(cores, Math.max(0.5, Math.round(Math.max(...loads) * 1.2 * 10) / 10)) : cpusDefault;
  return { mb, cpus, margin: peak === null ? 0 : margin, measured: peak };
}

/** A running job's claim on memory: its need, or its present use plus a fifth once it has passed it. */
const claimOf = (row: Row) => Math.max(row.need_mb, Math.ceil((row.current_mb ?? 0) * 1.2));
const growthOf = (running: Row[]) => running.reduce((n, r) => n + Math.max(0, claimOf(r) - (r.current_mb ?? 0)), 0);

/** A missing or reused PID proves nothing outside the runner's view of processes
 * and scopes. Older bookings without a namespace need independent proof of reboot. */
function runnerGone(row: Row): boolean {
  if (earlierBoot(row.process_start)) return true;
  if (!row.runner_ns || row.runner_ns !== namespaces() || !Number.isSafeInteger(row.pid) || row.pid < 1) return false;
  const current = processIdentity(row.pid);
  return current ? !!bootOf(row.process_start) && current !== row.process_start : absent(row.pid);
}

/** A waiting booking expires only before registration. A registered gate is checked by process identity. */
export function waitingBookingRefusal(row: Row, at: number): string | undefined {
  if (row.dispatch_pid === null)
    return row.expires_at <= at ? 'the detached booking expired before dispatch' : undefined;
  return runnerGone({ pid: row.dispatch_pid, process_start: row.dispatch_start, runner_ns: row.dispatch_ns })
    ? 'the detached job service is gone before admission' : undefined;
}

function releaseGone(s:Store,row:Row):void {
  // T6686: without a scope the job left word of its launch, which stays: what it started may still run. With no such word nothing was launched.
  const orphans = earlierBoot(row.process_start) ? null : row.cgroup ? JSON.stringify(leftInScope(row.cgroup)) : row.orphans;
  s.run("UPDATE jobs SET status='released',reason=?,orphans=?,ended_at=? WHERE id=?",
    'its sassato job run process is gone', orphans === '[]' ? null : orphans, now(), row.id);
  // Admission is machine-wide. Store.event would route this to the admitting
  // workspace. Use only the original job's identity and mark it as bookkeeping.
  s.run(`INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at)
    SELECT workspace_id,'job',role,role,'finished',?,ended_at FROM jobs WHERE id=?`,
    JSON.stringify({id:'J'+row.id,released:true,watcher:true}),row.id);
}

/** A wake checks only its own runners. Avoid a writer lock on the normal idle path.
 * Recheck under the lock in case admission or completion got there first. */
export function releaseLostRunners(s:Store):void {
  const role=s.requireActor();
  const candidates=()=>s.all("SELECT id,pid,process_start,runner_ns,cgroup,orphans FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running')",s.ws,role);
  if(!candidates().some(runnerGone))return;
  s.tx(()=>{
    for(const row of candidates())if(runnerGone(row))releaseGone(s,row);
  });
}

/** Jobs whose owner is gone are released, so a killed run never holds the machine. */
export function releaseStale(s: Store): Row[] {
  return s.tx(() => {
    const gone = s.all("SELECT * FROM jobs WHERE status IN ('waiting','running')").filter(runnerGone);
    for (const row of gone) {
      releaseGone(s,row);
    }
    settleOrphans(s);
    return gone;
  });
}

/** `pid` 0 with `unlisted` stands for what a job's scope holds, or may hold, and could not be listed. */
interface Orphan { pid: number; command: string; start?: string; ns?: string; unlisted?: true }
/** The pid and cgroup namespaces this process sees processes and scopes in. */
export function namespaces(pid: number | 'self' = 'self'): string | undefined {
  try { return `${readlinkSync(`/proc/${pid}/ns/pid`)} ${readlinkSync(`/proc/${pid}/ns/cgroup`)}`; } catch { return undefined; }
}
const bootId = () => { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; } };
/** No process has this pid. Any other answer (a zombie, another user's process) is not proof. */
function absent(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}
function earlierBoot(start: unknown): boolean {
  const boot = bootId(), then = bootOf(start);
  return !!boot && !!then && boot !== then;
}
/**
 * Whether a recorded orphan is gone. A restart of the machine proves it. Short of that, only a job
 * that ran in a scope can: a job without one shows nothing of what its orphans started after they
 * were listed. The reader must also see processes where the recorder did (a sandbox may not), and
 * then an orphan is gone when its pid is free, or now belongs to a process with another start.
 */
function provenGone(orphan: Orphan, row: Row): boolean {
  if (!orphan) return false;
  // Nothing to look up: the scope itself, which the caller reads, is the proof, or a restart.
  if (orphan.unlisted === true && orphan.pid === 0) return earlierBoot(row.process_start) || (!!row.cgroup && !!orphan.ns && orphan.ns === namespaces());
  if (!Number.isSafeInteger(orphan.pid) || orphan.pid < 1) return false;
  if (earlierBoot(orphan.start ?? row.process_start)) return true;
  if (!row.cgroup || !bootOf(orphan.start) || !orphan.ns || orphan.ns !== namespaces()) return false;
  if (absent(orphan.pid)) return true;
  const seen = processIdentity(orphan.pid);
  return seen !== null && seen !== orphan.start;
}
const CGROUPS = '/sys/fs/cgroup';
/** Nothing runs in the scope or below it. A scope that no longer exists is empty (a populated one
 *  cannot be removed), but only where the cgroup tree itself can be seen. */
function cgroupEmpty(cgroup: string): boolean {
  try { return /^populated 0$/m.test(readFileSync(`${cgroup}/cgroup.events`, 'utf8')); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' && cgroup.startsWith(`${CGROUPS}/`) && existsSync(`${CGROUPS}/cgroup.controllers`) && !existsSync(cgroup);
  }
}
/**
 * Clear a job's recorded orphans once every one of them is proven gone and its scope, if it had
 * one, holds nothing; the list stays in the event. Anything unclear leaves the job as it was.
 */
const recordedOrphans = "orphans IS NOT NULL AND orphans!='[]'";
/** Of a job that has ended: one that runs without a scope carries such a record from its launch on (T6686). */
const leftOrphans = `status NOT IN ('waiting','running') AND ${recordedOrphans}`;
const countedJobs = `(status IN ('waiting','running') OR (${recordedOrphans}))`;

export function settleOrphans(s: Store, { watcher = false }: { watcher?: boolean } = {}): { settled: string[]; kept: Row[] } {
  const settled: string[] = [], kept: Row[] = [];
  if (process.platform !== 'linux') return { settled, kept };
  const candidates = `FROM jobs WHERE status IN ('done','released') AND (${recordedOrphans})`;
  // The supervisor's ordinary idle round should not need a writer lock.
  if (!s.get(`SELECT 1 ${candidates} LIMIT 1`)) return { settled, kept };
  return s.tx(() => {
    if (watcher && activeStop(s, [s.requireActor()])) return { settled, kept };
    for (const row of s.all(`SELECT * ${candidates} ORDER BY id`)) {
      let orphans: Orphan[] | null = null;
      try { const read = JSON.parse(row.orphans); if (Array.isArray(read)) orphans = read; } catch { /* unreadable: kept */ }
      if (orphans?.every(o => provenGone(o, row)) && (!row.cgroup || cgroupEmpty(row.cgroup))) {
        s.run("UPDATE jobs SET orphans='[]' WHERE id=?", row.id);
        const detail = { role: row.role, workspace_id: row.workspace_id, orphans, ...(watcher || !s.actor ? { watcher: true } : {}) };
        if (s.actor) s.event('job', `J${row.id}`, 'orphans-settled', detail);
        else {
          // A detached claim has no acting role. Keep this bookkeeping with the original job.
          safe(detail);
          s.run(`INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at)
            VALUES(?,'job',?,?,'orphans-settled',?,?)`, row.workspace_id, `J${row.id}`, row.role, JSON.stringify(detail), now());
        }
        settled.push(`J${row.id}`);
      } else kept.push({ id: `J${row.id}`, role: row.role, orphans: orphans ?? row.orphans });
    }
    return { settled, kept };
  });
}

export function countBusyJobs(s: Store, role: string): number {
  return Number(s.get(`SELECT count(*) n FROM jobs WHERE role=? AND ${countedJobs}`, role)!.n);
}

export interface LifecycleJobTarget { role: string; checkout: string; worker?: string }

function isSeparateJob(s: Store, job: Row, target: LifecycleJobTarget): boolean {
  if (job.status !== 'running' || (job.orphans !== null && job.orphans !== '[]') ||
      !job.scoped_worker_id || !job.scoped_generation || !job.scoped_checkout_id ||
      job.role === target.role || job.scoped_worker_id === target.worker || job.scoped_checkout_id === target.checkout ||
      !job.runner_ns || job.runner_ns !== namespaces() || namespaces(job.pid) !== job.runner_ns ||
      !job.process_start || processIdentity(job.pid) !== job.process_start ||
      !job.cgroup?.startsWith(CGROUPS + '/') || basename(job.cgroup) !== `sassato-job-${job.id}-${job.pid}.scope`) return false;
  const checkout = (id: string) => id && s.get('SELECT root,identity FROM registry_checkouts WHERE id=? AND superseded_at IS NULL', id);
  const current = checkout(target.checkout), other = checkout(job.scoped_checkout_id);
  if (!current || !other || insideCheckout(current.root, other.root) || insideCheckout(other.root, current.root)) return false;
  try {
    assertPhysicalIdentity(JSON.parse(current.identity));
    assertPhysicalIdentity(JSON.parse(other.identity));
    const stat = readFileSync(`/proc/${job.pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0];
    // The scope itself may be empty: just before the payload starts, and between its end and the runner's record of it.
    return /^[RSDTtIPW]$/.test(state) && processIdentity(job.pid) === job.process_start;
  } catch { return false; }
}

/** What the last guard before a signal compares: the jobs that do not stand in this target's way, as they are now. */
export function separateJobs(s: Store, target: LifecycleJobTarget): Row[] {
  return s.all(`SELECT * FROM jobs WHERE ${countedJobs} ORDER BY id`).filter(job => isSeparateJob(s, job, target))
    .map(({ id, role, pid, process_start, runner_ns, cgroup, scoped_worker_id, scoped_generation, scoped_checkout_id }) =>
      ({ id, role, pid, process_start, runner_ns, cgroup, scoped_worker_id, scoped_generation, scoped_checkout_id }));
}

export function firstBusyJob(s: Store, target?: LifecycleJobTarget): string | undefined {
  const row = target
    ? s.all(`SELECT * FROM jobs WHERE ${countedJobs} ORDER BY id`).find(job => !isSeparateJob(s, job, target))
    : s.get(`SELECT id FROM jobs WHERE ${countedJobs} ORDER BY id LIMIT 1`);
  return row && `J${row.id}`;
}

export type Decision = { start: true } | { start: false; reason: string; never?: boolean };

/**
 * The admission rule. Waiting jobs go in turn (the role with the fewest starts since the oldest
 * waiting job asked goes first, then by arrival), and a later job never starts ahead of one that
 * waits, so a large job cannot be starved by a stream of small ones. The first in turn starts when
 * the memory available now, minus what running jobs may still grow to, minus the reserve, covers
 * its need, and the running jobs' cores plus its own stay within the machine's (a job alone may
 * use them all).
 */
export function admit(s: Store, jobId: number, m: Machine): Decision {
  const job = s.get('SELECT * FROM jobs WHERE id=?', jobId);
  check(job, `Job J${jobId} not found`, 3);
  // T3102: read in the transaction that starts the job, so a hold set meanwhile is never missed. Decided: a
  // job that already waits keeps waiting through the hold and starts after it; only a new job run is refused.
  const held = holdActive(s);
  if (held) return { start: false, reason: holdReason(held) };
  if (job.need_mb + m.reserveMb > m.totalMb)
    return { start: false, never: true, reason: `${job.kind} needs ${job.need_mb} MB and ${m.reserveMb} MB stays free, but the machine has ${m.totalMb} MB` };
  const waiting = s.all("SELECT * FROM jobs WHERE status='waiting' ORDER BY id");
  const since = waiting[0]?.created_at ?? job.created_at;
  const turns = (row: Row) => s.get('SELECT count(*) n FROM jobs WHERE workspace_id=? AND role=? AND started_at>=?', row.workspace_id, row.role, since)!.n;
  const order = waiting.map(row => ({ row, turns: turns(row) })).sort((a, b) => a.turns - b.turns || a.row.id - b.row.id);
  const first = order[0]?.row;
  if (first && first.id !== jobId) return { start: false, reason: `J${first.id} (${first.kind}, ${first.role}) goes first` };
  const leftover = s.get(`SELECT id FROM jobs WHERE ${leftOrphans} ORDER BY id LIMIT 1`);
  if (leftover) return { start: false, reason: `J${leftover.id} has leftover processes; wait for verified cleanup` };
  const running = s.all("SELECT * FROM jobs WHERE status='running'");
  const growth = growthOf(running);
  const room = m.availableMb - growth - m.reserveMb;
  if (job.need_mb > room)
    return { start: false, reason: `${job.kind} needs ${job.need_mb} MB; ${m.availableMb} MB is available, running jobs may grow by ${growth} MB and ${m.reserveMb} MB stays free` };
  const busy = running.reduce((n, r) => n + r.cpu_need, 0);
  if (running.length && busy + job.cpu_need > m.cores)
    return { start: false, reason: `${job.kind} needs ${job.cpu_need} cores; running jobs use ${busy} of ${m.cores}` };
  return { start: true };
}

/** Enter a job as waiting; the caller's own process is its owner. */
export function enqueue(s: Store, kind: string, command: string[], m: Machine, owner = process.pid, estimate: Estimate = {}): number {
  const role = s.requireActor();
  validateJob(kind, command, estimate);
  return s.tx(() => {
    const held = holdActive(s);
    check(!held, `Job not started: ${held ? holdReason(held) : ''}`, 4);
    return insertWaitingJob(s, role, kind, command, m, owner, estimate);
  });
}

export function validateJob(kind: string, command: string[], estimate: Estimate): void {
  name(kind);
  check(command.length > 0, 'Give the command after --, as in: sassato job run --kind benchmark -- node bench.mjs');
  check(estimate.load === undefined || ['more', 'same', 'less'].includes(estimate.load), '--load takes more, same or less');
  check(estimate.mem === undefined || (Number.isSafeInteger(estimate.mem) && estimate.mem > 0), '--mem takes megabytes as a whole number');
  if (estimate.version !== undefined) { check(estimate.version.length > 0 && estimate.version.length <= 200, '--job-version takes 1 to 200 characters'); safe(estimate.version); }
}

/** Call only in the transaction that admits an authenticated role or claims its booking. */
export function insertWaitingJob(s: Store, role: string, kind: string, command: string[], m: Machine, owner: number, estimate: Estimate): number {
  const need = needOf(s, kind, m.cores, estimate);
  // The command line is kept for job list; one that looks like it holds a secret keeps its program only.
  let shown = command.join(' ').slice(0, 500);
  try { safe(shown); } catch { shown = `${basename(command[0])} …`; }
  return s.run(
    "INSERT INTO jobs(workspace_id,role,kind,version,command,status,need_mb,cpu_need,margin,measured_mb,load_estimate,mem_estimate,pid,process_start,runner_ns,created_at) VALUES(?,?,?,?,?,'waiting',?,?,?,?,?,?,?,?,?,?)",
    s.ws, role, kind, estimate.version ?? null, shown, need.mb, need.cpus, need.margin, need.measured, estimate.load ?? null, estimate.mem ?? null, owner, processIdentity(owner), namespaces() ?? null, now()).lastInsertRowid;
}

let scopeWorks: boolean | undefined;
/** A systemd user scope per job gives exact peak memory and CPU; without one, /proc is sampled. */
function canScope(): boolean {
  if (process.env.SASSATO_JOB_SCOPE === '0' || process.platform !== 'linux') return false;
  scopeWorks ??= spawnSync('systemd-run', ['--user', '--scope', '-q', 'true'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
  return scopeWorks;
}

function readNumber(path: string): number | null {
  try { return Number(readFileSync(path, 'utf8').trim()); } catch { return null; }
}
function commandOf(pid: number): string {
  try { return basename(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] || '?'); } catch { return '?'; }
}
/** The parent pid from a /proc/PID/stat line; the command name in it may hold spaces or ")". */
export function parentOfStat(stat: string): number {
  return Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[1]);
}
/** Who a process answers to: its parent, and theirs, as `pid name` (the program's name only, never its
 *  arguments, which may hold secrets), nearest first. Ancestry, not the sender: Node cannot read who sent a signal. */
export function callersOf(pid: number, depth = 3): string[] {
  const out: string[] = [];
  for (let at = pid; out.length < depth;) {
    let parent: number;
    try { parent = parentOfStat(readFileSync(`/proc/${at}/stat`, 'utf8')); } catch { break; }
    if (!parent) break;
    // The executable's own name: argv[0] can be rewritten by the process and may hold arguments.
    let exe = '?';
    try { exe = basename(readlinkSync(`/proc/${parent}/exe`)).replace(/ \(deleted\)$/, '').replace(/[^\x21-\x7e]/g, '?'); } catch { /* not ours to read */ }
    out.push(`${parent} ${exe}`);
    if (parent === 1) break;
    at = parent;
  }
  return out;
}
/** An orphan as recorded: its start tells it from a later process with the same pid. */
function listed(pid: number) { return { pid, command: commandOf(pid), start: processIdentity(pid) ?? undefined, ns: namespaces() }; }
/** What a job's scope still holds, with everything below it; nothing only where the scope says so.
 *  A scope that holds something, or cannot be read, is never recorded as nothing. */
function leftInScope(cgroup: string): Orphan[] {
  if (cgroupEmpty(cgroup)) return [];
  const pids: number[] = [];
  let whole = true;
  const walk = (dir: string) => {
    try {
      pids.push(...readFileSync(`${dir}/cgroup.procs`, 'utf8').split('\n').filter(Boolean).map(Number));
      for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) walk(join(dir, entry.name));
    } catch { whole = false; }
  };
  walk(cgroup);
  // It may have emptied while it was walked, and a process may have ended since it was read: one
  // recorded with no start could never be proven gone before a restart.
  if (cgroupEmpty(cgroup)) return [];
  const orphans: Orphan[] = pids.map(listed).filter(o => o.start || !absent(o.pid));
  if (!whole || !orphans.length) orphans.push({ pid: 0, command: 'processes in its scope that could not be listed', ns: namespaces(), unlisted: true });
  return orphans;
}
/** The fallback's view of a job: its process group and every descendant of its first process. */
function treeOf(root: number): number[] {
  const parent = new Map<number, number>(), group = new Map<number, number>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      parent.set(Number(entry), Number(fields[1])); group.set(Number(entry), Number(fields[2]));
    } catch { /* gone between listing and reading */ }
  }
  const tree = new Set<number>([...group].filter(([, g]) => g === root).map(([pid]) => pid));
  for (const pid of parent.keys()) {
    for (let p = pid, hops = 0; p > 1 && hops < 64; p = parent.get(p) ?? 0, hops++) if (p === root) { tree.add(pid); break; }
  }
  return [...tree].filter(pid => existsSync(`/proc/${pid}`));
}
function sampleTree(pids: number[]): { mb: number; cpuS: number } {
  let bytes = 0, ticks = 0;
  for (const pid of pids) {
    try {
      bytes += Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      ticks += Number(f[11]) + Number(f[12]);
    } catch { /* exited */ }
  }
  return { mb: Math.ceil(bytes / MB), cpuS: ticks / 100 };
}

export interface RunOptions { kind: string; wait: boolean; command: string[]; estimate?: Estimate; log?: (line: string) => void; admitted?: (id:number)=>void }

/** The detached process owns the reservation, maintenance leases and measurements
 * from the start. Only the admission result crosses back to the invoking CLI. */
export async function startDetached(s:Store, options:RunOptions):Promise<number> {
  check(!s.relay && s.path!==':memory:', 'Detached jobs require a direct role and a file-backed database');
  const role=s.requireActor();
  const child=fork(new URL('./job-runner.js',import.meta.url),[],{
    detached:true,stdio:['ignore','ignore','ignore','ipc'],execArgv:[],
  });
  return new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('exit',()=>reject(new AppError('Job runner exited before reporting admission',4)));
    child.once('message',({id,code,error}:{id?:number;code:number;error?:string})=>{
      if(child.connected)child.disconnect();
      child.unref();
      if(error)reject(new AppError(error,code));
      else {console.log('J'+id);resolve(0);}
    });
    child.send({path:s.path,workspace:s.workspace,role,options});
  });
}

/** Jobs are machine-wide, so honor every configured workspace maintenance lock. */
function maintenanceVersion(s:Store):string {
  return JSON.stringify(s.all(`SELECT w.id,(SELECT max(e.id) FROM events e WHERE e.workspace_id=w.id AND e.entity IN ('attended-enrollment','supervisor-policy') AND e.action='configured') AS version FROM workspaces w ORDER BY w.id`));
}
export function maintenancePolicy(s:Store):{paths:string[];version:string} {
  return s.snapshot(()=>{
    const paths:string[]=[];
    // Jobs are machine-wide. Read only current enrollment per role and current
    // supervisor policy per workspace, outside the admission writer transaction.
    for(const workspace of s.all('SELECT id FROM workspaces ORDER BY id')) {
      const rows=s.all(`SELECT e.entity,e.detail FROM events e WHERE e.workspace_id=? AND e.action='configured' AND e.entity IN ('attended-enrollment','supervisor-policy')
        AND e.id=(SELECT max(n.id) FROM events n WHERE n.workspace_id=e.workspace_id AND n.entity=e.entity AND n.action=e.action AND (e.entity='supervisor-policy' OR n.entity_id=e.entity_id))`,workspace.id);
      for(const row of rows) {
        let detail:Row;try{detail=JSON.parse(row.detail);}catch{throw new AppError('Current supervisor maintenance policy is malformed; reconcile it before job admission',4);}
        const path=row.entity==='supervisor-policy'?detail?.policy?.maintenance_lock:detail?.maintenance_lock;
        check(typeof path==='string'&&path.length>0&&path.length<=4096&&isAbsolute(path)&&!/[\x00-\x1f]/.test(path),'Current supervisor maintenance lock must be an absolute path; reconcile it before job admission',4);
        paths.push(path);
      }
    }
    return {paths:[...new Set(paths)].sort(),version:maintenanceVersion(s)};
  });
}

/** Ask, wait if told to, run, measure, release. Resolves to the exit status to leave with. */
export async function runJob(s: Store, options: RunOptions): Promise<number> {
  let reported=false;
  for(;;){
    assertWorkAllowed(s,s.requireActor());
    const policy=maintenancePolicy(s),leases:SupervisorLease[]=[];
    let acquired=false;
    try {
      for(const path of policy.paths)leases.push(acquireSupervisorLock(path,'shared'));
      acquired=true;
      return await runProtectedJob(s,options,()=>{
        for(const lease of leases)lease.assertHeld();
        check(maintenanceVersion(s)===policy.version,'Supervisor maintenance policy changed before job admission; retry after reconciliation',4);
      });
    } catch(error) {
      if(acquired || !(error instanceof AppError) || !error.message.includes('lock is busy'))throw error;
      const log=options.log??((line:string)=>process.stderr.write(`sassato: ${line}\n`));
      if(!options.wait){log('Job not started: supervisor maintenance lock is busy');return REFUSED;}
      if(!reported){log('Job waits: supervisor maintenance lock is busy');reported=true;}
    } finally {for(const lease of leases.reverse())lease.close();}
    await new Promise(done=>setTimeout(done,SAMPLE_MS));
  }
}
async function runProtectedJob(s:Store,options:RunOptions,assertProtection:()=>void):Promise<number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`sassato: ${line}\n`));
  const id = s.tx(()=>{assertProtection();return enqueue(s, options.kind, options.command, machine(), process.pid, options.estimate);});
  let said = '';
  for (;;) {
    // The start is written in the same transaction that decided it, so no other job's decision falls between.
    const decision = s.tx(() => {
      releaseStale(s);
      assertProtection();
      const d = admit(s, id, machine());
      if (d.start) s.run("UPDATE jobs SET status='running',started_at=? WHERE id=?", now(), id);
      return d;
    });
    if (decision.start) break;
    if (decision.never || !options.wait) {
      s.tx(() => s.run("UPDATE jobs SET status='refused',reason=?,ended_at=? WHERE id=?", decision.reason, now(), id));
      log(`J${id} not started: ${decision.reason}`);
      return REFUSED;
    }
    if (decision.reason !== said) log(`J${id} waits: ${decision.reason}`);
    said = decision.reason;
    await new Promise(done => setTimeout(done, SAMPLE_MS));
  }
  options.admitted?.(id);
  if (said) log(`J${id} starts`);
  return runStartedJob(s, id, options);
}

/** A claimed booking supplies just its already-admitted job and owner. No work is admitted here. */
export async function runStartedJob(s: Store, id: number, options: RunOptions, claimedRole?: string): Promise<number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`sassato: ${line}\n`));
  const report = (line: string) => { try { log(line); } catch { /* Reporting cannot interrupt the job. */ } };
  const started = Date.now();
  const unit = `sassato-job-${id}-${process.pid}.scope`;
  const cgroup = canScope() ? `${CGROUPS}${systemdUnits.cgroup(unit)}` : null;
  const role = claimedRole ?? s.requireActor();
  // Publish the exact scope before launching, so admission can still see it if the sampler dies. Without one, publish that what
  // the job starts cannot all be followed: only a restart proves it gone, unless this runner sees the job to its end.
  const untracked: Orphan[] = cgroup ? [] : [{ pid: 0, command: 'processes of a job without a scope, which cannot all be followed', ns: namespaces(), unlisted: true }];
  const publish = (orphans: Orphan[]) => s.run("UPDATE jobs SET cgroup=?,orphans=? WHERE id=? AND status='running'", cgroup, orphans.length ? JSON.stringify(orphans) : null, id).changes;
  await retryBusy(() => withoutBusyWait(s.db, () => s.tx(() => {
    assertWorkAllowed(s, role);
    check(publish(untracked) === 1, `J${id} lost its booking before its start`, 4);
  })));
  let child: ChildProcess;
  try {
    assertWorkAllowed(s, role);
    child = cgroup
      ? spawn('systemd-run', ['--user', '--scope', '-q', '--slice=app.slice', `--unit=${unit}`, '--', ...options.command], { stdio: 'inherit' })
      : spawn(options.command[0], options.command.slice(1), { stdio: 'inherit', detached: true });
  } catch (error) {
    // Nothing was launched, so nothing may be left.
    if (!cgroup) await retryBusy(() => withoutBusyWait(s.db, () => publish([])));
    throw error;
  }
  const exited = new Promise<number>(done => {
    child.once('error', error => { report(`J${id} could not start ${options.command[0]}: ${error.message}`); done(127); });
    child.once('exit', (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
  // A signal goes on first. A failing log or a locked database never delays its forwarding.
  const signalJob = (signal: NodeJS.Signals): string => {
    try {
      if (cgroup && spawnSync('systemctl', ['--user', 'kill', `--signal=${signal}`, unit], { stdio: 'ignore', timeout: 5000 }).status === 0) return 'the whole job (its scope)';
      if (!cgroup && child.pid) { process.kill(-child.pid, signal); return 'the whole job (its process group)'; }
      child.kill(signal);
      return "the job's first process only (the scope refused it)";
    } catch (error) { return `nobody (${error instanceof Error ? error.message : String(error)})`; }
  };
  // Its first process by name, for whoever looks for what is left. The word above holds without it.
  if (!cgroup && child.pid) try { const first = listed(child.pid); withoutBusyWait(s.db, () => publish([...untracked, first])); } catch { /* best effort */ }
  const caller = callersOf(process.pid).join(' < ') || '?';
  let signalReason: string | undefined, measuring = true;
  const forward = (signal: NodeJS.Signals) => () => {
    if (!measuring) return;
    const target = signalJob(signal);
    const said = `got ${signal} at ${now()}, passed to ${target}; job run started under ${caller}; parent now ${callersOf(process.pid, 1)[0] ?? '?'}`;
    signalReason = said;
    report(`J${id} ${said}`);
    try { withoutBusyWait(s.db, () => s.run('UPDATE jobs SET reason=? WHERE id=?', said, id)); } catch { /* the report is best effort */ }
  };
  const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(signal => [signal, forward(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);

  let peak = 0, current = 0, cpu = 0, written = 0, cgroupPeak = 0, missed = false;
  let fault: string | undefined;
  let interrupt!: () => void;
  const failed = new Promise<null>(done => { interrupt = () => done(null); });
  const sample = () => {
    try {
      if (cgroup) {
        // Page cache is reclaimable. Keep the kernel's full peak in the separate cgroup statistic.
        const total = readNumber(`${cgroup}/memory.current`), high = readNumber(`${cgroup}/memory.peak`);
        const stat = (() => { try { return readFileSync(`${cgroup}/memory.stat`, 'utf8'); } catch { return ''; } })();
        const file = (key: string) => Number(new RegExp(`^${key} (\\d+)`, 'm').exec(stat)?.[1] ?? 0);
        if (total !== null) current = Math.ceil(Math.max(0, total - file('active_file') - file('inactive_file')) / MB);
        if (high !== null) cgroupPeak = Math.max(cgroupPeak, Math.ceil(high / MB));
        const usage = /usage_usec (\d+)/.exec((() => { try { return readFileSync(`${cgroup}/cpu.stat`, 'utf8'); } catch { return ''; } })())?.[1];
        if (usage) cpu = Math.max(cpu, Number(usage) / 1e6);
      } else if (child.pid) {
        const seen = sampleTree(treeOf(child.pid));
        current = seen.mb;
        cpu = Math.max(cpu, seen.cpuS);
      }
      peak = Math.max(peak, current);
      if (Date.now() - written < 5000) return;
      withoutBusyWait(s.db, () => s.run("UPDATE jobs SET current_mb=?,peak_mb=? WHERE id=? AND status='running'", current, peak, id));
      written = Date.now();
      missed = false;
    } catch (error) {
      if (isSqliteBusy(error)) {
        if (!missed) report(`J${id} skipped a measurement while the database was busy; the job keeps its booking`);
        missed = true;
      } else {
        fault = 'job sampling failed';
        const message = String((error as Error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 300);
        try { safe(message); if (message) fault += `: ${message}`; } catch { /* Keep the generic reason. */ }
        interrupt();
      }
    }
  };
  const initial = setTimeout(sample, 200);
  const timer = setInterval(sample, SAMPLE_MS);
  const leftovers = (): Orphan[] => cgroup ? leftInScope(cgroup) : child.pid ? treeOf(child.pid).map(listed) : [];
  try {
    let status = await Promise.race([exited, failed]);
    clearTimeout(initial);
    clearInterval(timer);
    if (!fault) sample();
    // A detached claim has passed the gate regardless of its measurement kind.
    const gated = options.kind === 'gate' || claimedRole !== undefined;
    const stop = fault ?? (gated && status ? `gate exited with status ${status}` : undefined);
    if (stop) {
      report(`J${id} ${stop}; stopping the job`);
      signalJob('SIGKILL');
      // A scope may still be starting. End its launcher too, then check the recorded scope.
      if (cgroup) child.kill('SIGKILL');
      await exited;
      const deadline = Date.now() + DRAIN_MS;
      while (leftovers().length && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
    }
    status = fault ? 1 : status ?? 1;
    const orphans = leftovers();
    // Only the outcome write remains. A late signal must not target a reused process group.
    measuring = false;
    const named = orphans.filter(o => !o.unlisted);
    if (named.length) report(`J${id} left ${named.length} process${named.length === 1 ? '' : 'es'} running: ${named.map(o => `${o.pid} (${o.command})`).join(', ')}`);
    if (named.length < orphans.length) report(`J${id}: its scope holds or may hold processes that could not be listed; it counts as running until proven empty`);
    await retryBusy(() => withoutBusyWait(s.db, () => s.tx(() => {
      const finished = s.run("UPDATE jobs SET status='done',exit_code=?,current_mb=0,peak_mb=?,cgroup_peak_mb=?,cpu_s=?,wall_s=?,orphans=?,reason=coalesce(?,reason),ended_at=? WHERE id=? AND status='running'",
        status, peak || null, cgroupPeak || null, Math.round(cpu * 10) / 10, Math.round((Date.now() - started) / 100) / 10,
        orphans.length ? JSON.stringify(orphans) : null, fault ?? signalReason ?? null, now(), id);
      if (!finished.changes) return;
      const detail = { id: 'J'+id, exit_code: status, ...(fault ? { reason: fault } : {}) };
      if (claimedRole) {
        s.run(`INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at)
          SELECT workspace_id,'job',role,role,'finished',?,ended_at FROM jobs WHERE id=? AND role=?`,
          JSON.stringify(detail), id, claimedRole);
      } else s.event('job', s.requireActor(), 'finished', detail);
    })));
    return status;
  } finally {
    clearTimeout(initial);
    clearInterval(timer);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

const shown = (row: Row) => ({
  id: `J${row.id}`, kind: row.kind, role: row.role, status: runnerGone(row) ? `${row.status} (owner gone)` : row.status,
  need_mb: row.need_mb, cpu_need: row.cpu_need, current_mb: row.current_mb, peak_mb: row.peak_mb,
  since: row.started_at ?? row.created_at, command: row.command,
});
/** Jobs that are still busy on this machine, and the room left for the next one. */
export function listJobs(s: Store): Row {
  const m = machine();
  const open = s.all(`SELECT *, (${leftOrphans}) AS has_orphans FROM jobs WHERE ${countedJobs} ORDER BY status DESC,id`)
    .filter(row => row.status !== 'running' || !runnerGone(row) ||
      (!earlierBoot(row.process_start) && (row.cgroup ? !cgroupEmpty(row.cgroup) : !!row.orphans)));
  const growth = growthOf(open.filter(r => r.status === 'running'));
  const jobs = open.map(row => ({ ...shown(row), ...(row.has_orphans ? { leftover_processes: true } : {}) }));
  const at = Date.now();
  const bookings = s.all(`SELECT b.id,b.role,b.job_id,coalesce(j.status,b.status) AS status,b.reason,
      b.expires_at,b.dispatch_pid,b.dispatch_start,b.dispatch_ns
    FROM job_bookings b LEFT JOIN jobs j ON j.id=b.job_id
    WHERE b.workspace_id=? ORDER BY b.created_at DESC LIMIT 10`, s.ws)
    .map(({ id, role, job_id, status, reason, ...dispatch }) => {
      const refusal = status === 'waiting' ? waitingBookingRefusal(dispatch, at) : undefined;
      return { id, role, job_id, status: refusal ? 'refused' : status, reason: refusal ?? reason };
    });
  return { jobs, bookings, available_mb: m.availableMb, room_mb: m.availableMb - growth - m.reserveMb, reserve_mb: m.reserveMb, cores: m.cores };
}

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
/**
 * Per kind and version: finished runs, their memory, CPU and time, what the next run will ask for,
 * and how good the needs were (the peak as a share of the need it asked for, and how many passed it).
 */
export function jobStats(s: Store): Row[] {
  const cores = machine().cores;
  const groups = s.all('SELECT kind,version,min(id) first FROM jobs GROUP BY kind,version ORDER BY kind,first');
  return groups.map(({ kind, version }) => {
    const all = s.all('SELECT * FROM jobs WHERE kind=? AND version IS ?', kind, version);
    const runs = all.filter(r => r.status === 'done');
    const peaks = runs.map(r => r.peak_mb).filter(v => v !== null);
    const measured = runs.filter(r => r.peak_mb !== null && r.need_mb > 0);
    const need = needOf(s, kind, cores, version === null ? {} : { version });
    return {
      kind, version, runs: runs.length, failed: runs.filter(r => r.exit_code !== 0).length,
      median_peak_mb: median(peaks), peak_mb: peaks.length ? Math.max(...peaks) : null,
      median_cpu_s: median(runs.map(r => r.cpu_s).filter(v => v !== null)), median_wall_s: median(runs.map(r => r.wall_s).filter(v => v !== null)),
      median_peak_of_need: median(measured.map(r => Math.round(r.peak_mb / r.need_mb * 100) / 100)),
      over_need: measured.filter(r => r.peak_mb > r.need_mb).length,
      estimates: { more: runs.filter(r => r.load_estimate === 'more').length, same: runs.filter(r => r.load_estimate === 'same').length, less: runs.filter(r => r.load_estimate === 'less').length, mem: runs.filter(r => r.mem_estimate !== null).length },
      next_need_mb: need.mb, next_cpus: need.cpus,
      refused: all.filter(r => r.status === 'refused').length, released: all.filter(r => r.status === 'released').length,
    };
  });
}
