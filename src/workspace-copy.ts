// The part of a workspace that a machine keeps for when the server is away: what an agent reads anyway.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check } from './errors.js';

export const PIECE = 64 * 1024;
const OWN = 'workspace_id=:ws';
/** Named here or not copied at all, so a table added later stays on the server until someone decides. */
export const COPIED: Record<string, string> = {
  workspaces: 'id=:ws', schema_migrations: '1',
  ...Object.fromEntries(['roles', 'tasks', 'dependencies', 'blockers', 'questions', 'messages', 'receipts', 'kind_mail', 'kind_claims', 'facts', 'feedback', 'events', 'documents', 'wip',
    'role_notes', 'sessions', 'stop_requests', 'topic_links', 'schedules', 'occurrences', 'schedule_ticks', 'reminders', 'rule_loads', 'rule_proposals', 'rule_versions', 'merges', 'merge_tasks',
    'words_marks', 'task_closings', 'refusals', 'jobs', 'removals', 'scored_wake_delivery', 'supervisor_pings', 'task_runtime_attempts'].map((table) => [table, OWN])),
  question_next_steps: 'question_id IN (SELECT id FROM live.questions WHERE workspace_id=:ws)',
  merge_authors: 'merge_id IN (SELECT id FROM live.merges WHERE workspace_id=:ws)', merge_readers: 'merge_id IN (SELECT id FROM live.merges WHERE workspace_id=:ws)',
};
/** What a human said and its replies, approvals given, imported files, the archive, and what describes the server's own machine. */
export const LEFT_OUT = new Set(('said|said_links|said_replies|said_reply_links|said_unanswered|relay_actions|standing_grants|standing_grant_uses|standing_install_reviews|standing_install_uses|imports|import_items|'
  + 'archive_events|archive_kind_claims|archive_kind_mail|archive_members|archive_messages|archive_receipts|archive_runs|token_spans|workspace_paths|checkout_bindings|task_briefs|project_checkouts|registry_checkouts|registry_projects|registry_repositories|'
  + 'managed_controllers|managed_transitions|managed_workers|job_bookings|supervisor_waiters|role_principals|principal_generations|principal_releases|restored_generations|deferred_reviews|deferred_review_audit|deferred_review_modes|deferred_review_shortages').split('|'));

const quoted = (value: string): string => `"${value.replaceAll('"', '""')}"`;
interface Item { type: string; name: string; tbl_name: string; sql: string }
const schemaOf = (db: DatabaseSync, schema: string): Item[] => db.prepare(`SELECT type,name,tbl_name,sql FROM ${schema}.sqlite_master WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid`).all() as unknown as Item[];
/** Those that keep the search index in step run on the server too; the others guard a database in use. */
const indexing = (item: Item): boolean => item.type === 'trigger' && item.tbl_name === 'documents';

export interface Built { at: string; cursor: number; schema: number; size: number; sha256: string; pieces: string[]; triggers: string[]; file: string }

/** Brings the kept copy up to date row by row, so that most of its pages, and with them its pieces, stay the same. */
export function buildCopy(database: string, workspace: string, folder: string): Built {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, 'copy.db'), db = new DatabaseSync(path);
  let cursor = 0, schema = 0, triggers: string[] = [];
  try {
    chmodSync(path, 0o600);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF; PRAGMA secure_delete=ON; PRAGMA cache_size=-65536; PRAGMA busy_timeout=30000');
    db.prepare('ATTACH DATABASE ? AS live').run(database);
    db.exec('BEGIN');
    const items = schemaOf(db, 'live');
    schema = Number((db.prepare('PRAGMA live.user_version').get() as { user_version: number }).user_version);
    triggers = items.filter((item) => item.type === 'trigger' && !indexing(item)).map((item) => item.sql);
    const shape = items.filter((item) => !/^search_/.test(item.name) && (item.type !== 'trigger' || indexing(item))), wanted = JSON.stringify(shape.map((item) => item.sql).sort());
    const have = schemaOf(db, 'main').filter((item) => !/^search_/.test(item.name));
    if (have.length && JSON.stringify(have.map((item) => item.sql).sort()) !== wanted) { db.exec('ROLLBACK'); throw new Reshaped(); }
    if (!have.length) { for (const item of shape) if (item.name !== 'sqlite_sequence') db.exec(item.sql); }
    db.exec('CREATE TEMP TABLE IF NOT EXISTS changed(id INTEGER PRIMARY KEY)');
    const ws = (db.prepare('SELECT id FROM live.workspaces WHERE name=?').get(workspace) as { id: number } | undefined)?.id;
    check(ws !== undefined, `No workspace ${workspace}`, 3);
    const count = (name: string): number => Number((db.prepare(`SELECT count(*) AS n FROM ${name}`).get() as { n: number }).n), removed = count('main.removals') !== count('live.removals');
    for (const item of items) {
      if (item.type !== 'table' || !Object.hasOwn(COPIED, item.name)) continue;
      const table = quoted(item.name), where = COPIED[item.name].replaceAll(':ws', String(ws));
      const columns = (db.prepare(`PRAGMA live.table_info(${table})`).all() as { name: string }[]).map((column) => quoted(column.name)).join(',');
      db.exec('DELETE FROM changed');
      // Events are only ever added, but for the words a human has removed.
      if (item.name === 'events' && !removed) db.exec(`INSERT INTO changed SELECT rowid FROM live.events WHERE ${where} AND id>(SELECT coalesce(max(id),0) FROM main.events)`);
      else {
        db.exec(`INSERT INTO changed SELECT DISTINCT rowid FROM (SELECT rowid,${columns} FROM live.${table} WHERE ${where} EXCEPT SELECT rowid,${columns} FROM main.${table})`);
        db.exec(`DELETE FROM main.${table} WHERE rowid IN (SELECT id FROM changed) OR rowid NOT IN (SELECT rowid FROM live.${table} WHERE ${where})`);
      }
      db.exec(`INSERT INTO main.${table}(rowid,${columns}) SELECT rowid,${columns} FROM live.${table} WHERE rowid IN (SELECT id FROM changed) ORDER BY rowid`);
    }
    db.exec(`PRAGMA main.user_version=${schema}; COMMIT`);
    cursor = Number((db.prepare('SELECT coalesce(max(id),0) AS n FROM main.events').get() as { n: number }).n);
  } finally { db.close(); }
  const file = `ready-${Date.now()}.db`, whole = createHash('sha256'), pieces: string[] = [], buffer = Buffer.alloc(PIECE);
  let size = 0;
  copyFileSync(path, join(folder, file));
  const fd = openSync(join(folder, file), 'r');
  try {
    for (let n = readSync(fd, buffer, 0, PIECE, null); n; n = readSync(fd, buffer, 0, PIECE, null)) {
      const piece = buffer.subarray(0, n);
      whole.update(piece); size += n; pieces.push(createHash('sha256').update(piece).digest('hex').slice(0, 32));
    }
  } finally { closeSync(fd); }
  return { at: new Date().toISOString(), cursor, schema, size, sha256: whole.digest('hex'), pieces, triggers, file };
}
class Reshaped extends Error {}

/** After an upgrade the copy starts anew. The server serves the file that ready.json names; the one before it may still be going out. */
export function renewReady(database: string, workspace: string, folder: string): Built {
  let built: Built;
  try { built = buildCopy(database, workspace, folder); }
  catch (error) { rmSync(join(folder, 'copy.db'), { force: true }); if (!(error instanceof Reshaped)) throw error; built = buildCopy(database, workspace, folder); }
  const ready = join(folder, 'ready.json'), before = existsSync(ready) ? (JSON.parse(readFileSync(ready, 'utf8')) as Built).file : undefined;
  writeFileSync(`${ready}.part`, JSON.stringify(built), { mode: 0o600 });
  renameSync(`${ready}.part`, ready);
  if (before && before !== built.file) rmSync(join(folder, before), { force: true });
  return built;
}
