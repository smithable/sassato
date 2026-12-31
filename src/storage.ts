import { currentPrincipal, principalHistory, principalWriteGuards } from './principal-history.js';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { mkdirSync, existsSync, realpathSync, chmodSync, rmSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { check, fail, name, now, safe, id } from './errors.js';
import { newerBuildMessage } from './runtime-link.js';
import { backupBeforeFormat, newerFormatHelp } from './format-backup.js';
import { assertManagedIdentity,assertManagedWrite,type ManagedCredentials,type ManagedWriteMode } from './managed-generation.js';
import { DEFERRED_MERGE_PARENT_MIGRATION, DEFERRED_REVIEW_MIGRATION } from './deferred-review-schema.js';
import { STANDING_GRANT_MIGRATION } from './standing-grant-schema.js';
import type { UpkeepUse } from './standing-grants.js';
import { JOB_BOOKING_MIGRATION } from './job-booking-schema.js';

// SQLite rows deliberately stay flexible at this small adapter boundary.
export type Row = Record<string, any>;
export type Param = SQLInputValue;
/** SQL: an event a waiter wrote on its own (a mail or a schedule's tick), which is not its role's work. */
export const WATCHERS = "(CASE WHEN json_valid(detail) THEN json_extract(detail,'$.watcher') IS 1 ELSE 0 END)";
export const SCHEMA_VERSION = 60;
// Prepared statements kept per connection; bounded because some SQL embeds a variable number of placeholders.
const STATEMENT_CACHE = 256;
export function databasePath(value?: string): string {
  const path = resolve(value ?? process.env.SASSATO_DB ?? `${process.env.XDG_DATA_HOME ?? `${homedir()}/.local/share`}/sassato/sassato.db`);
  let ancestor = path;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  const canonical = realpathSync(ancestor);
  check(!/^\/mnt\/[a-z](?:\/|$)/i.test(path) && !/^\/mnt\/[a-z](?:\/|$)/i.test(canonical), 'Keep the database on native Linux/WSL storage, not a Windows mount');
  return path;
}
const NUMBERED: Record<string, string> = { tasks: 'T', messages: 'M', questions: 'H', blockers: 'B', facts: 'F', feedback: 'K' };
/** What this process made, in order: a command repeated on the server makes the same things under other numbers. */
export const created: string[] = [];

export class Store {
  db: DatabaseSync;
  ws = 0;
  workspace = '';
  actor: string | null;
  /** T2950: the agent role whose session writes as a human actor (a named relay); null otherwise. */
  relay: string | null = null;
  /** One CLI invocation's reserved approval. It is not carried into other stores or identities. */
  relayApproval: { workspace: number; human: string; relay: string; entry: number | null; words: string; stop?: string; question?: string; upkeep?: UpkeepUse } | null = null;
  /** Whether this role can exercise human authority in the current invocation. */
  acts(role: string): boolean { return this.role(role).kind === 'human' && (!this.relay || role !== this.actor || !!this.approvedRelay()); }
  approvedRelay(): typeof this.relayApproval {
    const approval = this.relayApproval;
    if (this.credentials.principalId !== undefined || this.relay?.startsWith('@')) return null;
    return approval && approval.workspace === this.ws && approval.human === this.actor && approval.relay === this.relay ? approval : null;
  }
  /** Who really writes. Managed-worker checks run on the relay when there is one. */
  get caller(): string | null { return this.relay ?? this.actor; }
  path: string;
  private depth = 0;
  private changesAtBegin = 0;
  /** Rows this connection has changed since it opened, by SQLite's own count, so a statement run on `db` itself counts too. */
  private changes(): number { return Number(this.prepare('SELECT total_changes() n').get()!.n); }
  /** Whether this connection has written in a transaction that is still open: what it reads now may yet be undone. */
  get uncommitted(): boolean { return this.depth > 0 && this.changes() !== this.changesAtBegin; }
  private statements = new Map<string, StatementSync>();
  private deferred: (() => void)[] = [];
  private authorizedWriter:{workspace:number;actor:string|null}|null=null;
  private readonly credentials:ManagedCredentials;
  private busyExhausted = false;
  /** The copy this connection made before it changed the format, if it did. */
  formatBackup?: string;
  readonly onBusy?: (attempt: number) => void;
  private readonly managedWriteMode:ManagedWriteMode;
  constructor(path: string, actor?: string, options: { readonly?: boolean; create?: boolean; existingSchema?: boolean; formatBackup?: boolean; managedCredentials?:ManagedCredentials; managedWriteMode?:ManagedWriteMode; busyTimeout?: number; onBusy?: (attempt: number) => void } = {}) {
    this.onBusy = options.onBusy;
    this.credentials=options.managedCredentials??{generation:process.env.SASSATO_WORKER_GENERATION,token:process.env.SASSATO_WORKER_TOKEN};
    this.managedWriteMode=options.managedWriteMode??'normal';
    this.path = path === ':memory:' ? path : databasePath(path); path = this.path;
    // No CLI flag or environment variable grants access to an allocated key.
    this.actor = actor && options.managedCredentials?.principalId && actor === '@'+options.managedCredentials.principalId
      ? actor : actor ? name(actor) : null;
    if (path !== ':memory:') {
      check(options.create || existsSync(path), 'Database does not exist; run sassato init first', 3);
      if (options.create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path, { readOnly: options.readonly ?? false });
    try {
    this.db.function('sassato_principal_v1', () => 1);
    // 30 s: many waiters write at the same marks, and a write behind a few slow ones must not fail (a waiter ended so).
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${Math.trunc(options.busyTimeout ?? 30000)};`);
    if (!options.readonly && !options.existingSchema) {
      if (path !== ':memory:') chmodSync(path, 0o600);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.migrate(options.formatBackup ?? true);
    } else {
      const version = Number(this.get('PRAGMA user_version')?.user_version);
      if (version > SCHEMA_VERSION) this.refuseNewer(version);
      check(version === SCHEMA_VERSION, 'Database schema requires a writable migration; run sassato migrate with this database', 3);
    }
    } catch (error) { this.db.close(); throw error; }
  }
  close(): void { this.db.close(); }
  authenticateManaged():void { assertManagedIdentity(this,this.credentials); }
  /**
   * A second connection as this one, or as `as`: who and where this one was when a later write was decided. With
   * `busyTimeout` it waits that long for a writer and never retries.
   */
  writableFork(busyTimeout?:number,as:{actor:string|null;workspace:string;relay:string|null}=this):Store {
    check(this.path!==':memory:','Runtime observation needs a file-backed coordination database',4);
    const fork=new Store(this.path,as.actor??undefined,{managedCredentials:this.credentials,managedWriteMode:this.managedWriteMode,busyTimeout,onBusy:busyTimeout===undefined?this.onBusy:undefined});
    try {fork.use(as.workspace);} catch (error) {fork.close();throw error;}
    fork.relay=as.relay;return fork;
  }
  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      if (this.statements.size >= STATEMENT_CACHE) this.statements.delete(this.statements.keys().next().value!);
      this.statements.set(sql, statement = this.db.prepare(sql));
    }
    return statement;
  }
  get(sql: string, ...params: Param[]): Row | undefined { return this.prepare(sql).get(...params); }
  all(sql: string, ...params: Param[]): Row[] { return this.prepare(sql).all(...params); }
  run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    if(!this.depth)return this.tx(()=>this.run(sql,...params));
    if(this.credentials.principalId !== undefined || this.caller?.startsWith('@') || this.authorizedWriter?.workspace!==this.ws || this.authorizedWriter.actor!==this.actor) {
      assertManagedWrite(this,this.credentials,this.managedWriteMode);
      this.authorizedWriter={workspace:this.ws,actor:this.actor};
    }
    const r = this.prepare(sql).run(...params);
    const table = /^INSERT INTO ([a-z]+)\(/.exec(sql)?.[1];
    if (table && Object.hasOwn(NUMBERED, table)) created.push(`${NUMBERED[table]}${r.lastInsertRowid}`);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  /** Runs `fn` once this connection holds no transaction: now, or after the open one commits or rolls back (T2480). */
  afterTx(fn: () => void): void { if (this.depth) this.deferred.push(fn); else fn(); }
  /** Detached first, so nothing runs twice; a failure here must not replace the transaction's own result or error. */
  private runDeferred(): void {
    if (this.depth) return;
    for (const fn of this.deferred.splice(0)) try { fn(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
  }
  /** `aside`: a side step of a command, which waits one busy timeout and leaves the command its own retries. */
  tx<T>(fn: () => T, aside = false): T {
    if (this.depth) return fn();
    // A supervised watch can outlive a writer. Retry only lock acquisition, before any
    // callback or delivery runs. Each attempt already waits for SQLite's busy timeout.
    for (let attempt = 1; ; attempt++) {
      try { this.db.exec('BEGIN IMMEDIATE'); this.busyExhausted = false; break; }
      catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (aside || !this.onBusy || this.busyExhausted || code === undefined || (code & 255) !== 5) throw error;
        // Cleanup writes on this connection get one normal timeout until the lock clears.
        if (attempt >= 4) { this.busyExhausted = true; throw error; }
        try { this.onBusy(attempt); } catch { throw error; }
      }
    }
    this.depth++; this.changesAtBegin = this.changes();
    try { assertManagedWrite(this,this.credentials,this.managedWriteMode);this.authorizedWriter={workspace:this.ws,actor:this.actor};const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve original error if SQLite already rolled back. */ } throw error; }
    finally { this.depth--;this.authorizedWriter=null;this.runDeferred(); }
  }
  snapshot<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.db.exec('BEGIN'); this.depth++; this.changesAtBegin = this.changes();
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve original error if SQLite already rolled back. */ } throw error; }
    finally { this.depth--;this.authorizedWriter=null;this.runDeferred(); }
  }
  use(workspace?: string, cwd = process.cwd()): void {
    let row: Row | undefined;
    if (workspace) row = this.get('SELECT * FROM workspaces WHERE name=?', name(workspace));
    else {
      const dir = realpathSync(cwd);
      const matches = this.all('SELECT w.*, p.path FROM workspace_paths p JOIN workspaces w ON w.id=p.workspace_id').filter(r => dir === r.path || dir.startsWith(r.path.endsWith(sep) ? r.path : r.path + sep));
      matches.sort((a,b) => b.path.length - a.path.length); row = matches[0];
    }
    check(row, 'Choose --workspace (or SASSATO_WORKSPACE), or attach this repository first', 3);
    this.ws = row.id; this.workspace = row.name;
    if (this.actor) this.role(this.actor);
    if (this.credentials.principalId !== undefined) this.authenticateManaged();
  }
  role(role: string): Row {
    if (role.startsWith('@')) currentPrincipal(this, role);
    const r = this.get('SELECT * FROM roles WHERE workspace_id=? AND name=?', this.ws, role);
    check(r, `Unknown role ${role}`, 3); return r;
  }
  /** A role that work or mail may be given to: a viewer (T2496) reads only, so nobody would read what it is given (T2502). */
  workRole(role: string): Row { const r = this.role(role); check(!r.viewer, `${role} is a viewer: it holds no work and reads no mail`, 3); return r; }
  requireActor(): string {
    check(this.actor, 'Specify --as <role> or SASSATO_ROLE', 3);
    this.role(this.actor);
    if (this.actor.startsWith('@') || this.credentials.principalId !== undefined) this.authenticateManaged();
    return this.actor;
  }
  /** A human's own action; with `relayed`, one a named relay may do on the human's word too (an answer, a stop, a rule decision). */
  requireHuman(relayed = false): string { const a = this.requireActor(); check(this.role(a).kind === 'human', 'This action requires a human role', 3); check(relayed || !this.relay || this.approvedRelay(), `${this.relay} relays for ${a}; this action is the human's own and no relay does it without recorded approval`, 3); return a; }
  task(taskId: string): Row {
    const row = this.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', this.ws, id(taskId, 'T'));
    check(row, `Task ${taskId} not found in this workspace`, 3); return row;
  }
  /** `at`: the time a caller judged the event by, when the record must carry that time (T3102); otherwise now. */
  event(entity: string, entityId: string, action: string, detail: unknown = {}, at: string = now()): number {
    safe(detail);
    const actor = this.requireActor();
    const stored = this.relay && detail && typeof detail === 'object' && !Array.isArray(detail) ? { ...detail, relayed_by: this.relay } : this.relay ? { ...(detail === undefined || detail === null ? {} : { value: detail }), relayed_by: this.relay } : detail;
    const n = this.run('INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)', this.ws, entity, entityId, actor, action, JSON.stringify(stored), at).lastInsertRowid;
    if (!((entity==='session'&&['heartbeat','busy','free','ran'].includes(action)) || (entity==='message'&&['read','done'].includes(action)) || entity==='notification-progress' || entity==='waiter' || entity==='nudge' || entity==='stall'||entity==='escalation'||entity==='supervisor' || (entity==='check'&&action!=='explained') || entity==='report' || entity==='checkpoint' || entity==='wip' || entity==='build' || entity==='signed-write' || entity==='workers-proposal')) {
      this.index('event', `E${n}`, `${entityId} ${action}`, JSON.stringify(stored), { role: actor, updated_at: at });
    }
    return n;
  }
  index(type: string, entityId: string, title: string, body: string, fields: { role?: string | null; status?: string | null; updated_at?: string } = {}): void {
    safe([title, body]);
    this.run('INSERT INTO documents(workspace_id,type,entity_id,title,body,role,status,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,type,entity_id) DO UPDATE SET title=excluded.title,body=excluded.body,role=excluded.role,status=excluded.status,updated_at=excluded.updated_at', this.ws,type,entityId,title,body,fields.role ?? null,fields.status ?? null,fields.updated_at ?? now());
  }
  private refuseNewer(version: number): never {
    return fail(`${newerBuildMessage()}. ${newerFormatHelp(this.path, version, SCHEMA_VERSION)}`, 3);
  }
  private migrate(backup: boolean): void {
    const version = Number(this.get('PRAGMA user_version')?.user_version);
    if (version > SCHEMA_VERSION) this.refuseNewer(version);
    if (version === SCHEMA_VERSION) return;
    try { this.tx(() => {
      // Re-read under the write lock: another CLI may have migrated while we waited.
      let current = Number(this.get('PRAGMA user_version')?.user_version);
      if (current > SCHEMA_VERSION) this.refuseNewer(current);
      if (current === SCHEMA_VERSION) return;
      // A new database (0) has nothing to keep. Written under this lock, so the copy is what the change starts from.
      if (backup && current > 0 && this.path !== ':memory:') this.formatBackup = backupBeforeFormat(this.path, current);
      // Index N upgrades version N to N+1.
      const steps: (string | (() => void))[] = [SCHEMA, MIGRATION_2, MIGRATION_3, MIGRATION_4, () => {
        const questionSequence = this.get("SELECT seq FROM sqlite_sequence WHERE name='questions'")?.seq ?? 0;
        this.db.exec(MIGRATION_5);
        this.run("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='questions'",questionSequence);
        this.cancelClosedQuestions();
      }, MIGRATION_6, MIGRATION_7, MIGRATION_8, MIGRATION_9, MIGRATION_10, MIGRATION_11, MIGRATION_12, MIGRATION_13, MIGRATION_14,
      MIGRATION_15, MIGRATION_16, MIGRATION_17, MIGRATION_18, MIGRATION_19, MIGRATION_20, MIGRATION_21, MIGRATION_22, MIGRATION_23,
      MIGRATION_24, MIGRATION_25, MIGRATION_26, MIGRATION_27, MIGRATION_28, MIGRATION_29, MIGRATION_30,
      () => this.db.exec(archiveMigration(this.db)), MIGRATION_32, MIGRATION_33, MIGRATION_34, MIGRATION_35, MIGRATION_36, MIGRATION_37, MIGRATION_38, MIGRATION_39, MIGRATION_40, MIGRATION_41, MIGRATION_42, MIGRATION_43, MIGRATION_44, MIGRATION_45, MIGRATION_46, MIGRATION_47, MIGRATION_48, MIGRATION_49, MIGRATION_50, MIGRATION_51, DEFERRED_REVIEW_MIGRATION, DEFERRED_MERGE_PARENT_MIGRATION, STANDING_GRANT_MIGRATION, JOB_BOOKING_MIGRATION, () => {
        this.db.exec(MIGRATION_56);
        // SQLite defers the old parent's deletion even after the same IDs exist in the rebuilt table.
        // Verify every reference before resetting that deferred check. Foreign keys stay enabled.
        check(!this.get('PRAGMA foreign_key_check'), 'Checkout migration left an invalid database reference', 4);
        this.db.exec('PRAGMA defer_foreign_keys=OFF;');
      }, MIGRATION_57, MIGRATION_58, MIGRATION_59, MIGRATION_60];
      for (; current < SCHEMA_VERSION; current++) { const step = steps[current]; if (typeof step === 'string') this.db.exec(step); else step(); }
    }); } catch (error) {
      // Nothing changed, so the copy says nothing the database does not.
      if (this.formatBackup) rmSync(this.formatBackup, { force: true });
      throw error;
    }
    if (this.formatBackup) process.stderr.write(`sassato: the database format changed from ${version} to ${SCHEMA_VERSION}. The database as it was before is in ${this.formatBackup}\n`);
  }
  private cancelClosedQuestions(): void {
    // Older releases left pending decisions attached to closed work. Preserve the
    // requests and existing answers, but do not let reopening revive those requests.
    const at = now(), actor = 'schema-migration', reason = 'Schema 5 migration: task was already closed; ask a new question after reopening.';
    const rows = this.all("SELECT q.*,b.waiting_on,b.body AS blocker_body FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id WHERE q.status='pending' AND t.status IN ('done','dropped') ORDER BY q.workspace_id,q.task_id,q.id");
    const index = (workspace: number, type: string, entity: string, title: string, body: string, role: string | null, status: string | null) => {
      this.run('INSERT INTO documents(workspace_id,type,entity_id,title,body,role,status,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,type,entity_id) DO UPDATE SET title=excluded.title,body=excluded.body,role=excluded.role,status=excluded.status,updated_at=excluded.updated_at',workspace,type,entity,title,body,role,status,at);
    };
    const event = (workspace: number, entity: string, entityId: string, action: string, detail: Row) => {
      const body = JSON.stringify({...detail,migration:5});
      const id = this.run('INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)',workspace,entity,entityId,actor,action,body,at).lastInsertRowid;
      index(workspace,'event',`E${id}`,`${entityId} ${action}`,body,actor,null);
    };
    const tasks = new Map<string,{workspace:number;id:number;questions:string[]}>();
    for (const q of rows) {
      const task = `T${q.task_id}`, question = `H${q.id}`, blocker = `B${q.blocker_id}`;
      this.run("UPDATE questions SET status='cancelled',cancelled_at=?,cancelled_by=?,cancel_reason=? WHERE workspace_id=? AND id=?",at,actor,reason,q.workspace_id,q.id);
      this.run("UPDATE blockers SET status='resolved',resolved_at=? WHERE workspace_id=? AND id=? AND status='open'",at,q.workspace_id,q.blocker_id);
      index(q.workspace_id,'question',question,q.question,JSON.stringify({options:JSON.parse(q.options),recommendation:q.recommendation,command:q.command,cancel_reason:reason}),q.waiting_on,'cancelled');
      index(q.workspace_id,'blocker',blocker,`${task} waits on ${q.waiting_on}`,q.blocker_body,q.waiting_on,'resolved');
      event(q.workspace_id,'question',question,'cancelled',{task,blocker,reason});
      const key = `${q.workspace_id}/${q.task_id}`, affected = tasks.get(key) ?? {workspace:q.workspace_id,id:q.task_id,questions:[] as string[]};
      affected.questions.push(question); tasks.set(key,affected);
    }
    for (const affected of tasks.values()) {
      const task = this.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?',affected.workspace,affected.id)!;
      this.run('UPDATE tasks SET version=version+1,updated_at=? WHERE workspace_id=? AND id=?',at,affected.workspace,affected.id);
      event(affected.workspace,'task',`T${task.id}`,'questions-cancelled',{before:{version:task.version,updated_at:task.updated_at},after:{version:task.version+1,updated_at:at},cancelled_questions:affected.questions,reason});
      index(affected.workspace,'task',`T${task.id}`,task.title,task.body,task.owner??task.for_role,task.status);
    }
  }
}
const SCHEMA = `
CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE workspaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE workspace_paths(path TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id));
CREATE TABLE roles(workspace_id INTEGER NOT NULL REFERENCES workspaces(id), name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'agent' CHECK(kind IN ('agent','human')), provider TEXT, model TEXT, working_dir TEXT, usage TEXT, usage_until TEXT, PRIMARY KEY(workspace_id,name));
CREATE TABLE sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, external_id TEXT, pid INTEGER, process_start TEXT, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT, FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE UNIQUE INDEX one_active_session ON sessions(workspace_id,role) WHERE ended_at IS NULL;
CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', owner TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','doing','blocked','review','done','dropped')), priority INTEGER NOT NULL DEFAULT 0, human_only INTEGER NOT NULL DEFAULT 0 CHECK(human_only IN (0,1)), for_role TEXT, creator TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, lease_until TEXT, review_required INTEGER NOT NULL DEFAULT 0, reviewed_by TEXT, review_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,owner) REFERENCES roles(workspace_id,name), FOREIGN KEY(workspace_id,for_role) REFERENCES roles(workspace_id,name), FOREIGN KEY(workspace_id,creator) REFERENCES roles(workspace_id,name));
CREATE INDEX tasks_board ON tasks(workspace_id,status,priority DESC,id);
CREATE INDEX tasks_owner ON tasks(workspace_id,owner,status);
CREATE TABLE dependencies(workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, depends_on INTEGER NOT NULL, PRIMARY KEY(workspace_id,task_id,depends_on), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id), FOREIGN KEY(workspace_id,depends_on) REFERENCES tasks(workspace_id,id), CHECK(task_id!=depends_on));
CREATE INDEX dependency_reverse ON dependencies(workspace_id,depends_on);
CREATE TABLE blockers(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, kind TEXT NOT NULL, waiting_on TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')), created_by TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
CREATE INDEX blockers_task ON blockers(workspace_id,task_id,status);
CREATE TABLE questions(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, blocker_id INTEGER NOT NULL, asked_by TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', recommendation TEXT, command TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered')), answer TEXT, answered_by TEXT, created_at TEXT NOT NULL, answered_at TEXT, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id), FOREIGN KEY(workspace_id,blocker_id) REFERENCES blockers(workspace_id,id));
CREATE INDEX questions_status ON questions(workspace_id,status,id);
CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), sender TEXT NOT NULL, body TEXT NOT NULL, task_id INTEGER, created_at TEXT NOT NULL, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,sender) REFERENCES roles(workspace_id,name), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
CREATE TABLE receipts(workspace_id INTEGER NOT NULL, message_id INTEGER NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'unread' CHECK(state IN ('unread','read','done')), read_at TEXT, done_at TEXT, PRIMARY KEY(workspace_id,message_id,recipient), FOREIGN KEY(workspace_id,message_id) REFERENCES messages(workspace_id,id), FOREIGN KEY(workspace_id,recipient) REFERENCES roles(workspace_id,name));
CREATE INDEX inbox ON receipts(workspace_id,recipient,state,message_id);
CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), key TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL, checked_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(workspace_id,key));
CREATE TABLE wip(workspace_id INTEGER NOT NULL, role TEXT NOT NULL, current TEXT NOT NULL DEFAULT '', next TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY(workspace_id,role), FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), entity TEXT NOT NULL, entity_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX event_entity ON events(workspace_id,entity,entity_id,id);
CREATE INDEX event_cursor ON events(workspace_id,id);
CREATE TRIGGER immutable_events_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END;
CREATE TRIGGER immutable_events_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END;
CREATE TABLE imports(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), path TEXT NOT NULL, digest TEXT NOT NULL, raw TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(workspace_id,path,digest));
CREATE TABLE import_items(workspace_id INTEGER NOT NULL, source_key TEXT NOT NULL, digest TEXT NOT NULL, task_id INTEGER, PRIMARY KEY(workspace_id,source_key), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
CREATE TABLE documents(id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), type TEXT NOT NULL, entity_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, role TEXT, status TEXT, updated_at TEXT NOT NULL, UNIQUE(workspace_id,type,entity_id));
CREATE INDEX document_filter ON documents(workspace_id,type,role,status);
CREATE VIRTUAL TABLE search USING fts5(title,body,content='documents',content_rowid='id',tokenize='unicode61',prefix='2 3');
CREATE TRIGGER documents_ai AFTER INSERT ON documents BEGIN INSERT INTO search(rowid,title,body) VALUES(new.id,new.title,new.body); END;
CREATE TRIGGER documents_ad AFTER DELETE ON documents BEGIN INSERT INTO search(search,rowid,title,body) VALUES('delete',old.id,old.title,old.body); END;
CREATE TRIGGER documents_au AFTER UPDATE ON documents BEGIN INSERT INTO search(search,rowid,title,body) VALUES('delete',old.id,old.title,old.body); INSERT INTO search(rowid,title,body) VALUES(new.id,new.title,new.body); END;
INSERT INTO schema_migrations VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=1;
`;

const MIGRATION_2 = `
ALTER TABLE roles ADD COLUMN reasoning_effort TEXT;
ALTER TABLE roles ADD COLUMN permission_mode TEXT;
ALTER TABLE roles ADD COLUMN sandbox_mode TEXT;
ALTER TABLE roles ADD COLUMN approval_policy TEXT;
INSERT INTO schema_migrations VALUES(2,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=2;
`;

const MIGRATION_3 = `
CREATE TABLE stop_requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  acknowledged_at TEXT,
  cleared_at TEXT,
  FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name),
  FOREIGN KEY(workspace_id,requested_by) REFERENCES roles(workspace_id,name)
);
CREATE UNIQUE INDEX one_active_stop ON stop_requests(workspace_id,role) WHERE cleared_at IS NULL;
INSERT INTO schema_migrations VALUES(3,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=3;
`;

const MIGRATION_4 = `
ALTER TABLE messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0 CHECK(urgent IN (0,1));
CREATE INDEX urgent_messages ON messages(workspace_id,id) WHERE urgent=1;
INSERT INTO schema_migrations VALUES(4,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=4;
`;

const MIGRATION_5 = `
CREATE TABLE questions_v5(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, blocker_id INTEGER NOT NULL, asked_by TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', recommendation TEXT, command TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered','cancelled')), answer TEXT, answered_by TEXT, created_at TEXT NOT NULL, answered_at TEXT, cancelled_at TEXT, cancelled_by TEXT, cancel_reason TEXT, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id), FOREIGN KEY(workspace_id,blocker_id) REFERENCES blockers(workspace_id,id));
INSERT INTO questions_v5(id,workspace_id,task_id,blocker_id,asked_by,question,options,recommendation,command,status,answer,answered_by,created_at,answered_at) SELECT id,workspace_id,task_id,blocker_id,asked_by,question,options,recommendation,command,status,answer,answered_by,created_at,answered_at FROM questions;
DROP TABLE questions;
ALTER TABLE questions_v5 RENAME TO questions;
CREATE INDEX questions_status ON questions(workspace_id,status,id);
INSERT INTO schema_migrations VALUES(5,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=5;
`;

// Remove search copies only; the complete audit stream and its cursors survive.
const MIGRATION_6 = `
DELETE FROM documents WHERE type='event' AND entity_id IN (
  SELECT 'E'||e.id FROM events e WHERE ((e.entity='session' AND e.action='heartbeat')
      OR (e.entity='message' AND e.action IN ('read','done'))
      OR e.entity='notification-progress')
);
INSERT INTO schema_migrations VALUES(6,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=6;
`;

// Mail that asks its recipients for a reply or a review: listed until acknowledged (T715).
const MIGRATION_7 = `
ALTER TABLE messages ADD COLUMN reply INTEGER NOT NULL DEFAULT 0 CHECK(reply IN (0,1));
INSERT INTO schema_migrations VALUES(7,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=7;
`;

// Heavy jobs on the machine: who asked, what they needed and what they used (T753).
const MIGRATION_8 = `
CREATE TABLE jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, kind TEXT NOT NULL, version TEXT, command TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('waiting','running','done','refused','released')), need_mb INTEGER NOT NULL, cpu_need REAL NOT NULL, margin REAL NOT NULL, measured_mb INTEGER, load_estimate TEXT CHECK(load_estimate IN ('more','same','less')), mem_estimate INTEGER, pid INTEGER NOT NULL, process_start TEXT, cgroup TEXT, current_mb INTEGER, peak_mb INTEGER, cgroup_peak_mb INTEGER, cpu_s REAL, wall_s REAL, exit_code INTEGER, reason TEXT, orphans TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE INDEX jobs_open ON jobs(status,id) WHERE status IN ('waiting','running');
CREATE INDEX jobs_kind ON jobs(kind,id);
CREATE INDEX jobs_turns ON jobs(workspace_id,role,started_at);
INSERT INTO schema_migrations VALUES(8,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=8;
`;

const MIGRATION_9 = `
CREATE TABLE registry_projects(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL UNIQUE REFERENCES workspaces(id));
CREATE TABLE registry_repositories(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, common_dir TEXT NOT NULL UNIQUE, identity TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE registry_checkouts(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL REFERENCES registry_repositories(id), fingerprint TEXT NOT NULL UNIQUE, root TEXT NOT NULL UNIQUE, git_dir TEXT NOT NULL UNIQUE, identity TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE project_checkouts(project_id TEXT NOT NULL REFERENCES registry_projects(id), checkout_id TEXT NOT NULL REFERENCES registry_checkouts(id), PRIMARY KEY(project_id,checkout_id));
CREATE TABLE checkout_bindings(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, role TEXT NOT NULL, checkout_id TEXT NOT NULL REFERENCES registry_checkouts(id), working_dir TEXT NOT NULL, cwd_device TEXT NOT NULL, cwd_inode TEXT NOT NULL, session_row_id INTEGER NOT NULL REFERENCES sessions(id), provider TEXT NOT NULL, provider_session_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('coding','review')), created_at TEXT NOT NULL, released_at TEXT, FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id), FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE UNIQUE INDEX checkout_coding_reservation ON checkout_bindings(checkout_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX role_checkout_reservation ON checkout_bindings(role) WHERE released_at IS NULL;
CREATE TABLE task_briefs(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, role TEXT NOT NULL, binding_id TEXT NOT NULL REFERENCES checkout_bindings(id), body TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id), FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE TRIGGER immutable_briefs_update BEFORE UPDATE ON task_briefs BEGIN SELECT RAISE(ABORT,'Briefs are immutable'); END;
CREATE TRIGGER immutable_briefs_delete BEFORE DELETE ON task_briefs BEGIN SELECT RAISE(ABORT,'Briefs are immutable'); END;
INSERT INTO schema_migrations VALUES(9,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=9;
`;

const MIGRATION_10 = `
CREATE TABLE managed_controllers(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, lock_path TEXT NOT NULL, pid INTEGER, process_start TEXT, created_at TEXT NOT NULL, FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE TABLE managed_workers(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, role TEXT NOT NULL UNIQUE, controller_id TEXT NOT NULL REFERENCES managed_controllers(id), binding_id TEXT REFERENCES checkout_bindings(id), generation INTEGER NOT NULL CHECK(generation>0), token_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','draining','ready','retiring','exited','starting','reconciling','blocked','stopped')), provider TEXT NOT NULL, external_id TEXT, pid INTEGER, process_start TEXT, configuration_digest TEXT NOT NULL, updated_at TEXT NOT NULL, context TEXT NOT NULL DEFAULT '{}', FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
ALTER TABLE managed_workers ADD COLUMN ping_epoch INTEGER NOT NULL DEFAULT 0 CHECK(ping_epoch>=0);
ALTER TABLE managed_workers ADD COLUMN checkout_id TEXT REFERENCES registry_checkouts(id);
CREATE UNIQUE INDEX managed_checkout_reservation ON managed_workers(checkout_id) WHERE checkout_id IS NOT NULL;
CREATE TRIGGER managed_ping_thaw AFTER UPDATE OF state ON managed_workers WHEN OLD.state NOT IN ('running','draining') AND NEW.state IN ('running','draining') BEGIN UPDATE managed_workers SET ping_epoch=OLD.ping_epoch+1 WHERE id=NEW.id; END;
CREATE TABLE managed_transitions(id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES managed_workers(id), generation INTEGER NOT NULL, idempotency_key TEXT NOT NULL, state TEXT NOT NULL, expected_task_versions TEXT NOT NULL, brief_id TEXT REFERENCES task_briefs(id), launch_token_hash TEXT, bootstrap_pid INTEGER, bootstrap_start TEXT, bootstrap_released_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', UNIQUE(worker_id,idempotency_key));
CREATE UNIQUE INDEX managed_transition_active ON managed_transitions(worker_id) WHERE state NOT IN ('complete','blocked','stopped');
CREATE TABLE supervisor_pings(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, role TEXT NOT NULL, generation INTEGER NOT NULL, nonce TEXT NOT NULL UNIQUE, requested_at TEXT NOT NULL, deadline TEXT NOT NULL, acknowledged_at TEXT, FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
ALTER TABLE supervisor_pings ADD COLUMN ping_epoch INTEGER NOT NULL DEFAULT 0 CHECK(ping_epoch>=0);
CREATE TABLE supervisor_waiters(id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, role TEXT NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, generation INTEGER NOT NULL, cursor INTEGER NOT NULL, armed_at TEXT NOT NULL, ended_at TEXT, FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE UNIQUE INDEX supervisor_waiter_active ON supervisor_waiters(role) WHERE ended_at IS NULL;
INSERT INTO schema_migrations VALUES(10,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=10;
`;

const MIGRATION_11 = `
ALTER TABLE messages ADD COLUMN urgency INTEGER CHECK(urgency BETWEEN 0 AND 10);
ALTER TABLE messages ADD COLUMN urgency_reason TEXT;
ALTER TABLE messages ADD COLUMN immediate INTEGER CHECK(immediate IN (0,1));
CREATE TABLE scored_wake_delivery (
  workspace_id INTEGER NOT NULL, role TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id),
  PRIMARY KEY(workspace_id,role,event_id), FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name)
);
INSERT INTO schema_migrations VALUES(11,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=11;
`;

// Spare tasks: offered only to an idle role, never in ready work or wakes (T1102).
const MIGRATION_12 = `
ALTER TABLE tasks ADD COLUMN spare INTEGER NOT NULL DEFAULT 0 CHECK(spare IN (0,1));
INSERT INTO schema_migrations VALUES(12,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=12;
`;

// Feedback record (T1113): one line per observation, closed as a task, a fact or a stated no.
const MIGRATION_13 = `
CREATE TABLE feedback(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('workflow','tokens','untested','sampleusers','sassato')), body TEXT NOT NULL, task_id INTEGER,
  author TEXT NOT NULL, created_at TEXT NOT NULL, closed_by TEXT, closed_at TEXT,
  outcome TEXT CHECK(outcome IN ('task','fact','dropped')), outcome_ref TEXT,
  CHECK((closed_at IS NULL)=(outcome IS NULL)), FOREIGN KEY(workspace_id,author) REFERENCES roles(workspace_id,name));
CREATE INDEX feedback_open ON feedback(workspace_id,closed_at,id);
INSERT INTO schema_migrations VALUES(13,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=13;
`;

// Rules in sassato (T1276): a proposal is fixed once made and its human question decides it;
// each approval adds a row to rule_versions, numbered per workspace as the set's version. Nothing
// in either table is deleted, and neither a proposal's content nor a version row can change.
const MIGRATION_14 = `
CREATE TABLE rule_proposals(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  key TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('set','retire')), text TEXT, reason TEXT,
  scope TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('always','step')), base_version INTEGER NOT NULL, digest TEXT NOT NULL,
  proposed_by TEXT NOT NULL, task_id INTEGER NOT NULL, question_id INTEGER NOT NULL, created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','refused','withdrawn')),
  decided_at TEXT, decided_by TEXT, relayed_by TEXT, decision TEXT,
  CHECK((action='set')=(text IS NOT NULL)), CHECK((status='pending')=(decided_at IS NULL)),
  UNIQUE(workspace_id,question_id), FOREIGN KEY(workspace_id,proposed_by) REFERENCES roles(workspace_id,name));
CREATE INDEX rule_proposals_key ON rule_proposals(workspace_id,key,status);
CREATE TRIGGER rule_proposals_fixed BEFORE UPDATE OF workspace_id,key,action,text,reason,scope,kind,base_version,digest,proposed_by,task_id,question_id,created_at ON rule_proposals
  BEGIN SELECT RAISE(ABORT,'A rule proposal cannot be changed; propose again'); END;
CREATE TRIGGER rule_proposals_kept BEFORE DELETE ON rule_proposals BEGIN SELECT RAISE(ABORT,'Rule proposals are kept'); END;
CREATE TABLE rule_versions(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  set_version INTEGER NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('in-force','retired')),
  text TEXT, scope TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('always','step')), proposal_id INTEGER NOT NULL REFERENCES rule_proposals(id),
  approved_by TEXT NOT NULL, relayed_by TEXT, created_at TEXT NOT NULL, CHECK((status='in-force')=(text IS NOT NULL)),
  UNIQUE(workspace_id,set_version), UNIQUE(workspace_id,key,version));
CREATE TRIGGER rule_versions_fixed BEFORE UPDATE ON rule_versions BEGIN SELECT RAISE(ABORT,'Rule versions cannot be changed'); END;
CREATE TRIGGER rule_versions_kept BEFORE DELETE ON rule_versions BEGIN SELECT RAISE(ABORT,'Rule versions are kept'); END;
INSERT INTO schema_migrations VALUES(14,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=14;
`;
// Which set of rules each session read (T1276 part 2); a session takes no task before its record.
const MIGRATION_15 = `
CREATE TABLE rule_loads(workspace_id INTEGER NOT NULL REFERENCES workspaces(id), session_id INTEGER NOT NULL REFERENCES sessions(id),
  set_version INTEGER NOT NULL, digest TEXT NOT NULL, loaded_at TEXT NOT NULL, PRIMARY KEY(workspace_id,session_id,set_version));
INSERT INTO schema_migrations VALUES(15,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=15;
`;

// A fact may say when it stops holding (T1415): an expired fact leaves the context, stays readable.
const MIGRATION_16 = `
ALTER TABLE facts ADD COLUMN expires_at TEXT;
INSERT INTO schema_migrations VALUES(16,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=16;
`;
const MIGRATION_17 = `
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work' CHECK(kind IN ('work','topic'));
CREATE TABLE topic_links(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), topic_id INTEGER NOT NULL, target TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', follow_up INTEGER NOT NULL DEFAULT 0 CHECK(follow_up IN (0,1)), status TEXT NOT NULL DEFAULT 'linked' CHECK(status IN ('linked','removed')), added_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,topic_id) REFERENCES tasks(workspace_id,id));
CREATE INDEX topic_links_topic ON topic_links(workspace_id,topic_id,status);
INSERT INTO schema_migrations VALUES(17,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=17;
`;

const MIGRATION_18 = `
CREATE TABLE schedules(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', for_role TEXT, human_only INTEGER NOT NULL DEFAULT 0 CHECK(human_only IN (0,1)), rule TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','paused','archived')), state_reason TEXT NOT NULL DEFAULT '', next_due TEXT, revision INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,for_role) REFERENCES roles(workspace_id,name));
CREATE INDEX schedules_due ON schedules(workspace_id,state,next_due);
CREATE TABLE occurrences(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), schedule_id INTEGER NOT NULL, due_at TEXT NOT NULL, last_due_at TEXT NOT NULL, slots INTEGER NOT NULL CHECK(slots>=1), label TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('issued','coalesced','skipped','superseded')), task_id INTEGER, created_at TEXT NOT NULL, UNIQUE(workspace_id,schedule_id,due_at), FOREIGN KEY(workspace_id,schedule_id) REFERENCES schedules(workspace_id,id), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
CREATE TABLE schedule_ticks(workspace_id INTEGER PRIMARY KEY REFERENCES workspaces(id), last_tick_at TEXT NOT NULL, last_actor TEXT NOT NULL);
INSERT INTO schema_migrations VALUES(18,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=18;
`;
const MIGRATION_19 = `
CREATE TABLE refusals(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, verb TEXT NOT NULL CHECK(verb IN ('take','note','done')), task TEXT NOT NULL, reason TEXT NOT NULL, code INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX refusals_time ON refusals(workspace_id,created_at);
INSERT INTO schema_migrations VALUES(19,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=19;
`;
// The earlier questions the asker had read when a question that looks like them was recorded.
const MIGRATION_20 = `
ALTER TABLE questions ADD COLUMN seen TEXT;
INSERT INTO schema_migrations VALUES(20,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=20;
`;
// The words of a fact that ask-human and mail to a human or a relay are held on until the fact is named as read.
const MIGRATION_21 = `
ALTER TABLE facts ADD COLUMN guards TEXT;
INSERT INTO schema_migrations VALUES(21,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=21;
`;
// What a human wrote in a relaying role's chat, word for word (said.ts). Append-only, and not indexed for search.
const MIGRATION_22 = `
CREATE TABLE said(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), key TEXT NOT NULL UNIQUE, human TEXT NOT NULL, relayed_by TEXT NOT NULL, task_id INTEGER, said_at TEXT NOT NULL, recorded_at TEXT NOT NULL, text TEXT NOT NULL);
CREATE TRIGGER immutable_said_update BEFORE UPDATE ON said BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TRIGGER immutable_said_delete BEFORE DELETE ON said BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
INSERT INTO schema_migrations VALUES(22,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=22;
`;

// The one change a row of 'said' allows: a human replaces its text, once, by the line that says who and when.
// Compared with IS, since a NULL task must not make the condition NULL.
const MIGRATION_23 = `
ALTER TABLE said ADD COLUMN removed_by TEXT;
ALTER TABLE said ADD COLUMN removed_at TEXT;
DROP TRIGGER immutable_said_update;
CREATE TRIGGER immutable_said_update BEFORE UPDATE ON said WHEN NOT (
  OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND NEW.removed_by IS NOT NULL
  AND NEW.text IS ('Removed by ' || NEW.removed_by || ' at ' || NEW.removed_at)
  AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.key IS OLD.key AND NEW.human IS OLD.human
  AND NEW.relayed_by IS OLD.relayed_by AND NEW.task_id IS OLD.task_id AND NEW.said_at IS OLD.said_at AND NEW.recorded_at IS OLD.recorded_at
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
INSERT INTO schema_migrations VALUES(23,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=23;
`;

// Newer words (T2269 step C): which facts carry a human's words, and the marks they and answers and notes set.
const MIGRATION_24 = `
ALTER TABLE facts ADD COLUMN words INTEGER NOT NULL DEFAULT 0;
CREATE TABLE words_marks(workspace_id INTEGER NOT NULL REFERENCES workspaces(id), task_id INTEGER NOT NULL, source TEXT NOT NULL, marked_by TEXT NOT NULL, marked_at TEXT NOT NULL, cleared_by TEXT, cleared_at TEXT, clear_note TEXT, PRIMARY KEY(workspace_id,task_id,source));
INSERT INTO schema_migrations VALUES(24,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=24;
`;

// What an entry of 'said' led to (said-links.ts, T2069). A reason is the ref of a 'nothing' row. Append-only, but for
// that reason, which goes when a human removes the entry's text: it may quote it.
const MIGRATION_25 = `
CREATE TABLE said_links(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), said_id INTEGER NOT NULL REFERENCES said(id), kind TEXT NOT NULL CHECK(kind IN ('task','question','fact','nothing')), ref TEXT NOT NULL, fact_version INTEGER, linked_by TEXT NOT NULL, linked_at TEXT NOT NULL, UNIQUE(workspace_id,said_id,kind,ref));
CREATE TRIGGER immutable_said_links_update BEFORE UPDATE ON said_links WHEN NOT (
  OLD.kind IS 'nothing' AND NEW.ref IS ('removed ' || OLD.id) AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id
  AND NEW.said_id IS OLD.said_id AND NEW.kind IS OLD.kind AND NEW.fact_version IS OLD.fact_version AND NEW.linked_by IS OLD.linked_by
  AND NEW.linked_at IS OLD.linked_at AND EXISTS (SELECT 1 FROM said WHERE id=OLD.said_id AND removed_at IS NOT NULL)
) BEGIN SELECT RAISE(ABORT,'Links are append-only'); END;
CREATE TRIGGER immutable_said_links_delete BEFORE DELETE ON said_links BEGIN SELECT RAISE(ABORT,'Links are append-only'); END;
INSERT INTO schema_migrations VALUES(25,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=25;
`;

// A human's removal of one answer or note (remove-text.ts, T2329). The history stays append-only but for this: with a
// row of 'removals', the events that carry that text, named by kind, may have it replaced by the line saying who
// removed it and when. Nothing else of an event changes, and no other text can be written.
// The trigger names questions and rule_proposals: a later migration that rebuilds either drops it first.
// T2496: a viewer role (read-only, fixed to its workspace, made by a human); T2497: the explicit feedback mark on a task.
const MIGRATION_27 = `
ALTER TABLE roles ADD COLUMN viewer INTEGER NOT NULL DEFAULT 0 CHECK(viewer IN (0,1));
ALTER TABLE tasks ADD COLUMN johan_feedback INTEGER NOT NULL DEFAULT 0 CHECK(johan_feedback IN (0,1));
INSERT INTO schema_migrations VALUES(27,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=27;
`;

// T2579: two indices only, no table change. The stall look's session-end and watch-span reads filter events by entity_id
// alone or by entity ordered by id; with event_entity (workspace_id,entity,entity_id,id) the planner scanned every event of the workspace (130 ms and 210 ms a call on 92,000 events).
const MIGRATION_28 = `
CREATE INDEX events_entity_id ON events(workspace_id,entity_id,id);
CREATE INDEX events_by_entity ON events(workspace_id,entity,id);
INSERT INTO schema_migrations VALUES(28,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=28;
`;

// T2608: a checkpoint and a wip update are not search documents (the role's current wip document stays). The events and their cursors survive;
// only the search copies go, and the documents_ad trigger keeps the index in step. No VACUUM here: it is a step of its own after the install.
const MIGRATION_29 = `
DELETE FROM documents WHERE type='event' AND entity_id IN (
  SELECT 'E'||e.id FROM events e WHERE e.entity IN ('checkpoint','wip')
);
INSERT INTO schema_migrations VALUES(29,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=29;
`;

// T2634: a task's area (one or more, kept as ',a,b,' so a filter matches whole words) and type (one). Both optional; no backfill.
const MIGRATION_30 = `
ALTER TABLE tasks ADD COLUMN area TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN work_type TEXT;
INSERT INTO schema_migrations VALUES(30,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=30;
`;

// T2848: the effort level a task names for its start; unset means the model's default. No backfill.
const MIGRATION_33 = `
ALTER TABLE tasks ADD COLUMN effort TEXT CHECK(effort IN ('low','medium','high','xhigh','max'));
INSERT INTO schema_migrations VALUES(33,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=33;
`;

// T3033: a task's category and size, set at add or update (both optional, no backfill), and one row per closing
// with the figures sassato has at done; token spans a helper outside sassato imports (figures only, no text).
// T3105 (H422): two sessions close a task. A task an agent closes while the workspace names close confirmers
// stays done with closing_since set, by closed_by, until a second session confirms it; every other way to done (a
// human, a topic, an attended close, an import, every task done before this) leaves closing_since empty: confirmed.
// confirmed_at is the confirm's time, which the closed-since list counts from (empty: the done time).
// T3154: a request to hand over is a mark on the mail (send --handover), not words in it.
const MIGRATION_36 = `
ALTER TABLE messages ADD COLUMN handover INTEGER NOT NULL DEFAULT 0 CHECK(handover IN (0,1));
ALTER TABLE archive_messages ADD COLUMN handover INTEGER NOT NULL DEFAULT 0;
INSERT INTO schema_migrations VALUES(36,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=36;
`;
const MIGRATION_37 = `
ALTER TABLE said ADD COLUMN from_hook INTEGER NOT NULL DEFAULT 0 CHECK(from_hook IN (0,1));
DROP TRIGGER immutable_said_update;
CREATE TRIGGER immutable_said_update BEFORE UPDATE ON said WHEN NOT (
  OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND NEW.removed_by IS NOT NULL
  AND NEW.text IS ('Removed by ' || NEW.removed_by || ' at ' || NEW.removed_at)
  AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.key IS OLD.key AND NEW.human IS OLD.human
  AND NEW.relayed_by IS OLD.relayed_by AND NEW.task_id IS OLD.task_id AND NEW.said_at IS OLD.said_at
  AND NEW.recorded_at IS OLD.recorded_at AND NEW.from_hook IS OLD.from_hook
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TABLE relay_actions(id INTEGER PRIMARY KEY, entry INTEGER NOT NULL REFERENCES said(id), workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  human TEXT NOT NULL, relay TEXT NOT NULL, command TEXT NOT NULL, action TEXT NOT NULL, target TEXT, invoked_at TEXT NOT NULL,
  finished_at TEXT, exit_code INTEGER, CHECK((finished_at IS NULL)=(exit_code IS NULL)));
CREATE INDEX relay_actions_entry ON relay_actions(entry);
CREATE INDEX relay_actions_workspace ON relay_actions(workspace_id,invoked_at DESC,id DESC);
CREATE TRIGGER relay_actions_update BEFORE UPDATE ON relay_actions WHEN NOT (
  OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL
  AND NEW.id IS OLD.id AND NEW.entry IS OLD.entry AND NEW.workspace_id IS OLD.workspace_id AND NEW.human IS OLD.human
  AND NEW.relay IS OLD.relay AND NEW.command IS OLD.command AND NEW.action IS OLD.action
  AND NEW.target IS OLD.target AND NEW.invoked_at IS OLD.invoked_at
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TRIGGER relay_actions_delete BEFORE DELETE ON relay_actions BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
INSERT INTO schema_migrations VALUES(37,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=37;
`;
// T3649: the replies to what a human said (said-replies.ts). An entry keeps the session and turn its hook named, which is
// how a reply finds it; older entries have none. Append-only, but for a removal: with an entry's text go the replies to it.
const MIGRATION_40 = `
ALTER TABLE said ADD COLUMN session TEXT;
ALTER TABLE said ADD COLUMN prompt TEXT;
CREATE INDEX said_turn ON said(workspace_id,session,prompt) WHERE prompt IS NOT NULL;
CREATE TRIGGER immutable_said_turn BEFORE UPDATE ON said WHEN NEW.session IS NOT OLD.session OR NEW.prompt IS NOT OLD.prompt
BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TABLE said_replies(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, session TEXT NOT NULL, prompt TEXT NOT NULL,
  replied_at TEXT NOT NULL, recorded_at TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('hook','transcript')), state TEXT NOT NULL CHECK(state IN ('kept','withheld','removed')),
  text TEXT, removed_by TEXT, removed_at TEXT, CHECK((state='kept')=(text IS NOT NULL)), CHECK((state='removed')=(removed_at IS NOT NULL AND removed_by IS NOT NULL)));
CREATE INDEX said_replies_turn ON said_replies(workspace_id,role,session,prompt);
CREATE TRIGGER immutable_said_replies_update BEFORE UPDATE ON said_replies WHEN NOT (
  OLD.state<>'removed' AND NEW.state='removed' AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.role IS OLD.role AND NEW.session IS OLD.session
  AND NEW.prompt IS OLD.prompt AND NEW.replied_at IS OLD.replied_at AND NEW.recorded_at IS OLD.recorded_at AND NEW.source IS OLD.source
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TRIGGER immutable_said_replies_delete BEFORE DELETE ON said_replies BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TABLE said_reply_links(said_id INTEGER NOT NULL REFERENCES said(id), reply_id INTEGER NOT NULL REFERENCES said_replies(id), workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  linked_by TEXT NOT NULL, linked_at TEXT NOT NULL, PRIMARY KEY(said_id,reply_id));
CREATE TRIGGER immutable_said_reply_links_update BEFORE UPDATE ON said_reply_links BEGIN SELECT RAISE(ABORT,'Links are append-only'); END;
CREATE TRIGGER immutable_said_reply_links_delete BEFORE DELETE ON said_reply_links BEGIN SELECT RAISE(ABORT,'Links are append-only'); END;
CREATE TABLE said_unanswered(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), said_id INTEGER NOT NULL REFERENCES said(id), part TEXT,
  stated_by TEXT NOT NULL, stated_at TEXT NOT NULL);
CREATE INDEX said_unanswered_entry ON said_unanswered(workspace_id,said_id);
CREATE TRIGGER immutable_said_unanswered_update BEFORE UPDATE ON said_unanswered WHEN NOT (
  OLD.part IS NOT NULL AND NEW.part='removed' AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.said_id IS OLD.said_id
  AND NEW.stated_by IS OLD.stated_by AND NEW.stated_at IS OLD.stated_at AND EXISTS (SELECT 1 FROM said WHERE id=OLD.said_id AND removed_at IS NOT NULL)
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
CREATE TRIGGER immutable_said_unanswered_delete BEFORE DELETE ON said_unanswered BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
INSERT INTO schema_migrations VALUES(40,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=40;
`;
// T3747: keep agent-only next steps out of question rows, events and human exports.
const MIGRATION_41 = `
CREATE TABLE question_next_steps (
  question_id INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  next_steps TEXT,
  version INTEGER NOT NULL CHECK(version > 0)
);
INSERT INTO schema_migrations VALUES(41,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=41;
`;
// Role-authored standing notes have their own version, independent of work and rules.
const MIGRATION_42 = `
CREATE TABLE role_notes (
  workspace_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  body TEXT NOT NULL CHECK(length(body)<=8000),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,role),
  FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name)
);
INSERT INTO schema_migrations VALUES(42,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=42;
`;

const MIGRATION_43 = `
CREATE TABLE reminders(
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1500),
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','issued','cancelled')),
  settled_at TEXT,
  CHECK((state='pending')=(settled_at IS NULL)),
  FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name)
);
CREATE INDEX reminders_pending ON reminders(workspace_id,role,due_at,id) WHERE state='pending';
INSERT INTO schema_migrations VALUES(43,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=43;
`;

// Source evidence is append-only, including on removal of the captured text.
const MIGRATION_44 = `
ALTER TABLE said ADD COLUMN nonhuman_input INTEGER NOT NULL DEFAULT 0 CHECK(nonhuman_input IN (0,1,2));
CREATE TRIGGER immutable_said_source BEFORE UPDATE OF nonhuman_input ON said
WHEN NEW.nonhuman_input IS NOT OLD.nonhuman_input
BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
INSERT INTO schema_migrations VALUES(44,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=44;
`;

// T4154: the signals a placement check reads, set by whoever places the task; none is filled in for older tasks.
const MIGRATION_46 = `
ALTER TABLE tasks ADD COLUMN ui TEXT CHECK(ui IN ('draft','change','complex-change','final-look'));
ALTER TABLE tasks ADD COLUMN scope TEXT CHECK(scope IN ('single-file'));
ALTER TABLE tasks ADD COLUMN critical INTEGER NOT NULL DEFAULT 0 CHECK(critical IN (0,1));
INSERT INTO schema_migrations VALUES(46,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=46;
`;
// T4155: work for a kind of worker (NAME-*), any fresh slot of it. A task is for a kind or for a role, never both.
const MIGRATION_47 = `
ALTER TABLE tasks ADD COLUMN for_kind TEXT CHECK(for_kind IS NULL OR for_kind GLOB '[a-z]*-[*]');
CREATE TRIGGER tasks_kind_or_role_insert BEFORE INSERT ON tasks WHEN NEW.for_kind IS NOT NULL AND NEW.for_role IS NOT NULL BEGIN SELECT RAISE(ABORT,'A task is for a kind or for a role, not both'); END;
CREATE TRIGGER tasks_kind_or_role_update BEFORE UPDATE OF for_kind,for_role ON tasks WHEN NEW.for_kind IS NOT NULL AND NEW.for_role IS NOT NULL BEGIN SELECT RAISE(ABORT,'A task is for a kind or for a role, not both'); END;
INSERT INTO schema_migrations VALUES(47,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=47;
`;
// T4245 (T4155 slice 2): mail to a kind. The message names one kind; one slot claims it, and only its open claim holds a
// receipt. A claim ends done (acknowledged) or released, with its reason; at most one claim per message is not released.
// A migration that adds a kind_claims column must also rebuild kind_claims_delete_needs_copy (introduced in migration 49).
const MIGRATION_48 = `
CREATE TABLE kind_mail(workspace_id INTEGER NOT NULL, message_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*-[*]'),
  PRIMARY KEY(workspace_id,message_id), FOREIGN KEY(workspace_id,message_id) REFERENCES messages(workspace_id,id));
CREATE INDEX kind_mail_kind ON kind_mail(workspace_id,kind,message_id);
CREATE TABLE kind_claims(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, message_id INTEGER NOT NULL, role TEXT NOT NULL,
  worker_id TEXT, generation INTEGER, session_started TEXT, claimed_at TEXT NOT NULL, expires_at TEXT NOT NULL, delivered_at TEXT, done_at TEXT,
  released_at TEXT, release_reason TEXT CHECK(release_reason IS NULL OR release_reason IN ('not delivered','generation ended','session ended','handed back','not eligible')),
  release_note TEXT, released_by TEXT,
  CHECK((worker_id IS NOT NULL AND generation IS NOT NULL AND session_started IS NULL) OR (worker_id IS NULL AND generation IS NULL AND session_started IS NOT NULL)),
  CHECK((released_at IS NULL) = (release_reason IS NULL)), CHECK(done_at IS NULL OR released_at IS NULL),
  FOREIGN KEY(workspace_id,message_id) REFERENCES kind_mail(workspace_id,message_id), FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name));
CREATE UNIQUE INDEX kind_claim_open ON kind_claims(workspace_id,message_id) WHERE released_at IS NULL;
CREATE INDEX kind_claim_role ON kind_claims(workspace_id,role,message_id);
DROP TRIGGER receipts_delete_needs_copy;
CREATE TRIGGER receipts_delete_needs_copy BEFORE DELETE ON receipts WHEN NOT EXISTS (SELECT 1 FROM archive_receipts a WHERE a.workspace_id=OLD.workspace_id AND a.message_id=OLD.message_id AND a.recipient=OLD.recipient AND a.state IS OLD.state AND a.read_at IS OLD.read_at AND a.done_at IS OLD.done_at)
  AND NOT (EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=OLD.workspace_id AND c.message_id=OLD.message_id AND c.role=OLD.recipient AND c.released_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=OLD.workspace_id AND c.message_id=OLD.message_id AND c.role=OLD.recipient AND c.released_at IS NULL))
BEGIN SELECT RAISE(ABORT,'Mail is moved only by archive'); END;
CREATE TRIGGER kind_claim_not_sender BEFORE INSERT ON kind_claims WHEN NEW.role=(SELECT sender FROM messages WHERE workspace_id=NEW.workspace_id AND id=NEW.message_id)
  BEGIN SELECT RAISE(ABORT,'A sender does not claim its own mail'); END;
CREATE TRIGGER kind_claim_not_named BEFORE INSERT ON kind_claims WHEN EXISTS (SELECT 1 FROM receipts WHERE workspace_id=NEW.workspace_id AND message_id=NEW.message_id AND recipient=NEW.role)
  BEGIN SELECT RAISE(ABORT,'A named recipient does not claim the kind''s copy'); END;
INSERT INTO schema_migrations VALUES(48,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=48;
`;

// The migrating process cannot establish an older runner's namespaces.
const MIGRATION_45 = `
ALTER TABLE jobs ADD COLUMN runner_ns TEXT;
INSERT INTO schema_migrations VALUES(45,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=45;
`;

// T3448: the pull requests that were merged, each with its tasks, the models that wrote it and who read it (a merge
// script records them; older ones are filled in), and on a bug's task the pull request that caused it. No backfill.
// T3068: a refused ask-human or add is kept too, without a task when it would have made one. SQLite changes a CHECK only
// by a new table; the rows and their numbers move over.
const MIGRATION_39 = `
CREATE TABLE refusals_39(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, verb TEXT NOT NULL CHECK(verb IN ('take','note','done','ask-human','add')), task TEXT, reason TEXT NOT NULL, code INTEGER NOT NULL, created_at TEXT NOT NULL);
INSERT INTO refusals_39 SELECT id,workspace_id,role,verb,task,reason,code,created_at FROM refusals;
DROP TABLE refusals;
ALTER TABLE refusals_39 RENAME TO refusals;
CREATE INDEX refusals_time ON refusals(workspace_id,created_at);
INSERT INTO schema_migrations VALUES(39,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=39;
`;
const MIGRATION_38 = `
CREATE TABLE merges(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), repository TEXT NOT NULL COLLATE NOCASE,
  number INTEGER NOT NULL CHECK(number>0), commit_sha TEXT, merged_at TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('recorded','filled')),
  recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(workspace_id,repository,number));
CREATE INDEX merges_commit ON merges(workspace_id,commit_sha);
CREATE TABLE merge_tasks(merge_id INTEGER NOT NULL REFERENCES merges(id), workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
  PRIMARY KEY(merge_id,task_id), FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
CREATE INDEX merge_tasks_task ON merge_tasks(workspace_id,task_id);
CREATE TABLE merge_authors(merge_id INTEGER NOT NULL REFERENCES merges(id), model TEXT NOT NULL, effort TEXT, role TEXT, PRIMARY KEY(merge_id,model));
CREATE TABLE merge_readers(merge_id INTEGER NOT NULL REFERENCES merges(id), reader TEXT NOT NULL, PRIMARY KEY(merge_id,reader));
ALTER TABLE tasks ADD COLUMN caused_by TEXT;
INSERT INTO schema_migrations VALUES(38,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=38;
`;
const MIGRATION_35 = `
ALTER TABLE tasks ADD COLUMN closing_since TEXT;
ALTER TABLE tasks ADD COLUMN closed_by TEXT;
ALTER TABLE tasks ADD COLUMN confirmed_at TEXT;
CREATE INDEX tasks_closing ON tasks(workspace_id,closing_since) WHERE closing_since IS NOT NULL;
INSERT INTO schema_migrations VALUES(35,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=35;
`;
const MIGRATION_34 = `
ALTER TABLE tasks ADD COLUMN category TEXT CHECK(category IN ('engine','studio','service','scripts','sassato','docs','review','diagnosis','research','design'));
ALTER TABLE tasks ADD COLUMN size TEXT CHECK(size IN ('small','medium','large'));
CREATE TABLE task_closings(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), task_id INTEGER NOT NULL,
  closed_at TEXT NOT NULL, role TEXT NOT NULL, provider TEXT, model TEXT, effort TEXT, task_effort TEXT, category TEXT, size TEXT,
  taken_at TEXT, minutes INTEGER, blocked_minutes INTEGER NOT NULL, refusals INTEGER NOT NULL, review_rounds INTEGER NOT NULL,
  johan_feedback INTEGER NOT NULL CHECK(johan_feedback IN (0,1)), verify_note INTEGER, answered_questions TEXT NOT NULL DEFAULT '[]');
CREATE INDEX task_closings_time ON task_closings(workspace_id,closed_at);
CREATE TABLE token_spans(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL,
  session_id TEXT NOT NULL, from_at TEXT NOT NULL, to_at TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL,
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL, UNIQUE(workspace_id,role,session_id,from_at,to_at));
INSERT INTO schema_migrations VALUES(34,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=34;
`;

// T2834: the model class a task needs (unset reads as opus) and whether it leads to a heavy job. No backfill.
const MIGRATION_32 = `
ALTER TABLE tasks ADD COLUMN needs TEXT CHECK(needs IN ('sonnet','opus','core','review'));
ALTER TABLE tasks ADD COLUMN heavy INTEGER NOT NULL DEFAULT 0 CHECK(heavy IN (0,1));
INSERT INTO schema_migrations VALUES(32,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=32;
`;

// T4251: finished mail to a kind moves with its claims. Archive copies of kind_mail and kind_claims (same columns, same
// order, append-only); the live rows are deleted only with an exact copy; archive_members learns the two kinds (the
// table is rebuilt for its CHECK, every member of earlier runs kept); archive_runs counts them.
const MIGRATION_49 = `
CREATE TABLE archive_kind_mail(workspace_id INTEGER NOT NULL, message_id INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(workspace_id,message_id));
CREATE TABLE archive_kind_claims(id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, message_id INTEGER NOT NULL, role TEXT NOT NULL,
  worker_id TEXT, generation INTEGER, session_started TEXT, claimed_at TEXT NOT NULL, expires_at TEXT NOT NULL, delivered_at TEXT, done_at TEXT,
  released_at TEXT, release_reason TEXT, release_note TEXT, released_by TEXT);
CREATE INDEX archive_kind_claim_message ON archive_kind_claims(workspace_id,message_id);
CREATE TRIGGER archive_kind_mail_update BEFORE UPDATE ON archive_kind_mail BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
CREATE TRIGGER archive_kind_mail_delete BEFORE DELETE ON archive_kind_mail BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
CREATE TRIGGER archive_kind_claims_update BEFORE UPDATE ON archive_kind_claims BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
CREATE TRIGGER archive_kind_claims_delete BEFORE DELETE ON archive_kind_claims BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
CREATE TRIGGER kind_mail_delete_needs_copy BEFORE DELETE ON kind_mail WHEN NOT EXISTS (SELECT 1 FROM archive_kind_mail a
  WHERE a.workspace_id=OLD.workspace_id AND a.message_id=OLD.message_id AND a.kind IS OLD.kind)
BEGIN SELECT RAISE(ABORT,'Mail is moved only by archive'); END;
CREATE TRIGGER kind_claims_delete_needs_copy BEFORE DELETE ON kind_claims WHEN NOT EXISTS (SELECT 1 FROM archive_kind_claims a
  WHERE a.id=OLD.id AND a.workspace_id IS OLD.workspace_id AND a.message_id IS OLD.message_id AND a.role IS OLD.role AND a.worker_id IS OLD.worker_id AND a.generation IS OLD.generation AND a.session_started IS OLD.session_started AND a.claimed_at IS OLD.claimed_at AND a.expires_at IS OLD.expires_at AND a.delivered_at IS OLD.delivered_at AND a.done_at IS OLD.done_at AND a.released_at IS OLD.released_at AND a.release_reason IS OLD.release_reason AND a.release_note IS OLD.release_note AND a.released_by IS OLD.released_by)
BEGIN SELECT RAISE(ABORT,'Mail is moved only by archive'); END;
DROP TRIGGER archive_members_update;
DROP TRIGGER archive_members_delete;
CREATE TABLE archive_members_49(run_id INTEGER NOT NULL REFERENCES archive_runs(id), kind TEXT NOT NULL CHECK(kind IN ('event','message','receipt','kind_mail','kind_claim')), key TEXT NOT NULL, PRIMARY KEY(run_id,kind,key)) WITHOUT ROWID;
INSERT INTO archive_members_49(run_id,kind,key) SELECT run_id,kind,key FROM archive_members;
DROP TABLE archive_members;
ALTER TABLE archive_members_49 RENAME TO archive_members;
CREATE TRIGGER archive_members_update BEFORE UPDATE ON archive_members BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
CREATE TRIGGER archive_members_delete BEFORE DELETE ON archive_members BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;
ALTER TABLE archive_runs ADD COLUMN kind_mail INTEGER NOT NULL DEFAULT 0;
ALTER TABLE archive_runs ADD COLUMN kind_claims INTEGER NOT NULL DEFAULT 0;
INSERT INTO schema_migrations VALUES(49,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=49;
`;

/**
 * T2580: archive tables for old history (docs/archive.md). They hold exact copies of rows the live tables
 * lose, with the live tables' columns (read here, so a column added later fails test/archive.test.mjs until
 * this is extended). A delete from events, messages or receipts is allowed only for a row whose exact copy
 * (every column, byte for byte) is already in its archive table, so a wrong WHERE cannot lose a row.
 */
export const ARCHIVE_TABLES = [
  { live: 'events', archive: 'archive_events', key: ['id'] },
  { live: 'messages', archive: 'archive_messages', key: ['id'] },
  { live: 'receipts', archive: 'archive_receipts', key: ['workspace_id', 'message_id', 'recipient'] },
] as const;
export function archiveMigration(db: DatabaseSync): string {
  const cols = (table: string) => (db.prepare('SELECT name,type FROM pragma_table_info(?)').all(table) as Row[]);
  const sql: string[] = [];
  for (const { live, archive, key } of ARCHIVE_TABLES) {
    const c = cols(live), rest = c.filter(x => !(key as readonly string[]).includes(x.name));
    sql.push(`CREATE TABLE ${archive}(${c.map(x => `${x.name} ${x.type}`).join(', ')}, PRIMARY KEY(${key.join(',')}));`);
    sql.push(`CREATE TRIGGER ${archive}_update BEFORE UPDATE ON ${archive} BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;`);
    sql.push(`CREATE TRIGGER ${archive}_delete BEFORE DELETE ON ${archive} BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;`);
    const copy = `EXISTS (SELECT 1 FROM ${archive} a WHERE ${key.map(k => `a.${k}=OLD.${k}`).join(' AND ')} AND ${rest.map(x => `a.${x.name} IS OLD.${x.name}`).join(' AND ')})`;
    if (live === 'events') sql.push('DROP TRIGGER immutable_events_delete;');
    const name = live === 'events' ? 'immutable_events_delete' : `${live}_delete_needs_copy`;
    sql.push(`CREATE TRIGGER ${name} BEFORE DELETE ON ${live} WHEN NOT ${copy} BEGIN SELECT RAISE(ABORT,'${live === 'events' ? 'History is append-only' : 'Mail is moved only by archive'}'); END;`);
  }
  const list = cols('events').map(x => x.name).join(',');
  sql.push('CREATE INDEX archive_event_entity ON archive_events(workspace_id,entity,entity_id,id);');
  sql.push('CREATE INDEX archive_event_cursor ON archive_events(workspace_id,id);');
  sql.push(`CREATE VIEW events_all AS SELECT ${list} FROM events UNION ALL SELECT ${list} FROM archive_events;`);
  sql.push(`CREATE TABLE archive_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), actor TEXT NOT NULL, days INTEGER NOT NULL, events INTEGER NOT NULL, messages INTEGER NOT NULL, receipts INTEGER NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL);`);
  sql.push('CREATE TABLE archive_members(run_id INTEGER NOT NULL REFERENCES archive_runs(id), kind TEXT NOT NULL CHECK(kind IN (\'event\',\'message\',\'receipt\')), key TEXT NOT NULL, PRIMARY KEY(run_id,kind,key)) WITHOUT ROWID;');
  for (const t of ['archive_runs', 'archive_members']) {
    sql.push(`CREATE TRIGGER ${t}_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;`);
    sql.push(`CREATE TRIGGER ${t}_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END;`);
  }
  sql.push("INSERT INTO schema_migrations VALUES(31,strftime('%Y-%m-%dT%H:%M:%fZ','now'));", 'PRAGMA user_version=31;');
  return sql.join('\n');
}

const MIGRATION_26 = `
CREATE TABLE removals(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), ref TEXT NOT NULL, removed_by TEXT NOT NULL, removed_at TEXT NOT NULL, UNIQUE(workspace_id,ref));
CREATE TRIGGER immutable_removals_update BEFORE UPDATE ON removals BEGIN SELECT RAISE(ABORT,'Removals are append-only'); END;
CREATE TRIGGER immutable_removals_delete BEFORE DELETE ON removals BEGIN SELECT RAISE(ABORT,'Removals are append-only'); END;
DROP TRIGGER immutable_events_update;
CREATE TRIGGER immutable_events_update BEFORE UPDATE ON events WHEN NOT (
  NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.entity IS OLD.entity AND NEW.entity_id IS OLD.entity_id
  AND NEW.actor IS OLD.actor AND NEW.action IS OLD.action AND NEW.created_at IS OLD.created_at
  AND EXISTS (SELECT 1 FROM removals r WHERE r.workspace_id=OLD.workspace_id AND (
    (r.ref IS ('E' || OLD.id) AND OLD.entity='task' AND OLD.action='note'
      AND NEW.detail IS json_replace(OLD.detail,'$.note','Removed by ' || r.removed_by || ' at ' || r.removed_at))
    OR EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=r.workspace_id AND r.ref IS ('H' || q.id) AND (
      (OLD.entity='question' AND OLD.action='answered' AND OLD.entity_id IS r.ref
        AND NEW.detail IS json_replace(OLD.detail,'$.answer','Removed by ' || r.removed_by || ' at ' || r.removed_at))
      OR (OLD.entity='task' AND OLD.action='human-answered' AND json_extract(OLD.detail,'$.question') IS r.ref
        AND NEW.detail IS json_replace(OLD.detail,'$.answer','Removed by ' || r.removed_by || ' at ' || r.removed_at))
      OR (OLD.entity='task' AND OLD.action='blocker-resolved' AND json_extract(OLD.detail,'$.blocker') IS ('B' || q.blocker_id) AND json_extract(OLD.detail,'$.note') IS (r.ref || ': ' || q.answer)
        AND NEW.detail IS json_replace(OLD.detail,'$.note',r.ref || ': Removed by ' || r.removed_by || ' at ' || r.removed_at))
      OR (OLD.entity='message' AND OLD.action='sent' AND json_extract(OLD.detail,'$.answer') IS r.ref
        AND NEW.detail IS json_replace(OLD.detail,'$.body','Removed by ' || r.removed_by || ' at ' || r.removed_at))
      OR (OLD.entity='rule-proposal' AND OLD.action IN ('approved','rejected') AND OLD.entity_id IN (SELECT 'P' || p.id FROM rule_proposals p WHERE p.workspace_id=q.workspace_id AND p.question_id=q.id) AND json_extract(OLD.detail,'$.decision') IS q.answer
        AND NEW.detail IS json_replace(OLD.detail,'$.decision','Removed by ' || r.removed_by || ' at ' || r.removed_at))
    ))
  ))
) BEGIN SELECT RAISE(ABORT,'History is append-only'); END;
INSERT INTO schema_migrations VALUES(26,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=26;
`;

// A role key is a permanent storage address. Never rewrite historical foreign keys
// or derive identity from the current model, a session or the managed generation.
const MIGRATION_50 = `
CREATE TABLE role_principals(
  principal_id TEXT PRIMARY KEY NOT NULL CHECK(length(principal_id)=32 AND instr(principal_id,char(0))=0 AND principal_id NOT GLOB '*[^0-9a-f]*'),
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  role_key TEXT NOT NULL,
  alias TEXT NOT NULL,
  incarnation INTEGER NOT NULL CHECK(incarnation BETWEEN 0 AND 9007199254740991),
  UNIQUE(workspace_id,role_key),
  UNIQUE(workspace_id,alias,incarnation),
  CHECK(length(alias) BETWEEN 1 AND 64 AND alias GLOB '[a-z]*' AND alias NOT GLOB '*[^a-z0-9_-]*' AND instr(alias,char(0))=0),
  CHECK((incarnation=0 AND role_key=alias) OR (incarnation>0 AND role_key='@'||principal_id))
) STRICT;
INSERT INTO role_principals SELECT lower(hex(randomblob(16))),workspace_id,name,name,0 FROM roles;

CREATE TRIGGER principal_no_update BEFORE UPDATE ON role_principals
BEGIN SELECT RAISE(ABORT,'Principal history is immutable'); END;
CREATE TRIGGER principal_no_delete BEFORE DELETE ON role_principals
BEGIN SELECT RAISE(ABORT,'Principal history is immutable'); END;
-- REPLACE can bypass delete triggers when recursive_triggers is off.
CREATE TRIGGER principal_no_replace BEFORE INSERT ON role_principals
WHEN EXISTS(SELECT 1 FROM role_principals WHERE principal_id=NEW.principal_id
 OR (workspace_id=NEW.workspace_id AND role_key=NEW.role_key)
 OR (workspace_id=NEW.workspace_id AND alias=NEW.alias AND incarnation=NEW.incarnation))
BEGIN SELECT RAISE(ABORT,'Principal already recorded'); END;
CREATE TRIGGER principal_reserve_alias BEFORE INSERT ON role_principals
WHEN EXISTS(SELECT 1 FROM role_principals WHERE alias=NEW.alias AND (incarnation=0)<>(NEW.incarnation=0))
BEGIN SELECT RAISE(ABORT,'Legacy and allocated names cannot overlap'); END;

CREATE TRIGGER role_key_fixed BEFORE UPDATE OF workspace_id,name ON roles
WHEN OLD.workspace_id<>NEW.workspace_id OR OLD.name<>NEW.name
BEGIN SELECT RAISE(ABORT,'Role identity is immutable'); END;
-- A deleted role leaves a tombstone. An ordinary configuration upsert retains
-- its existing identity. This stage does not enroll any allocated workers.
CREATE TRIGGER role_key_reserved BEFORE INSERT ON roles
WHEN (NEW.name GLOB '@*' AND (NEW.kind<>'agent' OR NEW.viewer<>0
 OR EXISTS(SELECT 1 FROM roles WHERE workspace_id=NEW.workspace_id AND name=NEW.name)
 OR NOT EXISTS(
 SELECT 1 FROM role_principals p JOIN principal_generations g USING(principal_id)
 WHERE p.role_key=NEW.name AND p.workspace_id=NEW.workspace_id AND g.generation=1 AND g.model=NEW.model
 AND NOT EXISTS(SELECT 1 FROM principal_releases WHERE principal_id=p.principal_id)))) OR
 (NEW.name NOT GLOB '@*' AND EXISTS(SELECT 1 FROM role_principals WHERE workspace_id=NEW.workspace_id AND role_key=NEW.name)
  AND NOT EXISTS(SELECT 1 FROM roles WHERE workspace_id=NEW.workspace_id AND name=NEW.name))
BEGIN SELECT RAISE(ABORT,'Reserved role identity'); END;
CREATE TRIGGER allocated_role_retained BEFORE DELETE ON roles WHEN OLD.name GLOB '@*'
BEGIN SELECT RAISE(ABORT,'Allocated role must be retained'); END;
CREATE TRIGGER allocated_role_fixed BEFORE UPDATE OF kind,model,viewer ON roles
WHEN OLD.name GLOB '@*' AND (NEW.kind<>OLD.kind OR NEW.model IS NOT OLD.model OR NEW.viewer<>OLD.viewer)
BEGIN SELECT RAISE(ABORT,'Allocated role configuration is pinned'); END;
CREATE TRIGGER role_register AFTER INSERT ON roles WHEN NEW.name NOT GLOB '@*'
BEGIN
 INSERT INTO role_principals VALUES(lower(hex(randomblob(16))),NEW.workspace_id,NEW.name,NEW.name,0);
END;
${principalHistory}
${principalWriteGuards}
INSERT INTO schema_migrations VALUES(50,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=50;
`;

// Keep task IDs, references and triggers in place. Copy the old column values verbatim, including NULL.
const MIGRATION_51 = `
ALTER TABLE tasks RENAME COLUMN needs TO needs_before_tiers;
ALTER TABLE tasks RENAME COLUMN scope TO scope_before_tiers;
ALTER TABLE tasks ADD COLUMN needs TEXT CHECK(needs IN ('sonnet','opus','core','review','tier-1','tier-2','tier-3'));
ALTER TABLE tasks ADD COLUMN scope TEXT CHECK(scope IN ('single-file','architecture','business'));
UPDATE tasks SET needs=needs_before_tiers, scope=scope_before_tiers WHERE needs_before_tiers IS NOT NULL OR scope_before_tiers IS NOT NULL;
ALTER TABLE tasks DROP COLUMN needs_before_tiers;
ALTER TABLE tasks DROP COLUMN scope_before_tiers;
INSERT INTO schema_migrations VALUES(51,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=51;
`;

// Keep old IDs and their bindings as history. Only one unsuperseded checkout can claim either path.
const MIGRATION_56 = `
PRAGMA defer_foreign_keys=ON;
CREATE TABLE registry_checkouts_56(
  id TEXT PRIMARY KEY, repository_id TEXT NOT NULL REFERENCES registry_repositories(id),
  fingerprint TEXT NOT NULL UNIQUE, root TEXT NOT NULL, git_dir TEXT NOT NULL,
  identity TEXT NOT NULL, created_at TEXT NOT NULL, superseded_at TEXT
);
INSERT INTO registry_checkouts_56(id,repository_id,fingerprint,root,git_dir,identity,created_at)
  SELECT id,repository_id,fingerprint,root,git_dir,identity,created_at FROM registry_checkouts;
DROP TABLE registry_checkouts;
ALTER TABLE registry_checkouts_56 RENAME TO registry_checkouts;
CREATE UNIQUE INDEX registry_active_root ON registry_checkouts(root) WHERE superseded_at IS NULL;
CREATE UNIQUE INDEX registry_active_git_dir ON registry_checkouts(git_dir) WHERE superseded_at IS NULL;
INSERT INTO schema_migrations VALUES(56,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=56;
`;

const MIGRATION_57 = `
ALTER TABLE tasks ADD COLUMN not_before TEXT;
INSERT INTO schema_migrations VALUES(57,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=57;
`;

const MIGRATION_58 = `
ALTER TABLE tasks ADD COLUMN expected_active_minutes INTEGER CHECK(expected_active_minutes BETWEEN 1 AND 10080);
ALTER TABLE tasks ADD COLUMN expected_machine_demand TEXT CHECK(expected_machine_demand IN ('light','normal','heavy'));
CREATE TABLE task_runtime_attempts(
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL, task_id INTEGER NOT NULL, owner TEXT NOT NULL,
  started_at TEXT, ended_at TEXT, start_task_version INTEGER,
  expected_active_minutes INTEGER, expected_machine_demand TEXT, effective_machine_demand TEXT,
  active_ms INTEGER CHECK(active_ms>=0), finish_load_1m REAL CHECK(finish_load_1m>=0),
  finish_available_mib INTEGER CHECK(finish_available_mib>=0),
  FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX task_runtime_history ON task_runtime_attempts(workspace_id,task_id,id);
CREATE UNIQUE INDEX task_runtime_current ON task_runtime_attempts(workspace_id,task_id) WHERE ended_at IS NULL;
INSERT INTO schema_migrations VALUES(58,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=58;
`;

const MIGRATION_59 = `
ALTER TABLE jobs ADD COLUMN scoped_worker_id TEXT;
ALTER TABLE jobs ADD COLUMN scoped_generation INTEGER CHECK(scoped_generation > 0);
ALTER TABLE jobs ADD COLUMN scoped_checkout_id TEXT;
INSERT INTO schema_migrations VALUES(59,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=59;
`;

// T6781: the MUST's effort (its tier is needs), the SHOULD's model (its effort is effort), and the event of a reassignment that
// waits for the session that holds the task. No backfill: a task without them means what needs and effort said before.
const MIGRATION_60 = `
ALTER TABLE tasks ADD COLUMN must_effort TEXT CHECK(must_effort IN ('medium','high','xhigh','max'));
ALTER TABLE tasks ADD COLUMN should_model TEXT;
ALTER TABLE tasks ADD COLUMN reassign_event INTEGER;
CREATE INDEX tasks_reassign ON tasks(workspace_id,id) WHERE reassign_event IS NOT NULL;
INSERT INTO schema_migrations VALUES(60,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=60;
`;
