import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { check, id, integer, name, now, text } from './errors.js';
import { signedOffline, verifierOf, type Offline } from './offline-signature.js';
import { databasePath, type Row, type Store } from './storage.js';
import type { PublicKey } from './webauthn.js';

/** An invitation link works once and for this long. */
export const INVITE_MS = 10 * 60_000;
const SECRET = /^sas_[A-Za-z0-9_-]{43}$/;
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

export interface ApiKey { id: string; workspace: string; role: string; machine: string }
export interface Outcome { exit: number; out: string; err: string; created: string[] }
/** How long an outcome is kept for a caller that asks again, which bounds how late offline work may arrive. */
export const OUTCOME_DAYS = 7;
export const OFFLINE_HOURS = 4;
export interface Passkey extends PublicKey { id: string; workspace: string; human: string; credentialId: string; synced: boolean; signCount: number }

export const serverStatePath = (db: string): string => `${databasePath(db).replace(/\.db$/, '')}-server.db`;

/** A passkey as the server beside this database registered it, revoked or not; null where no server's state is beside it. */
export function registeredPasskey(database: string, workspace: string, passkey: string): Row | undefined | null {
  const path = serverStatePath(database);
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=30000');
    return db.prepare('SELECT human,spki,algorithm,revoked_at FROM passkeys WHERE workspace=? AND id=?').get(workspace, id(passkey, 'P')) as Row | undefined;
  } finally { db.close(); }
}

/** Who may connect. Kept beside the workspace database, not in it: an export or a copy of the work carries no access. */
export class ServerState {
  private readonly db: DatabaseSync;
  constructor(database: string) {
    const path = serverStatePath(database);
    // Made with this mode, not given it afterwards.
    closeSync(openSync(path, 'a', 0o600));
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS servers(workspace TEXT PRIMARY KEY, origin TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS api_keys(id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, role TEXT NOT NULL,
        machine TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, last_used_at TEXT, revoked_at TEXT, verifier TEXT);
      CREATE TABLE IF NOT EXISTS machines(workspace TEXT NOT NULL, name TEXT NOT NULL, offline_hours INTEGER NOT NULL, copied_at TEXT, stopped_at TEXT, stopped_by TEXT, stops TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(workspace,name));
      CREATE TABLE IF NOT EXISTS requests(key INTEGER NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, at TEXT NOT NULL, PRIMARY KEY(key,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS passkeys(id INTEGER PRIMARY KEY AUTOINCREMENT, credential_id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, human TEXT NOT NULL,
        spki TEXT NOT NULL, algorithm INTEGER NOT NULL, synced INTEGER NOT NULL, sign_count INTEGER NOT NULL, label TEXT, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
      CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY, workspace TEXT NOT NULL, human TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);`);
    // A file from before keys had one; it is filled in when the key is next used.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('api_keys') WHERE name='verifier'").get()) this.db.exec('ALTER TABLE api_keys ADD COLUMN verifier TEXT');
  }
  close(): void { this.db.close(); }
  /**
   * A change of who may connect, and the workspace's event that says so. They are in two files: the event is committed first,
   * so what may be left after a failure is an event for a change that was reported as failed, never access that no event shows.
   */
  recorded<T>(s: Store, act: () => T): T {
    let begun = false;
    try {
      const result = s.tx(() => { this.db.exec('BEGIN IMMEDIATE'); begun = true; return act(); });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (begun) try { this.db.exec('ROLLBACK'); } catch { /* keep the first error */ }
      throw error;
    }
  }
  origin(workspace: string): string | undefined { return (this.db.prepare('SELECT origin FROM servers WHERE workspace=?').get(workspace) as Row | undefined)?.origin; }
  setOrigin(workspace: string, origin: string): void { this.db.prepare('INSERT INTO servers VALUES(?,?) ON CONFLICT(workspace) DO UPDATE SET origin=excluded.origin').run(workspace, origin); }

  /** The secret is returned here only; the file keeps its hash. */
  addKey(workspace: string, role: string, by: string, options: { machine: string; days?: number }): Row {
    const machine = name(options.machine);
    // One role is one worker. On one machine, stopping that machine stops exactly its own roles.
    const elsewhere = this.db.prepare('SELECT id,machine FROM api_keys WHERE workspace=? AND role=? AND machine!=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(workspace, role, machine, now()) as Row | undefined;
    check(!elsewhere, `${role} works on ${elsewhere?.machine} (K${elsewhere?.id}); revoke that key first, or make a role for ${machine}`, 4);
    check(!this.machine(workspace, machine)?.stopped_at, `${machine} is stopped; resume it first`, 4);
    this.db.prepare('INSERT INTO machines(workspace,name,offline_hours) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(workspace, machine, OFFLINE_HOURS);
    const secret = `sas_${randomBytes(32).toString('base64url')}`, at = now();
    const expires = options.days === undefined ? null : new Date(Date.now() + options.days * 86_400_000).toISOString();
    const n = this.db.prepare('INSERT INTO api_keys(hash,workspace,role,machine,created_by,created_at,expires_at,verifier) VALUES(?,?,?,?,?,?,?,?)')
      .run(digest(secret), workspace, role, machine, by, at, expires, verifierOf(secret)).lastInsertRowid;
    return { id: `K${n}`, role, machine, expires_at: expires, secret };
  }
  keys(workspace: string): Row[] {
    return (this.db.prepare('SELECT id,role,machine,created_by,created_at,expires_at,last_used_at,revoked_at FROM api_keys WHERE workspace=? ORDER BY id').all(workspace) as Row[]).map((row) => ({ ...row, id: `K${row.id}` }));
  }
  revokeKey(workspace: string, key: string): void {
    check(this.db.prepare('UPDATE api_keys SET revoked_at=? WHERE workspace=? AND id=? AND revoked_at IS NULL').run(now(), workspace, id(key, 'K')).changes, `No active key ${key}`, 3);
  }
  findKey(secret: string): ApiKey | undefined {
    if (!SECRET.test(secret)) return undefined;
    const row = this.db.prepare('SELECT id,workspace,role,machine,last_used_at,verifier FROM api_keys WHERE hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(digest(secret), now()) as Row | undefined;
    if (!row) return undefined;
    if (!row.verifier) this.db.prepare('UPDATE api_keys SET verifier=? WHERE id=?').run(verifierOf(secret), row.id);
    // Once a minute is enough to see that a key is in use, and spares a write per command.
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) this.db.prepare('UPDATE api_keys SET last_used_at=? WHERE id=?').run(now(), row.id);
    return { id: `K${row.id}`, workspace: row.workspace, role: row.role, machine: row.machine };
  }
  keyActive(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM api_keys WHERE id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(id(key, 'K'), now());
  }

  private activeKeys(workspace: string, machine: string): Row[] {
    return this.db.prepare('SELECT id,role,hash,verifier FROM api_keys WHERE workspace=? AND machine=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY id').all(workspace, machine, now()) as Row[];
  }
  /** Offline work comes in one order with whichever role reconnects first; each part must be signed with its own role's key. */
  signedBy(caller: ApiKey, what: Offline, signature: string): ApiKey | undefined {
    const row = this.activeKeys(caller.workspace, caller.machine).find((each) => each.role === what.role && each.verifier && signedOffline(each.verifier, what, signature));
    return row && { id: `K${row.id}`, workspace: caller.workspace, role: what.role, machine: caller.machine };
  }
  /** What the command that a role on this machine sent under this number made here. */
  madeIn(workspace: string, machine: string, role: string, request: string): string[] {
    const row = this.db.prepare("SELECT outcome FROM requests JOIN api_keys ON api_keys.id=requests.key WHERE requests.id=? AND workspace=? AND machine=? AND role=? AND state='done' ORDER BY requests.key DESC LIMIT 1").get(request, workspace, machine, role) as Row | undefined;
    return row?.outcome ? (JSON.parse(row.outcome) as Outcome).created : [];
  }
  /** Which role a key on this machine stands for, without a way back to the key. */
  fingerprints(workspace: string, machine: string): Record<string, string> {
    return Object.fromEntries(this.activeKeys(workspace, machine).map((row) => [digest(row.hash), row.role]));
  }

  machine(workspace: string, machine: string): Row | undefined { return this.db.prepare('SELECT * FROM machines WHERE workspace=? AND name=?').get(workspace, machine) as Row | undefined; }
  machines(workspace: string): Row[] {
    return (this.db.prepare('SELECT * FROM machines WHERE workspace=? ORDER BY name').all(workspace) as Row[]).map((row) => ({
      ...row, roles: [...new Set(this.activeKeys(workspace, row.name).map((key) => key.role as string))],
      seen_at: (this.db.prepare('SELECT max(last_used_at) AS at FROM api_keys WHERE workspace=? AND machine=?').get(workspace, row.name) as Row).at,
    }));
  }
  rolesOn(workspace: string, machine: string): string[] {
    check(this.machine(workspace, machine), `No machine ${machine}`, 3);
    return [...new Set(this.activeKeys(workspace, machine).map((row) => row.role as string))];
  }
  setOffline(workspace: string, machine: string, hours: number): void {
    check(this.db.prepare('UPDATE machines SET offline_hours=? WHERE workspace=? AND name=?').run(integer(hours, 'hours', 0, OUTCOME_DAYS * 24 - 24), workspace, machine).changes, `No machine ${machine}`, 3);
  }
  setStopped(workspace: string, machine: string, by: string | null, stops: string[]): void {
    this.db.prepare('UPDATE machines SET stopped_at=?,stopped_by=?,stops=? WHERE workspace=? AND name=?').run(by && now(), by, JSON.stringify(stops), workspace, machine);
  }
  copied(workspace: string, machine: string): void { this.db.prepare('UPDATE machines SET copied_at=? WHERE workspace=? AND name=?').run(now(), workspace, machine); }

  /** Undefined for a new request, which is hereby begun. */
  beginRequest(key: string, request: string): { outcome?: Outcome } | undefined {
    const number = id(key, 'K');
    if (this.db.prepare("INSERT INTO requests(key,id,state,at) VALUES(?,?,'running',?) ON CONFLICT DO NOTHING").run(number, request, now()).changes) return undefined;
    return { outcome: this.outcome(key, request) };
  }
  outcome(key: string, request: string): Outcome | undefined {
    const row = this.db.prepare('SELECT outcome FROM requests WHERE key=? AND id=?').get(id(key, 'K'), request) as Row | undefined;
    return row?.outcome ? JSON.parse(row.outcome) : undefined;
  }
  endRequest(key: string, request: string, outcome: Outcome | undefined): void {
    if (outcome) this.db.prepare("UPDATE requests SET state='done',outcome=? WHERE key=? AND id=?").run(JSON.stringify(outcome), id(key, 'K'), request);
    else this.db.prepare('DELETE FROM requests WHERE key=? AND id=?').run(id(key, 'K'), request);
  }
  forgetRequests(): void { this.db.prepare('DELETE FROM requests WHERE at<?').run(new Date(Date.now() - OUTCOME_DAYS * 86_400_000).toISOString()); }

  /** Returns the code for the link. A new invitation ends the person's earlier ones. */
  invite(workspace: string, human: string): string {
    const code = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM invites WHERE workspace=? AND human=?').run(workspace, human);
    this.db.prepare('INSERT INTO invites(hash,workspace,human,expires_at) VALUES(?,?,?,?)').run(digest(code), workspace, human, new Date(Date.now() + INVITE_MS).toISOString());
    return code;
  }
  invited(workspace: string, code: unknown): string | undefined {
    if (typeof code !== 'string') return undefined;
    return (this.db.prepare('SELECT human FROM invites WHERE hash=? AND workspace=? AND used_at IS NULL AND expires_at>?').get(digest(code), workspace, now()) as Row | undefined)?.human;
  }
  /** Inside `recorded`, which undoes all of it when one step is refused. */
  enrol(workspace: string, code: string, key: PublicKey & { credentialId: string; synced: boolean; signCount: number }, label: string | undefined): Row {
    if (label !== undefined) text(label, 'label', 100);
    const human = this.invited(workspace, code);
    check(human, 'This link was used or has expired; ask for a new one', 3);
    this.db.prepare('UPDATE invites SET used_at=? WHERE hash=?').run(now(), digest(code));
    check(!this.db.prepare('SELECT 1 FROM passkeys WHERE credential_id=?').get(key.credentialId), 'This passkey is already registered', 4);
    const n = this.db.prepare('INSERT INTO passkeys(credential_id,workspace,human,spki,algorithm,synced,sign_count,label,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(key.credentialId, workspace, human, key.spki, key.algorithm, Number(key.synced), key.signCount, label ?? null, now()).lastInsertRowid;
    return { id: `P${n}`, human, synced: key.synced };
  }
  passkeys(workspace: string, human?: string): Row[] {
    return (this.db.prepare('SELECT id,human,label,synced,created_at,last_used_at,revoked_at FROM passkeys WHERE workspace=? AND (? IS NULL OR human=?) ORDER BY id').all(workspace, human ?? null, human ?? null) as Row[])
      .map((row) => ({ ...row, id: `P${row.id}`, synced: !!row.synced }));
  }
  credentials(workspace: string, human: string): string[] {
    return (this.db.prepare('SELECT credential_id FROM passkeys WHERE workspace=? AND human=? AND revoked_at IS NULL').all(workspace, human) as Row[]).map((row) => row.credential_id);
  }
  passkey(workspace: string, credentialId: unknown): Passkey | undefined {
    if (typeof credentialId !== 'string') return undefined;
    const row = this.db.prepare('SELECT * FROM passkeys WHERE workspace=? AND credential_id=? AND revoked_at IS NULL').get(workspace, credentialId) as Row | undefined;
    return row && { id: `P${row.id}`, workspace, human: row.human, credentialId: row.credential_id, spki: row.spki, algorithm: row.algorithm, synced: !!row.synced, signCount: row.sign_count };
  }
  passkeyActive(passkey: string): boolean { return !!this.db.prepare('SELECT 1 FROM passkeys WHERE id=? AND revoked_at IS NULL').get(id(passkey, 'P')); }
  /** A counter that does not move forward means a copied key; synced passkeys always report 0. */
  usedPasskey(passkey: string, signCount: number): void {
    const done = this.db.prepare('UPDATE passkeys SET sign_count=?,last_used_at=? WHERE id=? AND revoked_at IS NULL AND ((sign_count=0 AND ?=0) OR ?>sign_count)').run(signCount, now(), id(passkey, 'P'), signCount, signCount);
    check(done.changes, 'This passkey was revoked, or its counter went backwards (a copy may exist)', 3);
  }
  revokePasskey(workspace: string, passkey: string): string {
    const row = this.db.prepare('SELECT human FROM passkeys WHERE workspace=? AND id=? AND revoked_at IS NULL').get(workspace, id(passkey, 'P')) as Row | undefined;
    check(row, `No active passkey ${passkey}`, 3);
    this.db.prepare('UPDATE passkeys SET revoked_at=? WHERE id=?').run(now(), id(passkey, 'P'));
    return row.human;
  }
}
