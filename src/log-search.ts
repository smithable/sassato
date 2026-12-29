import type { Row, Store } from './storage.js';

interface Kept { upto: number; archived: number; found?: Row }
const kept = new WeakMap<Store, Map<string, Kept>>();
/**
 * T5100: a search of the event log no index answers (by actor), made again and again by a service that stays up. Between two
 * runs of the archive events are only added, so each search reads those since the last one and is given what that one found.
 * An archive takes events out: after one the search starts over, and answers as a process that has just started would.
 * What this connection wrote itself and has not committed may yet be undone and its numbers used again, so nothing is kept
 * while there is such.
 */
export function searchLog(s: Store, key: string, read: (after: number, upto: number, found: Row | undefined) => Row | undefined): Row | undefined {
  const of = kept.get(s) ?? new Map<string, Kept>(), name = `${s.ws}:${key}`;
  kept.set(s, of);
  // Read first: an archive that ends during this search is seen by the next, which then starts over.
  const archived = Number(s.get('SELECT max(id) n FROM archive_runs WHERE workspace_id=?', s.ws)?.n ?? 0);
  const before = of.get(name), last = before?.archived === archived ? before : undefined;
  const upto = Number(s.get('SELECT max(id) n FROM events WHERE workspace_id=?', s.ws)?.n ?? 0);
  const found = read(last?.upto ?? 0, upto, last?.found);
  if (!s.uncommitted) of.set(name, { upto, archived, ...(found ? { found } : {}) });
  return found;
}

/** How far the ids and the times of two writers may disagree (T2583). */
export const SKEW_MS = 60_000;

/**
 * An event id from which every event at or after a time follows, by bisection on the primary key: a few reads, never a scan (T2568).
 * Ids and times rise together only to within a little (two writers' clocks, T2583), so the search is for a minute before the time:
 * the id may be a little early, never late, and the caller's own time test (created_at >= from) keeps the answer exact.
 * `margin` is how far a clock may have been set back in the log without hiding an event (T6688).
 */
export function firstIdFrom(s: Store, from: string, margin = SKEW_MS): number {
  const at = Date.parse(from), bound = Number.isNaN(at) ? from : new Date(at - margin).toISOString();
  const top = s.get('SELECT max(id) m FROM events WHERE workspace_id=?', s.ws)?.m;
  let lo = 0, hi = Number(top ?? 0) + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2), row = s.get('SELECT created_at FROM events WHERE id>=? ORDER BY id LIMIT 1', mid);
    if (!row || String(row.created_at) >= bound) hi = mid; else lo = mid + 1;
  }
  return lo;
}
