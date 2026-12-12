// T3105 (Johan's H422): two sessions close a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import * as tasks from '../dist/tasks.js';
import { closedSince, renderClosed } from '../dist/prune.js';
import { taskStats } from '../dist/stats.js';
import { closesFor, closesLine, confirmCloses, confirmerOf, LIVE_WRITE_MINUTES, liveSession, rejectClose } from '../dist/close-confirm.js';
import { context, processIdentity, renderContext } from '../dist/coordination.js';
import { beatFile } from '../dist/waiter-beat.js';
import { wake } from '../dist/wake.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { findStalls } from '../dist/stalls.js';

function fixture(t, confirmers = ['f', 'h']) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-close-'));
  const s = new Store(join(dir, 'state.db'), undefined, { create: true });
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'work', new Date().toISOString());
  for (const [role, kind] of [['a', 'agent'], ['b', 'agent'], ['f', 'agent'], ['h', 'agent'], ['human', 'human']]) s.run('INSERT INTO roles(workspace_id,name,kind,provider) VALUES(1,?,?,?)', role, kind, kind === 'agent' ? 'claude' : null);
  s.use('work');
  if (confirmers) as(s, 'human', () => setWorkspaceSettings(s, { close_confirmers: confirmers }));
  s.actor = 'a';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return s;
}
function as(s, actor, fn) { const before = s.actor; s.actor = actor; try { return fn(); } finally { s.actor = before; } }
const code = (n) => (e) => e.code === n;
/** A task taken and closed by `role` with an Evidence line. */
function closed(s, role, title = 'Work') {
  return as(s, role, () => {
    const task = tasks.addTask(s, { title }); tasks.takeTask(s, task.id);
    tasks.noteTask(s, task.id, 'Done.\nEvidence: the test that now passes, 1/1');
    return tasks.doneTask(s, task.id, { evidence: true });
  });
}
const row = (s, id) => s.task(id);
/** A waiter for `role` that beats now: its beat file names a live process (T3201). */
async function waiting(t, s, role) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  const file = beatFile(s, role); mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ at: Date.now(), pid: child.pid, identity: processIdentity(child.pid), started: new Date().toISOString() }));
}
/** The close as tasks --closing names it: T1@VERSION. */
const at = (s, id) => `${id}@${s.task(id).version}`;
/** A time past the last write's hour: the role counts as running no session unless its waiter beats. */
const later = () => Date.now() + (LIVE_WRITE_MINUTES + 1) * 60_000;

test('without close confirmers a done closes at once, as before (T3105)', (t) => {
  const s = fixture(t, null), done = closed(s, 'a');
  assert.equal(done.status, 'done');
  assert.equal(row(s, done.id).closing_since, null);
  assert.equal(closedSince(s, { since: '2000-01-01' }).items.length, 1);
  assert.equal(closedSince(s, { since: '1970-01-01', closing: true }).items.length, 0);
});

test('close_confirmers names two different agent roles, or none, and only a human sets it (T3105)', (t) => {
  const s = fixture(t, null);
  for (const bad of [['f'], ['f', 'h', 'b'], ['f', 'f'], ['f', 'human'], ['f', 'nobody']]) assert.throws(() => as(s, 'human', () => setWorkspaceSettings(s, { close_confirmers: bad })), undefined, JSON.stringify(bad));
  assert.throws(() => as(s, 'a', () => setWorkspaceSettings(s, { close_confirmers: ['f', 'h'] })), code(3));
  as(s, 'human', () => setWorkspaceSettings(s, { close_confirmers: ['f', 'h'] }));
  assert.deepEqual(workspaceSettings(s).close_confirmers, ['f', 'h']);
  as(s, 'human', () => setWorkspaceSettings(s, { close_confirmers: [] }));
  assert.deepEqual(workspaceSettings(s).close_confirmers, []);
});

test('an agent\'s done is closing: its role is free, the task after it released, counted closed only once confirmed (T3105)', (t) => {
  const s = fixture(t);
  const first = as(s, 'a', () => tasks.addTask(s, { title: 'First' })), next = as(s, 'b', () => tasks.addTask(s, { title: 'Next' }));
  as(s, 'b', () => tasks.addDependency(s, next.id, first.id));
  assert.equal(as(s, 'b', () => tasks.listTasks(s, { available: true })).some((x) => x.id === next.id), false);
  const done = as(s, 'a', () => { tasks.takeTask(s, first.id); tasks.noteTask(s, first.id, 'Evidence: the test that now passes, 1/1'); return tasks.doneTask(s, first.id, { evidence: true }); });
  assert.equal(done.status, 'closing');
  assert.equal(tasks.showTask(s, first.id).status, 'closing');
  assert.equal(row(s, first.id).status, 'done');
  assert.equal(row(s, first.id).closed_by, 'a');
  assert.equal(s.get("SELECT count(*) n FROM tasks WHERE owner='a' AND status='doing'").n, 0, 'the role is free for the pick');
  assert.equal(as(s, 'b', () => tasks.listTasks(s, { available: true })).some((x) => x.id === next.id), true, 'the task after it is released at closing');
  // Counted closed only once confirmed; the closing ones are listed apart, with their Evidence line.
  assert.equal(closedSince(s, { since: '2000-01-01' }).items.length, 0);
  assert.equal(JSON.stringify(taskStats(s)).includes(`"${first.id}"`), false);
  const waiting = closedSince(s, { since: '1970-01-01', closing: true });
  assert.deepEqual(waiting.items.map((x) => [x.id, x.status, x.closed_by, x.evidence]), [[first.id, 'closing', 'a', 'Evidence: the test that now passes, 1/1']]);
  assert.match(renderClosed(waiting), /^Closing, waiting for a second session \(oldest first\): 1 task\(s\)\..*\n.*\n.*First.*\n {4}Evidence: the test that now passes, 1\/1/);
  as(s, 'f', () => confirmCloses(s, [at(s, first.id)]));
  assert.equal(tasks.showTask(s, first.id).status, 'done');
  assert.equal(row(s, first.id).closing_since, null);
  assert.equal(closedSince(s, { since: '2000-01-01' }).items.length, 1);
  assert.equal(closedSince(s, { since: '1970-01-01', closing: true }).items.length, 0);
  assert.equal(JSON.stringify(taskStats(s)).includes(`"${first.id}"`), true);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='task' AND entity_id=? AND action='close-confirmed' AND actor='f'", first.id).n, 1);
});

test('who confirms: the first confirmer for others\' tasks, the second for the first\'s own and a human-only task, a human for any; never the closer (T3105)', (t) => {
  const s = fixture(t);
  const ordinary = closed(s, 'a', 'Ordinary'), fable = closed(s, 'f', 'The first confirmer\'s own');
  assert.throws(() => as(s, 'a', () => confirmCloses(s, [at(s, ordinary.id)])), /closed by you: a second session confirms it/);
  assert.throws(() => as(s, 'b', () => confirmCloses(s, [at(s, ordinary.id)])), /confirmed by f or a human, not b/);
  assert.throws(() => as(s, 'h', () => confirmCloses(s, [at(s, ordinary.id)])), /confirmed by f or a human, not h/);
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [at(s, fable.id)])), /closed by you/);
  assert.throws(() => as(s, 'a', () => confirmCloses(s, [at(s, fable.id)])), /confirmed by h or a human, not a/);
  // One refusal confirms nothing.
  assert.throws(() => as(s, 'h', () => confirmCloses(s, [at(s, fable.id), at(s, ordinary.id)])), /not h/);
  assert.equal(tasks.showTask(s, fable.id).status, 'closing');
  as(s, 'h', () => confirmCloses(s, [at(s, fable.id)]));
  as(s, 'human', () => confirmCloses(s, [at(s, ordinary.id)]));
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [at(s, ordinary.id)])), /is not closing/);
  assert.equal(confirmerOf(workspaceSettings(s), { closed_by: 'a', human_only: 1 }), 'h');
  assert.equal(confirmerOf(workspaceSettings(s), { closed_by: 'a', human_only: 0 }), 'f');
  // A human's own done is the close itself.
  const human = closed(s, 'human', 'Closed by a human');
  assert.equal(human.status, 'done'); assert.equal(row(s, human.id).closing_since, null);
});

test('a rejected close goes back to its role as doing, done time cleared, with urgent mail; the task after it stays released (T3105)', async (t) => {
  const s = fixture(t);
  await waiting(t, s, 'a');
  const first = as(s, 'a', () => tasks.addTask(s, { title: 'First' })), next = as(s, 'b', () => tasks.addTask(s, { title: 'Next' }));
  as(s, 'b', () => tasks.addDependency(s, next.id, first.id));
  as(s, 'a', () => { tasks.takeTask(s, first.id); tasks.noteTask(s, first.id, 'Evidence: the test that now passes, 1/1'); tasks.doneTask(s, first.id, { evidence: true }); });
  assert.throws(() => as(s, 'a', () => rejectClose(s, at(s, first.id), 'mine')), /closed by you/);
  assert.throws(() => as(s, 'b', () => rejectClose(s, at(s, first.id), 'no')), /not b/);
  const back = as(s, 'f', () => rejectClose(s, at(s, first.id), 'the Evidence line names no commit'));
  assert.equal(back.status, 'doing'); assert.equal(back.owner, 'a');
  assert.equal(row(s, first.id).completed_at, null); assert.equal(row(s, first.id).closing_since, null);
  const history = s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='close-rejected'", first.id);
  assert.deepEqual(JSON.parse(history.detail).released, [next.id]);
  assert.equal(JSON.parse(history.detail).reason, 'the Evidence line names no commit');
  const mail = s.get("SELECT m.body,m.urgent FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='a' ORDER BY m.id DESC LIMIT 1");
  assert.equal(mail.urgent, 1);
  assert.match(mail.body, new RegExp(`^${first.id}'s close was given back to you by f: the Evidence line names no commit \\(${next.id}, released at the close, stay released\\)$`));
  // Not blocked again by the task that is doing once more.
  assert.equal(as(s, 'b', () => tasks.listTasks(s, { available: true })).some((x) => x.id === next.id), true);
  assert.equal(s.get('SELECT count(*) n FROM dependencies WHERE task_id=?', Number(next.id.slice(1))).n, 0);
  // Closed again, then reopened: reopening clears the closing.
  as(s, 'a', () => tasks.doneTask(s, first.id, { evidence: true }));
  assert.equal(tasks.showTask(s, first.id).status, 'closing');
  as(s, 'a', () => tasks.reopenTask(s, first.id, 'one more thing'));
  assert.equal(row(s, first.id).closing_since, null); assert.equal(tasks.showTask(s, first.id).status, 'open');
});

test('a close waiting 12 h is named to the chain\'s next role after its confirmer (T3105)', (t) => {
  const s = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, { nudge_chain: ['f', 'h'] }));
  const ordinary = closed(s, 'a', 'Ordinary'), own = closed(s, 'f', 'Own');
  const keys = () => findStalls(s, Date.now()).filter((x) => x.key.startsWith('closing:'));
  assert.deepEqual(keys(), []);
  s.run('UPDATE tasks SET closing_since=? WHERE closing_since IS NOT NULL', new Date(Date.now() - 13 * 3_600_000).toISOString());
  assert.deepEqual(keys().map((x) => [x.key, x.text]), [
    [`closing:f:${ordinary.id}`, `${ordinary.id} (closed by a): closing for 12 h, its close not yet confirmed by f (sassato tasks --closing)`],
    [`closing:h:${own.id}`, `${own.id} (closed by f): closing for 12 h, its close not yet confirmed by h (sassato tasks --closing)`]]);
});

test('a confirm or a reject names the version it read: a close proposed again since is refused (T3105)', (t) => {
  const s = fixture(t), done = closed(s, 'a'), read = at(s, done.id);
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [done.id])), /Name the close you read as T1@VERSION/);
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [read, read])), /Name each task once/);
  // The closer reopens and closes again after the read: the read version no longer names it.
  as(s, 'a', () => { tasks.reopenTask(s, done.id, 'one more'); tasks.takeTask(s, done.id); tasks.noteTask(s, done.id, 'Evidence: the test that now passes, 2/2'); tasks.doneTask(s, done.id, { evidence: true }); });
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [read])), /changed since version \d+ \(now \d+\): read it again/);
  assert.throws(() => as(s, 'f', () => rejectClose(s, read, 'no')), /changed since version/);
  assert.equal(tasks.showTask(s, done.id).status, 'closing');
  // tasks --closing prints the version to confirm, one per line and all on a last line.
  const listed = closedSince(s, { since: '1970-01-01', closing: true });
  assert.equal(listed.items[0].confirm, at(s, done.id));
  assert.match(renderClosed(listed), new RegExp(`For f: sassato confirm ${at(s, done.id)}$`));
  // Another close, confirmed by the second role, gets its own line.
  const own = closed(s, 'f', 'Own');
  const both = renderClosed(closedSince(s, { since: '1970-01-01', closing: true }));
  assert.match(both, new RegExp(`\nFor f: sassato confirm ${at(s, done.id)}\nFor h: sassato confirm ${at(s, own.id)}$`));
  as(s, 'f', () => confirmCloses(s, [listed.items[0].confirm]));
  assert.equal(tasks.showTask(s, done.id).status, 'done');
});

test('a rejected close clears an approved review; the closed-since list counts a close from its confirm; --status tells done from closing (T3105)', async (t) => {
  const s = fixture(t);
  await waiting(t, s, 'a');
  const task = as(s, 'a', () => tasks.addTask(s, { title: 'Reviewed', reviewRequired: true }));
  as(s, 'a', () => { tasks.takeTask(s, task.id); tasks.submitTask(s, task.id, 'please read', ['b']); });
  as(s, 'b', () => tasks.reviewTask(s, task.id, { approve: true, note: 'fine', expected_version: s.task(task.id).version }));
  as(s, 'a', () => { tasks.noteTask(s, task.id, 'Evidence: the test that now passes, 1/1'); tasks.doneTask(s, task.id, { evidence: true }); });
  as(s, 'f', () => rejectClose(s, at(s, task.id), 'changes needed'));
  assert.equal(s.task(task.id).reviewed_by, null);
  assert.throws(() => as(s, 'a', () => tasks.doneTask(s, task.id, { evidence: true })), /needs an approved review/);
  // Proposed yesterday, confirmed now: listed among today's closes, from the confirm's time.
  const other = closed(s, 'a', 'Proposed yesterday');
  s.run('UPDATE tasks SET completed_at=?,closing_since=? WHERE id=?', '2026-01-01T23:00:00.000Z', '2026-01-01T23:00:00.000Z', Number(other.id.slice(1)));
  assert.deepEqual(as(s, 'a', () => tasks.listTasks(s, { status: 'closing' })).map((x) => [x.id, x.status]), [[other.id, 'closing']]);
  assert.deepEqual(as(s, 'a', () => tasks.listTasks(s, { status: 'done' })).map((x) => x.id), []);
  const before = new Date().toISOString();
  as(s, 'f', () => confirmCloses(s, [at(s, other.id)]));
  assert.deepEqual(closedSince(s, { since: before }).items.map((x) => x.id), [other.id]);
  assert.ok(closedSince(s, { since: before }).items[0].closed_at >= before);
  assert.deepEqual(as(s, 'a', () => tasks.listTasks(s, { status: 'done' })).map((x) => x.id), [other.id]);
  assert.deepEqual(as(s, 'a', () => tasks.listTasks(s, { status: 'closing' })), []);
});

test('a rejected close whose role runs no session is left open for the pick, routing to that role cleared, the reason noted, no mail (T3201)', async (t) => {
  const s = fixture(t);
  assert.equal(liveSession(s, 'a'), false, 'never wrote');
  const first = as(s, 'f', () => tasks.addTask(s, { title: 'Routed to a temporary worker', forRole: 'a' })), next = as(s, 'b', () => tasks.addTask(s, { title: 'Next' }));
  as(s, 'b', () => tasks.addDependency(s, next.id, first.id));
  as(s, 'a', () => { tasks.takeTask(s, first.id); tasks.noteTask(s, first.id, 'Evidence: the test that now passes, 1/1'); tasks.doneTask(s, first.id, { evidence: true }); });
  const mails = s.get('SELECT count(*) n FROM messages').n;
  // Its own done is a write within the hour: a, which just closed it, counts as running a session.
  assert.equal(liveSession(s, 'a'), true);
  assert.equal(liveSession(s, 'a', later()), false);
  const back = as(s, 'f', () => rejectClose(s, at(s, first.id), 'the Evidence line names no commit', later()));
  assert.equal(back.status, 'open'); assert.equal(back.owner, null); assert.equal(back.for_role, null);
  assert.match(back.left_open, /^a runs no session: T\d+ is open for the pick, the reason noted on it$/);
  assert.equal(row(s, first.id).lease_until, null); assert.equal(row(s, first.id).completed_at, null);
  assert.equal(s.get('SELECT count(*) n FROM messages').n, mails, 'no mail to a role nobody runs');
  const note = s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='note' ORDER BY id DESC LIMIT 1", first.id);
  assert.equal(JSON.parse(note.detail).note, `Close given back by f: the Evidence line names no commit. a runs no session, so it is open for the pick. ${next.id}, released at the close, stay released.`);
  assert.equal(JSON.parse(s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='close-rejected'", first.id).detail).left_open, true);
  // Any worker the pick gives it to may take it now.
  assert.equal(as(s, 'b', () => tasks.listTasks(s, { available: true })).some((x) => x.id === first.id), true);
  // With a waiter beating for the role, the same reject gives it back as doing.
  await waiting(t, s, 'a');
  assert.equal(liveSession(s, 'a', later()), true, 'a beating waiter counts at any time');
  as(s, 'a', () => { tasks.takeTask(s, first.id); tasks.noteTask(s, first.id, 'Evidence: the test that now passes, 2/2'); tasks.doneTask(s, first.id, { evidence: true }); });
  const again = as(s, 'f', () => rejectClose(s, at(s, first.id), 'still no commit', later()));
  assert.equal(again.status, 'doing'); assert.equal(again.owner, 'a'); assert.equal(again.left_open, undefined);
});

test('stats tasks --since counts a close from its confirm, as the closed-since list does (T3201)', (t) => {
  const s = fixture(t), done = closed(s, 'a', 'Proposed yesterday'), n = Number(done.id.slice(1));
  s.run('UPDATE tasks SET completed_at=?,closing_since=? WHERE id=?', '2026-01-01T23:00:00.000Z', '2026-01-01T23:00:00.000Z', n);
  s.run('UPDATE task_closings SET closed_at=? WHERE task_id=?', '2026-01-01T23:00:00.000Z', n);
  const before = new Date().toISOString();
  as(s, 'f', () => confirmCloses(s, [at(s, done.id)]));
  assert.equal(JSON.stringify(taskStats(s, { since: before })).includes(`"${done.id}"`), true);
  assert.deepEqual(closedSince(s, { since: before }).items.map((x) => x.id), [done.id]);
});

test('the confirmer\'s wake and context carry one line with the count and the oldest age; no other role gets it (T3200)', (t) => {
  const s = fixture(t);
  for (const role of ['f', 'h', 'a', 'b', 'human']) assert.equal(closesLine(s, role), undefined, role);
  const one = closed(s, 'a', 'One'), two = closed(s, 'b', 'Two'), own = closed(s, 'f', 'Own');
  s.run('UPDATE tasks SET closing_since=? WHERE id=?', new Date(Date.now() - 5 * 3_600_000).toISOString(), Number(one.id.slice(1)));
  assert.deepEqual(closesFor(s, 'f')?.count, 2);
  assert.equal(closesLine(s, 'f'), 'Closes waiting for your confirm: 2, the oldest 5 h; read them with sassato tasks --closing');
  assert.equal(closesLine(s, 'h'), 'Closes waiting for your confirm: 1, the oldest under an hour; read them with sassato tasks --closing');
  for (const role of ['a', 'b', 'human']) assert.equal(closesLine(s, role), undefined, role);
  // In the context, full and brief, for the confirmer only.
  assert.match(as(s, 'f', () => renderContext(context(s))), /\nCloses waiting for your confirm: 2, the oldest 5 h; read them with sassato tasks --closing\n/);
  assert.match(as(s, 'h', () => renderContext(context(s, { brief: true, since: 0 }))), /Closes waiting for your confirm: 1,/);
  assert.equal(as(s, 'a', () => context(s)).closes, undefined);
  // Confirmed, the line goes.
  as(s, 'f', () => confirmCloses(s, [at(s, one.id), at(s, two.id)]));
  assert.equal(closesLine(s, 'f'), undefined);
  assert.equal(own.status, 'closing');
});

test('a confirmer\'s wake with nothing else new still names the closes that wait, and another role\'s does not; a reject reason stays short enough for its note (T3200, T3201)', async (t) => {
  const s = fixture(t), done = closed(s, 'a', 'Waiting');
  const stopFile = join(dirname(s.path), 'STOP'), latest = s.get('SELECT coalesce(max(id),0) AS n FROM events').n;
  for (const role of ['f', 'b']) as(s, role, () => saveNotificationProgress(s, { cursor: latest, expected_version: 0 }));
  // wake is async: the actor is set for the whole wait, not by as(), which restores it at the first await.
  const woken = async (role) => { const before = s.actor; s.actor = role; try { return await wake(s, { stopFile, timeout: 1, settle: 1, settleMax: 1 }); } finally { s.actor = before; } };
  const fable = await woken('f');
  assert.match(fable.text, /Closes waiting for your confirm: 1, the oldest under an hour; read them with sassato tasks --closing\n(Nothing new for f|nothing new: re-arm only)/);
  const other = await woken('b');
  assert.match(other.text, /Nothing new for b|nothing new: re-arm only/);
  assert.doesNotMatch(other.text, /Closes waiting/);
  assert.throws(() => as(s, 'f', () => rejectClose(s, at(s, done.id), 'x'.repeat(1501))), /reject reason must be nonempty and at most 1500 characters/);
  const back = as(s, 'f', () => rejectClose(s, at(s, done.id), 'x'.repeat(1500), later()));
  assert.equal(back.status, 'open');
});

test('a role with no waiter that wrote within the hour, as an orchestrator handling a wake, gets its close back as doing with mail (T3201)', (t) => {
  const s = fixture(t), done = closed(s, 'f', 'The first confirmer\'s own');
  // f handles a wake: no waiter beats and nothing is supervised, but it wrote a moment ago.
  as(s, 'f', () => tasks.noteTask(s, done.id, 'reading the batch'));
  assert.equal(liveSession(s, 'f'), true);
  const back = as(s, 'h', () => rejectClose(s, at(s, done.id), 'the Verify line is missing'));
  assert.equal(back.status, 'doing'); assert.equal(back.owner, 'f'); assert.equal(back.left_open, undefined);
  const mail = s.get("SELECT m.body,m.urgent FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='f' ORDER BY m.id DESC LIMIT 1");
  assert.equal(mail.urgent, 1); assert.match(mail.body, /close was given back to you by h: the Verify line is missing$/);
});
