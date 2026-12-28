import { loadavg } from 'node:os';
import { availableMemoryMiB } from './jobs.js';
import type { Row, Store } from './storage.js';

export const MAX_EXPECTED_ACTIVE_MINUTES = 10_080;
export const MACHINE_DEMANDS = ['light', 'normal', 'heavy'] as const;
const MINUTE_MS = 60_000;
const ATTEMPT_LIMIT = 20;

function estimate(task: Row) {
  return {
    expected_active_minutes: task.expected_active_minutes ?? null,
    expected_machine_demand: task.expected_machine_demand ?? null,
    effective_machine_demand: task.heavy ? 'heavy' : task.expected_machine_demand ?? null,
  };
}

export function assignmentEstimate(before: Row | undefined, after: Row): Row {
  const target = after.owner ?? after.for_role ?? after.for_kind;
  const previous = before?.owner ?? before?.for_role ?? before?.for_kind;
  return target && after.kind === 'work' && target !== previous
    ? { runtime_assignment: { target, ...estimate(after) } }
    : {};
}

function machineObservation() {
  const load = process.platform === 'win32' ? undefined : loadavg()[0];
  let memory = null;
  try { memory = availableMemoryMiB(); } catch { /* Missing host data does not prevent completing work. */ }
  return { load_1m: load !== undefined && Number.isFinite(load) && load >= 0 ? load : null, available_mib: memory };
}

/** Time in doing, bounded by the lease and by session coverage when we recorded overlapping sessions. */
function activeMilliseconds(s: Store, task: Row, started: string, finished: string): number | null {
  const from = Date.parse(started), stopped = Date.parse(finished), lease = Date.parse(task.lease_until ?? '');
  const to = Number.isFinite(lease) ? Math.min(stopped, lease) : stopped;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  if (to === from) return 0;
  const sessions = s.all(`SELECT started_at,ended_at FROM sessions
    WHERE workspace_id=? AND role=? AND started_at<? AND (ended_at IS NULL OR ended_at>?) ORDER BY started_at`,
  s.ws, task.owner, new Date(to).toISOString(), started);
  if (!sessions.length) return to - from;
  let covered = 0, last = from;
  for (const session of sessions) {
    const start = Math.max(last, Date.parse(session.started_at));
    const end = Math.min(to, session.ended_at ? Date.parse(session.ended_at) : to);
    if (end > start) { covered += end - start; last = end; }
  }
  return covered;
}

/** Called under the same write transaction as the task transition. */
export function recordTaskRuntime(s: Store, before: Row, after: Row, at: string): Row {
  if (after.kind !== 'work') return {};
  const wasActive = before.status === 'doing' && before.owner != null;
  const active = after.status === 'doing' && after.owner != null;
  const continued = wasActive && active && before.owner === after.owner;
  const renewedAfterExpiry = continued && before.lease_until && before.lease_until < at && after.lease_until > at;
  const ending = wasActive && (!continued || renewedAfterExpiry);
  const completing = after.status === 'done' && before.status !== 'done';
  const observed = ending || completing ? machineObservation() : undefined;

  if (ending && observed) {
    const open = s.get(`SELECT id,started_at FROM task_runtime_attempts
      WHERE workspace_id=? AND task_id=? AND owner=? AND ended_at IS NULL`, s.ws, before.id, before.owner);
    if (open) s.run(`UPDATE task_runtime_attempts SET ended_at=?,active_ms=?,finish_load_1m=?,finish_available_mib=?
      WHERE workspace_id=? AND task_id=? AND id=?`, at, activeMilliseconds(s, before, open.started_at, at),
    observed.load_1m, observed.available_mib, s.ws, before.id, open.id);
    else s.run(`INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,ended_at,finish_load_1m,finish_available_mib)
      VALUES(?,?,?,?,?,?)`, s.ws, before.id, before.owner, at, observed.load_1m, observed.available_mib);
  }
  if (active && (!continued || renewedAfterExpiry)) {
    const planned = estimate(after);
    s.run(`INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,started_at,start_task_version,
      expected_active_minutes,expected_machine_demand,effective_machine_demand) VALUES(?,?,?,?,?,?,?,?)`,
    s.ws, after.id, after.owner, at, after.version, planned.expected_active_minutes, planned.expected_machine_demand, planned.effective_machine_demand);
  }
  return { ...assignmentEstimate(before, after), ...(completing && observed ? { runtime_finish: { at, ...observed } } : {}) };
}

export function taskRuntime(s: Store, task: Row): Row {
  const totals = s.get(`SELECT count(*) AS attempts,count(ended_at) AS ended,count(active_ms) AS measured,sum(active_ms) AS total
    FROM task_runtime_attempts WHERE workspace_id=? AND task_id=?`, s.ws, task.id)!;
  const attempts = s.all(`SELECT id,owner,started_at,ended_at,start_task_version,expected_active_minutes,expected_machine_demand,
    effective_machine_demand,active_ms,finish_load_1m,finish_available_mib FROM task_runtime_attempts
    WHERE workspace_id=? AND task_id=? ORDER BY id DESC LIMIT ?`, s.ws, task.id, ATTEMPT_LIMIT);
  const latest = s.get(`SELECT CASE WHEN json_valid(detail) THEN json_extract(detail,'$.runtime_finish') END AS observed FROM events_all
    WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('completed','attended-completed') ORDER BY id DESC LIMIT 1`, s.ws, `T${task.id}`);
  return {
    ...estimate(task),
    attempt_count: totals.attempts,
    actual_active_minutes: totals.ended && totals.ended === totals.measured ? totals.total / MINUTE_MS : null,
    finish_observation: latest?.observed ? JSON.parse(latest.observed) : null,
    attempts: attempts.map(({ active_ms, ...attempt }) => ({ ...attempt, active_minutes: active_ms == null ? null : active_ms / MINUTE_MS })),
  };
}
