import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace, backupDatabase, showRecord as show } from '../dist/admin.js';
import * as c from '../dist/coordination.js';
import * as t from '../dist/tasks.js';
import * as t_ from '../dist/tasks.js';
import { taskText } from '../dist/pull-requests.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { tookSince } from '../dist/kinds.js';
import { searchLog } from '../dist/log-search.js';
import { dryRunArchive, runArchive, checkArchive, searchArchived, ARCHIVE_DAYS } from '../dist/archive.js';

const OLD = new Date(Date.now() - 60 * 86_400_000).toISOString();
function as(s, actor, fn) { const old = s.actor; s.actor = actor; try { return fn(); } finally { s.actor = old; } }
/** Events are immutable; a test ages them with the trigger lifted for one statement. */
function age(s, sql, ...params) {
  s.db.exec('DROP TRIGGER immutable_events_update');
  try { s.db.prepare(sql).run(...params); }
  finally { s.db.exec("CREATE TRIGGER immutable_events_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END"); }
}
function setup(test) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-archive-')), db = join(dir, 'state.db');
  const s = new Store(db, 'builder', { create: true }); initWorkspace(s, 'demo');
  test.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, dir, db };
}
const num = id => Number(String(id).slice(1));
/** Mail from builder, read and done by each recipient, then aged. */
function mail(s, to, body, task) {
  const sent = as(s, 'builder', () => c.send(s, to, body, task ? { task } : {}));
  const id = num(sent.id ?? sent[0]?.id ?? sent.message_id);
  return id;
}
function finish(s, id, who) { as(s, who, () => c.acknowledge(s, `M${id}`)); }
function saveCursors(s) {
  const top = Number(s.get('SELECT max(id) AS n FROM events').n);
  for (const role of ['builder', 'reviewer']) as(s, role, () => saveNotificationProgress(s, { cursor: top, expected_version: 0 }));
}
function build(test) {
  const { s, dir, db } = setup(test), ids = {};
  as(s, 'builder', () => { for (let i = 0; i < 25; i++) c.setWip(s, { current: `step ${i}`, next: 'n', notes: 'k', expected_version: i }); });
  ids.done = as(s, 'builder', () => { const row = t.addTask(s, { title: 'finished work', forRole: 'builder' }); t.takeTask(s, row.id); t.noteTask(s, row.id, 'a note'); t.doneTask(s, row.id, { ref: 'x#1' }); return row.id; });
  ids.recent = as(s, 'builder', () => { const row = t.addTask(s, { title: 'finished lately', forRole: 'builder' }); t.takeTask(s, row.id); t.doneTask(s, row.id, { ref: 'x#2' }); return row.id; });
  ids.open = as(s, 'builder', () => { const row = t.addTask(s, { title: 'still open', forRole: 'builder' }); t.noteTask(s, row.id, 'open note'); return row.id; });
  ids.reopened = as(s, 'builder', () => { const row = t.addTask(s, { title: 'was done', forRole: 'builder' }); t.takeTask(s, row.id); t.doneTask(s, row.id, { ref: 'x#3' }); t.reopenTask(s, row.id, 'again'); return row.id; });
  ids.plain = mail(s, ['reviewer'], 'plain old mail'); finish(s, ids.plain, 'reviewer');
  ids.mixed = mail(s, ['reviewer', 'human'], 'mixed recipients'); finish(s, ids.mixed, 'reviewer');
  ids.onOpen = mail(s, ['reviewer'], 'mail on an open task', ids.open); finish(s, ids.onOpen, 'reviewer');
  ids.onDone = mail(s, ['reviewer'], 'mail on a finished task', ids.done); finish(s, ids.onDone, 'reviewer');
  ids.pending = mail(s, ['reviewer'], 'named by a pending wake'); finish(s, ids.pending, 'reviewer');
  ids.fresh = mail(s, ['reviewer'], 'just finished'); finish(s, ids.fresh, 'reviewer');
  as(s, 'reviewer', () => s.event('wake-delivery', 'reviewer', 'pending', { epoch: 1, progress: {}, result: { message: { id: `M${ids.pending}` } } }));
  saveCursors(s);
  // Age everything except `recent` and `fresh`.
  age(s, "UPDATE events SET created_at=? WHERE (entity IN ('wip','checkpoint') OR (entity='task' AND entity_id<>?))", OLD, ids.recent);
  s.db.prepare('UPDATE tasks SET completed_at=? WHERE id IN (?,?)').run(OLD, num(ids.done), num(ids.reopened));
  s.db.prepare('UPDATE receipts SET done_at=? WHERE message_id<>?').run(OLD, ids.fresh);
  s.db.prepare('UPDATE messages SET created_at=? WHERE id<>?').run(OLD, ids.fresh);
  return { s, dir, db, ids };
}
async function backup(s, dir) { const file = join(dir, 'before.db'); await as(s, 'human', () => backupDatabase(s, file)); return file; }

test('the dry run counts what would move and holds back what must stay', t => {
  const { s, ids } = build(t);
  const before = Number(s.get('SELECT count(*) AS n FROM events').n);
  const p = dryRunArchive(s);
  assert.equal(p.days, ARCHIVE_DAYS);
  assert.ok(p.counts.events > 0 && p.rules.task > 0 && p.rules.wip > 0);
  assert.deepEqual(p.held_pending_wake, [`M${ids.pending}`]);
  // plain, mixed (the human's receipt is unread: held), onDone: plain and onDone only; open-task mail, the pending wake and fresh mail stay.
  assert.equal(p.counts.messages, 2);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM events').n), before, 'a dry run changes nothing');
  assert.equal(Number(s.get('SELECT count(*) AS n FROM archive_events').n), 0);
});

test('archive moves a copy, keeps the rest, and the check proves it', async t => {
  const { s, dir, ids } = build(t);
  const file = await backup(s, dir);
  const total = Number(s.get('SELECT count(*) AS n FROM events_all').n), mailBefore = Number(s.get('SELECT count(*) AS n FROM messages').n);
  const result = as(s, 'human', () => runArchive(s, { backup: file, manifest: join(dir, 'm.json') }));
  assert.equal(result.counts.messages, 2);
  assert.ok(existsSync(join(dir, 'm.json')));
  assert.equal(Number(s.get('SELECT count(*) AS n FROM events_all').n), total, 'history is the same through the view');
  assert.equal(Number(s.get('SELECT count(*) AS n FROM archive_events').n), result.counts.events);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM messages').n), mailBefore - 2);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM archive_receipts').n), result.counts.receipts);
  // Kept: the open task, the reopened one, the recent finish, each role's newest 20 wip events, pending and open-task mail.
  for (const id of [ids.open, ids.reopened, ids.recent]) assert.ok(Number(s.get("SELECT count(*) AS n FROM events WHERE entity='task' AND entity_id=?", id).n) > 0);
  assert.equal(Number(s.get("SELECT count(*) AS n FROM events WHERE entity='wip'").n), 20);
  for (const id of [ids.pending, ids.onOpen, ids.mixed, ids.fresh]) assert.ok(s.get('SELECT 1 AS x FROM messages WHERE id=?', id));
  assert.equal(s.get('SELECT 1 AS x FROM messages WHERE id=?', ids.plain), undefined);
  // The record still answers: show M, show T history, search --archived.
  assert.equal(show(s, `M${ids.plain}`).body, 'plain old mail');
  assert.equal(show(s, `M${ids.plain}`).receipts.length, 1);
  assert.ok(t_history(s, ids.done) >= 3);
  const found = searchArchived(s, 'plain old', {});
  assert.equal(found.archived, true); assert.equal(found.results[0].id, `M${ids.plain}`);
  assert.equal(Number(s.get("SELECT count(*) AS n FROM documents WHERE type='message' AND entity_id=?", `M${ids.plain}`).n), 0);
  const check = checkArchive(s, result.run);
  assert.equal(check.ok, true); assert.deepEqual(check.still_live, { event: 0, message: 0, receipt: 0, kind_mail: 0, kind_claim: 0 });
  // The archive is append-only, and a live row is not deleted without its copy.
  assert.throws(() => s.db.exec('DELETE FROM archive_messages'), /append-only/);
  assert.throws(() => s.db.exec('UPDATE archive_events SET detail=detail'), /append-only/);
  assert.throws(() => s.db.exec('DELETE FROM messages WHERE id=' + ids.fresh), /moved only by archive/);
  assert.throws(() => s.db.exec('DELETE FROM events WHERE id=1'), /append-only/);
});
function t_history(s, id) { return Number(s.get("SELECT count(*) AS n FROM events_all WHERE entity='task' AND entity_id=?", id).n); }

test('a connection that remembered a search answers after an archive by another as a new one does (T5100)', async t => {
  const { s, dir, db, ids } = build(t), open = () => { const x = new Store(db, 'reviewer'); x.use('demo'); return x; };
  const running = open(), since = new Date(Date.parse(OLD) - 1000).toISOString();
  t.after(() => running.close());
  const both = (say) => { const fresh = open(); try { const answer = tookSince(fresh, 'builder', since); assert.equal(tookSince(running, 'builder', since), answer, say); return answer; } finally { fresh.close(); } };
  assert.equal(both('before'), ids.done);
  const file = await backup(s, dir);
  // An archive that is rolled back: neither its own connection nor the running one keeps what was read meanwhile.
  assert.equal(tookSince(s, 'builder', since), ids.done);
  assert.throws(() => s.tx(() => {
    as(s, 'human', () => runArchive(s, { backup: file, whileRunning: true }));
    assert.notEqual(tookSince(s, 'builder', since), ids.done, 'seen as archived inside the transaction');
    assert.equal(tookSince(running, 'builder', since), ids.done, 'and not outside it');
    throw new Error('rolled back');
  }), /rolled back/);
  assert.equal(tookSince(s, 'builder', since), ids.done);
  assert.equal(both('after an archive that was rolled back'), ids.done);
  as(s, 'human', () => runArchive(s, { backup: file, whileRunning: true }));
  assert.equal(s.get("SELECT 1 x FROM events WHERE entity='task' AND entity_id=? AND action='claimed'", ids.done), undefined, 'the claim was archived');
  assert.notEqual(both('after the archive'), ids.done);
  const last = as(s, 'reviewer', () => { const row = t_.addTask(s, { title: 'later', forRole: 'reviewer' }); t_.takeTask(s, row.id); return row.id; });
  assert.equal(tookSince(running, 'reviewer', since), last, 'and new events are still seen');
});

test('nothing a rolled-back transaction wrote is remembered, however it was written (T5100)', t => {
  const { s } = setup(t), find = () => searchLog(s, 'probe', (after, upto, found) => found ?? s.get("SELECT entity_id FROM events WHERE entity='probe' AND id>? AND id<=?", after, upto))?.entity_id;
  assert.equal(find(), undefined);
  const write = { store: () => s.event('probe', 'undone', 'seen'),
    'the database itself': () => s.db.prepare("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'probe','undone','builder','seen','{}',?)").run(s.ws, OLD) };
  for (const [by, put] of Object.entries(write)) {
    assert.throws(() => s.tx(() => { put(); assert.equal(find(), 'undone', by); throw new Error('undone'); }), /undone/);
    assert.equal(find(), undefined, by);
  }
  s.event('probe', 'kept', 'seen'); // under a number the undone one had
  assert.equal(find(), 'kept');
});

test('archive refuses without a fresh backup, for a non-human, while a waiter is armed, and moves nothing then', async t => {
  const { s, dir } = build(t);
  const count = () => Number(s.get('SELECT count(*) AS n FROM events').n), before = count();
  assert.throws(() => as(s, 'human', () => runArchive(s, {})), /--backup/);
  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: join(dir, 'missing.db') })), /does not exist/);
  const file = await backup(s, dir);
  assert.throws(() => as(s, 'builder', () => runArchive(s, { backup: file })), /human/);
  as(s, 'reviewer', () => s.event('waiter', 'reviewer', 'armed', {}));
  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: file })), /waiter is armed/);
  assert.equal(count(), before + 1);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM archive_events').n), 0);
  assert.ok(as(s, 'human', () => runArchive(s, { backup: file, whileRunning: true })).counts.events > 0);
});

test('the database itself, by a link or by a copy of other rows, is no backup; an existing manifest refuses before anything moves', async t => {
  const { s, dir, db } = build(t);
  const before = Number(s.get('SELECT count(*) AS n FROM events').n);
  symlinkSync(db, join(dir, 'link.db'));
  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: join(dir, 'link.db') })), /another file/);
  const file = await backup(s, dir), manifest = join(dir, 'm.json');
  writeFileSync(manifest, '{}');
  assert.throws(() => as(s, 'human', () => runArchive(s, { backup: file, manifest })), /exists/);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM events').n), before);
  assert.equal(Number(s.get('SELECT count(*) AS n FROM archive_events').n), 0);
});

test('a role without a saved cursor holds nothing back and is named; a low cursor holds mail back', t => {
  const { s, ids } = build(t);
  assert.deepEqual(dryRunArchive(s).roles_without_cursor, []);
  // The reviewer's cursor goes back before the mail: nothing at or above it moves.
  s.db.exec('DROP TRIGGER immutable_events_update');
  s.db.prepare("UPDATE events SET detail=json_set(detail,'$.cursor',?) WHERE entity='notification-progress' AND entity_id='reviewer'").run(1);
  s.db.exec("CREATE TRIGGER immutable_events_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END");
  const p = dryRunArchive(s);
  assert.equal(p.lowest_cursor, 1); assert.equal(p.counts.events, 0); assert.equal(p.counts.messages, 0);
  assert.ok(ids.plain);
});

test('the CLI: archive --dry-run reads only, archive check reads only, search --archived says so', async t => {
  const { s, dir, db } = build(t);
  const run = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'bin/sassato.js'), ...args, '--db', db, '--workspace', 'demo'], { encoding: 'utf8' });
  const dry = run('archive', '--dry-run', '--as', 'human', '--json');
  assert.equal(dry.status, 0, dry.stderr); assert.ok(JSON.parse(dry.stdout).counts.events > 0);
  const file = join(dir, 'cli-backup.db');
  assert.equal(run('backup', file, '--as', 'human').status, 0);
  const moved = run('archive', '--backup', file, '--as', 'human', '--json');
  assert.equal(moved.status, 0, moved.stderr);
  const n = JSON.parse(moved.stdout).run;
  const check = run('archive', 'check', String(n), '--as', 'human', '--json');
  assert.equal(check.status, 0, check.stderr); assert.equal(JSON.parse(check.stdout).ok, true);
  const search = run('search', 'plain old', '--archived', '--as', 'builder', '--json');
  assert.equal(search.status, 0, search.stderr); assert.equal(JSON.parse(search.stdout).archived, true);
  assert.equal(SCHEMA_VERSION >= 31, true);
});

test('a wip event a kept checkpoint refers to stays, and the checkpoint still reads whole after the archive', async t => {
  const { s, dir } = setup(t);
  const { saveCheckpoint } = await import('../dist/recovery-write.js');
  const { getCheckpoint } = await import('../dist/checkpoints.js');
  const saved = as(s, 'builder', () => saveCheckpoint(s, { current: 'Implement the parser', next: 'Run its tests', notes: 'Keep the interface; nothing else open.' }));
  as(s, 'builder', () => { for (let i = 0; i < 25; i++) c.setWip(s, { current: `later ${i}`, next: 'n', notes: 'k', expected_version: 1 + i }); });
  const ref = Number(s.get("SELECT json_extract(detail,'$.wip.event') AS e FROM events WHERE id=?", num(saved.id)).e);
  assert.ok(ref > 0);
  as(s, 'builder', () => saveNotificationProgress(s, { cursor: Number(s.get('SELECT max(id) AS n FROM events').n), expected_version: 0 }));
  age(s, "UPDATE events SET created_at=? WHERE entity IN ('wip','checkpoint')", OLD);
  const p = dryRunArchive(s);
  assert.deepEqual(p.roles_without_cursor, ['reviewer']);
  const file = join(dir, 'b.db'); await as(s, 'human', () => backupDatabase(s, file));
  as(s, 'human', () => runArchive(s, { backup: file }));
  assert.ok(s.get("SELECT 1 AS x FROM events WHERE id=? AND entity='wip'", ref), 'the referenced wip event is live');
  assert.equal(getCheckpoint(s, 'builder').current, 'Implement the parser');
});

test('T2766: a task reopened after its history moved still shows its earlier notes', async t => {
  const { s, dir, ids } = build(t);
  const file = await backup(s, dir);
  as(s, 'human', () => runArchive(s, { backup: file }));
  assert.equal(Number(s.get("SELECT count(*) AS n FROM events WHERE entity='task' AND entity_id=?", `T${ids.done}`).n), 0, 'the history moved');
  as(s, 'builder', () => t_.reopenTask(s, ids.done, 'again'));
  assert.match(taskText(s, s.task(ids.done)), /a note/);
});

test('T2766: show M<id> of archived mail prints it, marked archived; live mail is not marked', async t => {
  const { s, dir, ids } = build(t);
  assert.equal(show(s, `M${ids.plain}`).archived, undefined);
  const file = await backup(s, dir);
  as(s, 'human', () => runArchive(s, { backup: file }));
  const row = show(s, `M${ids.plain}`);
  assert.equal(row.archived, true); assert.match(String(row.body), /plain old mail/);
  assert.equal(show(s, `M${ids.fresh}`).archived, undefined);
});

test('T2766: the dry run names scored_wake_delivery rows that point at an event it would move', t => {
  const { s } = build(t);
  assert.deepEqual(dryRunArchive(s).scored_wake_rows, { count: 0, events: [] });
  const ev = Number(s.get("SELECT min(id) AS n FROM events WHERE entity='wip'").n);
  s.db.prepare('INSERT INTO scored_wake_delivery(workspace_id,role,event_id) VALUES(?,?,?)').run(s.ws, 'reviewer', ev);
  assert.deepEqual(dryRunArchive(s).scored_wake_rows, { count: 1, events: [`E${ev}`] });
});
