import { createHash } from 'node:crypto';
import { statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { check, now as clock } from './errors.js';
import { ARCHIVE_TABLES, SCHEMA_VERSION, type Row, type Store } from './storage.js';

/** T2580: moves old history and finished mail into archive_* tables. Nothing is deleted without an exact archive copy (triggers). */
export const ARCHIVE_DAYS = 14;
const KEEP_NEWEST = 20;
const DAY = 86_400_000;
const table = (name: string) => ARCHIVE_TABLES.find(t => t.live === name)!;
const columns = (s: Store, name: string): string => (s.all('SELECT name FROM pragma_table_info(?)', name) as Row[]).map(x => x.name).join(',');

export interface ArchivePlan {
  days: number; cutoff: string; lowest_cursor: number; roles_without_cursor: string[];
  held_pending_wake: string[]; waiters_armed: string[];
  /** T2766: scored_wake_delivery rows that point at an event the run would move. Such a row (a role without a cursor can leave one) stops the run on the foreign key before anything moves; named here so the stop is explained. */
  scored_wake_rows: { count: number; events: string[] };
  /** T4251: mail to a kind the run leaves live, by where its claim stands (done: claimed and acknowledged, not yet old enough). */
  kind_mail_kept: { unclaimed: number; active: number; done: number };
  counts: { events: number; messages: number; receipts: number; kind_mail: number; kind_claims: number };
  rules: Record<string, number>;
  bytes: { events: number; messages: number };
}

/** The workspace's lowest saved notification cursor: no role has read below it, so nothing at or above it is moved. */
function cursors(s: Store): { lowest: number; none: string[] } {
  const none: string[] = []; let lowest = Infinity;
  for (const role of s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' ORDER BY name", s.ws) as Row[]) {
    const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' AND entity_id=? AND action='saved' ORDER BY id DESC LIMIT 1", s.ws, role.name);
    const cursor = row ? Number(JSON.parse(row.detail).cursor) : NaN;
    if (Number.isSafeInteger(cursor) && cursor >= 0) lowest = Math.min(lowest, cursor); else none.push(role.name);
  }
  if (lowest === Infinity) lowest = Number(s.get('SELECT coalesce(max(id),0)+1 AS n FROM events WHERE workspace_id=?', s.ws)!.n);
  return { lowest, none };
}
function armed(s: Store, everyWorkspace = false): string[] {
  const scope = everyWorkspace ? '' : 'workspace_id=? AND ';
  return (s.all(`SELECT entity_id,action FROM events WHERE id IN (SELECT max(id) FROM events WHERE ${scope}entity='waiter' AND action IN ('armed','ended') GROUP BY workspace_id,entity_id)`, ...(everyWorkspace ? [] : [s.ws])) as Row[])
    .filter(x => x.action === 'armed').map(x => x.entity_id).sort();
}
/** Mail a role's latest wake still points at: the pending wake reloads its text from messages. */
function pendingMail(s: Store): string[] {
  const held = new Set<string>();
  for (const row of s.all("SELECT detail FROM events WHERE id IN (SELECT max(id) FROM events WHERE workspace_id=? AND entity='wake-delivery' GROUP BY entity_id) AND action='pending'", s.ws) as Row[])
    for (const m of String(row.detail).match(/M\d+/g) ?? []) held.add(m.slice(1));
  return [...held];
}

const TEMP = ['cand_events', 'cand_messages', 'cand_receipts', 'cand_kind_mail', 'cand_kind_claims', 'held_mail', 'kept_wip'];
const dropTemp = (s: Store) => s.db.exec(TEMP.map(t => `DROP TABLE IF EXISTS temp.${t};`).join(' '));
/** Builds the temp candidate tables inside the open transaction and counts them. */
function plan(s: Store, days: number, nowMs: number): ArchivePlan {
  check(Number.isInteger(days) && days >= 1 && days <= 3650, '--older-than takes whole days, 1 to 3650', 2);
  const cutoff = new Date(nowMs - days * DAY).toISOString(), { lowest, none } = cursors(s), held = pendingMail(s);
  const db = s.db, w = s.ws;
  dropTemp(s);
  db.exec('CREATE TEMP TABLE cand_events(id INTEGER PRIMARY KEY, rule TEXT NOT NULL); CREATE TEMP TABLE cand_messages(id INTEGER PRIMARY KEY); CREATE TEMP TABLE cand_receipts(message_id INTEGER, recipient TEXT, PRIMARY KEY(message_id,recipient)); CREATE TEMP TABLE cand_kind_mail(message_id INTEGER PRIMARY KEY); CREATE TEMP TABLE cand_kind_claims(id INTEGER PRIMARY KEY); CREATE TEMP TABLE held_mail(id INTEGER PRIMARY KEY); CREATE TEMP TABLE kept_wip(id INTEGER PRIMARY KEY)');
  for (const id of held) db.prepare('INSERT OR IGNORE INTO temp.held_mail VALUES(?)').run(Number(id));
  // 1. Events of a task done or dropped more than DAYS ago, with no event of that task after the cutoff.
  db.prepare(`INSERT INTO temp.cand_events SELECT e.id,'task' FROM events e JOIN tasks t ON t.workspace_id=e.workspace_id AND e.entity_id='T'||t.id
    WHERE e.workspace_id=? AND e.entity='task' AND t.status IN ('done','dropped') AND t.closing_since IS NULL AND coalesce(t.completed_at,t.updated_at)<? AND e.id<?
    AND NOT EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=e.workspace_id AND x.entity='task' AND x.entity_id=e.entity_id AND x.created_at>=?)`).run(w, cutoff, lowest, cutoff);
  // 2. Checkpoints older than DAYS, but each role's newest 20 and its latest saved one stay.
  db.prepare(`INSERT INTO temp.cand_events SELECT e.id,'checkpoint' FROM events e WHERE e.workspace_id=? AND e.entity='checkpoint' AND e.created_at<? AND e.id<?
    AND (SELECT count(*) FROM events n WHERE n.workspace_id=e.workspace_id AND n.entity='checkpoint' AND n.entity_id=e.entity_id AND n.id>e.id)>=?
    AND NOT (e.action='saved' AND e.id=(SELECT max(n.id) FROM events n WHERE n.workspace_id=e.workspace_id AND n.entity='checkpoint' AND n.entity_id=e.entity_id AND n.action='saved'))`).run(w, cutoff, lowest, KEEP_NEWEST);
  // A wip event a kept checkpoint refers to (T2718) stays: the checkpoint's text is read through it.
  db.prepare(`INSERT OR IGNORE INTO temp.kept_wip SELECT CASE WHEN json_valid(detail) THEN json_extract(detail,'$.wip.event') END FROM events
    WHERE workspace_id=? AND entity='checkpoint' AND id NOT IN (SELECT id FROM temp.cand_events) AND json_valid(detail) AND json_extract(detail,'$.wip.event') IS NOT NULL`).run(w);
  db.prepare(`INSERT INTO temp.cand_events SELECT e.id,'wip' FROM events e WHERE e.workspace_id=? AND e.entity='wip' AND e.created_at<? AND e.id<?
    AND (SELECT count(*) FROM events n WHERE n.workspace_id=e.workspace_id AND n.entity='wip' AND n.entity_id=e.entity_id AND n.id>e.id)>=?
    AND e.id NOT IN (SELECT id FROM temp.kept_wip)`).run(w, cutoff, lowest, KEEP_NEWEST);
  // 3. Mail: every receipt done before the cutoff, not on an open task, no message event at or above the lowest cursor,
  //    not named by a pending wake and not delivered in a scored wake. Mail to a kind (T4251) also needs a claim done
  //    before the cutoff and no active claim: unclaimed, released-only and active kind mail stays, its named part too.
  db.prepare(`INSERT INTO temp.cand_messages SELECT m.id FROM messages m WHERE m.workspace_id=?
    AND EXISTS (SELECT 1 FROM receipts r WHERE r.workspace_id=m.workspace_id AND r.message_id=m.id)
    AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.workspace_id=m.workspace_id AND r.message_id=m.id AND (r.state!='done' OR r.done_at IS NULL OR r.done_at>=?))
    AND (m.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.workspace_id=m.workspace_id AND t.id=m.task_id AND t.status IN ('done','dropped')))
    AND m.id NOT IN (SELECT id FROM temp.held_mail)
    AND (NOT EXISTS (SELECT 1 FROM kind_mail k WHERE k.workspace_id=m.workspace_id AND k.message_id=m.id) OR (
      EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=m.workspace_id AND c.message_id=m.id AND c.done_at IS NOT NULL AND c.done_at<?)
      AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=m.workspace_id AND c.message_id=m.id AND c.released_at IS NULL AND c.done_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=m.workspace_id AND x.entity='message' AND x.entity_id='M'||m.id AND x.id>=?)
    AND NOT EXISTS (SELECT 1 FROM scored_wake_delivery d JOIN events x ON x.id=d.event_id WHERE x.workspace_id=m.workspace_id AND x.entity='message' AND x.entity_id='M'||m.id)`).run(w, cutoff, cutoff, lowest);
  db.prepare('INSERT INTO temp.cand_receipts SELECT message_id,recipient FROM receipts WHERE workspace_id=? AND message_id IN (SELECT id FROM temp.cand_messages)').run(w);
  db.prepare('INSERT INTO temp.cand_kind_mail SELECT message_id FROM kind_mail WHERE workspace_id=? AND message_id IN (SELECT id FROM temp.cand_messages)').run(w);
  db.prepare('INSERT INTO temp.cand_kind_claims SELECT id FROM kind_claims WHERE workspace_id=? AND message_id IN (SELECT message_id FROM temp.cand_kind_mail)').run(w);
  const n = (sql: string) => Number(db.prepare(sql).get()!.n);
  const rules: Record<string, number> = {};
  for (const r of db.prepare('SELECT rule,count(*) n FROM temp.cand_events GROUP BY rule').all() as Row[]) rules[r.rule] = Number(r.n);
  rules.mail = n('SELECT count(*) n FROM temp.cand_messages');
  return {
    days, cutoff, lowest_cursor: lowest, roles_without_cursor: none, held_pending_wake: held.map(x => `M${x}`).sort(), waiters_armed: armed(s),
    scored_wake_rows: scoredWakeRows(s), kind_mail_kept: kindMailKept(s),
    counts: { events: n('SELECT count(*) n FROM temp.cand_events'), messages: rules.mail, receipts: n('SELECT count(*) n FROM temp.cand_receipts'),
      kind_mail: n('SELECT count(*) n FROM temp.cand_kind_mail'), kind_claims: n('SELECT count(*) n FROM temp.cand_kind_claims') },
    rules, bytes: { events: n('SELECT coalesce(sum(length(detail)),0) n FROM events WHERE id IN (SELECT id FROM temp.cand_events)'), messages: n('SELECT coalesce(sum(length(body)),0) n FROM messages WHERE id IN (SELECT id FROM temp.cand_messages)') },
  };
}

function kindMailKept(s: Store): { unclaimed: number; active: number; done: number } {
  const n = (state: string) => Number(s.get(`SELECT count(*) AS n FROM kind_mail k WHERE k.workspace_id=? AND k.message_id NOT IN (SELECT message_id FROM temp.cand_kind_mail) AND ${state}`, s.ws)!.n);
  const open = 'EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=k.workspace_id AND c.message_id=k.message_id AND c.released_at IS NULL';
  return { unclaimed: n(`NOT ${open})`), active: n(`${open} AND c.done_at IS NULL)`), done: n(`${open} AND c.done_at IS NOT NULL)`) };
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/** One line per candidate row: kind, key and a digest of its whole content; read by the code, never printed. */
function members(s: Store, source: 'live' | 'archive'): { kind: string; key: string; digest: string }[] {
  const out: { kind: string; key: string; digest: string }[] = [];
  const from = (name: string) => source === 'live' ? name : name.startsWith('kind_') ? `archive_${name}` : table(name).archive;
  const row = (kind: string, key: string, r: Row) => out.push({ kind, key, digest: sha(JSON.stringify(Object.values(r))) });
  for (const r of s.db.prepare(`SELECT * FROM ${from('events')} WHERE id IN (SELECT id FROM temp.cand_events) ORDER BY id`).all() as Row[]) row('event', String(r.id), r);
  for (const r of s.db.prepare(`SELECT * FROM ${from('messages')} WHERE id IN (SELECT id FROM temp.cand_messages) ORDER BY id`).all() as Row[]) row('message', String(r.id), r);
  for (const r of s.db.prepare(`SELECT r.* FROM ${from('receipts')} r JOIN temp.cand_receipts c ON c.message_id=r.message_id AND c.recipient=r.recipient WHERE r.workspace_id=? ORDER BY r.message_id,r.recipient`).all(s.ws) as Row[]) row('receipt', `${r.message_id}:${r.recipient}`, r);
  for (const r of s.db.prepare(`SELECT * FROM ${from('kind_mail')} WHERE workspace_id=? AND message_id IN (SELECT message_id FROM temp.cand_kind_mail) ORDER BY message_id`).all(s.ws) as Row[]) row('kind_mail', String(r.message_id), r);
  for (const r of s.db.prepare(`SELECT * FROM ${from('kind_claims')} WHERE workspace_id=? AND id IN (SELECT id FROM temp.cand_kind_claims) ORDER BY id`).all(s.ws) as Row[]) row('kind_claim', String(r.id), r);
  return out;
}
const digestOf = (list: { kind: string; key: string; digest: string }[]) => sha(list.map(x => `${x.kind}:${x.key}:${x.digest}`).join('\n'));

function scoredWakeRows(s: Store): { count: number; events: string[] } {
  const ids = s.all('SELECT DISTINCT d.event_id AS id FROM scored_wake_delivery d WHERE d.workspace_id=? AND d.event_id IN (SELECT id FROM temp.cand_events) ORDER BY d.event_id LIMIT 20', s.ws);
  const count = Number(s.get('SELECT count(*) AS n FROM scored_wake_delivery d WHERE d.workspace_id=? AND d.event_id IN (SELECT id FROM temp.cand_events)', s.ws)!.n);
  return { count, events: ids.map(r => `E${r.id}`) };
}

export function dryRunArchive(s: Store, days = ARCHIVE_DAYS): ArchivePlan {
  return s.snapshot(() => plan(s, days, Date.now()));
}

/** A backup file made just before: readable, intact, this schema, and as new as the live history (within an hour). */
function checkBackup(s: Store, file: string): void {
  check(existsSync(file), `The backup ${file} does not exist; run sassato backup FILE first`, 2);
  const same = (a: string, b: string) => { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; };
  check(realpathSync(file) !== realpathSync(s.path) && !same(file, s.path), 'The backup must be another file than the database', 2);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    check((copy.prepare('PRAGMA integrity_check').get() as Row)?.integrity_check === 'ok', 'The backup fails its integrity check', 2);
    check(Number((copy.prepare('PRAGMA user_version').get() as Row).user_version) === SCHEMA_VERSION, 'The backup has another schema version; make a new one', 2);
    const live = String(s.get('SELECT max(created_at) AS at FROM events')?.at ?? ''), kept = String((copy.prepare('SELECT max(created_at) AS at FROM events').get() as Row).at ?? '');
    check(!live || Date.parse(kept) >= Date.parse(live) - 3_600_000, 'The backup is more than an hour older than the history; make a new one', 2);
  } finally { copy.close(); }
}

/** The backup holds every row about to move (by id, in chunks): a look-alike or older file does not pass. */
function backupHasRows(s: Store, file: string): void {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    for (const [name, sql, ids] of [
      ['events', 'SELECT count(*) AS n FROM events WHERE id IN', s.all('SELECT id FROM temp.cand_events') as Row[]],
      ['messages', 'SELECT count(*) AS n FROM messages WHERE id IN', s.all('SELECT id FROM temp.cand_messages') as Row[]],
      ['kind_mail', `SELECT count(*) AS n FROM kind_mail WHERE workspace_id=${Number(s.ws)} AND message_id IN`, s.all('SELECT message_id AS id FROM temp.cand_kind_mail') as Row[]],
      ['kind_claims', 'SELECT count(*) AS n FROM kind_claims WHERE id IN', s.all('SELECT id FROM temp.cand_kind_claims') as Row[]],
    ] as const)
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500).map(r => Number(r.id));
        check(Number((copy.prepare(`${sql} (${part.map(() => '?').join(',')})`).get(...part) as Row).n) === part.length, `The backup does not hold every ${name} row to move; make a new one`, 2);
      }
  } finally { copy.close(); }
}

export interface ArchiveRun { run: number; counts: ArchivePlan['counts']; digest: string; manifest?: string; before: Row; after: Row; plan: ArchivePlan }
export function sizes(s: Store): Row {
  const page = Number(s.get('PRAGMA page_size')!.page_size), size = (f: string) => existsSync(f) ? statSync(f).size : 0;
  return { file_bytes: size(s.path), wal_bytes: size(`${s.path}-wal`), free_bytes: Number(s.get('PRAGMA freelist_count')!.freelist_count) * page,
    events_bytes: Number(s.get('SELECT coalesce(sum(length(detail)+length(entity)+length(entity_id)+length(action)+length(actor)+length(created_at)),0) AS n FROM events')!.n) };
}

export function runArchive(s: Store, options: { days?: number; backup?: string; whileRunning?: boolean; manifest?: string; now?: number }): ArchiveRun {
  const actor = s.requireHuman(), days = options.days ?? ARCHIVE_DAYS;
  check(options.backup, 'archive needs --backup FILE: run sassato backup FILE first', 2);
  checkBackup(s, options.backup);
  check(!options.manifest || !existsSync(options.manifest), `${options.manifest} exists; the manifest is written once`, 2);
  const before = sizes(s);
  const result = s.tx(() => {
    // Everything below is read again inside the write lock: eligibility, armed waiters and cursors.
    const p = plan(s, days, options.now ?? Date.now());
    check(options.whileRunning || !p.waiters_armed.length, `A waiter is armed for ${p.waiters_armed.join(', ')}; stop it or add --while-running`, 4);
    backupHasRows(s, options.backup!);
    const live = members(s, 'live'), digest = digestOf(live);
    const count = (kind: string) => live.filter(x => x.kind === kind).length;
    check(count('event') === p.counts.events && count('message') === p.counts.messages && count('receipt') === p.counts.receipts
      && count('kind_mail') === p.counts.kind_mail && count('kind_claim') === p.counts.kind_claims, 'The rows read differ from the rows planned; nothing moved', 1);
    const copied = (sql: string) => Number(s.db.prepare(sql).run().changes);
    const ev = columns(s, 'events'), mg = columns(s, 'messages'), rc = columns(s, 'receipts'), km = columns(s, 'kind_mail'), kc = columns(s, 'kind_claims');
    const copy = [
      copied(`INSERT INTO archive_events(${ev}) SELECT ${ev} FROM events WHERE id IN (SELECT id FROM temp.cand_events)`),
      copied(`INSERT INTO archive_messages(${mg}) SELECT ${mg} FROM messages WHERE id IN (SELECT id FROM temp.cand_messages)`),
      copied(`INSERT INTO archive_receipts(${rc}) SELECT ${rc} FROM receipts r WHERE EXISTS (SELECT 1 FROM temp.cand_receipts c WHERE c.message_id=r.message_id AND c.recipient=r.recipient)`),
      copied(`INSERT INTO archive_kind_mail(${km}) SELECT ${km} FROM kind_mail WHERE workspace_id=${Number(s.ws)} AND message_id IN (SELECT message_id FROM temp.cand_kind_mail)`),
      copied(`INSERT INTO archive_kind_claims(${kc}) SELECT ${kc} FROM kind_claims WHERE id IN (SELECT id FROM temp.cand_kind_claims)`),
    ];
    check(copy[0] === p.counts.events && copy[1] === p.counts.messages && copy[2] === p.counts.receipts && copy[3] === p.counts.kind_mail && copy[4] === p.counts.kind_claims, 'Copied rows differ from planned; nothing moved', 1);
    const archived = members(s, 'archive');
    check(digestOf(archived) === digest, 'The archive copy differs from the rows read; nothing moved', 1);
    // Claims before their kind row, kind rows and receipts before messages (the foreign keys), then events; the
    // triggers refuse a row without its exact copy.
    const kindGone = [
      copied('DELETE FROM kind_claims WHERE id IN (SELECT id FROM temp.cand_kind_claims)'),
      copied(`DELETE FROM kind_mail WHERE workspace_id=${Number(s.ws)} AND message_id IN (SELECT message_id FROM temp.cand_kind_mail)`),
    ];
    check(kindGone[0] === copy[4] && kindGone[1] === copy[3], 'Deleted kind rows differ from copied; nothing moved', 1);
    const gone = [
      copied('DELETE FROM receipts WHERE EXISTS (SELECT 1 FROM temp.cand_receipts c WHERE c.message_id=receipts.message_id AND c.recipient=receipts.recipient)'),
      copied('DELETE FROM messages WHERE id IN (SELECT id FROM temp.cand_messages)'),
      copied('DELETE FROM events WHERE id IN (SELECT id FROM temp.cand_events)'),
    ];
    check(gone[0] === copy[2] && gone[1] === copy[1] && gone[2] === copy[0], 'Deleted rows differ from copied; nothing moved', 1);
    s.db.prepare("DELETE FROM documents WHERE workspace_id=? AND ((type='event' AND entity_id IN (SELECT 'E'||id FROM temp.cand_events)) OR (type='message' AND entity_id IN (SELECT 'M'||id FROM temp.cand_messages)))").run(s.ws);
    const run = Number(s.db.prepare('INSERT INTO archive_runs(workspace_id,actor,days,events,messages,receipts,kind_mail,kind_claims,digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.ws, actor, days, copy[0], copy[1], copy[2], copy[3], copy[4], digest, clock()).lastInsertRowid);
    const add = s.db.prepare('INSERT INTO archive_members(run_id,kind,key) VALUES(?,?,?)');
    for (const m of live) add.run(run, m.kind, m.key);
    return { run, plan: p, digest, live };
  });
  dropTemp(s);
  let manifest: string | undefined;
  if (options.manifest) {
    check(!existsSync(options.manifest), `${options.manifest} exists; the manifest is written once`, 2);
    writeFileSync(options.manifest, JSON.stringify({ run: result.run, workspace: s.workspace, digest: result.digest, members: result.live }), { mode: 0o600, flag: 'wx' });
    manifest = options.manifest;
  }
  return { run: result.run, counts: result.plan.counts, digest: result.digest, manifest, before, after: sizes(s), plan: result.plan };
}

/** Read-only check of a finished run against the archive tables alone: every member is there, its content matches the digest, and none is still live. */
export function checkArchive(s: Store, run: number): Row {
  return s.snapshot(() => {
    const row = s.get('SELECT * FROM archive_runs WHERE id=? AND workspace_id=?', run, s.ws);
    check(row, `Archive run ${run} not found in this workspace`, 3);
    const out: { kind: string; key: string; digest: string }[] = [];
    const list = (kind: string) => (s.all('SELECT key FROM archive_members WHERE run_id=? AND kind=? ORDER BY key', run, kind) as Row[]).map(x => x.key);
    const digestRow = (r: Row) => sha(JSON.stringify(Object.values(r)));
    const missing = { event: 0, message: 0, receipt: 0, kind_mail: 0, kind_claim: 0 }, live = { event: 0, message: 0, receipt: 0, kind_mail: 0, kind_claim: 0 };
    for (const key of list('event').sort((a, b) => Number(a) - Number(b))) {
      const r = s.get('SELECT * FROM archive_events WHERE id=?', Number(key)); if (!r) missing.event++; else out.push({ kind: 'event', key, digest: digestRow(r) });
      if (s.get('SELECT 1 AS x FROM events WHERE id=?', Number(key))) live.event++;
    }
    for (const key of list('message').sort((a, b) => Number(a) - Number(b))) {
      const r = s.get('SELECT * FROM archive_messages WHERE workspace_id=? AND id=?', s.ws, Number(key)); if (!r) missing.message++; else out.push({ kind: 'message', key, digest: digestRow(r) });
      if (s.get('SELECT 1 AS x FROM messages WHERE workspace_id=? AND id=?', s.ws, Number(key))) live.message++;
    }
    const receipts = list('receipt').map(k => { const [m, ...rest] = k.split(':'); return { key: k, m: Number(m), who: rest.join(':') }; }).sort((a, b) => a.m - b.m || (a.who < b.who ? -1 : 1));
    for (const { key, m, who } of receipts) {
      const r = s.get('SELECT * FROM archive_receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, m, who); if (!r) missing.receipt++; else out.push({ kind: 'receipt', key, digest: digestRow(r) });
      if (s.get('SELECT 1 AS x FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, m, who)) live.receipt++;
    }
    for (const key of list('kind_mail').sort((a, b) => Number(a) - Number(b))) {
      const r = s.get('SELECT * FROM archive_kind_mail WHERE workspace_id=? AND message_id=?', s.ws, Number(key)); if (!r) missing.kind_mail++; else out.push({ kind: 'kind_mail', key, digest: digestRow(r) });
      if (s.get('SELECT 1 AS x FROM kind_mail WHERE workspace_id=? AND message_id=?', s.ws, Number(key))) live.kind_mail++;
    }
    for (const key of list('kind_claim').sort((a, b) => Number(a) - Number(b))) {
      const r = s.get('SELECT * FROM archive_kind_claims WHERE workspace_id=? AND id=?', s.ws, Number(key)); if (!r) missing.kind_claim++; else out.push({ kind: 'kind_claim', key, digest: digestRow(r) });
      if (s.get('SELECT 1 AS x FROM kind_claims WHERE id=?', Number(key))) live.kind_claim++;
    }
    const ok = Object.values(missing).every(n => !n) && Object.values(live).every(n => !n) && digestOf(out) === row.digest;
    return { run, ok, planned: { events: row.events, messages: row.messages, receipts: row.receipts, kind_mail: row.kind_mail, kind_claims: row.kind_claims }, missing_in_archive: missing, still_live: live, digest_matches: digestOf(out) === row.digest };
  });
}

/** VACUUM is its own step: it needs no open transaction and rewrites the whole file. */
export function vacuumArchive(s: Store, options: { whileRunning?: boolean }): Row {
  s.requireHuman();
  const a = armed(s, true);
  check(options.whileRunning || !a.length, `A waiter is armed for ${a.join(', ')}; stop it or add --while-running`, 4);
  const before = sizes(s);
  s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); s.db.exec('VACUUM'); s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return { before, after: sizes(s) };
}

/** `search --archived`: LIKE over the archived text; the first line says so. */
export function searchArchived(s: Store, text: string, options: { type?: string; limit?: number }): Row {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200), like = `%${text.replace(/[\\%_]/g, c => `\\${c}`)}%`, results: Row[] = [];
  if (!options.type || ['event', 'task'].includes(options.type))
    for (const r of s.all("SELECT id,entity,entity_id,action,created_at,substr(detail,1,200) AS text FROM archive_events WHERE workspace_id=? AND detail LIKE ? ESCAPE '\\' AND (?<>'task' OR entity='task') ORDER BY id DESC LIMIT ?", s.ws, like, options.type ?? '', limit) as Row[])
      if (options.type !== 'task' || r.entity === 'task') results.push({ type: 'event', id: `E${r.id}`, about: `${r.entity_id} ${r.action}`, at: r.created_at, text: r.text });
  if (!options.type || options.type === 'message')
    for (const r of s.all("SELECT id,sender,created_at,substr(body,1,200) AS text FROM archive_messages WHERE workspace_id=? AND body LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?", s.ws, like, limit) as Row[])
      results.push({ type: 'message', id: `M${r.id}`, about: r.sender, at: r.created_at, text: r.text });
  return { archived: true, note: 'Archived rows only (sassato archive); the ordinary search does not see them', results: results.slice(0, limit) };
}
