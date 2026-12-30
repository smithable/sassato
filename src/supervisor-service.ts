import { publishRelease, releaseWait } from './supervisor-release.js';
import { currentPing, missedPings, pingDelivered } from './supervisor-notices.js';
import { ownBuildInfo } from './install-hold.js';
// The observer keeps no lifecycle state. An acting service publishes its loaded release for separate readers.
// every round rebuilds its picture from sassato and process information, decides, acts through sassato's own writes
// (a ping, a mail, a stall report that travels the nudge chain) and writes what it saw and did to a log that is output
// only and never read back. It starts, ends and replaces no session; its protected-job locks are read, never taken.
import type { Room } from './supervisor-next.js';
import { usageRound } from './usage-readings.js';
import { proposalRound } from './worker-proposal.js';
import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Store, Row } from './storage.js';
import { check, fail } from './errors.js';
import { send, sessionState } from './coordination.js';
import { activeStop } from './control.js';
import { searchLog } from './log-search.js';
import { readOnce } from './supervisor-placement.js';
import { nudgeWork, OWN_WRITE, stalledWork, type StalledWork } from './mail-wait.js';
import { lasted, quietAt, reportStall } from './stalls.js';
import { observeWake, requestSupervisorPing, PING_DEADLINE_MS } from './supervisor-monitor.js';
import { nudgePace, roleNudged, workspaceSettings } from './workspace-settings.js';
import { decideReplacement, launchAnchor, readReplacement } from './supervisor-replace.js';
import { lateHandover, reportLateHandover, type LateHandover } from './supervisor-handover.js';
import type { UnitHost } from './supervisor-unit.js';
import { countBusyJobs, settleOrphans } from './jobs.js';
import { reapJobBookings } from './job-bookings.js';
import { currentRetirement } from './supervisor-sessions.js';

const MINUTE = 60_000;
/** A role with ready work is asked to save a checkpoint when its last one is older than this, once an hour. */
export const CHECKPOINT_ASK_MINUTES = 60;
export const LOG_CAP_BYTES = 5 * 1024 * 1024;

export interface Look extends StalledWork {
  role: string; at: string;
  session: 'running' | 'stale' | 'ended' | 'unknown' | 'none'; pid: number | null;
  waiter: 'boot-cleanup' | 'armed' | 'ended' | 'gone' | 'unknown' | 'none';
  last_write: string | null; checkpoint_minutes: number | null;
  tasks: number; unread: number; ready: number; jobs: number;
  ping: 'none' | 'pending' | 'overdue' | 'acknowledged' | 'late';
  /** T5985: pings the session was given and let pass since its last write; and when the current one was asked, while no wake has given it. */
  missed?: number; unseen?: string;
  nudged: boolean; stop: boolean; quiet: boolean; silent_enough: boolean; locks: string[];
  /** T4192: the role's record was retired on purpose and nothing of it has started since. Absent means not retired. */
  retired?: boolean;
}
export type Verdict = 'stalled' | 'stand-down' | 'ok' | 'busy' | 'pending' | 'nudge' | 'unanswered' | 'dead' | 'unverifiable';
export type Act = 'ping' | 'ask-checkpoint' | 'report' | 'report-waiter';
export interface Decision { verdict: Verdict; reason: string; acts: Act[] }

/** The decision from one look: pure, so that every verdict has a table row in the tests. Dead is proof (the recorded
 * process is gone); a live process that does not answer is unanswered, never dead; what cannot be read is unverifiable. */
export function decide(look: Look, nudgeMinutes: number): Decision {
  if (look.stop) return { verdict: 'stand-down', reason: 'a STOP is active', acts: [] };
  if (!nudgeMinutes) return { verdict: 'stand-down', reason: 'nudging is off (nudge_minutes 0)', acts: [] };
  if (!look.nudged) return { verdict: 'stand-down', reason: 'nudging is off for this role (nudge_off)', acts: [] };
  // A worker ended on purpose is no alarm: its dead session and its last waiter are what a retirement leaves (T4192).
  if (look.retired) return { verdict: 'stand-down', reason: 'the role was retired and nothing of it has started since', acts: [] };
  const decision = decideSession(look);
  if (look.waiter === 'gone' && !look.quiet) decision.acts.push('report-waiter');
  return decision;
}

function decideSession(look: Look): Decision {
  // Unassigned picks and ordinary mail must not trigger the wrong kind of intervention.
  const ready = look.session === 'running' ? look.ready : look.tasks + look.unread, mute = look.ping === 'overdue' || !!look.missed;
  if (look.dropped_dependency && look.session === 'running' && !look.jobs && !look.quiet && !mute) {
    const { task, prerequisite } = look.dropped_dependency;
    return { verdict: 'stalled', reason: `${task} still blocked by dropped prerequisite ${prerequisite}, reconcile before proceeding`, acts: ['report'] };
  }
  if (!ready) return { verdict: 'ok', reason: 'no ready work', acts: [] };
  if (look.session === 'stale')
    return { verdict: 'dead', reason: `the recorded process is gone (session ${look.session}) with ${ready} waiting item(s)`, acts: ['report'] };
  if (look.quiet) return { verdict: 'ok', reason: 'quiet hours', acts: [] };
  if (look.stalled_task && look.session === 'running' && !look.jobs && !mute)
    return { verdict: 'stalled', reason: `responsive but no task progress for 30 minutes, next ${look.stalled_task}`, acts: look.ping === 'none' ? ['ping', 'report'] : ['report'] };
  if (!look.silent_enough) return { verdict: 'ok', reason: 'wrote within the nudge time', acts: [] };
  if (look.session === 'ended' || look.session === 'none')
    return { verdict: 'unverifiable', reason: look.session === 'none' ? 'no session is registered for the role' : 'the session ended with work or mail waiting', acts: ['report'] };
  if (look.session === 'unknown') return { verdict: 'unverifiable', reason: 'the process identity cannot be read', acts: ['report'] };
  if (look.jobs) return { verdict: 'busy', reason: `holds ${look.jobs} running job(s)`, acts: [] };
  const stale = look.checkpoint_minutes === null || look.checkpoint_minutes >= CHECKPOINT_ASK_MINUTES;
  switch (look.ping) {
    case 'none': return { verdict: 'nudge', reason: `${ready} ready item(s), silent for the nudge time`, acts: stale ? ['ping', 'ask-checkpoint'] : ['ping'] };
    case 'pending': return { verdict: 'pending', reason: 'a ping waits for its deadline', acts: [] };
    case 'overdue': {
      const alive = 'the process is alive, so this is not proof of death', missed = look.missed ?? 0;
      if (look.unseen) return { verdict: 'unanswered', reason: `no wake has given the session the ping asked at ${look.unseen.slice(0, 16)}Z (a long turn, or no waiter); ${alive}. The supervisor will not end it for this, however long it lasts: somebody has to look at it`, acts: ['report'] };
      // One can be passed over by a session at work: a second is asked, never a third (T5985).
      return { verdict: 'unanswered', reason: `${missed > 1 ? `${missed} pings passed their deadlines` : 'the ping passed its deadline'} unanswered; ${alive}`, acts: missed === 1 ? ['report', 'ping'] : ['report'] };
    }
    default: return { verdict: 'ok', reason: look.ping === 'late' ? 'answered the ping late' : 'answered the ping', acts: stale ? ['ask-checkpoint'] : [] };
  }
}

/** The protected jobs' locks held now, read from the kernel's lock table and never taken: informational only. */
export function heldLocks(paths: string[], procLocks = '/proc/locks', strict = false): string[] {
  let text: string;
  try { text = readFileSync(procLocks, 'utf8'); } catch (e) { if (strict) throw e; return []; }
  const held = new Set([...text.matchAll(/\s[0-9a-f]+:[0-9a-f]+:(\d+)\s/g)].map((m) => m[1]));
  // Strict (the replacement read): an unreadable lock table or a stat failure other than "no such file" is unknown, never "not held".
  return paths.filter((path) => { try { return held.has(String(statSync(path).ino)); } catch (e) { if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return false; } });
}

/** The role's newest write of its own. */
const lastWrite = (s: Store, role: string): Row | undefined => searchLog(s, `write:${role}`, (after, upto, found) =>
  s.get(`SELECT created_at FROM events WHERE workspace_id=? AND actor=? AND id>? AND id<=? AND ${OWN_WRITE} ORDER BY id DESC LIMIT 1`, s.ws, role, after, upto) ?? found);

export function lookAt(s: Store, role: string, now: number, locks: string[]): Look {
  const settings = workspaceSettings(s), quiet = quietAt(settings.quiet_hours);
  const row = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1', s.ws, role);
  const waiter = currentWake(s, role);
  const write = lastWrite(s, role);
  // Only its age is needed: getCheckpoint would also compare everything the role owns.
  const checkpoint = s.get("SELECT created_at FROM events WHERE workspace_id=? AND entity='checkpoint' AND entity_id=? AND action='saved' ORDER BY id DESC LIMIT 1", s.ws, role), count = (sql: string, ...p: (string | number)[]) => Number(s.get(sql, ...p)!.n);
  const ping = currentPing(s, role);
  const mail = s.get(`SELECT count(*) total, count(*) FILTER (WHERE m.urgent=1 OR m.reply=1) actionable
    FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    WHERE r.workspace_id=? AND r.recipient=? AND r.state='unread' AND m.body NOT LIKE 'Please save a checkpoint now%'`, s.ws, role)!;
  const written = write ? Date.parse(write.created_at) : 0;
  const pace = nudgePace(settings).minutes * MINUTE, started = row ? Date.parse(row.started_at) : 0;
  const answered = ping?.acknowledged_at && now - Date.parse(ping.acknowledged_at) >= pace;
  const since = Math.max(written, started), pinged = ping && Date.parse(ping.requested_at) >= since && !answered ? ping : undefined;
  // A ping is past its time at its deadline, and not before the pace has gone since it was asked.
  const until = (p: Row): number => Math.max(Date.parse(p.deadline), Date.parse(p.requested_at) + pace);
  return {
    role, at: new Date(now).toISOString(),
    session: row ? sessionState(row) : 'none', pid: row?.pid ? Number(row.pid) : null,
    waiter: waiter.state,
    last_write: write?.created_at ?? null,
    checkpoint_minutes: checkpoint ? Math.floor((now - Date.parse(checkpoint.created_at)) / MINUTE) : null,
    ...stalledWork(s, role, now),
    tasks: count("SELECT count(*) n FROM tasks WHERE workspace_id=? AND status IN ('open','doing') AND human_only=0 AND ((owner=? AND status='doing') OR (owner IS NULL AND status='open' AND for_role=?))", s.ws, role, role),
    unread: Number(mail.total),
    ready: (nudgeWork(s, role)?.tasks.length ?? 0) + Number(mail.actionable),
    jobs: countBusyJobs(s, role),
    ping: !pinged ? 'none' : pinged.acknowledged_at ? (Date.parse(pinged.acknowledged_at) <= until(pinged) ? 'acknowledged' : 'late') : now > until(pinged) ? 'overdue' : 'pending',
    ...(pinged && !pinged.acknowledged_at ? { missed: missedPings(s, pinged, since, (p) => now > until(p)), ...(pingDelivered(s, pinged) ? {} : { unseen: String(pinged.requested_at) }) } : {}),
    nudged: roleNudged(settings, role), stop: activeStop(s, [role]), quiet: quiet(now),
    silent_enough: pace > 0 && lasted(written, now, pace, quiet),
    locks,
    ...(retiredRole(s, role) ? { retired: true } : {}),
  };
}

/**
 * The role's latest lifecycle step is a retirement (supervise retire, or a restart that only retired), it has no
 * managed record, and no session or waiter of it has started since. A restart's new start makes a record, so it is
 * never taken for retired.
 */
export function retiredRole(s: Store, role: string): boolean {
  return currentRetirement(s, role) !== undefined;
}

/** `look` replaces the live look, for tests that need a running process or a chosen ping state. */
const readOr = <T>(fn: () => T): T | 'unreadable' => { try { return fn(); } catch { return 'unreadable'; } };

function currentWake(s: Store, role: string): ReturnType<typeof observeWake> {
  const wake = observeWake(s, role);
  if (wake.state !== 'gone') return wake;
  const worker = s.get('SELECT id,generation FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!worker) return wake;
  const anchor = readOr(() => launchAnchor(s, worker.id, worker.generation));
  // An old arm does not establish a loss for the new generation.
  return anchor === 'unreadable' || wake.event.id <= anchor ? { ...wake, state: 'unknown' } : wake;
}

export interface RoundIo { clock?: { previous: number; interval: number; deferred?: Map<string, string> }; log(entry: Row): void; locks: string[]; look?: (s: Store, role: string, now: number, locks: string[]) => Look; units?: UnitHost; room?: Room }

/** One round: every enrolled role looked at, decided and acted on, inside the same STOP checks the writes make. */
export function runRound(s: Store, now: number, io: RoundIo): { role: string; decision: Decision }[] {
  const actor = s.requireActor(), settings = workspaceSettings(s), roles = settings.supervised_roles ?? [], out: { role: string; decision: Decision }[] = [];
  io.log({ event: 'round', actor, roles, nudge_minutes: settings.nudge_minutes });
  if (activeStop(s, [actor])) { io.log({ event: 'stand-down', reason: 'a STOP covers the supervisor itself', stop_sources: 'table and file' }); return out; }
  // Measure the service's own schedule, never the age of a worker's last write.
  // Expire only obligations observed before the gap. A regular look below decides
  // whether the current owner still needs a ping, including after a second sleep.
  const clock = io.clock;
  const gap = clock && now - clock.previous >= clock.interval + PING_DEADLINE_MS;
  if (clock && (gap || clock.deferred?.size)) {
    const { overtaken, deferred } = s.tx(() => {
      const overtaken: string[] = [], deferred = new Map<string, string>();
      for (const role of workspaceSettings(s).supervised_roles ?? []) {
        const prior = clock.deferred?.get(role);
        if (!gap && !prior) continue;
        const ping = currentPing(s, role);
        if (!ping || ping.acknowledged_at || (!gap && ping.id !== prior)) continue;
        // Remember the exact obligation in the service clock. A STOP permits no write for this role.
        if (activeStop(s, [actor, role])) {
          deferred.set(role, ping.id);
          continue;
        }
        // One that no wake has given yet had no time to be answered in, whatever is left of its deadline.
        if (Date.parse(ping.deadline) > now && pingDelivered(s, ping)) continue;
        s.event('supervisor-ping', ping.id, 'overtaken', { role, generation: ping.generation, previous: clock.previous, now });
        overtaken.push(role);
      }
      return { overtaken, deferred };
    });
    clock.deferred = deferred;
    if (gap || overtaken.length) io.log({ event: gap ? 'clock-gap' : 'clock-resume', previous: clock.previous, now, overtaken });
  }
  if (clock) clock.previous = now;
  try {
    const deferred = reapJobBookings(s, now);
    if (deferred) io.log({ event: 'job-booking-cleanup-deferred', count: deferred });
  }
  catch (error) { io.log({ event: 'job-booking-cleanup-error', error: String((error as Error).message ?? error) }); }
  if (roles.length) {
    try { settleOrphans(s, { watcher: true }); }
    catch (error) { io.log({ event: 'job-settle-error', error: String((error as Error).message ?? error) }); }
  }
  // The lock table once a round (T5100): both readings are for the log; what acts on a role reads it again.
  const locks = heldLocks(io.locks), strictLocks = readOr(() => heldLocks(io.locks, '/proc/locks', true));
  for (const role of roles) {
    try {
      if (clock?.deferred?.has(role)) {
        const reason = 'waiting to recheck a stopped role after sleep';
        io.log({ event: 'stand-down', role, reason });
        out.push({ role, decision: { verdict: 'stand-down', reason, acts: [] } });
        continue;
      }
      const look = s.snapshot(() => readOnce(s, () => (io.look ?? lookAt)(s, role, now, locks)));
      io.log({ event: 'look', ...look });
      const decision = decide(look, nudgePace(settings).minutes);
      io.log({ event: 'decision', role, ...decision });
      out.push({ role, decision });
      if (settings.replace_roles?.includes(role)) {
        const reads = readReplacement(s, role, look, strictLocks, io.locks.length > 0);
        const answer = decideReplacement(reads);
        io.log({ event: 'replacement', ...reads, ...answer, acted: false });
        const late = readOr(() => lateHandover(s, role, now, answer));
        const told = late && late !== 'unreadable' ? reportLateHandover(s, role, late) : undefined;
        if (told) io.log({ event: 'handover-late', role, ...told, text: (late as LateHandover).text });
      }
      const lines: Row[] = [];
      s.tx(() => {
        lines.length = 0;
        if (clock && Date.now() - now >= PING_DEADLINE_MS) {
          lines.push({ event: 'stand-down', role, reason: 'clock gap during observation' });
          return;
        }
        if (activeStop(s, [role, actor])) { lines.push({ event: 'stand-down', role, reason: 'a STOP is active for the role or the supervisor' }); return; }
        const last = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action IN ('decision','stand-down') ORDER BY id DESC LIMIT 1", s.ws, role);
        const before = last ? JSON.parse(last.detail) : undefined;
        if (before?.verdict !== decision.verdict || before?.reason !== decision.reason)
          s.event('supervisor', role, decision.verdict === 'stand-down' ? 'stand-down' : 'decision', { verdict: decision.verdict, reason: decision.reason, session: look.session, ping: look.ping });
        // Both STOP sources (table and file) are read again inside the write, before each act: none gets in between.
        for (const act of decision.acts) if (activeStop(s, [role, actor])) { lines.push({ event: 'stand-down', role, act, reason: 'a STOP arrived before the action' }); break; } else lines.push({ event: 'action', role, act, outcome: perform(s, now, role, act, look, decision) });
      });
      for (const line of lines) io.log(line);
    } catch (error) {
      io.log({ event: 'stand-down', role, reason: 'unknown state or a rolled-back write: the round skipped this role, nothing it did stands', error: String((error as Error).message ?? error) });
    }
  }
  return out;
}

function perform(s: Store, now: number, role: string, act: Act, look: Look, decision: Decision): Row | string {
  if (act === 'report-waiter') {
    // Recheck under the write lock: the waiter may have ended or been re-armed since the look.
    const waiter = currentWake(s, role);
    if (waiter.state !== 'gone') return 'waiter changed since the look';
    const to = 'hassist', arm = Number(waiter.event.id);
    if (to === role || to === s.actor || !s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND viewer IS NOT 1', s.ws, to) || activeStop(s, [to]))
      return 'HA is unavailable';
    if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='waiter-gone' AND json_extract(detail,'$.arm')=? LIMIT 1", s.ws, role, arm))
      return 'already told for this arm';
    // T4192: an install ends every waiter at once and each re-arms within a minute. When a newer build has armed a
    // waiter since this one, the first round that finds it gone only marks it; a later round that still finds the
    // same arm gone tells HA.
    const build = typeof waiter.detail?.build === 'string' ? waiter.detail.build : '';
    if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='waiter' AND action='armed' AND id>? AND json_extract(detail,'$.build') IS NOT NULL AND json_extract(detail,'$.build')<>? LIMIT 1", s.ws, arm, build) &&
        !s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='waiter-gone-held' AND json_extract(detail,'$.arm')=? LIMIT 1", s.ws, role, arm)) {
      s.event('supervisor', role, 'waiter-gone-held', { arm });
      return 'held one round: a newer build has armed since';
    }
    const mail = send(s, [to], `${role}: waiter gone (armed at ${waiter.event.created_at}). Its recorded process is gone without a normal end. Check the session directly.`, { urgent: true, watcher: true });
    s.event('supervisor', role, 'waiter-gone', { arm, to, mail: mail.id });
    return `told ${to} (${mail.id})`;
  }
  if (act === 'ping') { const ping = requestSupervisorPing(s, role, now); return { ping_id: ping.id, deadline: ping.deadline }; }
  if (act === 'ask-checkpoint') {
    if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='asked-checkpoint' AND created_at>?", s.ws, role, new Date(now - 60 * MINUTE).toISOString())) return 'asked within the hour';
    const age = look.checkpoint_minutes === null ? 'none saved' : `${look.checkpoint_minutes} minutes old`;
    const mail = send(s, [role], `Please save a checkpoint now (sassato checkpoint save): your last one is ${age}, and ${look.ready} item(s) wait on you.`, { watcher: true });
    s.event('supervisor', role, 'asked-checkpoint', { mail: Number(mail.id.slice(1)) });
    return `mail ${mail.id}`;
  }
  const to = reportStall(s, now, { key: `supervisor:${role}:${decision.verdict}${decision.verdict === 'unanswered' && look.unseen ? '-unseen' : ''}`, text: `${role}: ${decision.reason} (session ${look.session}, waiter ${look.waiter}, last write ${look.last_write ?? 'never'}, checkpoint ${look.checkpoint_minutes ?? 'none'} min). The supervisor starts and ends no session.` });
  return to ? `told ${to}` : 'not told (told within a day, quiet hours, STOP or nobody in the chain)';
}

/** The log: JSON lines in one file, size-capped with one rotated copy; written, never read back. */
export function openLog(path: string, cap = LOG_CAP_BYTES): (entry: Row) => void {
  // T2951: nothing is made or touched before the first entry, so a command that refuses first leaves the disk as it was;
  // the folder is not a link, the file is a regular one opened without following a link, and the rotated copy is replaced, not followed.
  return (entry) => {
    try {
      const dir = dirname(path);
      // From the state folder down to the log's folder no step is a link, and each is looked at before anything is made in it;
      // the state folder keeps mode 0700.
      const root = resolve(dirname(defaultLogPath())), rel = relative(root, resolve(dir));
      const steps = rel.startsWith('..') || isAbsolute(rel) ? [resolve(dir)] : ['', ...rel.split(sep).filter(Boolean)].map((_, i, all) => join(root, ...all.slice(0, i + 1)));
      for (const step of steps) {
        try { check(!lstatSync(step).isSymbolicLink(), 'the log folder is a link'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; mkdirSync(step, { recursive: true, mode: 0o700 }); }
      }
      if (resolve(dir) === root) chmodSync(dir, 0o700);
      let size = 0;
      try { const st = lstatSync(path); check(st.isFile(), 'the log is not a regular file'); size = st.size; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      // Private before it is renamed, so no step leaves the archived copy wider than the live one (the file was checked to be regular above).
      if (size >= cap) { chmodSync(path, 0o600); renameSync(path, `${path}.1`); }
      const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); writeSync(fd, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`); } finally { closeSync(fd); }
    } catch (error) { process.stderr.write(`supervisor log failed: ${(error as Error).message}\n`); }
  };
}

/** T2951: a --log destination is a file under the supervisor's own state folder, not a path elsewhere on the account. */
export function logDestination(path: string | undefined, folder = dirname(defaultLogPath())): string {
  if (path === undefined) return defaultLogPath();
  const target = resolve(path), rel = relative(resolve(folder), target);
  check(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel), `--log names a file inside ${folder}`, 3);
  return target;
}
/** What the service did, read back (T2425): the log's lines of the last file and its rotated copy, oldest first. */
export function readLog(path: string, opts: { since?: string; role?: string; limit?: number; skipped?: { count: number } } = {}, now = Date.now()): Row[] {
  const rel = opts.since?.match(/^(\d+)([mhd])$/), from = opts.since === undefined ? 0 : rel ? now - Number(rel[1]) * { m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE }[rel[2] as 'm' | 'h' | 'd'] : Date.parse(opts.since);
  check(Number.isFinite(from), '--since is a date (2026-12-06T08:00) or a time back (30m, 2h, 1d)');
  const limit = opts.limit ?? 200;
  check(Number.isInteger(limit) && limit > 0, '--limit is a positive whole number');
  const lines: Row[] = [];
  for (const file of [`${path}.1`, path]) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; fail(`The log ${file} cannot be read: ${(error as Error).message}`, 1); }
    for (const line of text.split('\n')) {
      let entry: Row;
      if (line.trim() === '') continue;
      const bad = () => { if (opts.skipped) opts.skipped.count++; };
      try { entry = JSON.parse(line); } catch { bad(); continue; }
      if (entry === null || typeof entry !== 'object' || typeof entry.ts !== 'string' || !Number.isFinite(Date.parse(entry.ts))) { bad(); continue; }
      if (Date.parse(entry.ts) < from) continue;
      if (opts.role !== undefined && entry.role !== opts.role && !(entry.event === 'round' && Array.isArray(entry.roles) && entry.roles.includes(opts.role))) continue;
      lines.push(entry);
    }
  }
  return lines.slice(-limit);
}
export const defaultLogPath = (): string => join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'sassato', 'supervisor.log');

export async function runService(s: Store, opts: { intervalSeconds: number; once: boolean; logPath?: string; lockPaths: string[]; act?: (s: Store, now: number, io: RoundIo) => Promise<void> }): Promise<void> {
  check(Number.isInteger(opts.intervalSeconds) && opts.intervalSeconds >= 10 && opts.intervalSeconds <= 3600, 'The interval is 10 to 3600 seconds');
  const close = opts.act ? publishRelease(s, process.argv[1], ownBuildInfo()?.build) : undefined;
  try { await serviceLoop(s, opts); } finally { close?.(); }
}

async function serviceLoop(s: Store, opts: Parameters<typeof runService>[1]): Promise<void> {
  const log = openLog(opts.logPath ?? defaultLogPath()), stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
  log({ event: 'start', actor: s.actor, pid: process.pid, interval_seconds: opts.intervalSeconds, locks: opts.lockPaths, observation_only: !workspaceSettings(s).actuate_roles?.length });
  const io = { log, locks: opts.lockPaths, clock: { previous: Date.now(), interval: opts.intervalSeconds * 1000 } };
  while (!stop.signal.aborted) {
    const waits = releaseWait(s);
    if (waits) log({ event: 'install-hold', waits });
    else {
      try { usageRound(s, Date.now(), log); } catch (error) { log({ event: 'error', error: `usage reading: ${String((error as Error).message ?? error)}` }); }
      try { proposalRound(s, Date.now(), log); } catch (error) { log({ event: 'error', error: `workers proposal: ${String((error as Error).message ?? error)}` }); }
      try {
        const now = Date.now();
        runRound(s, now, io);
        if (Date.now() - now < PING_DEADLINE_MS) await opts.act?.(s, now, io);
      } catch (error) { log({ event: 'error', error: String((error as Error).message ?? error) }); }
    }
    if (opts.once) break;
    try { await delay(opts.intervalSeconds * 1000, undefined, { signal: stop.signal }); } catch { break; }
  }
  log({ event: 'end', reason: opts.once ? 'once' : 'signal' });
}
