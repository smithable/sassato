import { type Row, type Store } from './storage.js';
import { check, name } from './errors.js';
import { OWN_WRITE } from './mail-wait.js';
import { heldTasksByRole } from './stats.js';
import { waiterAlive } from './waiter-beat.js';
import { once } from './look.js';

/**
 * Where each role's time went on one day (T1253), from events alone, minute by minute, summing to the day:
 * working (a write of its own in the 15 minutes before; per task it held), waiting in a waiter or under its launcher's watch (per what the
 * waiter was armed for, and by cause: gate, CI, merge lock, review, a human, another role, nothing named; T1534),
 * or not running. Working wins over a waiter running in the background. With the
 * nudges of that day: sent, answered (an idle reason or a take before the next one), escalated, and the reasons.
 */
export type TimeOptions = { day: string; role?: string; now?: Date };
const MINUTE = 60_000, DAY_MS = 24 * 60 * MINUTE, WORKING_MINUTES = 15, SKEW_MS = MINUTE;

type Span = { from: number; to: number; what: string; cause: string };

export function timeTable(s: Store, options: TimeOptions): Row {
  // The day in the machine's own time zone; a date that does not exist (2026-02-30) is refused, not moved.
  const local = /^(\d{4})-(\d{2})-(\d{2})$/.exec(options.day), first = local ? new Date(+local[1], +local[2] - 1, +local[3]) : undefined;
  check(!!first && first.getFullYear() === +local![1] && first.getMonth() === +local![2] - 1 && first.getDate() === +local![3], 'Use --day with a date, such as 2026-11-22', 2);
  const start = first!.getTime(), dayEnd = new Date(start + 36 * 3600_000).setHours(0, 0, 0, 0);
  const now = (options.now ?? new Date()).getTime(), end = Math.min(dayEnd, now);
  check(start < now, `${options.day} has not begun`, 2);
  const role = options.role === undefined ? undefined : name(options.role);
  if (role !== undefined) s.role(role);
  const iso = (t: number) => new Date(t).toISOString();
  return s.snapshot(() => {
    const roles = role ? [role] : s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws).map(r => String(r.name));
    const writesByRole = new Map<string, Row[]>(roles.map(r => [r, []]));
    const nudgesByRole = new Map<string, Row[]>(roles.map(r => [r, []]));
    if (roles.length) {
      // Share the date-range reads across roles. There is no event timestamp index.
      for (const e of s.all(`SELECT actor,entity,entity_id,action,detail,created_at FROM events WHERE workspace_id=? AND ${OWN_WRITE}
        AND entity!='idle' AND created_at>=? AND created_at<? ORDER BY id`, s.ws, iso(start - WORKING_MINUTES * MINUTE), iso(end))) {
        writesByRole.get(e.actor)?.push(e);
      }
      for (const e of s.all(`SELECT id,actor,entity,entity_id,action,detail FROM events WHERE workspace_id=? AND created_at>=? AND created_at<? AND (
        entity='nudge' OR (entity='idle' AND action='reason') OR (entity='task' AND action='claimed')) ORDER BY id`, s.ws, iso(start), iso(end))) {
        nudgesByRole.get(e.entity === 'nudge' ? e.entity_id : e.actor)?.push(e);
      }
    }
    const heldByRole = heldTasksByRole(s, roles, iso(end));
    const rows = roles.map(r => {
      const writes = writesByRole.get(r)!;
      const held = heldByRole.get(r)!;
      const waiters = waiterSpans(s, r, start, end, true, undefined, true);
      const minutes: Record<string, number> = {}, working: Record<string, number> = {}, waiting: Record<string, number> = {}, causes: Record<string, number> = {};
      let w = 0, sp = 0, lastWrite: { at: number; task: string } | undefined;
      for (let t = start; t + MINUTE <= end; t += MINUTE) {
        while (w < writes.length && Date.parse(writes[w].created_at) <= t) {
          const at = Date.parse(writes[w].created_at);
          lastWrite = { at, task: writtenTask(writes[w]) ?? heldAt(held, at) ?? 'no task' };
          w++;
        }
        while (sp < waiters.length && waiters[sp].to <= t) sp++;
        if (lastWrite && t - lastWrite.at < WORKING_MINUTES * MINUTE) { working[lastWrite.task] = (working[lastWrite.task] ?? 0) + 1; minutes.working = (minutes.working ?? 0) + 1; }
        else if (sp < waiters.length && waiters[sp].from <= t) {
          const x = waiters[sp];
          waiting[x.what] = (waiting[x.what] ?? 0) + 1; causes[x.cause] = (causes[x.cause] ?? 0) + 1; minutes.waiting = (minutes.waiting ?? 0) + 1;
        }
        else minutes.not_running = (minutes.not_running ?? 0) + 1;
      }
      const late = s.get(`SELECT count(*) AS count, max(json_extract(detail,'$.waited_seconds')) AS longest_wait_seconds
        FROM events_all WHERE workspace_id=? AND entity='urgent-receipt' AND entity_id=? AND action='late' AND created_at>=? AND created_at<?`,
        s.ws, r, iso(start), iso(end))!;
      return { role: r, working_minutes: minutes.working ?? 0, waiting_minutes: minutes.waiting ?? 0, not_running_minutes: minutes.not_running ?? 0,
        working: sorted(working), waiting: sorted(waiting), waiting_by_cause: sorted(causes), late_urgent_receipts: { count: late.count, longest_wait_seconds: late.longest_wait_seconds }, nudges: nudges(s, r, nudgesByRole.get(r)!, iso(end)) };
    });
    return { day: options.day, from: iso(start), to: iso(end), roles: rows,
      working_means: `a write of the role's own in the ${WORKING_MINUTES} minutes before (not a checkpoint, a read, an idle reason or a waiter); time in a waiter running in the background while it writes counts as working`,
      not_stored: [
        'work with no write for 15 minutes (one long tool call, a long edit) counts as waiting or not running',
        "a waiter that never ended (its session died) is counted as waiting until the role's next waiter, its session's end, or now; unless the role has no live waiter, no open session and holds no task, when it is counted to the role's last write after it was armed (T4322)",
        "an ended event is taken as the end of the role's latest waiter, which it is not if an old waiter exits after a new one armed",
        "a launcher's watch that died without a word is counted as waiting until the role's session ends, or now",
        'idle with ready work is in stats without --day (before a wake)',
      ] };
  });
}

/** The same minutes as the day table's, for a longer time and without its words: per role working, waiting by cause and not running.
 * The events are read once for all roles, from a day earlier, so that a wait carried on from before keeps its cause. `also` is told each minute a role worked. */
export function timeSums(s: Store, roles: string[], start: number, end: number, also: (role: string, at: number) => void): Map<string, { working: number; waiting: Map<string, number>; not_running: number }> {
  const iso = (t: number) => new Date(t).toISOString(), from = iso(start - DAY_MS), first = firstIdFrom(s, from), writes = new Map<string, Write[]>(roles.map(r => [r, []])), arms = new Map<string, Row[]>(roles.map(r => [r, []]));
  for (const e of s.all(`SELECT id,actor,entity,entity_id,action,CASE WHEN entity='message' THEN detail END AS detail,created_at FROM events WHERE workspace_id=? AND id>=? AND ${OWN_WRITE} AND entity!='idle' AND created_at>=? AND created_at<? ORDER BY id`,
    s.ws, first, from, iso(end))) writes.get(e.actor)?.push({ id: Number(e.id), at: Date.parse(e.created_at), task: writtenTask(e) });
  for (const e of s.all("SELECT id,entity_id,detail,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND id>=? AND action='armed' AND created_at<? ORDER BY id", s.ws, first, iso(end))) arms.get(e.entity_id)?.push(e);
  const humans = humansOf(s);
  return new Map(roles.map(role => {
    const own = writes.get(role)!, spans = waiterSpans(s, role, start, end, true, armCauses(humans, arms.get(role)!, own), true), sums = { working: 0, waiting: new Map<string, number>(), not_running: 0 };
    let w = 0, sp = 0, last = -Infinity;
    for (let t = start; t + MINUTE <= end; t += MINUTE) {
      while (w < own.length && own[w].at <= t) last = own[w++].at;
      while (sp < spans.length && spans[sp].to <= t) sp++;
      if (t - last < WORKING_MINUTES * MINUTE) { sums.working++; also(role, t); }
      else if (sp < spans.length && spans[sp].from <= t) sums.waiting.set(spans[sp].cause, (sums.waiting.get(spans[sp].cause) ?? 0) + 1);
      else sums.not_running++;
    }
    return [role, sums];
  }));
}

type Write = { id: number; at: number; task: string | undefined };
/** What each of a role's waits was for, from the oldest on: the rule of confirmedBlocks, which looks back from one wait, in one pass.
 * An arm from before T1534 names no source and is left to waitingFor. */
function armCauses(humans: string[], arms: Row[], writes: Write[]): Map<number, { what: string; cause: string }> {
  const out = new Map<number, { what: string; cause: string }>();
  let before: { at: number; confirmed: string[] } | undefined, w = 0;
  for (const arm of arms) {
    const id = Number(arm.id), at = Date.parse(arm.created_at);
    while (w < writes.length && writes[w].id < id) w++;
    const since = (time: number) => { const tasks = new Set<string | undefined>(); for (let i = w - 1; i >= 0 && writes[i].at >= time - SKEW_MS; i--) if (writes[i].at >= time) tasks.add(writes[i].task); return tasks; };
    let d: Row;
    try { d = JSON.parse(arm.detail ?? '{}'); } catch { d = {}; }
    const said = typeof d.waiting_for === 'string' ? d.waiting_for : '', written = since(at - WORKING_MINUTES * 2 * MINUTE), between = before?.confirmed.length ? since(before.at) : undefined;
    const confirmed = said.split(', ').filter(x => written.has(x.split(' ')[0]) || (between && before!.confirmed.includes(x) && ![...between].some(task => task !== undefined && task !== x.split(' ')[0])));
    if (d.waiting_source === 'block') out.set(id, confirmed.length ? namedAs(humans, confirmed.join(', '), true) : UNCONFIRMED);
    else if (d.waiting_source !== undefined) out.set(id, namedAs(humans, said, false));
    before = { at, confirmed };
  }
  return out;
}

const sorted = (m: Record<string, number>) => Object.entries(m).sort(([, a], [, b]) => b - a).map(([what, minutes]) => ({ what, minutes }));

/** The task a write is about: a task event's own, or the task a sent mail names (--re T, or a mirrored question's task). */
function writtenTask(e: Row): string | undefined {
  if (e.entity === 'task' && ['note', 'claimed', 'completed', 'blocked', 'submitted'].includes(e.action)) return e.entity_id;
  if (e.entity !== 'message' || e.action !== 'sent') return undefined;
  try { const d = JSON.parse(e.detail ?? '{}'); const t = d.task ?? d.task_id; return typeof t === 'string' && /^T\d+$/.test(t) ? t : undefined; } catch { return undefined; }
}
const heldAt = (held: { task: string; from: number; to: number }[], at: number) => held.filter(h => h.from <= at && at < h.to).sort((a, b) => b.from - a.from)[0]?.task;

// The two reads the stall look repeats for every role; exported so a test can assert their plans use an index (T2579).
export const SESSION_ENDS_SQL = `SELECT id,created_at,json_extract(detail,'$.role') AS role FROM events WHERE workspace_id=? AND entity='session' AND action IN ('ended','replaced') ORDER BY id`;
/** T6688: no index finds a role's session ends, so within one look every role's are read together. */
const sessionEndsBefore = (s: Store, role: string, end: string): Row[] =>
  once(s, ['session ends'], () => s.all(SESSION_ENDS_SQL, s.ws)).filter(e => e.role === role && String(e.created_at) < end);
/** T4192: the retirement of the role's record ends its waiter as a session's end does: a retired worker is not waiting. */
export const RETIRED_SQL = `SELECT id,created_at FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired'
    AND created_at<? ORDER BY id`;
export const WATCH_EVENTS_SQL = `SELECT id,entity,action,detail,created_at FROM events WHERE workspace_id=? AND entity_id=? AND created_at<?
    AND ((entity='wake-enrollment') OR (entity='watch-dispatch' AND action IN ('exited','suspended'))) ORDER BY id`;

/** Waiter spans: armed to ended; one never ended ends at the next arm, its session's end or replacement, or now. */
/** `named: false` leaves out what each span waited for (a look that only counts time needs no cause, and finding it is most of the cost, T2579). */
/**
 * `stats` (T4322): a waiter that never ended, of a role that has no live beat, no open session and holds no task now, is dead: it
 * counts as waiting to the role's last write after it was armed, not to now, so a retired or long-dead role does not show 24 hours
 * of waiting. The stalls and checks read it without, as before.
 */
export function waiterSpans(s: Store, role: string, start: number, end: number, named = true, causes?: Map<number, { what: string; cause: string }>, stats = false): Span[] {
  const events = s.all(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND created_at<?
    AND id>=coalesce((SELECT max(id) FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed' AND created_at<?),0) ORDER BY id`,
    s.ws, role, new Date(end).toISOString(), s.ws, role, new Date(start).toISOString());
  // A session's end closes the waiter armed before it (by event order, so one armed in the same millisecond after it is not).
  const sessionEnds = [...sessionEndsBefore(s, role, new Date(end).toISOString()), ...s.all(RETIRED_SQL, s.ws, role, new Date(end).toISOString())]
    .map(e => ({ id: Number(e.id), at: Date.parse(e.created_at) })).sort((a, b) => a.id - b.id);
  const spans: Span[] = [];
  let open: { id: number; from: number; what: string; cause: string } | undefined;
  const close = (to: number) => { if (open) { const stop = Math.min(to, sessionEnds.find(x => x.id > open!.id)?.at ?? Infinity); if (stop > open.from) spans.push({ from: open.from, to: stop, what: open.what, cause: open.cause }); open = undefined; } };
  let previousArm = Number(s.get(`SELECT coalesce(max(id),0) id FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed' AND id<?`,
    s.ws, role, Number(events.find(e => e.action === 'armed')?.id ?? 0))!.id);
  for (const e of events) {
    const at = Date.parse(e.created_at);
    if (e.action === 'armed') { close(at); open = { id: Number(e.id), from: at, ...(named ? causes?.get(Number(e.id)) ?? waitingFor(s, role, e, previousArm) : { what: "", cause: "" }) }; previousArm = Number(e.id); }
    else if (e.action === 'ended') close(at);
  }
  // A waiter's end, a session's end or a retirement after it was armed already names when it stopped, one past the report's cutoff too.
  if (open && stats && !stoppedAfter(s, role, open.id) && gone(s, role)) {
    const last = s.get("SELECT max(created_at) AS at FROM events WHERE workspace_id=? AND actor=? AND id>? AND created_at<?", s.ws, role, open.id, new Date(end).toISOString())?.at;
    close(Math.max(open.from, last ? Date.parse(last) : 0));
  }
  close(end);
  return [...spans, ...watchSpans(s, role, end, sessionEnds)].filter(x => x.to > start).sort((a, b) => a.from - b.from);
}

/** Whether anything recorded after the waiter's arm (any time, past the report's cutoff too) ended it: a later arm or end of the role's waiter, its session's end or its retirement. */
function stoppedAfter(s: Store, role: string, after: number): boolean {
  return Boolean(s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND (
      (entity='waiter' AND entity_id=? AND action IN ('armed','ended'))
      OR (entity='session' AND action IN ('ended','replaced') AND json_extract(detail,'$.role')=?)
      OR (entity='supervisor-replace' AND entity_id=? AND action='retired')) LIMIT 1`, s.ws, after, role, role, role));
}

/** No live waiter, no open session and no task held: nothing of the role is running (T4322). */
function gone(s: Store, role: string): boolean {
  return !waiterAlive(s, role)
    && !s.get('SELECT 1 FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role)
    && !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped')", s.ws, role);
}

/**
 * A role whose launcher does its waiting arms no waiter: it waits from the enrollment opening until it is closed,
 * the watch says it left, a newer one opens or the role's session ends.
 */
function watchSpans(s: Store, role: string, end: number, sessionEnds: { id: number; at: number }[]): Span[] {
  const events = s.all(WATCH_EVENTS_SQL, s.ws, role, new Date(end).toISOString());
  const spans: Span[] = [];
  let open: { id: number; from: number } | undefined;
  const close = (to: number) => {
    if (!open) return;
    const stop = Math.min(to, sessionEnds.find(x => x.id > open!.id)?.at ?? Infinity);
    if (stop > open.from) spans.push({ from: open.from, to: stop, what: "its launcher's watch", cause: 'nothing named' });
    open = undefined;
  };
  for (const e of events) {
    const at = Date.parse(e.created_at);
    // An older watch can say it left after a newer one has opened: that ends nothing.
    if (e.entity === 'watch-dispatch' && JSON.parse(e.detail).epoch !== open?.id) continue;
    close(at);
    // An enrollment's actions are only 'opened' and its end, 'closed': any other ends the watch above.
    if (e.entity === 'wake-enrollment' && e.action === 'opened') open = { id: Number(e.id), from: at };
  }
  close(end);
  return spans;
}

/**
 * What a wait was for (T1534). A waiter armed since T1534 says where its text came from (waiting_source) and is
 * taken as it is. An older one stored the role's open blocks ('T12 on fable, ...'), parked ones included; for it
 * only a block that was not parked (kind other) and open when the waiter armed counts, else the idle reason the
 * role gave since its previous waiter, else nothing named. A text the role gave itself is kept.
 */
function waitingFor(s: Store, role: string, e: Row, previousArm: number): { what: string; cause: string } {
  let d: Row;
  try { d = JSON.parse(e.detail ?? '{}'); } catch { d = {}; }
  const said = typeof d.waiting_for === 'string' ? d.waiting_for : '';
  if (d.waiting_source === 'block') return blockWait(s, role, e, said);
  if (d.waiting_source !== undefined || (said && !/^T\d+ on /.test(said))) return named(s, said, false);
  const blocks = said.split(', ').map(b => /^T(\d+) on (\S+)$/.exec(b)).filter(m => m !== null).filter(m => s.get(`SELECT 1 FROM blockers WHERE workspace_id=? AND task_id=?
    AND (waiting_on=? OR kind=?) AND kind!='other' AND created_at<=? AND (resolved_at IS NULL OR resolved_at>?)`, s.ws, Number(m![1]), m![2], m![2], e.created_at, e.created_at));
  if (blocks.length) return blockWait(s, role, e, blocks.map(m => m![0]).join(', '));
  const reason = s.get(`SELECT detail FROM events WHERE workspace_id=? AND actor=? AND entity='idle' AND action='reason' AND id>? AND id<? ORDER BY id DESC LIMIT 1`,
    s.ws, role, previousArm, Number(e.id));
  let text = '';
  try { text = reason ? String(JSON.parse(reason.detail).reason) : ''; } catch { /* unreadable detail */ }
  return named(s, text, false);
}

/**
 * A wait the arm took from the role's open blocks (T2541): the role did not say it. It is confirmed only when a block
 * is on a task the role wrote to in the half hour before arming; any other open block was merely open while the waiter ran, and
 * is its own cause, never a human's.
 */
function blockWait(s: Store, role: string, e: Row, text: string): { what: string; cause: string } {
  const confirmed = confirmedBlocks(s, role, e, text.split(', '), 0);
  return confirmed.length ? named(s, confirmed.join(', '), true) : UNCONFIRMED;
}

/**
 * An event id from which every event at or after a time follows, by bisection on the primary key: a few reads, never a scan (T2568).
 * Ids and times rise together only to within a little (two writers' clocks, T2583), so the search is for a minute before the time:
 * the id may be a little early, never late, and the caller's own time test (created_at >= from) keeps the answer exact.
 */
export function firstIdFrom(s: Store, from: string): number {
  const at = Date.parse(from), bound = Number.isNaN(at) ? from : new Date(at - SKEW_MS).toISOString();
  const top = s.get('SELECT max(id) m FROM events WHERE workspace_id=?', s.ws)?.m;
  let lo = 0, hi = Number(top ?? 0) + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2), row = s.get('SELECT created_at FROM events WHERE id>=? ORDER BY id LIMIT 1', mid);
    if (!row || String(row.created_at) >= bound) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/**
 * The blocks (of those the arm named) the role was waiting on: its task was written to in the half hour before the
 * arm, or the arm before confirmed the block and the role wrote to no other task between the two (the wait carried on).
 */
function confirmedBlocks(s: Store, role: string, e: Row, blocks: string[], depth: number, up?: Walk): string[] {
  if (!blocks.length) return []; // nothing to carry: no walk back through the earlier arms (T2559)
  // An arm's answer never changes (events are append-only): remembered per store, each arm is worked out once, not once per later arm (T2568).
  // The walk back stops 50 arms down, so an answer holds at another depth only as far as it did not reach that stop (T2583): one that
  // reached `reach` arms down is used at depths where depth + reach is still under 50; one that met the stop only at the depth it was made.
  let memo = confirmedMemo.get(s);
  if (!memo) confirmedMemo.set(s, memo = new Map());
  const base = `${role}|${e.id}|${blocks.join(',')}`, free = memo.get(base), cut = memo.get(`${base}|${depth}`);
  if (free && depth + free.reach < 50) { if (up) up.reach = Math.max(up.reach, free.reach + 1); return free.out; }
  if (cut) { if (up) { up.reach = Math.max(up.reach, cut.reach + 1); up.cut = true; } return cut.out; }
  const walk: Walk = { reach: 0, cut: depth >= 50 };
  const out = confirmedBlocksOf(s, role, e, blocks, depth, walk);
  if (walk.cut) memo.set(`${base}|${depth}`, { out, reach: walk.reach });
  else if (!free || walk.reach < free.reach) memo.set(base, { out, reach: walk.reach });
  if (up) { up.reach = Math.max(up.reach, walk.reach + 1); up.cut ||= walk.cut; }
  return out;
}
/** How a walk back through the earlier arms went: the most arms below this one it read, and whether it met the stop at 50. */
type Walk = { reach: number; cut: boolean };
const confirmedMemo = new WeakMap<Store, Map<string, { out: string[]; reach: number }>>();
function confirmedBlocksOf(s: Store, role: string, e: Row, blocks: string[], depth: number, walk: Walk): string[] {
  // Bounded by id: an unbounded `id<?` with a time test scans every event before the arm, once per arm and level (T2568).
  const writes = (from: string, beforeId: number) => s.all(`SELECT entity,entity_id,action,detail FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE} AND entity!='idle' AND id>=? AND id<? AND created_at>=?`,
    s.ws, role, firstIdFrom(s, from), beforeId, from).map(writtenTask);
  const written = new Set(writes(new Date(Date.parse(e.created_at) - WORKING_MINUTES * 2 * MINUTE).toISOString(), Number(e.id)));
  const prev = depth < 50 ? s.get(`SELECT id,detail,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed' AND id<? ORDER BY id DESC LIMIT 1`, s.ws, role, Number(e.id)) : undefined;
  let carried: string[] = [];
  if (prev) {
    let said = '';
    try { said = String(JSON.parse(prev.detail ?? '{}').waiting_for ?? ''); } catch { /* unreadable */ }
    const before = confirmedBlocks(s, role, prev, said.split(', ').filter(x => blocks.includes(x)), depth + 1, walk);
    const between = new Set(writes(prev.created_at, Number(e.id)));
    carried = before.filter(x => ![...between].some(w => w !== undefined && w !== x.split(' ')[0]));
  }
  return blocks.filter(x => written.has(x.split(' ')[0]) || carried.includes(x));
}

const UNCONFIRMED = { what: 'a blocker was open', cause: 'unconfirmed: a blocker was open' };
const humansOf = (s: Store): string[] => s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws).map(r => String(r.name).toLowerCase());
const named = (s: Store, text: string, block: boolean) => namedAs(humansOf(s), text, block);
/** A wait's text, short, and its cause. A block names whom it waits on ('on fable'); a human role is 'a human'. */
function namedAs(humans: string[], text: string, block: boolean): { what: string; cause: string } {
  if (!text) return { what: 'nothing named', cause: 'nothing named' };
  const on = block ? /^T\d+ on (\S+?)(?:,|$)/.exec(text)?.[1] : undefined;
  if (on) return { what: `on ${on}`, cause: humans.includes(on.toLowerCase()) || on === 'human' ? 'a human' : causeOf(text, humans) ?? 'another role' };
  return { what: text.slice(0, 80), cause: causeOf(text, humans) ?? 'other' };
}

/** The cause a wait's words name, in this order: the merge lock, CI, a gate, merge-green, a review, a human. */
export function causeOf(text: string, humans: string[] = []): string | undefined {
  const t = text.toLowerCase();
  if (/\bmerge[- ]?lock\b/.test(t)) return 'merge lock';
  if (/\b(?:ci|full[- ]checks?|full[- ]run)\b/.test(t)) return 'CI';
  if (/\bgates?\b/.test(t)) return 'gate';
  if (/\bmerge-green\b/.test(t)) return 'merge lock';
  if (/review|verdict/.test(t)) return 'review';
  if (/\bhuman\b|\bh\d+\b/.test(t) || humans.map(h => h.replace(/[^a-z0-9]/g, '')).some(h => h && new RegExp(`\\b${h}\\b`).test(t))) return 'a human';
  return undefined;
}

function nudges(s: Store, role: string, events: Row[], to: string): Row {
  let sent = 0, answered = 0, escalated = 0, waiting = false;
  const reasons: string[] = [];
  for (const e of events) {
    if (e.entity === 'nudge' && e.action === 'no-work') {
      reasons.push(JSON.parse(e.detail).reason);
      waiting = false;
    }
    else if (e.entity === 'nudge' && e.action === 'sent') { sent++; waiting = true; }
    else if (e.entity === 'nudge' && e.action === 'escalated') { escalated++; waiting = false; }
    else if (e.entity === 'idle' || e.entity === 'task') {
      if (e.entity === 'idle') try { reasons.push(String(JSON.parse(e.detail).reason)); } catch { /* unreadable detail */ }
      if (waiting) { answered++; waiting = false; }
    }
  }
  // A nudge still open at the day's end counts as answered if the next thing after it is an answer (not another nudge).
  if (waiting) {
    const next = s.get(`SELECT entity FROM events WHERE workspace_id=? AND created_at>=? AND ((entity='nudge' AND entity_id=? AND action NOT IN ('pick-empty','pick-available'))
      OR (actor=? AND entity='idle' AND action='reason') OR (actor=? AND entity='task' AND action='claimed')) ORDER BY id LIMIT 1`, s.ws, to, role, role, role);
    if (next && next.entity !== 'nudge') answered++;
  }
  return { sent, answered, escalated, reasons };
}

const span = (m: number) => m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;

/** One screen of text. */
export function formatTimeTable(r: Row): string {
  const lines = [`Time on ${r.day} (machine's time zone; ${String(r.from).slice(0, 16).replace('T', ' ')} to ${String(r.to).slice(0, 16).replace('T', ' ')} UTC):`, ''];
  for (const x of r.roles) {
    lines.push(`${x.role}: working ${span(x.working_minutes)} · waiting ${span(x.waiting_minutes)} · not running ${span(x.not_running_minutes)}`);
    if (x.working.length) lines.push(`  working: ${x.working.slice(0, 6).map((w: Row) => `${w.what} ${span(w.minutes)}`).join(', ')}`);
    if (x.waiting_by_cause.length) lines.push(`  waiting by cause: ${x.waiting_by_cause.map((w: Row) => `${w.what} ${span(w.minutes)}`).join(', ')}`);
    if (x.waiting.length) lines.push(`  waiting for: ${x.waiting.slice(0, 6).map((w: Row) => `${w.what} ${span(w.minutes)}`).join(', ')}`);
    const late = x.late_urgent_receipts;
    if (late.count) lines.push(`  late urgent receipts: ${late.count} · longest wait ${late.longest_wait_seconds} s`);
    const n = x.nudges;
    if (n.sent || n.escalated || n.reasons.length) lines.push(`  nudges: ${n.sent} sent, ${n.answered} answered, ${n.escalated} escalated${n.reasons.length ? `; reasons: ${n.reasons.map((t: string) => `"${t.slice(0, 80)}"`).join('; ')}` : ''}`);
  }
  lines.push('', `Working means ${r.working_means}. 'Not running' is not proof a session was down.`, 'Not stored, so not counted:', ...r.not_stored.map((x: string) => `  ${x}`));
  return lines.join('\n');
}
