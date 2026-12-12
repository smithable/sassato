// T3105 (Johan's H422): two sessions close a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import * as tasks from '../dist/tasks.js';
import { closedSince, renderClosed } from '../dist/prune.js';
import { taskStats } from '../dist/stats.js';
import { confirmCloses, confirmerOf, rejectClose } from '../dist/close-confirm.js';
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
  as(s, 'f', () => confirmCloses(s, [first.id]));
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
  assert.throws(() => as(s, 'a', () => confirmCloses(s, [ordinary.id])), /closed by you: a second session confirms it/);
  assert.throws(() => as(s, 'b', () => confirmCloses(s, [ordinary.id])), /confirmed by f or a human, not b/);
  assert.throws(() => as(s, 'h', () => confirmCloses(s, [ordinary.id])), /confirmed by f or a human, not h/);
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [fable.id])), /closed by you/);
  assert.throws(() => as(s, 'a', () => confirmCloses(s, [fable.id])), /confirmed by h or a human, not a/);
  // One refusal confirms nothing.
  assert.throws(() => as(s, 'h', () => confirmCloses(s, [fable.id, ordinary.id])), /not h/);
  assert.equal(tasks.showTask(s, fable.id).status, 'closing');
  as(s, 'h', () => confirmCloses(s, [fable.id]));
  as(s, 'human', () => confirmCloses(s, [ordinary.id]));
  assert.throws(() => as(s, 'f', () => confirmCloses(s, [ordinary.id])), /is not closing/);
  assert.equal(confirmerOf(workspaceSettings(s), { closed_by: 'a', human_only: 1 }), 'h');
  assert.equal(confirmerOf(workspaceSettings(s), { closed_by: 'a', human_only: 0 }), 'f');
  // A human's own done is the close itself.
  const human = closed(s, 'human', 'Closed by a human');
  assert.equal(human.status, 'done'); assert.equal(row(s, human.id).closing_since, null);
});

test('a rejected close goes back to its role as doing, done time cleared, with urgent mail; the task after it stays released (T3105)', (t) => {
  const s = fixture(t);
  const first = as(s, 'a', () => tasks.addTask(s, { title: 'First' })), next = as(s, 'b', () => tasks.addTask(s, { title: 'Next' }));
  as(s, 'b', () => tasks.addDependency(s, next.id, first.id));
  as(s, 'a', () => { tasks.takeTask(s, first.id); tasks.noteTask(s, first.id, 'Evidence: the test that now passes, 1/1'); tasks.doneTask(s, first.id, { evidence: true }); });
  assert.throws(() => as(s, 'a', () => rejectClose(s, first.id, 'mine')), /closed by you/);
  assert.throws(() => as(s, 'b', () => rejectClose(s, first.id, 'no')), /not b/);
  const back = as(s, 'f', () => rejectClose(s, first.id, 'the Evidence line names no commit'));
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
