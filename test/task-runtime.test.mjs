import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { Store } from '../dist/storage.js';
import { addTask, blockTask, doneTask, handoffTask, listTaskPage, resolveBlocker, reviewTask, showTask, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { fixtureConfig } from './fixtures/team.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T08:00:00Z') });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-task-runtime-'));
  const database = join(dir, 'state.db');
  let store = new Store(database, 'human', { create: true });
  initWorkspace(store, 'team', fixtureConfig);
  store.use('team');
  t.after(() => { if (store.db.isOpen) store.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => {
    const previous = store.actor;
    store.actor = role;
    try { return fn(); } finally { store.actor = previous; }
  };
  const reopen = () => { store.close(); store = new Store(database, 'human'); store.use('team'); };
  const minutes = value => t.mock.timers.tick(value * 60_000);
  const memory = (contents) => {
    const previous = process.env.SASSATO_JOB_MEMINFO;
    const file = join(dir, 'meminfo');
    writeFileSync(file, contents);
    process.env.SASSATO_JOB_MEMINFO = file;
    t.after(() => { if (previous === undefined) delete process.env.SASSATO_JOB_MEMINFO; else process.env.SASSATO_JOB_MEMINFO = previous; });
  };
  return { get store() { return store; }, as, reopen, minutes, memory };
}

test('assignment snapshots, blocked and review time, and handoff attempts (T6236)', t => {
  const f = fixture(t), s = f.store;
  f.memory('MemAvailable: 8192 kB\nMemTotal: 16384 kB\n');
  const task = addTask(s, { title: 'Estimated work', forRole: 'b', expectedActiveMinutes: 30, expectedMachineDemand: 'light', heavy: true });
  const planning = listTaskPage(s).items.find(row => row.id === task.id);
  assert.equal(planning.expected_active_minutes, 30);
  assert.equal(planning.heavy, true);
  f.minutes(12);
  f.as('b', () => takeTask(s, task.id));
  f.minutes(10);
  const blocker = f.as('b', () => blockTask(s, task.id, { kind: 'other', waitingOn: 'fixture', body: 'Waiting on a fixture' }));
  f.minutes(50);
  f.as('b', () => resolveBlocker(s, blocker.id, 'Fixture ready'));
  f.minutes(7);
  f.as('b', () => submitTask(s, task.id, 'First attempt ready'));
  f.minutes(60);
  const updated = f.as('b', () => updateTask(s, task.id, { version: s.task(task.id).version, expectedActiveMinutes: 35, expectedMachineDemand: 'normal' }));
  reviewTask(s, task.id, { approve: false, note: 'One revision', expected_version: updated.version });
  f.minutes(4);
  f.as('b', () => handoffTask(s, task.id, 'c', 'Follow-up by next worker'));
  f.minutes(40);
  f.as('c', () => takeTask(s, task.id));
  f.minutes(6);
  f.as('c', () => doneTask(s, task.id));

  const result = showTask(s, task.id), runtime = result.runtime;
  assert.equal(runtime.actual_active_minutes, 27);
  assert.equal(runtime.attempt_count, 4);
  assert.deepEqual(runtime.attempts.map(row => [row.owner, row.active_minutes, row.expected_active_minutes, row.effective_machine_demand]),
    [['c', 6, 35, 'heavy'], ['b', 4, 35, 'heavy'], ['b', 7, 30, 'heavy'], ['b', 10, 30, 'heavy']]);
  assert(runtime.attempts.every(row => row.finish_available_mib === 8));
  assert.equal(runtime.finish_observation.available_mib, 8);
  assert.deepEqual(result.history.find(event => event.action === 'created').detail.runtime_assignment,
    { target: 'b', expected_active_minutes: 30, expected_machine_demand: 'light', effective_machine_demand: 'heavy' });
  assert.equal(result.history.find(event => event.action === 'handed-off').detail.runtime_assignment.target, 'c');
});

test('restart gaps and other workspace sessions do not count toward active time (T6236)', t => {
  const f = fixture(t);
  initWorkspace(f.store, 'other', fixtureConfig);
  f.store.use('other');
  f.store.run(`INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at)
    VALUES(?,'b','claude','other',?,?)`, f.store.ws, new Date().toISOString(), new Date().toISOString());
  f.store.use('team');
  const session = name => f.store.run(`INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at)
    VALUES(?,'b','claude',?,?,?)`, f.store.ws, name, new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
  const first = session('first'), task = addTask(f.store, { title: 'Restarted work' });
  f.as('b', () => takeTask(f.store, task.id));
  f.minutes(5);
  f.store.run('UPDATE sessions SET ended_at=? WHERE workspace_id=? AND id=?', new Date().toISOString(), f.store.ws, first);
  f.minutes(20);
  f.reopen();
  session('second');
  f.minutes(8);
  f.as('b', () => doneTask(f.store, task.id));
  assert.equal(showTask(f.store, task.id).runtime.actual_active_minutes, 13);
  f.store.use('other');
  assert.throws(() => showTask(f.store, task.id), /not found/);
});

test('legacy starts and missing host observations stay unknown (T6236)', t => {
  const f = fixture(t), s = f.store;
  f.memory('MemTotal: 8192 kB\n');
  const task = addTask(s, { title: 'Legacy active task' });
  s.run("UPDATE tasks SET status='doing',owner='b' WHERE workspace_id=? AND id=?", s.ws, task.id.slice(1));
  f.minutes(30);
  f.as('b', () => doneTask(s, task.id));
  const runtime = showTask(s, task.id).runtime;
  assert.equal(runtime.actual_active_minutes, null);
  assert.equal(runtime.attempts[0].started_at, null);
  assert.equal(runtime.attempts[0].active_minutes, null);
  assert.equal(runtime.attempts[0].finish_available_mib, null);
  assert.equal(runtime.finish_observation.available_mib, null);
});

test('estimates validate and clear without changing the existing heavy flag (T6236)', t => {
  const f = fixture(t), s = f.store;
  for (const bad of [0, -1, 1.5, 10_081]) assert.throws(() => addTask(s, { title: 'Bad estimate', expectedActiveMinutes: bad }), /expected-active-minutes/);
  assert.throws(() => addTask(s, { title: 'Bad demand', expectedMachineDemand: 'medium' }), /expected-machine-demand/);
  const task = addTask(s, { title: 'Recorded estimate', expectedActiveMinutes: 60, expectedMachineDemand: 'heavy' });
  assert.equal(task.heavy, false);
  assert.equal(showTask(s, task.id).runtime.effective_machine_demand, 'heavy');
  const cleared = updateTask(s, task.id, { version: task.version, expectedActiveMinutes: null, expectedMachineDemand: null });
  assert.equal(cleared.expected_active_minutes, null);
  assert.equal(cleared.expected_machine_demand, null);
  assert.equal(showTask(s, task.id).runtime.effective_machine_demand, null);
});
