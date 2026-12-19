import type { Store, Row } from './storage.js';
import { check } from './errors.js';

// Identity history outlives sessions, controller rows and the live event log.
// Never infer a generation from the alias or a wall-clock timestamp.
export const principalHistory = `
CREATE INDEX principals_by_alias ON role_principals(alias,incarnation);
CREATE TABLE principal_generations(
  principal_id TEXT NOT NULL REFERENCES role_principals(principal_id),
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  event_id INTEGER NOT NULL UNIQUE,
  controller_id TEXT NOT NULL CHECK(length(controller_id)>0),
  controller_epoch INTEGER NOT NULL CHECK(controller_epoch BETWEEN 1 AND 9007199254740991),
  template_digest TEXT NOT NULL CHECK(length(template_digest)>0),
  task_id INTEGER NOT NULL,
  model TEXT NOT NULL CHECK(length(model)>0),
  advisor TEXT CHECK(length(advisor)>0),
  PRIMARY KEY(principal_id,generation)
) STRICT;
CREATE INDEX generation_controller_epoch ON principal_generations(controller_id,controller_epoch);
CREATE TABLE principal_releases(
  principal_id TEXT PRIMARY KEY REFERENCES role_principals(principal_id),
  event_id INTEGER NOT NULL UNIQUE
) STRICT;
-- A restored database retains history, never authority over a running host.
CREATE TABLE restored_generations(
  principal_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY(principal_id,generation),
  FOREIGN KEY(principal_id,generation) REFERENCES principal_generations(principal_id,generation)
) STRICT;
-- Deleted pre-migration roles may survive only in historical records. There
-- is no trustworthy incarnation to infer for them. Leave the name unavailable.
CREATE TRIGGER principal_legacy_history BEFORE INSERT ON role_principals
WHEN NEW.incarnation>0 AND (
 EXISTS(SELECT 1 FROM events_all WHERE actor IN (NEW.alias,NEW.role_key)
   OR (entity IN ('role','checkpoint','wip','notification-progress','waiter','wake-delivery')
       AND entity_id IN (NEW.alias,NEW.role_key)))
 OR EXISTS(SELECT 1 FROM archive_receipts WHERE recipient IN (NEW.alias,NEW.role_key))
 OR EXISTS(SELECT 1 FROM archive_messages WHERE sender IN (NEW.alias,NEW.role_key))
 OR EXISTS(SELECT 1 FROM tasks WHERE reviewed_by IN (NEW.alias,NEW.role_key))
 OR EXISTS(SELECT 1 FROM relay_actions WHERE relay IN (NEW.alias,NEW.role_key)))
BEGIN SELECT RAISE(ABORT,'Ambiguous legacy identity history'); END;
CREATE TRIGGER principal_sequence BEFORE INSERT ON role_principals
WHEN NEW.incarnation>0 AND (
 NEW.incarnation<>1+coalesce((SELECT max(incarnation) FROM role_principals WHERE alias=NEW.alias),0)
 OR EXISTS(SELECT 1 FROM role_principals p LEFT JOIN principal_releases r USING(principal_id)
           WHERE p.alias=NEW.alias AND r.principal_id IS NULL AND p.incarnation>0))
BEGIN SELECT RAISE(ABORT,'Alias is reserved or incarnation is stale'); END;
CREATE TRIGGER generation_sequence BEFORE INSERT ON principal_generations
WHEN NEW.generation<>1+coalesce((SELECT max(generation) FROM principal_generations WHERE principal_id=NEW.principal_id),0)
 OR EXISTS(SELECT 1 FROM principal_releases WHERE principal_id=NEW.principal_id)
 OR EXISTS(SELECT 1 FROM principal_generations WHERE event_id=NEW.event_id)
 OR EXISTS(SELECT 1 FROM principal_generations WHERE controller_id=NEW.controller_id AND controller_epoch>NEW.controller_epoch)
 OR EXISTS(SELECT 1 FROM principal_generations g JOIN restored_generations r USING(principal_id,generation)
           WHERE g.controller_id=NEW.controller_id AND g.controller_epoch>=NEW.controller_epoch)
 OR NOT EXISTS(
   SELECT 1 FROM role_principals p JOIN events_all e ON e.workspace_id=p.workspace_id
   JOIN tasks t ON t.workspace_id=p.workspace_id AND t.id=NEW.task_id
   WHERE p.principal_id=NEW.principal_id AND p.incarnation>0 AND e.id=NEW.event_id
   AND e.entity='principal' AND e.entity_id=p.principal_id AND e.action='activated'
   AND NOT EXISTS(SELECT 1 FROM principal_generations g WHERE g.principal_id=p.principal_id AND g.event_id>=e.id)
   AND NOT EXISTS(SELECT 1 FROM role_principals old JOIN principal_releases r USING(principal_id)
                  WHERE old.alias=p.alias AND r.event_id>=e.id))
BEGIN SELECT RAISE(ABORT,'Invalid or stale principal generation'); END;
CREATE TRIGGER release_sequence BEFORE INSERT ON principal_releases
WHEN EXISTS(SELECT 1 FROM principal_releases WHERE principal_id=NEW.principal_id OR event_id=NEW.event_id)
 OR NOT EXISTS(
   SELECT 1 FROM role_principals p JOIN events_all e ON e.workspace_id=p.workspace_id
   WHERE p.principal_id=NEW.principal_id AND e.id=NEW.event_id AND e.entity='principal'
   AND e.entity_id=p.principal_id AND e.action='released'
   AND e.id>(SELECT max(event_id) FROM principal_generations WHERE principal_id=p.principal_id))
BEGIN SELECT RAISE(ABORT,'Invalid or duplicate principal release'); END;
${['principal_generations','principal_releases','restored_generations'].map(table => `
CREATE TRIGGER ${table}_fixed BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT,'Principal history is immutable'); END;
CREATE TRIGGER ${table}_retained BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT,'Principal history is immutable'); END;`).join('')}
`;

/** An internal address pins one incarnation. Human-readable aliases never resolve implicitly. */
export function currentPrincipal(s: Store, key: string): Row {
  const row = s.get(`SELECT p.*,g.* FROM role_principals p JOIN principal_generations g USING(principal_id)
    LEFT JOIN principal_releases r USING(principal_id)
    WHERE p.workspace_id=? AND p.role_key=? AND p.incarnation>0 AND r.principal_id IS NULL
    ORDER BY g.generation DESC LIMIT 1`, s.ws, key);
  check(row, 'Unknown or retired worker identity', 4);
  check(!s.get('SELECT 1 FROM restored_generations WHERE principal_id=? AND generation=?', row.principal_id, row.generation),
    'Restored worker requires host reconciliation', 4);
  return row;
}

// A process already connected before the schema upgrade will not re-open the
// database to see user_version. Refuse its writes involving allocated addresses.
// The marker distinguishes client versions only. It never authenticates a caller.
const guardedColumns: Record<string,string[]> = {
  roles:['name'], tasks:['owner','for_role','creator','reviewed_by'], events:['actor'],
  messages:['sender'], receipts:['recipient'], sessions:['role'], wip:['role'],
  role_notes:['role'], scored_wake_delivery:['role'], managed_workers:['role'],
  checkout_bindings:['role'], task_briefs:['role'], jobs:['role'], relay_actions:['human','relay'],
  kind_claims:['role'],
};
export const principalWriteGuards = Object.entries(guardedColumns).flatMap(([table,columns]) =>
  ['INSERT','UPDATE','DELETE'].map(op => {
    const rows = op==='INSERT' ? ['NEW'] : op==='DELETE' ? ['OLD'] : ['OLD','NEW'];
    const dynamic = rows.flatMap(row => columns.map(c => `${row}.${c} GLOB '@*'`)).join(' OR ');
    return `CREATE TRIGGER principal_writer_${table}_${op} BEFORE ${op} ON ${table}
      WHEN (${dynamic}) AND NOT EXISTS(SELECT 1 FROM pragma_function_list WHERE name='sassato_principal_v1')
      BEGIN SELECT RAISE(ABORT,'Allocated worker requires a principal-aware writer'); END;`;
  })).join('\n');
