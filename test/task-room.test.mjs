import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { join } from 'node:path';
import { fixture, moved, NEW, ROOM, SOL } from './fixtures/workers.mjs';
import { offeredTask, pick, renderPick } from '../dist/pick.js';
import { openStart } from '../dist/supervisor-start.js';
import { waitsForRoom } from '../dist/supervisor-workers.js';
import { finishBySetting } from '../dist/workers.js';
import { roleRuns } from '../dist/placement.js';
import { recordEffort, startEffort } from '../dist/task-effort.js';
import { requestStop } from '../dist/control.js';
import { addDependency, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { startNext, returnPicked } from '../dist/supervisor-next.js';

const planned = (minutes, demand = 'light') => ({ category: 'docs', size: 'medium', expectedActiveMinutes: minutes, expectedMachineDemand: demand });
const tasks = f => pick(f.s, { ...ROOM, slots: 10 }).picked.map(x => x.task);
const number = id => Number(id.slice(1));

test('shortest first only among fresh peers, with priority, unknown and aged work protected', t => {
  const f = moved(t, NEW + '=1', ['opus-1']);
  const high = f.task('Priority', { ...planned(120), priority: 60 });
  const slow = f.task('Long', planned(90)), fast = f.task('Short', planned(20));
  const unknown = f.task('Unknown'), tiny = f.task('Tiny', planned(1));
  assert.deepEqual(tasks(f), [high, fast, slow, unknown, tiny]);
  f.s.run("UPDATE tasks SET created_at='2001-01-01T00:00:00.000Z' WHERE id=?", number(slow));
  assert.deepEqual(tasks(f), [high, slow, fast, unknown, tiny]);
  assert.match(f.says()[slow], /age takes precedence/);
  assert.match(f.says()[unknown], /1 of 1/);
  assert.deepEqual([...f.round()], [high + ' opus-1 ' + NEW]);
});

test('only complete comparable tasks count, with attempts summed and missing machine samples left unknown', t => {
  const f = moved(t, NEW + '=1', ['opus-1']);
  const sample = (category, minutes) => {
    const id = number(f.task('History', { ...planned(5), category }));
    f.s.run("UPDATE tasks SET status='done', completed_at=? WHERE id=?", new Date().toISOString(), id);
    for (const n of minutes) f.s.run(`INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,ended_at,active_ms)
      VALUES(?,?,?,?,?)`, f.s.ws, id, 'opus-2', new Date().toISOString(), n === null ? null : n * 60_000);
  };
  sample('docs', [100, null]);
  sample('research', [200]);
  const first = f.task('Optimistic', planned(5)), second = f.task('Other', planned(20, 'normal'));
  assert.deepEqual(tasks(f), [first, second]);
  sample('docs', [12, 14]);
  assert.deepEqual(tasks(f), [second, first]);
  assert.match(renderPick(pick(f.s, { ...ROOM, slots: 2 })), /5 min, raised to 26 min by 1 comparable/);
  assert.match(f.says()[first], /wait: .*26 min/);
  assert.deepEqual([...f.round()], [second + ' opus-1 ' + NEW]);
});

test('demand may narrow high-load eligibility but cannot relax category, memory or heavy limits', t => {
  const f = moved(t, NEW + '=3', ['opus-1', 'opus-2', 'opus-3']);
  const heavy = f.task('Flag', { ...planned(5), heavy: true });
  const estimate = f.task('Estimate', planned(6, 'heavy'));
  const regular = f.task('Normal', planned(7, 'normal'));
  const engine = f.task('Engine', { ...planned(8), category: 'engine' });
  const light = f.task('Light', planned(9));
  const legacy = f.task('Legacy', { category: 'docs' });
  const high = { load: 10000, mem: 8000, slots: 10 }, low = { load: 0, mem: 2999 };
  assert.deepEqual(pick(f.s, high).picked.map(x => x.task), [light, legacy]);
  assert.match(renderPick(pick(f.s, high)), /demand light, --heavy takes precedence/);
  assert.deepEqual(pick(f.s, low).picked, []);
  assert.equal(f.round({ room: low }).length, 0);
  const says = f.says({ room: high });
  for (const id of [heavy, estimate, regular, engine]) assert.match(says[id], /load is high/);
  assert.deepEqual(f.round({ room: high }).map(x => x.split(' ')[0]), [light, legacy]);
  f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", f.s.ws, 'human', 'gate', '[]', 'running', 1000, 1, 1, 1, new Date().toISOString());
  assert.match(f.says()[estimate], /heavy job runs/);
  assert.equal(tasks(f).includes(estimate), false);
  assert.deepEqual([...f.round()], [regular + ' opus-3 ' + NEW]);
});

test('simultaneous supervisor picks reserve once, release on refusal, and recheck room without counting themselves', async t => {
  const f = moved(t, SOL + '=1,' + NEW + '=1', ['sol-1', 'opus-1']);
  const one = f.task('First', planned(5, 'heavy')), two = f.task('Second', planned(6, 'heavy'));
  // Two independent connections see the same preview before either writer acquires BEGIN IMMEDIATE.
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { Store } from '${new URL('../dist/storage.js', import.meta.url)}';
    import { pick } from '${new URL('../dist/pick.js', import.meta.url)}';
    import { workersRound } from '${new URL('../dist/supervisor-workers.js', import.meta.url)}';
    const { db, room } = workerData, s = new Store(db, 'lead'); s.use('team');
    parentPort.postMessage(pick(s, room).picked[0].task);
    parentPort.once('message', () => {
      const starts = workersRound(s, { log() {}, room, blocked: () => false });
      s.close(); parentPort.postMessage(starts.map(x => x.task));
    });`;
  const threads = [1, 2].map(() => new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), { workerData: { db: join(f.dir, 'state.db'), room: ROOM } }));
  t.after(() => Promise.all(threads.map(w => w.terminate())));
  assert.deepEqual(await Promise.all(threads.map(w => once(w, 'message'))), [[one], [one]]);
  const answers = threads.map(w => once(w, 'message'));
  threads.forEach(w => w.postMessage('start'));
  assert.deepEqual((await Promise.all(answers)).flat(2), [one]);
  assert.equal(f.round().length, 0);
  const next = pick(f.s, ROOM);
  assert.deepEqual(next.picked, []);
  assert.match(renderPick(next), /a start is already requested/);
  assert.match(renderPick(next), /already holds the heavy place/);
  assert.match(f.says()[two], /already holds the heavy place/);
  const asked = openStart(f.s, 'sol-1');
  assert.equal(waitsForRoom(f.s, asked, ROOM), undefined);
  assert.match(waitsForRoom(f.s, asked, { ...ROOM, mem: 1 }), /under 3000/);
  assert.equal(waitsForRoom(f.s, { ...asked, read: {} }, { ...ROOM, load: 10000 }), undefined);
  f.as('lead', () => f.s.tx(() => {
    f.s.event('supervisor-start', 'sol-1', 'refused', { request: asked.id, reason: 'test' });
    returnPicked(f.s, 'sol-1', asked, 'test');
  }));
  f.s.run("UPDATE tasks SET status='blocked' WHERE id=?", number(one));
  assert.deepEqual([...f.round()], [two + ' sol-1 ' + SOL]);
});

for (const state of ['starting', 'reconciling']) for (const reused of [false, true]) test(`a tier-1 heavy start holds its place while ${state} on a ${reused ? 'reused' : 'new'} name`, t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  const work = { needs: 'tier-1', category: 'engine', heavy: true };
  const first = f.task('First', work), second = f.task('Second', work);
  assert.deepEqual([...f.round()], [first + ' opus-1 ' + NEW]);
  const role = 'opus-1';
  if (reused) {
    // Reconciliation replaces the old session only when the new generation becomes running.
    const then = '2020-01-01T00:00:00.000Z';
    f.s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)',
      f.s.ws, role, 'claude', 'old', 999999, 'gone', then, then);
    assert.equal(roleRuns(f.s, role), true, 'an open session alone still counts');
  }
  f.live(role, { state, model: NEW, launch: first });
  if (state === 'reconciling') f.as('lead', () => f.s.tx(() =>
    recordEffort(f.s, role, { worker_id: 'w-opus-1', generation: 1 }, startEffort(f.s, role, first))));
  f.s.event('supervisor-start', role, 'launched', { task: first });
  assert.match(f.says()[second], new RegExp(first + ' already holds the heavy place'));
  assert.deepEqual([...f.round()], []);
  assert.deepEqual(tasks(f), [first]);
  f.s.run("UPDATE managed_workers SET state='running' WHERE role=?", role);
  assert.equal(roleRuns(f.s, role), true);
});

test('an outstanding same-files offer holds the heavy place until acknowledged', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  f.done('opus-1', 'studio');
  f.live('opus-1', { model: NEW });
  const near = f.task('Offer', { area: 'studio', ...planned(20, 'heavy') });
  const other = f.task('Other', planned(10, 'heavy'));
  const worker = f.s.get("SELECT * FROM managed_workers WHERE role='opus-1'");
  const offer = f.as('lead', () => f.s.tx(() => finishBySetting(f.s, worker, { room: ROOM })));
  assert.equal(offer.setting, 'offer ' + near);
  assert.equal(f.round().length, 0);
  assert.match(f.says()[other], /holds the heavy place/);
  f.s.run("UPDATE receipts SET state='done' WHERE recipient='opus-1'");
  assert.deepEqual([...f.round()], [other + ' opus-2 ' + NEW]);
});

test('open heavy work cannot hold its own prerequisite or reserve while delayed or queued', t => {
  for (const wait of ['dependency', 'date', 'busy', 'idle']) {
    const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
    f.live('opus-1', { model: NEW });
    const held = f.task('Owned', { ...planned(10, 'heavy'), owner: 'opus-1' });
    const free = f.task('Ready', planned(20, 'heavy'));
    if (wait === 'dependency') addDependency(f.s, held, free);
    if (wait === 'date') f.s.run("UPDATE tasks SET not_before='2099-01-01T00:00:00.000Z' WHERE id=?", number(held));
    if (wait === 'busy') {
      const current = f.task('Light work', { owner: 'opus-1' });
      f.s.run("UPDATE tasks SET status='doing',lease_until='2099-01-01T00:00:00.000Z' WHERE id=?", number(current));
    }
    assert.deepEqual(tasks(f), [wait === 'idle' ? held : free], wait);
    assert.deepEqual([...f.round()], wait === 'idle' ? [] : [free + ' opus-2 ' + NEW], wait);
  }
});

test('a stopped or ineligible owner cannot reserve ahead of other heavy work', t => {
  for (const owner of ['opus-1', 'sonnet-opus-1']) {
    const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
    const stopped = owner === 'opus-1';
    f.live(owner, stopped ? { model: NEW } : { model: 'claude-sonnet-5-6', advisor: NEW });
    f.task('Owned', { ...planned(10, 'heavy'), owner });
    const free = f.task('Ready', planned(20, 'heavy'));
    if (stopped) requestStop(f.s, [owner]);
    assert.deepEqual(tasks(f), [free], owner);
    assert.deepEqual([...f.round()], [free + (stopped ? ' opus-2 ' : ' opus-1 ') + NEW], owner);
  }
});

test('a live heavy lease releases the place when it needs another heavy task first', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  const held = f.task('In hand', { heavy: true });
  f.as('opus-1', () => takeTask(f.s, held));
  const free = f.task('Prerequisite', planned(20, 'heavy'));
  assert.deepEqual(tasks(f), []);
  f.as('opus-1', () => addDependency(f.s, held, free));
  f.live('opus-1', { model: NEW });
  assert.deepEqual(tasks(f), [free]);
  assert.deepEqual([...f.round()], [free + ' opus-2 ' + NEW]);
});

test('direct work at retirement preserves the legacy restart even when load would stop a pick', t => {
  const f = fixture(t), high = { ...ROOM, load: 10000 };
  setWorkspaceSettings(f.s, { pick_start_roles: ['opus-1'] });
  const task = f.task('Already directed', { category: 'engine', owner: 'opus-1' });
  const next = f.as('lead', () => f.s.tx(() => startNext(f.s, 'opus-1', f.checkout, high)));
  assert.equal(next.task, task, next.reason);
  const asked = openStart(f.s, 'opus-1');
  assert.equal(asked.task, task);
  assert.equal(waitsForRoom(f.s, asked, high), undefined, 'no new wait that can time out after 15 minutes');
  assert.match(waitsForRoom(f.s, { ...asked, picked: true }, high), /load is high/);
});

for (const state of ['idle', 'busy', 'stopped', 'gone', 'gone while reconciling', 'uncertain']) {
  test(`a heavy route and the workers round agree when the worker is ${state}`, t => {
    const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
    const role = 'opus-1', held = f.task('Named', { forRole: role, ...planned(10, 'heavy') });
    const free = f.task('Free', { heavy: true });
    if (state === 'busy') { const current = f.task('Other', { owner: role }); f.as(role, () => takeTask(f.s, current)); }
    f.live(role, { model: NEW, state: state.includes('reconciling') ? 'reconciling' : 'running', launch: held });
    if (state === 'stopped') requestStop(f.s, [role]);
    if (state.startsWith('gone')) {
      f.s.run('UPDATE tasks SET owner=? WHERE id=?', role, number(held));
      f.s.run("UPDATE managed_workers SET process_start='another process' WHERE role=?", role);
    }
    if (state === 'uncertain') f.s.run('UPDATE managed_workers SET pid=NULL,process_start=NULL WHERE role=?', role);
    const keeps = state === 'idle' || state === 'uncertain';
    const picked = tasks(f), offered = offeredTask(f.s, 'opus-2', ROOM), starts = [...f.round()];
    assert.deepEqual({ picked, offered, starts }, { picked: [keeps ? held : free], offered: keeps ? undefined : free,
      starts: keeps ? [] : [free + ' opus-2 ' + NEW] });
  });
}

test('a named heavy start needs a free place on its own model', t => {
  const f = moved(t, NEW + '=1,' + SOL + '=1', ['opus-1', 'opus-2', 'sol-1']);
  f.live('opus-2', { model: NEW });
  const held = f.task('Opus', { owner: 'opus-1', heavy: true });
  const free = f.task('Either', { heavy: true });
  assert.match(renderPick(pick(f.s, ROOM)), new RegExp(held + ' waits: .*opus-1.*1 of 1'));
  assert.deepEqual(tasks(f), [free]);
  assert.deepEqual([...f.round()], [free + ' sol-1 ' + SOL]);
  assert.equal(f.s.task(held).owner, 'opus-1');
});

for (const state of ['requested', 'starting', 'reconciling', 'running']) {
  test(`the ${state} heavy start keeps its turn when another assignment becomes ready`, t => {
    const f = moved(t, NEW + '=3', ['opus-1', 'opus-2', 'opus-3']);
    const first = f.task('Requested', planned(20, 'heavy'));
    assert.deepEqual([...f.round()], [first + ' opus-1 ' + NEW]);
    const asked = openStart(f.s, 'opus-1');
    if (state !== 'requested') {
      f.live('opus-1', { state, model: NEW, launch: first });
      f.s.event('supervisor-start', 'opus-1', 'started', { request: asked.id });
    }
    f.live('opus-2', { model: NEW });
    const other = f.task('New assignment', { owner: 'opus-2', ...planned(30, 'heavy'), category: 'engine' });
    const sample = f.task('History', planned(10, 'heavy'));
    const at = new Date().toISOString();
    f.s.run("UPDATE tasks SET status='done', completed_at=? WHERE id=?", at, number(sample));
    f.s.run('INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,ended_at,active_ms) VALUES(?,?,?,?,?)',
      f.s.ws, number(sample), 'opus-2', at, 40 * 60_000);
    assert.equal(waitsForRoom(f.s, asked, ROOM), undefined);
    assert.deepEqual(tasks(f), state === 'requested' ? [] : [first]);
    assert.match(renderPick(pick(f.s, ROOM)), new RegExp(other + ' waits: ' + first + ' already holds'));
    assert.deepEqual([...f.round()], []);
  });
}

test('an expired request with no launch releases the heavy place', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  const held = f.task('Requested', { heavy: true }), free = f.task('Free', { heavy: true });
  assert.deepEqual([...f.round()], [held + ' opus-1 ' + NEW]);
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, 'now', () => later);
  assert.deepEqual([...f.round()], [free + ' opus-2 ' + NEW]);
});

test('a named heavy task can still start on a free worker of its model', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  const named = f.task('For the second name', { forRole: 'opus-2', heavy: true });
  f.task('Other', { heavy: true });
  assert.deepEqual(tasks(f), [named]);
  assert.deepEqual([...f.round()], [named + ' opus-2 ' + NEW]);
});

test('a dead generation cannot keep a heavy place with a same-files offer', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  f.done('opus-1', 'studio');
  f.live('opus-1', { model: NEW });
  const held = f.task('Offer', { area: 'studio', heavy: true });
  const worker = f.s.get("SELECT * FROM managed_workers WHERE role='opus-1'");
  assert.equal(f.as('lead', () => f.s.tx(() => finishBySetting(f.s, worker, { room: ROOM }))).setting, 'offer ' + held);
  f.s.run("UPDATE managed_workers SET process_start='another process' WHERE role='opus-1'");
  const next = f.task('Other', { heavy: true, priority: 80 });
  assert.deepEqual([...f.round()], [next + ' opus-2 ' + NEW]);
});

test('the timing window counts distinct task IDs, sums every attempt and refreshes next round', t => {
  const f = moved(t, NEW + '=2', ['opus-1', 'opus-2']);
  const optimistic = f.task('Optimistic', planned(5)), other = f.task('Other', planned(20, 'normal'));
  const { s } = f, at = new Date().toISOString();
  // Only the lowest ID in the window is comparable. It needs both attempts to raise the floor.
  s.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1025)
    INSERT INTO tasks(workspace_id,title,status,creator,created_at,updated_at,completed_at,category,size,work_type,expected_machine_demand)
    SELECT workspace_id,title,'done',creator,?,?,?,CASE WHEN i=1 THEN category ELSE 'research' END,size,work_type,expected_machine_demand
    FROM tasks,n WHERE id=? ORDER BY i`, at, at, at, number(optimistic));
  const first = number(other) + 1;
  s.run(`INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,ended_at,active_ms)
    SELECT workspace_id,id,'opus-1',?,? FROM tasks WHERE id>=? AND id<?`, at, 12 * 60_000, first, first + 1024);
  const attempt = id => s.run('INSERT INTO task_runtime_attempts(workspace_id,task_id,owner,ended_at,active_ms) VALUES(?,?,?,?,?)',
    s.ws, id, 'opus-1', at, 10 * 60_000);
  attempt(first);
  assert.deepEqual(tasks(f), [other, optimistic]);
  assert.match(renderPick(pick(s, { ...ROOM, slots: 2 })), /raised to 22 min/);
  attempt(first + 1024);
  assert.deepEqual(tasks(f), [optimistic, other]);
  const all = s.all.bind(s);
  let reads = 0;
  s.all = (sql, ...args) => {
    if (sql.includes('task_runtime_attempts')) reads++;
    return all(sql, ...args);
  };
  assert.equal(f.round().length, 2);
  assert.equal(reads, 1, 'both starts and the final pass share one reading');
});
