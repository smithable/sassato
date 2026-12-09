import type { Row, Store } from './storage.js';
import { DEFAULT_BUSY_CAP_MINUTES } from './workspace-settings.js';

/** T2764: a session says it is in a turn (`busy`) and when it is ready again (`free`). The mark is a session event with no text; it is no work and no change for the nudge or the stall look. */
export type BusyState = 'busy' | 'free';
const MINUTE = 60_000;

export interface BusyLook { state: BusyState; at: string; minutes: number; stale: boolean }

/** The role's latest mark, or undefined when it never marked. A busy mark older than the cap is stale: it never excuses anything. */
export function busyOf(s: Store, role: string, capMinutes: number, nowMs = Date.now()): BusyLook | undefined {
  const last = s.get("SELECT action,created_at FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action IN ('busy','free') ORDER BY id DESC LIMIT 1", s.ws, role);
  if (!last) return undefined;
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(String(last.created_at))) / MINUTE));
  return { state: last.action as BusyState, at: String(last.created_at), minutes, stale: last.action === 'busy' && minutes >= capMinutes };
}

/** Writes the actor's mark. Free after free changes nothing, and a busy mark younger than the cap is not repeated (the turn keeps its start time). */
export function markBusy(s: Store, state: BusyState, capMinutes = DEFAULT_BUSY_CAP_MINUTES, nowMs = Date.now()): Row {
  const role = s.requireActor(), before = busyOf(s, role, capMinutes, nowMs);
  if (before && before.state === state && (state === 'free' || !before.stale)) return { role, state, changed: false, since: before.at };
  s.event('session', role, state, { role });
  return { role, state, changed: true };
}
