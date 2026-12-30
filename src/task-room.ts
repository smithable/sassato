// One admission decision for a pick, a supervisor round and the check before claiming a start.
import { loadavg } from 'node:os';
import { machine } from './jobs.js';
import { inLook, once } from './look.js';
import { roleRuns } from './placement.js';
import { activeStop } from './control.js';
import { DEPENDENCIES_DONE_SQL } from './task-readiness.js';
import { placedFor, readyRows } from './pick.js';
import { positivelyGone } from './supervisor-monitor.js';
import { START_FRESH_MS } from './supervisor-start.js';
import { busyWith, startsAsked } from './supervisor-placement.js';
import { onOffer } from './supervisor-workers.js';
import type { Row, Store } from './storage.js';

export const PICK_MIN_MB = 3000;
export const LIGHT_CATEGORIES = ['research', 'review', 'design', 'docs'];
export interface Room { load?: number; mem?: number }
export const heavyTask = (row: Row): boolean => !!row.heavy || row.expected_machine_demand === 'heavy';
const demand = (row: Row) => heavyTask(row) ? 'heavy' : row.expected_machine_demand ?? null;
const comparable = (row: Row) => JSON.stringify([row.category, row.size, row.work_type, demand(row)]);

type Times = Map<string, number[]>;
let round: { s: Store; ws: number; times?: Times } | undefined;

// Only completed timings stay fixed for a synchronous round. Admission and task state
// are still read afresh in every write transaction. Other stores and workspaces never share.
export function withRoundTimes<T>(s: Store, run: () => T): T {
  const prior = round;
  round = { s, ws: s.ws };
  try { return run(); } finally { round = prior; }
}

function recentTimes(s: Store): Times {
  if (round?.s === s && round.ws === s.ws) return round.times ??= completedTimes(s);
  return once(s, ['completed-times'], () => completedTimes(s));
}

// One sample per completed task, never an attempt, a partial time or another workspace's history.
// Load and free memory at finish describe the whole host, not this task's peak consumption.
function completedTimes(s: Store): Times {
  const times = new Map<string, number[]>();
  for (const row of s.all(`SELECT t.category,t.size,t.work_type,t.heavy,t.expected_machine_demand,sum(a.active_ms) AS ms
    FROM task_runtime_attempts a JOIN tasks t ON t.workspace_id=a.workspace_id AND t.id=a.task_id
    WHERE a.workspace_id=? AND t.kind='work' AND t.status='done' AND t.category IS NOT NULL
    AND a.task_id IN (SELECT DISTINCT task_id FROM task_runtime_attempts WHERE workspace_id=? ORDER BY task_id DESC LIMIT 1024)
    GROUP BY t.id HAVING count(*)=count(a.active_ms) AND count(*)=count(a.ended_at)
    ORDER BY t.completed_at DESC,t.id DESC`, s.ws, s.ws)) {
    const key = comparable(row), group = times.get(key) ?? [];
    if (group.length < 5) group.push(Math.ceil(row.ms / 60_000));
    times.set(key, group);
  }
  return times;
}

const AGE_MS = 30 * 60_000;
function duration(s: Store, row: Row): { minutes: number; why: string } {
  const planned = row.expected_active_minutes;
  const samples = (row.category && recentTimes(s).get(comparable(row))) || [];
  const median = samples.length ? [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)] : 0;
  const minutes = Math.max(planned, median);
  return { minutes, why: `estimated ${planned} min${minutes > planned ? `, raised to ${minutes} min by ${samples.length} comparable completion${samples.length === 1 ? '' : 's'}` : ''}` };
}

/** Priority first. A shorter estimate can pass only other fresh, timed tasks at the same priority.
 * After half an hour age wins. An unknown duration keeps its place. */
export function orderReady(s: Store, rows: Row[], at: string): Row[] {
  const since = new Date(Date.parse(at) - AGE_MS).toISOString();
  const timed = (row: Row) => row.expected_active_minutes != null && row.created_at > since;
  return inLook(s, () => {
    for (let i = 0; i < rows.length;) {
      const first = i++;
      if (!timed(rows[first])) continue;
      while (i < rows.length && rows[i].priority === rows[first].priority && timed(rows[i])) i++;
      if (i === first + 1) continue;
      const group = rows.slice(first, i).map(row => ({ row, ...duration(s, row) }));
      group.sort((a, b) => a.minutes - b.minutes).forEach(({ row }, j) => { rows[first + j] = row; });
    }
    return rows;
  });
}

export function estimateReason(s: Store, row: Row): string {
  const details: string[] = [];
  if (row.expected_active_minutes != null) {
    details.push(duration(s, row).why, Date.now() - Date.parse(row.created_at) >= AGE_MS ? 'age takes precedence' : 'shorter first among fresh estimates');
  }
  if (row.expected_machine_demand) details.push(`demand ${row.expected_machine_demand}${row.heavy && row.expected_machine_demand !== 'heavy' ? ', --heavy takes precedence' : ''}`);
  return details.length ? '; ' + details.join('; ') : '';
}

function managedOwners(s: Store): Map<string, Row> {
  return once(s, ['managed-owners'], () => new Map(s.all(`SELECT w.role,w.pid,w.process_start,
    json_extract(w.context,'$.task_id') task, json_extract(w.context,'$.read') AS read,
    (SELECT min(t.created_at) FROM managed_transitions t WHERE t.worker_id=w.id AND t.generation=w.generation) born
    FROM managed_workers w WHERE w.workspace_id=? AND w.state IN ('starting','reconciling','running')
    ORDER BY born,w.role`, s.ws).map(w => [w.role, { ...w,
      gone: !!w.pid && !!w.process_start && positivelyGone(Number(w.pid), String(w.process_start)) }])));
}

export const hasGeneration = (s: Store, role: string): boolean => managedOwners(s).has(role);

// A missing PID during launch, or an uncertain process, is not proof of exit.
export function heavyUnavailable(s: Store, role: string): string | undefined {
  if (once(s, ['stop', role], () => activeStop(s, [role]))) return `a STOP is active for ${role}`;
  if (managedOwners(s).get(role)?.gone) return `${role}'s process is gone`;
  if (busyWith(s, role)) return `${role} still has work in hand`;
}

// Preserve a start across rounds and through reconciliation. Ready order (including a changed
// estimate) breaks ties only between assignments that have no request, launch or offer yet.
function reservedHeavy(s: Store): number | undefined {
  return once(s, ['reserved-heavy'], () => {
    const now = Date.now(), workers = managedOwners(s);
    const active = s.all(`SELECT id,owner FROM tasks t WHERE workspace_id=? AND kind='work' AND status='doing'
      AND ${DEPENDENCIES_DONE_SQL}
      AND lease_until>? AND (heavy=1 OR expected_machine_demand='heavy') ORDER BY id`, s.ws, new Date(now).toISOString())
      .find(row => !workers.get(row.owner)?.gone);
    if (active) return active.id;
    // Open is not enough: a delayed task or one waiting on a prerequisite cannot reserve ahead of it.
    const rows = readyRows(s).rows.filter(heavyTask);
    const ready = new Map(rows.map(row => [`T${row.id}`, row]));
    for (const w of workers.values()) {
      const row = ready.get(w.task);
      if (!w.read && row && (row.owner ?? row.for_role) === w.role && !heavyUnavailable(s, w.role)) return row.id;
    }
    for (const start of startsAsked(s)) {
      if (start.read || now - Date.parse(start.created_at) > START_FRESH_MS) continue;
      const row = ready.get(start.task);
      if (row && (row.owner ?? row.for_role ?? start.role) === start.role && !heavyUnavailable(s, start.role)) return row.id;
    }
    const offered = rows.find(row => !row.owner && onOffer(s, row, now));
    if (offered) return offered.id;
    return rows.find(row => {
      const role = row.owner ?? row.for_role;
      return role && workers.has(role) && !heavyUnavailable(s, role) && placedFor(s, row, role, !roleRuns(s, role));
    })?.id;
  });
}

export function noRoomNow(s: Store, row: Row, room: Room | undefined, heavyGiven = false, m = machine()): string | undefined {
  const high = (room?.load ?? loadavg()[0]) >= m.cores, mem = room?.mem ?? m.availableMb;
  if (mem < PICK_MIN_MB) return `${mem} MB available, under ${PICK_MIN_MB} MB`;
  if (heavyTask(row)) {
    if (heavyGiven) return 'a heavy task was given already this round';
    if (high) return 'it is heavy and the load is high';
    if (once(s, ['heavy-running'], () => !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1"))) return 'it is heavy and a heavy job runs';
    const role = row.owner ?? row.for_role, unavailable = role && heavyUnavailable(s, role);
    if (unavailable) return unavailable;
    const held = reservedHeavy(s);
    if (held !== undefined && held !== row.id) return `T${held} already holds the heavy place`;
  }
  if (high && (!LIGHT_CATEGORIES.includes(String(row.category)) || demand(row) === 'normal')) return 'the load is high and it is not light work';
  return undefined;
}
