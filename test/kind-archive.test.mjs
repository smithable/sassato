import { fixtureConfig, stripKindArchiveSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace, backupDatabase, restoreDatabase, showRecord } from '../dist/admin.js';
import { setRole, send, acknowledgeMany } from '../dist/coordination.js';
import { claimKindMail, handBack, unclaimedKindMail } from '../dist/kind-mail.js';
import { dryRunArchive, runArchive, checkArchive } from '../dist/archive.js';

// T4251: finished mail to a kind moves to the archive with its claim history; the rest stays live. Each test builds
// the records it reads in its own database.
const MODELS = { 'opus-1': 'claude-opus-5-5', 'opus-2': 'claude-opus-5-5', 'opus-3': 'claude-opus-5-5', 'astra-1': 'gpt-6.3-astra' };
const OLD = new Date(Date.now() - 60 * 86_400_000).toISOString();
const iso = ms => new Date(ms).toISOString();
const as = (s, role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
const num = m => Number(m.slice(1));
function workspace(s, name) {
  initWorkspace(s, name, fixtureConfig); s.use(name);
  for (const [role, model] of Object.entries(MODELS)) setRole(s, role, { provider: /^claude/.test(model) ? 'claude' : 'codex', model });
  for (const role of ['opus-2', 'opus-3']) s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)', s.ws, role, 'claude', iso(Date.now() - 60_000), iso(Date.now()));
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-kind-archive-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); workspace(s, 'team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, dir, path };
}
const claim = (s, role, m) => as(s, role, () => s.tx(() => claimKindMail(s, role, { only: [num(m)] })));
const ack = (s, role, m) => as(s, role, () => acknowledgeMany(s, [m]));
/** Everything finished so far in this workspace is made old: receipts, claims and messages. */
function age(s) {
  s.run('UPDATE receipts SET done_at=? WHERE workspace_id=? AND done_at IS NOT NULL', OLD, s.ws);
  s.run('UPDATE kind_claims SET done_at=? WHERE workspace_id=? AND done_at IS NOT NULL', OLD, s.ws);
  s.run('UPDATE messages SET created_at=? WHERE workspace_id=?', OLD, s.ws);
}
/** One message of each state. Moving: a kind message claimed, handed back, claimed again and done; a mixed one with its
 * named part and its kind claim done. Staying: a mixed one with its kind unclaimed, one released only, one active,
 * one done lately. */
function mailOfEveryState(s) {
  const m = {};
  m.kindOnly = as(s, 'opus-1', () => send(s, ['opus-*'], 'kind only, done after a hand-back')).id;
  claim(s, 'opus-2', m.kindOnly); as(s, 'opus-2', () => handBack(s, m.kindOnly, 'not mine'));
  claim(s, 'opus-3', m.kindOnly); ack(s, 'opus-3', m.kindOnly);
  m.mixed = as(s, 'opus-1', () => send(s, ['astra-1', 'opus-*'], 'mixed, both parts done')).id;
  ack(s, 'astra-1', m.mixed); claim(s, 'opus-2', m.mixed); ack(s, 'opus-2', m.mixed);
  m.mixedUnclaimed = as(s, 'opus-1', () => send(s, ['astra-1', 'opus-*'], 'mixed, kind unclaimed')).id;
  ack(s, 'astra-1', m.mixedUnclaimed);
  m.released = as(s, 'opus-1', () => send(s, ['opus-*'], 'released only')).id;
  claim(s, 'opus-2', m.released); as(s, 'opus-2', () => handBack(s, m.released, 'later'));
  m.active = as(s, 'opus-1', () => send(s, ['opus-*'], 'claimed, not done')).id;
  claim(s, 'opus-3', m.active);
  age(s);
  m.recent = as(s, 'opus-1', () => send(s, ['opus-*'], 'done lately')).id;
  claim(s, 'opus-2', m.recent); ack(s, 'opus-2', m.recent);
  s.run('UPDATE messages SET created_at=? WHERE id=?', OLD, num(m.recent));
  return m;
}
async function backup(s, dir, name = 'before.db') { const file = join(dir, name); const made = as(s, 'human', () => backupDatabase(s, file)); await made; return file; }
const rows = (s, table, m) => s.all(`SELECT * FROM ${table} WHERE workspace_id=? AND message_id=? ORDER BY 1,2,3`, s.ws, num(m));
const liveIds = (s, table) => s.all(`SELECT DISTINCT message_id AS id FROM ${table} WHERE workspace_id=? ORDER BY 1`, s.ws).map(r => `M${r.id}`);

test('the dry run moves done kind mail before the cutoff with its claims; unclaimed, released-only, active and recent stay', t => {
  const { s } = fixture(t);
  const m = mailOfEveryState(s);
  const plan = dryRunArchive(s);
  const moving = s.all('SELECT id FROM temp.cand_messages ORDER BY id').map(r => `M${r.id}`);
  assert.deepEqual(moving, [m.kindOnly, m.mixed]);
  assert.deepEqual([plan.counts.kind_mail, plan.counts.kind_claims], [2, 3], 'the released claim moves with its message');
  assert.equal(plan.counts.receipts, 3, 'the done claimers and the named recipient; the released claim left no receipt');
  assert.deepEqual(plan.kind_mail_kept, { unclaimed: 2, active: 1, done: 1 }, 'released-only counts as unclaimed; the recent done claim is kept');
  assert.equal(liveIds(s, 'kind_mail').length, 6, 'a dry run moves nothing');
});

test('a run moves kind-only and mixed mail with every claim, the check proves it, and show reads it from the archive', async t => {
  const { s, dir } = fixture(t);
  const m = mailOfEveryState(s);
  const before = { claims: rows(s, 'kind_claims', m.kindOnly), mixed: rows(s, 'kind_claims', m.mixed), kind: rows(s, 'kind_mail', m.kindOnly), receipts: rows(s, 'receipts', m.mixed) };
  const file = await backup(s, dir);
  const run = as(s, 'human', () => runArchive(s, { backup: file }));
  assert.deepEqual([run.counts.messages, run.counts.kind_mail, run.counts.kind_claims], [2, 2, 3]);
  assert.deepEqual(rows(s, 'archive_kind_claims', m.kindOnly), before.claims, 'the archive copy is exact, the released claim included');
  assert.deepEqual(rows(s, 'archive_kind_claims', m.mixed), before.mixed);
  assert.deepEqual(rows(s, 'archive_kind_mail', m.kindOnly), before.kind);
  assert.deepEqual(rows(s, 'archive_receipts', m.mixed), before.receipts);
  assert.deepEqual(liveIds(s, 'kind_mail'), [m.mixedUnclaimed, m.released, m.active, m.recent]);
  assert.equal(rows(s, 'receipts', m.mixedUnclaimed).length, 1, 'the named part of kept mixed mail stays with it');
  const members = s.all('SELECT kind,count(*) n FROM archive_members WHERE run_id=? GROUP BY kind ORDER BY kind', run.run).map(r => `${r.kind}:${r.n}`);
  assert.deepEqual(members, ['kind_claim:3', 'kind_mail:2', 'message:2', 'receipt:3']);
  const checked = checkArchive(s, run.run);
  assert.equal(checked.ok, true); assert.deepEqual(checked.planned, { events: run.counts.events, messages: 2, receipts: 3, kind_mail: 2, kind_claims: 3 });
  // The sent, claimed and unclaimed events stay in history, below every cursor; the record still answers.
  assert.ok(s.get("SELECT 1 x FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'", s.ws, m.kindOnly));
  const shown = showRecord(s, m.kindOnly);
  assert.equal(shown.archived, true); assert.equal(shown.kind, 'opus-*');
  assert.deepEqual(shown.claims.map(c => [c.role, c.release_reason]), [['opus-2', 'handed back'], ['opus-3', null]]);
  // The live rows are deleted only with their exact copy, and the archive is append-only.
  assert.throws(() => s.run('DELETE FROM kind_claims WHERE message_id=?', num(m.active)), /moved only by archive/);
  assert.throws(() => s.run('DELETE FROM kind_mail WHERE message_id=?', num(m.released)), /moved only by archive/);
  assert.throws(() => s.run('DELETE FROM archive_kind_claims'), /append-only/);
  assert.throws(() => s.run('UPDATE archive_kind_mail SET kind=kind'), /append-only/);
  // No replay: nothing archived is claimable or reported unclaimed again.
  for (const role of ['opus-2', 'opus-3']) assert.deepEqual(as(s, role, () => s.tx(() => claimKindMail(s, role))).map(c => c.message).filter(x => [m.kindOnly, m.mixed].includes(x)), []);
  assert.ok(!unclaimedKindMail(s).some(r => [m.kindOnly, m.mixed].includes(r.id)));
});

test('a copy that fails moves nothing, and a claim is not deleted alone', async t => {
  const { s, dir } = fixture(t);
  const m = mailOfEveryState(s);
  const file = await backup(s, dir);
  s.db.exec(`CREATE TEMP TRIGGER skew AFTER INSERT ON archive_kind_claims BEGIN SELECT RAISE(ABORT,'skewed copy'); END`);
  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: file })), /skewed copy/);
  s.db.exec('DROP TRIGGER temp.skew');
  assert.equal(liveIds(s, 'kind_mail').length, 6); assert.equal(s.get('SELECT count(*) n FROM archive_kind_claims').n, 0);
  assert.equal(s.get('SELECT count(*) n FROM archive_runs').n, 0);
  assert.throws(() => s.run('DELETE FROM kind_claims WHERE message_id=?', num(m.kindOnly)), /moved only by archive/);
});

test('the backup must hold the kind mail row even when its message and claims are present', async t => {
  const { s, dir } = fixture(t);
  const m = mailOfEveryState(s);
  const unrelated = as(s, 'opus-1', () => send(s, ['astra-1'], 'named mail')).id;
  const file = await backup(s, dir);
  // Model an incomplete copy that kept the message and claim IDs but lacks the kind routing row.
  const copy = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  try {
    copy.prepare('UPDATE kind_mail SET message_id=? WHERE workspace_id=? AND message_id=?')
      .run(num(unrelated), s.ws, num(m.kindOnly));
  } finally { copy.close(); }

  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: file })), /backup does not hold every kind_mail row/);
  assert.ok(liveIds(s, 'kind_mail').includes(m.kindOnly));
  assert.equal(s.get('SELECT count(*) n FROM archive_runs').n, 0);
});

test('restore from the backup brings the kind mail and its claims back exactly, and done mail is not offered again', async t => {
  const { s, dir } = fixture(t);
  const m = mailOfEveryState(s);
  const snapshot = table => s.all(`SELECT * FROM ${table} ORDER BY 1,2,3`);
  const before = { kind: snapshot('kind_mail'), claims: snapshot('kind_claims'), receipts: snapshot('receipts') };
  const file = await backup(s, dir);
  as(s, 'human', () => runArchive(s, { backup: file }));
  const target = join(dir, 'restored.db');
  await restoreDatabase(file, target);
  const back = new Store(target, 'human'); back.use('team'); t.after(() => back.close());
  for (const [table, rowsBefore] of Object.entries({ kind_mail: before.kind, kind_claims: before.claims, receipts: before.receipts }))
    assert.deepEqual(back.all(`SELECT * FROM ${table} ORDER BY 1,2,3`), rowsBefore, `${table} comes back`);
  assert.equal(showRecord(back, m.kindOnly).archived, undefined);
  for (const role of ['opus-2', 'opus-3']) {
    const got = as(back, role, () => back.tx(() => claimKindMail(back, role))).map(c => c.message);
    assert.ok(!got.includes(m.kindOnly) && !got.includes(m.mixed), 'a done claim keeps holding its message');
  }
  assert.ok(!unclaimedKindMail(back).some(r => [m.kindOnly, m.mixed].includes(r.id)));
});

test('an archive run touches one workspace only', async t => {
  const { s, dir } = fixture(t);
  const team = mailOfEveryState(s);
  workspace(s, 'other');
  const other = mailOfEveryState(s);
  const otherBefore = { kind: s.all('SELECT * FROM kind_mail WHERE workspace_id=? ORDER BY 2', s.ws), claims: s.all('SELECT * FROM kind_claims WHERE workspace_id=? ORDER BY 1', s.ws) };
  s.use('team');
  const file = await backup(s, dir);
  const run = as(s, 'human', () => runArchive(s, { backup: file }));
  assert.deepEqual([run.counts.kind_mail, run.counts.kind_claims], [2, 3]);
  assert.ok(!liveIds(s, 'kind_mail').includes(team.kindOnly));
  s.use('other');
  assert.deepEqual(s.all('SELECT * FROM kind_mail WHERE workspace_id=? ORDER BY 2', s.ws), otherBefore.kind);
  assert.deepEqual(s.all('SELECT * FROM kind_claims WHERE workspace_id=? ORDER BY 1', s.ws), otherBefore.claims);
  assert.equal(s.get('SELECT count(*) n FROM archive_kind_claims WHERE workspace_id=?', s.ws).n, 0);
  assert.ok(other.kindOnly);
});

test('migration 49: an archive made before keeps its members and passes its check; the new kinds are accepted after', async t => {
  const { s, dir, path } = fixture(t);
  const named = as(s, 'opus-1', () => send(s, ['astra-1'], 'named, archived before the upgrade')).id;
  ack(s, 'astra-1', named); age(s);
  const one = await backup(s, dir, 'one.db'), first = as(s, 'human', () => runArchive(s, { backup: one }));
  const members = s.all('SELECT run_id,kind,key FROM archive_members ORDER BY 1,2,3');
  s.close();
  const old = new Store(path, 'human'); old.db.exec(stripKindArchiveSql + 'PRAGMA user_version=48'); old.close();
  const again = new Store(path, 'human'); again.use('team'); t.after(() => again.close());
  assert.equal(Number(again.get('PRAGMA user_version').user_version), SCHEMA_VERSION);
  assert.deepEqual(again.all('SELECT run_id,kind,key FROM archive_members ORDER BY 1,2,3'), members, 'every member of the old run is kept');
  assert.equal(checkArchive(again, first.run).ok, true);
  assert.deepEqual({ ...again.get('SELECT kind_mail,kind_claims FROM archive_runs WHERE id=?', first.run) }, { kind_mail: 0, kind_claims: 0 });
  assert.throws(() => again.run('DELETE FROM archive_members'), /append-only/);
  assert.throws(() => again.run("INSERT INTO archive_members VALUES(?, 'claim', '1')", first.run), /CHECK/);
  assert.equal(again.get("SELECT count(*) n FROM sqlite_master WHERE name IN ('kind_mail_delete_needs_copy','kind_claims_delete_needs_copy')").n, 2);
  assert.deepEqual(again.all('PRAGMA foreign_key_check'), []);
  assert.equal(again.get('PRAGMA integrity_check').integrity_check, 'ok');
  // After the upgrade, kind mail moves in a second run.
  const k = as(again, 'opus-1', () => send(again, ['opus-*'], 'kind, after the upgrade')).id;
  claim(again, 'opus-2', k); ack(again, 'opus-2', k); age(again);
  const two = await backup(again, dir, 'two.db'), second = as(again, 'human', () => runArchive(again, { backup: two }));
  assert.deepEqual([second.counts.kind_mail, second.counts.kind_claims], [1, 1]);
  assert.equal(checkArchive(again, second.run).ok, true);
});
