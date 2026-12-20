// A reservation is an intent, never a supervisor-start request. This stage has no
// activation or release path. Even expired or revoked intents keep their resources.
import type { Store } from './storage.js';

export const RESERVATION = 'allocation-reservation';
export const reservations = `SELECT workspace_id,entity_id,detail,created_at FROM events_all
  WHERE entity='${RESERVATION}' AND action='reserved'`;

export function heldForAllocation(s: Store, task: string): boolean {
  return !!s.get(`SELECT 1 FROM (${reservations}) WHERE workspace_id=? AND json_extract(detail,'$.task')=? LIMIT 1`, s.ws, task);
}

// Each unanswered static request costs a seat until its own managed generation exists.
// A role match alone is insufficient. Unknown providers count against every provider.
export function occupiedSeats(s: Store): { workspace_id: number; provider: string | null }[] {
  return s.all(`WITH pending AS (
      SELECT id,workspace_id,entity_id role,detail FROM events WHERE id IN
        (SELECT max(id) FROM events WHERE entity='supervisor-start' GROUP BY workspace_id,entity_id)
      AND action='requested')
    SELECT workspace_id,provider FROM managed_workers
    UNION ALL SELECT p.workspace_id,coalesce(json_extract(p.detail,'$.provider'),r.provider)
      FROM pending p LEFT JOIN roles r ON r.workspace_id=p.workspace_id AND r.name=p.role
      WHERE NOT EXISTS (SELECT 1 FROM managed_workers w JOIN managed_transitions t ON t.worker_id=w.id
        WHERE w.workspace_id=p.workspace_id AND w.role=p.role AND t.generation=w.generation AND t.idempotency_key='start-' || p.id)
    UNION ALL SELECT workspace_id,json_extract(detail,'$.provider') FROM (${reservations})`)
    .map(r => ({ workspace_id: r.workspace_id, provider: r.provider }));
}

export function reservationConflict(s: Store, role: string, checkout: string, task?: string, consuming = 0): string | undefined {
  if (s.get(`SELECT 1 FROM (${reservations}) WHERE json_extract(detail,'$.alias')=? OR json_extract(detail,'$.checkout')=?
    OR (workspace_id=? AND json_extract(detail,'$.task')=?) LIMIT 1`, role, checkout, s.ws, task ?? null))
    return 'A numbered allocation reserves this role, checkout or task';
  if (s.get(`SELECT 1 FROM events WHERE id IN (SELECT max(id) FROM events WHERE entity='supervisor-start' GROUP BY workspace_id,entity_id)
    AND action='requested' AND id<>? AND (entity_id=? OR json_extract(detail,'$.checkout')=?
      OR (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`, consuming, role, checkout, s.ws, task ?? null))
    return 'A pending start reserves this role, checkout or task';
  return undefined;
}

export function localSeats(s: Store): number {
  return occupiedSeats(s).filter(seat => seat.workspace_id === s.ws).length;
}
