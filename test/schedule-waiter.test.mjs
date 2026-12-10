import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { getCheckpoint } from '../dist/checkpoints.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { waitForWork } from '../dist/mail-wait.js';
import { addSchedule, showSchedule } from '../dist/schedules.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

// T1805: waiters issue what is due. Virtual time, as in stalls.test.mjs.
const MIN = 60_000;
function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-tick-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { now: () => Date.now(), monotonic: () => Date.now(), sleep: async (ms) => { mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); } };
  const as = (role, fn) => {
    const before = s.actor; s.actor = role;
    let result;
    try { result = fn(); } catch (error) { s.actor = before; throw error; }
    if (result instanceof Promise) return result.finally(() => { s.actor = before; });
    s.actor = before; return result;
  };
  const latest = () => Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n);
  const wait = (role, options = {}) => as(role, () => waitForWork(s, { settle: 0, timeout: 120, since: latest(), nudge: true, clock, stopFile: join(dir, 'stop'), ...options }));
  // Due ten seconds from now.
  const schedule = (forRole) => as('human', () => addSchedule(s, { title: 'Look at the backups', forRole, once: new Date(Date.now() + 10_000).toISOString() })).id;
  const issued = (id) => showSchedule(s, id).history.filter((o) => o.status === 'issued').map((o) => o.task);
  const ticks = () => s.get('SELECT last_tick_at FROM schedule_ticks WHERE workspace_id=?', s.ws)?.last_tick_at;
  return { s, as, wait, schedule, issued, ticks, latest };
}

for (const [mode, options] of [['a set settle time', {}], ['the scored wake', { settle: undefined }]]) {
  test(`a waiter issues a due schedule and its own role is woken for it, with ${mode}`, async (t) => {
    const f = fixture(t);
    // The scored loop runs only in a scored workspace, with no settle time given.
    if ('settle' in options) f.as('human', () => setWorkspaceSettings(f.s, { wake_mode: 'scored', speed: 'fast' }));
    const id = f.schedule('b');
    const woke = await f.wait('b', options);
    assert.equal(woke.mode, 'settle' in options ? 'scored' : undefined);
    const [task] = f.issued(id);
    assert.ok(task);
    assert.equal(woke.task, task);
    assert.equal(f.s.task(task).creator, 'human', 'the schedule\'s maker, not the waker (T2966)');
  });
}

test('the issuing role is not woken for another role’s task, and that role is', async (t) => {
  const f = fixture(t);
  const id = f.schedule('b'), since = f.latest();
  assert.equal((await f.wait('c')).reason, 'timeout');
  const [task] = f.issued(id);
  assert.equal((await f.wait('b', { since })).task, task);
  assert.equal(f.issued(id).length, 1);
});

test('the tick is not the role’s work: its checkpoint does not age', async (t) => {
  const f = fixture(t);
  f.schedule('b');
  f.as('c', () => saveCheckpoint(f.s, { current: 'x', next: 'y', notes: 'z', expect: 0 }));
  await f.wait('c');
  assert.ok(f.ticks());
  assert.ok(!f.as('c', () => getCheckpoint(f.s)).own_changes_since);
});

test('nothing is written while nothing is due, and wait without nudges issues nothing', async (t) => {
  const f = fixture(t);
  const id = f.schedule('b');
  await f.wait('c', { nudge: false });
  assert.deepEqual(f.issued(id), []);
  assert.equal(f.ticks(), undefined);
  await f.wait('c');
  const last = f.ticks();
  mock.timers.tick(10 * MIN);
  await f.wait('c');
  assert.equal(f.ticks(), last);
});

test('what stays due for a stopped role is tried once a minute, not at every look', async (t) => {
  const f = fixture(t);
  const id = f.schedule('b');
  f.as('human', () => requestStop(f.s, ['b']));
  mock.timers.tick(MIN);
  const seen = new Set();
  const real = f.s.run.bind(f.s);
  f.s.run = (sql, ...params) => { if (sql.startsWith('INSERT INTO schedule_ticks')) seen.add(Date.now()); return real(sql, ...params); };
  await f.wait('c', { timeout: 150 });
  assert.equal(seen.size, 3);
  assert.deepEqual(f.issued(id), []);
});

test('a stopping waiter issues nothing, for any role', async (t) => {
  const f = fixture(t);
  const id = f.schedule('b');
  f.as('human', () => requestStop(f.s, ['c']));
  mock.timers.tick(MIN);
  for (const options of [{}, { settle: undefined }]) assert.equal((await f.wait('c', options)).reason, 'stop');
  assert.deepEqual(f.issued(id), []);
  assert.equal(f.ticks(), undefined);
});

test('what was left due holds back neither a schedule that falls due later nor, within the minute, another waiter', async (t) => {
  const f = fixture(t);
  const stuck = f.schedule('b');
  f.as('human', () => requestStop(f.s, ['b']));
  mock.timers.tick(MIN);
  await f.wait('c', { timeout: 1 });
  const first = f.ticks();
  await f.wait('c', { timeout: 1 });
  assert.equal(f.ticks(), first);
  const other = f.schedule('c');
  mock.timers.tick(11_000);
  await f.wait('c', { timeout: 1 });
  assert.equal(f.issued(other).length, 1);
  assert.deepEqual(f.issued(stuck), []);
});
