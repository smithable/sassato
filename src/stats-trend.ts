import { check } from './errors.js';
import { type Row, type Store } from './storage.js';

/**
 * How the tasks stood at the end of each day (T5380), rebuilt from the task events in one pass: a task keeps its latest
 * status, and each stay in a status is added to the days whose end it covers. Counts only.
 */
export const TREND_DAYS = 14, TREND_MOST = 90;
const STANDS = ['ready', 'doing', 'review', 'blocked', 'human'] as const;
const FLOWS = ['made', 'finished', 'dropped'] as const;
type Task = { row: Row; since: number; status?: string; human?: boolean; settled?: boolean; finished?: number; dropped?: number };

const isClosed = (status: unknown) => status === 'done' || status === 'dropped';
const two = (n: number) => String(n).padStart(2, '0');

export function taskTrend(s: Store, days = TREND_DAYS, now = new Date()): Row {
  check(Number.isInteger(days) && days >= 1 && days <= TREND_MOST, `--days is a whole number from 1 to ${TREND_MOST}`, 2);
  // Built from the calendar, as a day is 23 or 25 hours long when summer time changes.
  const midnights = Array.from({ length: days }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1 + i));
  const starts = midnights.map(d => d.toISOString());
  // Slot 0 is the time before the first day, slot n the nth day. Events come nearly in order, so the last slot is where to look first.
  let near = 0;
  const slot = (at: string): number => {
    while (near < days && at >= starts[near]) near++;
    while (near > 0 && at < starts[near - 1]) near--;
    return near;
  };
  const column = () => new Array<number>(days + 2).fill(0);
  const steps = Object.fromEntries(STANDS.map(k => [k, column()])), flows = Object.fromEntries(FLOWS.map(k => [k, column()]));

  /** Counts the task where it stood, at the end of every slot from its last move up to `to`. */
  const stay = (t: Task, to: number) => {
    if (to <= t.since) return;
    const status = t.status ?? 'open';
    if (!isClosed(status)) {
      const steady = steps[status !== 'open' ? status : t.human ?? Boolean(t.row.human_only) ? 'human' : 'ready'];
      steady[t.since]++; steady[to]--;
    }
    t.since = to;
  };
  const move = (t: Task, at: string, status: string) => {
    const to = Math.max(slot(at), t.since);
    stay(t, to);
    if (status === t.status) return;
    t.status = status;
    // A task finished twice in one day is one finished task.
    if (status === 'done' && t.finished !== to) { t.finished = to; flows.finished[to]++; }
    if (status === 'dropped' && t.dropped !== to) { t.dropped = to; flows.dropped[to]++; }
  };
  // Some old closes left no event: a task that is closed now has been so since its completed_at.
  const settle = (t: Task) => { move(t, t.row.completed_at, t.row.status); t.settled = true; };

  return s.snapshot(() => {
    const tasks = new Map<string, Task>();
    for (const row of s.all("SELECT id,status,human_only,created_at,updated_at,completed_at FROM tasks WHERE workspace_id=? AND kind='work' ORDER BY id", s.ws)) {
      const since = slot(row.created_at);
      tasks.set(`T${row.id}`, { row, since });
      flows.made[since]++;
    }
    for (const e of s.all(`SELECT * FROM (SELECT id,entity_id,created_at,json_extract(detail,'$.after.status') AS status,json_extract(detail,'$.after.human_only') AS human,
          json_extract(detail,'$.before.status') AS was,json_extract(detail,'$.before.human_only') AS was_human,json_extract(detail,'$.before.completed_at') AS was_closed,
          CASE WHEN action IN ('created','imported') THEN json_extract(detail,'$.status') END AS first,CASE WHEN action='created' THEN json_extract(detail,'$.human_only') END AS first_human
        FROM events_all WHERE workspace_id=? AND entity='task' AND json_valid(detail))
      WHERE coalesce(status,human,first) IS NOT NULL ORDER BY id`, s.ws)) {
      const t = tasks.get(e.entity_id);
      if (!t || t.settled) continue;
      // An import does not say how the task began; its first change does.
      t.status ??= e.first ?? (isClosed(e.was) ? 'open' : e.was) ?? undefined;
      if (t.human === undefined && (e.first_human ?? e.was_human) !== null) t.human = Boolean(e.first_human ?? e.was_human);
      if (e.was && t.status !== e.was) move(t, isClosed(e.was) && e.was_closed || e.created_at, e.was);
      if (isClosed(t.row.status) && t.row.completed_at && e.created_at >= t.row.completed_at) { settle(t); continue; }
      if (e.status) move(t, e.created_at, e.status);
      if (e.human !== null) { stay(t, slot(e.created_at)); t.human = Boolean(e.human); }
    }
    for (const t of tasks.values()) {
      if (!t.settled && isClosed(t.row.status) && t.row.completed_at) settle(t);
      // What no event told is as the task says it is, from its last write on.
      t.status ??= isClosed(t.row.status) ? 'open' : t.row.status;
      if (t.status !== t.row.status) move(t, t.row.updated_at, t.row.status);
      if ((t.human ?? Boolean(t.row.human_only)) !== Boolean(t.row.human_only)) { stay(t, slot(t.row.updated_at)); t.human = Boolean(t.row.human_only); }
      stay(t, days + 1);
    }
    const stood = Object.fromEntries(STANDS.map(k => [k, 0])), rows: Row[] = [];
    let before = 0;
    for (let i = 0; i <= days; i++) {
      for (const k of STANDS) stood[k] += steps[k][i];
      const unfinished = STANDS.reduce((n, k) => n + stood[k], 0);
      if (i > 0) {
        const d = midnights[i - 1];
        rows.push({ day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, until: starts[i] ?? now.toISOString(), ...stood, unfinished,
          ...Object.fromEntries(FLOWS.map(k => [k, flows[k][i]])), change: unfinished - before });
      }
      before = unfinished;
    }
    return { days, generated_at: now.toISOString(), rows };
  });
}

const HEADS: [string, string][] = [['ready', 'ready'], ['doing', 'worked on'], ['review', 'in review'], ['blocked', 'blocked'], ['human', 'for a human'],
  ['unfinished', 'unfinished'], ['change', 'change'], ['made', 'made'], ['finished', 'finished'], ['dropped', 'dropped']];

export function formatTaskTrend(r: Row): string {
  const signed = (n: number) => n > 0 ? `+${n}` : String(n);
  const lines = (r.rows as Row[]).map((row, i, all) => [i === all.length - 1 ? 'now' : row.day, ...HEADS.map(([key]) => key === 'change' ? signed(row[key]) : String(row[key]))]);
  const table = [['day', ...HEADS.map(([, head]) => head)], ...lines], widths = table[0].map((_, i) => Math.max(...table.map(line => line[i].length)));
  return ['Tasks at the end of each day, and what was made, finished and dropped in it.', '',
    ...table.map(line => line.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  '))].join('\n');
}
