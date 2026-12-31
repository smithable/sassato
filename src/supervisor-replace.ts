// T2228 step 2a: what a same-role replacement would need. Nothing here signals, spawns or writes; the actuation
// (step 2b, supervisor-successor.ts) is behind its own human-only flag. Each read is a value or 'unreadable';
// anything unreadable, held or unknown makes the answer "stands down because X" (M9187 and M9207).
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Row, Store } from './storage.js';
import { processIdentity, sessionState } from './coordination.js';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { getNotificationProgress } from './notification-progress.js';
import { recaptureFixtureConfiguration, supervisorDigest as digest } from './supervisor-snapshot.js';
import { processObservation } from './attended.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { positivelyGone } from './supervisor-monitor.js';
import { endsAtReady, idleRequest } from './supervisor-idle.js';
import { underWorkers } from './workspace-settings.js';
import { WAITING_TASK_SQL } from './task-readiness.js';
import { now } from './errors.js';
import type { Look } from './supervisor-service.js';

export type Unreadable = 'unreadable';
/** T5100: the two reads that start processes (python once, git several times) are not made for a live generation that has not written ready. */
const NOT_READ = 'not read: no ready record yet';
type NotRead = typeof NOT_READ;

/** Every read behind a replacement, each logged with its value so a week of logs shows how often it would act and why not. */
export interface Reads {
  role: string;
  launched: { generation: number; state: string; external_id: string | null } | 'not launched by the supervisor' | Unreadable;
  checkpoint: 'saved this generation' | 'none this generation' | Unreadable; // a checkpoint event after this generation's launch, not a WIP write
  waiter: 'ended this generation, none open' | 'armed, open or unknown' | Unreadable;
  boundary: 'acknowledged with a saved checkpoint' | 'proven gone' | 'not at a boundary' | Unreadable;
  descendants: number | Unreadable | NotRead; // live processes of the worker's group beyond its leader, plus its parent-tree descendants outside the group
  jobs: number; // sassato jobs waiting or running for the role
  locks: string[] | Unreadable; // protected lock files held now
  stop: boolean;
  matches: { owner: boolean; checkout: boolean; dirty: boolean; configuration: boolean; cursor: boolean } | Unreadable | NotRead;
  holding?: string[] | Unreadable; // held tasks the signal guard would refuse on, each with its state (T3664)
}
export interface Replacement { verdict: 'would replace' | 'stands down'; because: string[]; planned: boolean }

const readOr = <T>(fn: () => T): T | Unreadable => { try { return fn(); } catch { return 'unreadable'; } };

/** The stored configuration against the role's settings now, without starting the provider: its --version is left out here (2b's launch path checks it). */
function liveConfiguration(s: Store, role: string, stored: Row): boolean {
  const r = s.role(role);
  const now = { provider: r.provider, model: r.model, effort: r.reasoning_effort, sandbox: r.sandbox_mode, approval: r.approval_policy, permission_mode: r.permission_mode, cwd: realpathSync(r.working_dir) };
  return (Object.keys(now) as (keyof typeof now)[]).every((k) => digest(now[k]) === digest(stored[k]));
}

/** The events that start a generation: the attended probe's and the fixture controller's (a transition row can serve several generations, so each event is matched by its generation). */
const LAUNCH_EVENTS = "('attended-launch-intent','launch-intent','fixture-replacement-intent','fixture-startup-retry-intent')";

/**
 * A generation's anchor is the id of its launch-intent event, not a time: ids only grow, so an event with a higher id was
 * written after the launch. Exact for this generation because a successor is launched only after the predecessor's exit is
 * verified (a predecessor still alive could write as the same role; docs/supervisor.md says so).
 */
export function launchAnchor(s: Store, workerId: string, generation: number): number {
  const e = s.get(`SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='managed-transition' AND action IN ${LAUNCH_EVENTS}
    AND entity_id IN (SELECT id FROM managed_transitions WHERE worker_id=?) AND json_extract(detail,'$.generation')=?`, s.ws, workerId, generation);
  if (!e || !Number.isInteger(e.id)) throw new Error('no launch event');
  return e.id as number;
}

/**
 * Whether this generation's waiter has ended with none left open. An end counts only after a waiter was armed by this
 * generation (an armed event above the anchor), so a late end of a predecessor's waiter is not taken for this one's.
 */
export function generationWaiter(s: Store, role: string, anchor: number | Unreadable, latest: Look['waiter']): Reads['waiter'] {
  const read = readOr(() => {
    if (typeof anchor !== 'number') throw new Error('no launch event');
    const last = (action: string) => s.get("SELECT id FROM events WHERE workspace_id=? AND entity_id=? AND entity='waiter' AND action=? ORDER BY id DESC LIMIT 1", s.ws, role, action)?.id as number | undefined;
    const armed = last('armed') ?? 0, ended = last('ended') ?? 0;
    const open = s.all('SELECT pid,process_start FROM supervisor_waiters WHERE role=? AND ended_at IS NULL', role).filter((r: Row) => !positivelyGone(r.pid, r.process_start)).length;
    return armed > anchor && ended > armed && open === 0 && latest === 'ended';
  });
  return read === 'unreadable' ? 'unreadable' : read ? 'ended this generation, none open' : 'armed, open or unknown';
}

/**
 * A Codex generation arms no waiter: its launcher's watch is the waiter, and it ends on the generation's own ready record
 * (launch-watch.ts, `ended` with reason handover). It counts when it names this generation, comes after the launch, and no
 * enrollment was opened after it (T3136).
 */
export function codexWatchEnded(s: Store, role: string, generation: number, anchor: number | Unreadable): Reads['waiter'] {
  const read = readOr(() => {
    if (typeof anchor !== 'number') throw new Error('no launch event');
    const ended = s.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='watch-dispatch' AND entity_id=? AND action='ended' ORDER BY id DESC LIMIT 1", s.ws, role);
    if (!ended || ended.id <= anchor) return false;
    const detail = JSON.parse(ended.detail) as Row;
    if (detail.reason !== 'handover' || detail.generation !== generation) return false;
    return !s.get("SELECT id FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? AND action='opened' AND id>? LIMIT 1", s.ws, role, ended.id);
  });
  return read === 'unreadable' ? 'unreadable' : read ? 'ended this generation, none open' : 'armed, open or unknown';
}

/** A process row of the observation helper (bin/attended-process.py). */
interface ProcessRow { pid: number; parent: number; start: string }
const readLink = (path: string): string | undefined => { try { return readlinkSync(path); } catch { return undefined; } };
const readArgs = (pid: number): string[] | undefined => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0$/, '').split('\0'); } catch { return undefined; } };
/**
 * A Codex generation's own processes, which live as long as it does: the app server its bootstrap recorded (pid and start),
 * and the one code-mode host that app server starts, a direct child whose executable is codex-code-mode-host beside the app
 * server's own and whose arguments are exactly that host's. Nothing else is left out: a command the worker runs is a child
 * of one of them and still counts (T3136).
 */
export function codexOwnProcesses(server: { pid: number; start: string } | undefined, rows: ProcessRow[], io: { identity: (pid: number) => string | null; exe: (pid: number) => string | undefined; args: (pid: number) => string[] | undefined } = { identity: processIdentity, exe: (pid) => readLink(`/proc/${pid}/exe`), args: readArgs }): Set<number> {
  const own = new Set<number>();
  if (!server || !Number.isSafeInteger(server.pid) || typeof server.start !== 'string' || io.identity(server.pid) !== server.start) return own;
  const row = rows.find((r) => r.pid === server.pid && server.start.endsWith(`:${r.start}`));
  if (row) own.add(row.pid);
  const exe = io.exe(server.pid);
  if (!exe) return own;
  const host = join(dirname(exe), 'codex-code-mode-host');
  const hosts = rows.filter((r) => r.parent === server.pid && io.exe(r.pid) === host && JSON.stringify(io.args(r.pid)?.slice(1)) === JSON.stringify(['--listen', 'grpc+stdio://']));
  if (hosts.length === 1) own.add(hosts[0].pid);
  return own;
}

/**
 * Which tasks the worker holds and in what state, not their versions: another role's note after ready changes a version and
 * nothing the next generation takes over; a task that left the worker, was closed or changed state still differs (T3136).
 */
export function sameHeld(now: Row[], recorded: unknown): boolean {
  const held = (rows: Row[]) => rows.map((r) => ({ id: r.id, status: r.status, owner: r.owner }));
  return Array.isArray(recorded) && digest(held(now)) === digest(held(recorded));
}

/**
 * T3664: the held tasks the guard just before the signal refuses on (bin/attended-process.py), each with its state: every
 * task the role holds must be doing or in review and not human-only. Read at ready and at the replacement read, so that a
 * worker is told while it can still act, and the role is not blocked at the signal. T4727: a finish that was asked of a name
 * under the workers setting leaves its parked tasks to the name, and those that cannot be started yet (T6822); no successor
 * takes them over.
 */
export function unfitHeld(s: Store, role: string): string[] {
  const w = underWorkers(s, role) ? s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role) : undefined;
  const ends = !!w && (!!idleRequest(s, w) || endsAtReady(s, w));
  return s.all(`SELECT id,status,human_only FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('open','doing','review','blocked')
    AND status!=? AND (status NOT IN ('doing','review') OR human_only!=0)${ends ? ` AND NOT ${WAITING_TASK_SQL}` : ''} ORDER BY +id`, s.ws, role, ends ? 'blocked' : '', ...(ends ? [now()] : []))
    .map((t: Row) => `T${t.id} is ${t.status}${t.human_only ? ', human-only' : ''}`);
}

// T5100: the live states by name and ORDER BY +id, so that tasks_owner is used: by id SQLite reads every task to save a sort.
/** Owner, checkout, dirty state, configuration and cursor now, each against the generation's record. */
export function recordMatches(s: Store, role: string, ctx: Row): Exclude<Reads['matches'], Unreadable | NotRead> {
  const identity = inspectCheckout(s, ctx.checkout_id, ctx.working_dir);
  const owned = s.all("SELECT id,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('open','doing','review','blocked') ORDER BY +id", s.ws, role);
  return {
    owner: sameHeld(owned, ctx.task_versions),
    checkout: digest(identity) === digest(ctx.identity),
    dirty: digest(dirtyManifest(identity.checkout_root)) === digest(ctx.manifest),
    configuration: ctx.evidence_kind === 'fixture-only' ? digest(recaptureFixtureConfiguration(s, role, ctx.configuration)) === digest(ctx.configuration) : liveConfiguration(s, role, ctx.configuration),
    cursor: digest(getNotificationProgress(s, role)) === digest(ctx.notification_progress),
  };
}

/** The reads, from sassato and process information only: no state of the service's own. */
export function readReplacement(s: Store, role: string, look: Look, locks: string[] | Unreadable, lockFilesConfigured: boolean, retiring = false): Reads {
  const policy = readOr(() => getSupervisorPolicy(s));
  const w = readOr(() => s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role));
  const mine = w && w !== 'unreadable' && policy && policy !== 'unreadable' && policy.controller_id && w.controller_id === policy.controller_id ? w : undefined;
  const ctx = mine ? readOr(() => {
    // The fixture protocol keeps the snapshot taken at readiness on the draining transition; the worker row keeps the launch's.
    const ready = ['ready', 'retiring'].includes(mine.state)
      ? s.get("SELECT json_extract(payload,'$.ready_context') AS context FROM managed_transitions WHERE worker_id=? AND generation=? AND state IN ('ready','retiring') ORDER BY rowid DESC LIMIT 1", mine.id, mine.generation) : undefined;
    const c = JSON.parse(ready?.context ?? mine.context) as Row;
    for (const key of ['checkout_id', 'working_dir', 'identity', 'manifest', 'task_versions', 'notification_progress', 'configuration', 'configuration_digest'])
      if (c[key] === undefined || c[key] === null) throw new Error(`launch record lacks ${key}`);
    return c;
  }) : undefined;
  const identified = mine && Number.isSafeInteger(mine.pid) && mine.pid > 1 && typeof mine.process_start === 'string' && mine.process_start !== '';
  const anchor = mine ? readOr(() => launchAnchor(s, mine.id, mine.generation)) : 'unreadable';
  const after = (where: string) => readOr(() => {
    if (typeof anchor !== 'number') throw new Error('no launch event');
    const e = s.get(`SELECT id FROM events WHERE workspace_id=? AND entity_id=? AND ${where} ORDER BY id DESC LIMIT 1`, s.ws, role);
    return e !== undefined && e.id > anchor;
  });
  const savedEvent = !mine ? 'unreadable' : after("entity='checkpoint' AND action='saved'");
  const checkpoint: Reads['checkpoint'] = savedEvent === 'unreadable' ? 'unreadable' : savedEvent ? 'saved this generation' : 'none this generation';
  const waiter: Reads['waiter'] = !mine ? 'unreadable' : mine.provider === 'codex' ? codexWatchEnded(s, role, mine.generation, anchor) : generationWaiter(s, role, anchor, look.waiter);

  const launched: Reads['launched'] = w === 'unreadable' || policy === 'unreadable' ? 'unreadable'
    : mine ? { generation: mine.generation, state: mine.state, external_id: mine.external_id ?? null } : 'not launched by the supervisor';
  const gone = identified ? readOr(() => sessionState({ pid: mine.pid, process_start: mine.process_start, ended_at: null }) === 'stale') : 'unreadable';
  const boundary: Reads['boundary'] = !mine || gone === 'unreadable' ? 'unreadable'
    : gone ? 'proven gone'
      : (mine.state === 'ready' || (retiring && mine.state === 'retiring')) && checkpoint === 'saved this generation' && waiter === 'ended this generation, none open' ? 'acknowledged with a saved checkpoint' : 'not at a boundary';
  // Such a worker is at no boundary, so the answer stands down whatever these two say.
  const early = boundary === 'not at a boundary' && !['ready', 'retiring'].includes(mine!.state);
  const descendants: Reads['descendants'] = early ? NOT_READ : identified ? readOr(() => {
    const observed = processObservation(mine);
    // With the leader gone a setsid child is reparented and no longer descends from it by parent: nothing here can then say
    // there is none, so the read is unknown (a marker inherited by the whole tree is 2b-ii's).
    if (!(observed as Row).leader || ['Z', 'X'].includes(((observed as Row).leader as Row).state)) throw new Error('the leader has exited: descendants by parent are no longer traceable');
    let members = observed.live_members as Row[];
    if (!Array.isArray(members)) throw new Error('membership unknown');
    let outside = (observed as Row).outside_group as Row[];
    if (!Array.isArray(outside)) throw new Error('descendants by parent unknown');
    if (mine.provider === 'codex') {
      const t = s.get('SELECT payload FROM managed_transitions WHERE worker_id=? AND generation=? AND bootstrap_pid IS NOT NULL ORDER BY rowid DESC LIMIT 1', mine.id, mine.generation);
      const own = codexOwnProcesses(t ? JSON.parse(t.payload).codex_app_server : undefined, [...members, ...outside] as unknown as ProcessRow[]);
      members = members.filter((m) => !own.has(m.pid)); outside = outside.filter((m) => !own.has(m.pid));
    }
    // The helper names a process's start alone; the worker's record is "boot:start" (the helper has checked the boot).
    const others = members.filter((m) => !(m.pid === mine.pid && mine.process_start.endsWith(`:${m.start}`))).length + outside.length;
    if (!others && gone === false && members.length === 0) throw new Error('a live leader is missing from its own group');
    return others;
  }) : 'unreadable';
  const matches: Reads['matches'] = early ? NOT_READ : !mine || !ctx || ctx === 'unreadable' ? 'unreadable' : readOr(() => recordMatches(s, role, ctx));
  const holding = readOr(() => unfitHeld(s, role));
  return { role, launched, checkpoint, waiter, boundary, descendants, holding, jobs: look.jobs, locks: locks !== 'unreadable' && !lockFilesConfigured ? 'unreadable' : locks, stop: look.stop, matches };
}

/** Pure: the answer from the reads. Nothing unreadable, held or unknown passes. */
export function decideReplacement(r: Reads): Replacement {
  const because: string[] = [];
  const known = (r.launched as unknown) !== undefined && (r.boundary === 'acknowledged with a saved checkpoint' || r.boundary === 'proven gone' || r.boundary === 'not at a boundary' || r.boundary === 'unreadable');
  if (!known) because.push('the launch record or boundary read is missing');
  // Only the boundary's own refusal excuses a read that was not made; anywhere else it is a missing read.
  const early = r.boundary === 'not at a boundary';
  if (r.stop !== false) because.push('a STOP is active or unknown');
  if (r.launched === 'unreadable') because.push('the role’s launch record is unreadable');
  else if (r.launched === 'not launched by the supervisor') because.push('the session was not launched by the supervisor');
  if (r.boundary === 'unreadable') because.push('the boundary cannot be read');
  else if (r.boundary === 'not at a boundary') because.push('the worker has not acknowledged a boundary with a saved checkpoint');
  if (r.descendants === 'unreadable' || (r.descendants === NOT_READ && !early)) because.push('the worker’s process group cannot be read');
  else if (r.descendants !== NOT_READ && (!Number.isInteger(r.descendants) || (r.descendants as number) !== 0)) because.push(`${r.descendants} live descendant(s) of the recorded process`);
  if (r.jobs !== 0) because.push(`${r.jobs} sassato job(s) waiting or running for the role`);
  if (r.locks === 'unreadable' || !Array.isArray(r.locks)) because.push('the lock table cannot be read, or no lock file is named');
  else if (r.locks.length) because.push(`protected lock(s) held: ${r.locks.join(', ')}`);
  if (!r.matches || r.matches === 'unreadable' || (r.matches === NOT_READ && !early)) because.push('owner, checkout, dirty state, configuration or cursor cannot be read');
  else if (r.matches !== NOT_READ) for (const k of ['owner', 'checkout', 'dirty', 'configuration', 'cursor'] as const) if (r.matches[k] !== true) because.push(`${k} differs from the launch record or cannot be read`);
  if (r.holding === 'unreadable') because.push('the held tasks cannot be read');
  else if (r.holding?.length) because.push(`a held task would stop the replacement: ${r.holding.join('; ')}`);
  if (r.boundary !== 'acknowledged with a saved checkpoint' && r.boundary !== 'proven gone' && r.boundary !== 'not at a boundary' && r.boundary !== 'unreadable') because.push('the boundary read is not one of the known answers');
  const planned = r.boundary === 'acknowledged with a saved checkpoint';
  return because.length ? { verdict: 'stands down', because, planned } : { verdict: 'would replace', because, planned };
}
