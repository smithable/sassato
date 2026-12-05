// Whether any provider session of a role may still be running, as a supervised first start and retire ask it.
import { readFileSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { sessionState } from './coordination.js';

/** Room for a wall clock that was stepped between a recorded time and now. */
export const CLOCK_MARGIN_S = 300;

/** When this boot began, in seconds; NaN when it cannot be read. */
export function bootedAt(read: (path: string) => string): number {
  try { return Number(/^btime (\d+)$/m.exec(read('/proc/stat'))?.[1]); } catch { return NaN; }
}

/**
 * Every session row of the role is positively over. A row with a process identity is judged by it. A row without one
 * (T2315) only by time: it ended before this boot, and no process survives a restart. A row with no end, an end in
 * this boot, or a boot time that cannot be read leaves it unknown.
 */
export function sessionsGone(s: Store, role: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): boolean {
  return s.all('SELECT * FROM sessions WHERE role=?', role).every((row: Row) => row.pid && row.process_start
    ? ['ended', 'stale'].includes(sessionState(row))
    : Date.parse(row.ended_at) / 1000 < bootedAt(read) - CLOCK_MARGIN_S);
}
