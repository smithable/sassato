import type { Row, Store } from './storage.js';

const kept = new WeakMap<Store, Map<string, { upto: number; found?: Row }>>();
/**
 * T5100: a search of the event log no index answers (by actor), made again and again by a service that stays up. Events are
 * only added, so each search reads those since the last one and is given what that one found. What this connection wrote
 * itself and has not committed may yet be undone and its numbers used again, so nothing is kept while there is such.
 */
export function searchLog(s: Store, key: string, read: (after: number, upto: number, found: Row | undefined) => Row | undefined): Row | undefined {
  const of = kept.get(s) ?? new Map<string, { upto: number; found?: Row }>(), name = `${s.ws}:${key}`, last = of.get(name);
  kept.set(s, of);
  const upto = Number(s.get('SELECT max(id) n FROM events WHERE workspace_id=?', s.ws)?.n ?? 0);
  const found = read(last?.upto ?? 0, upto, last?.found);
  if (!s.uncommitted) of.set(name, { upto, ...(found ? { found } : {}) });
  return found;
}
