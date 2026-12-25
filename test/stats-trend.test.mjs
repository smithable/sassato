import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTopic } from '../dist/topics.js';
import { addTask, blockTask, doneTask, dropTask, noteTask, releaseTask, reopenTask, resolveBlocker, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { formatTaskTrend, taskTrend } from '../dist/stats-trend.js';

// Everything here is made up. The zone has summer time.
process.env.TZ = 'Europe/Helsinki';

function fixture(t, start) {
  mock.timers.enable({ apis: ['Date'], now: new Date(start).getTime() });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-trend-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true });
  for (const name of ['other', 'team']) { initWorkspace(s, name, fixtureConfig); s.use(name); }
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  // Local times: 'at' takes them as the wall clock shows them.
  const at = (local) => mock.timers.setTime(new Date(local).getTime());
  const add = (options = {}) => as('human', () => addTask(s, { title: 'Purple title', ...options }).id);
  const work = (id, fn, role = 'b') => as(role, () => fn(s, id));
  const take = (id) => work(id, takeTask), done = (id) => work(id, (store, task) => doneTask(store, task, { lines: { evidence: 'made up for this test' } }));
  // The last row against the tasks table, whatever happened before.
  const trend = (days = 14) => {
    const r = taskTrend(s, days), last = r.rows.at(-1);
    const n = (where) => s.get(`SELECT count(*) AS n FROM tasks WHERE workspace_id=? AND kind='work' AND ${where}`, s.ws).n;
    assert.deepEqual([last.ready, last.human, last.doing, last.review, last.blocked, last.unfinished],
      [n("status='open' AND human_only=0"), n("status='open' AND human_only=1"), n("status='doing'"), n("status='review'"), n("status='blocked'"), n("status NOT IN ('done','dropped')")]);
    for (const [i, row] of r.rows.entries()) {
      assert.equal(row.unfinished, row.ready + row.human + row.doing + row.review + row.blocked);
      if (i) assert.equal(row.change, row.unfinished - r.rows[i - 1].unfinished);
    }
    return r.rows;
  };
  return { s, dir, path, as, at, add, work, take, done, trend };
}
const nothing = { ready: 0, doing: 0, review: 0, blocked: 0, human: 0, unfinished: 0, made: 0, finished: 0, dropped: 0, change: 0 };
const figures = ({ day, until, ...rest }) => rest;
const row = (fields) => ({ ...nothing, ...fields });

test('each day counts a task once, in the status it had as the day ended; a day with no events repeats the one before', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  const a = f.add(), b = f.add(), c = f.add(), d = f.add();
  // Several changes in one day: only the last stands.
  f.at('2026-12-01T10:00'); f.take(a);
  f.at('2026-12-01T11:00'); f.work(a, (s, id) => blockTask(s, id, { body: 'Waits', kind: 'agent', waitingOn: 'c' }));
  f.at('2026-12-01T12:00'); f.as('human', () => resolveBlocker(f.s, 'B1', 'Settled'));
  assert.equal(f.s.task(a).status, 'doing');
  f.at('2026-12-01T14:00'); f.work(a, (s, id) => submitTask(s, id, 'Ready to read'));
  // The 2nd: nothing at all. The 3rd: one finished, one dropped, one blocked.
  f.at('2026-12-03T09:00'); f.take(b); f.done(b);
  f.as('human', () => dropTask(f.s, c, 'Not needed'));
  f.take(d); f.work(d, (s, id) => blockTask(s, id, { body: 'Waits', kind: 'agent', waitingOn: 'c' }));
  f.at('2026-12-04T09:00');
  const rows = f.trend(5);
  assert.deepEqual(rows.map((r) => r.day), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  assert.deepEqual(rows.map(figures), [
    row({}), row({ ready: 3, review: 1, unfinished: 4, made: 4, change: 4 }), row({ ready: 3, review: 1, unfinished: 4 }),
    row({ review: 1, blocked: 1, unfinished: 2, finished: 1, dropped: 1, change: -2 }), row({ review: 1, blocked: 1, unfinished: 2 }),
  ]);
  assert.deepEqual([rows[0].until, rows.at(-1).until], [new Date('2026-12-01T00:00').toISOString(), new Date().toISOString()], 'the last row is now');
});

test('a close that left no event counts from its completed_at, also when the task was reopened since', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  const old = f.add(), again = f.add(), dropped = f.add();
  f.take(old); f.take(again);
  const silent = (id, status) => f.s.run('UPDATE tasks SET status=?,completed_at=?,version=version+1 WHERE id=?', status, new Date().toISOString(), Number(id.slice(1)));
  f.at('2026-12-02T09:00'); silent(old, 'done'); silent(again, 'done'); silent(dropped, 'dropped');
  f.at('2026-12-03T09:00'); f.work(old, (s, id) => noteTask(s, id, 'A note after the close'));
  f.at('2026-12-04T09:00'); f.as('human', () => reopenTask(f.s, again, 'Not right yet'));
  assert.deepEqual(f.trend(4).map(figures), [
    row({ ready: 1, doing: 2, unfinished: 3, made: 3, change: 3 }), row({ finished: 2, dropped: 1, change: -3 }), row({}), row({ ready: 1, unfinished: 1, change: 1 }),
  ]);
});

test('a reopened task is unfinished again, and one finished twice in a day is one finished task', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  const id = f.add();
  f.take(id); f.done(id);
  f.at('2026-12-01T10:00'); f.as('human', () => reopenTask(f.s, id, 'Once more')); f.take(id); f.done(id);
  f.at('2026-12-03T09:00'); f.as('human', () => reopenTask(f.s, id, 'And again'));
  f.at('2026-12-04T09:00'); f.take(id); f.done(id);
  assert.deepEqual(f.trend(4).map(figures), [row({ made: 1, finished: 1 }), row({}), row({ ready: 1, unfinished: 1, change: 1 }), row({ finished: 1, change: -1 })]);
});

test('an open task that only a human may do waits for a human, from the day it was marked so', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  f.add({ humanOnly: true }); const later = f.add(), back = f.add({ humanOnly: true });
  f.at('2026-12-02T09:00'); f.as('human', () => updateTask(f.s, later, { humanOnly: true, version: f.s.task(later).version }));
  f.at('2026-12-03T09:00'); f.as('human', () => updateTask(f.s, back, { humanOnly: false, version: f.s.task(back).version }));
  assert.deepEqual(f.trend(3).map((r) => [r.ready, r.human]), [[1, 2], [0, 3], [1, 2]]);
});

test('the days are those of the machine\'s time zone when summer time ends and begins', (t) => {
  const f = fixture(t, '2026-10-24T12:00');
  // The 25th of October has 25 hours here: half an hour before its end, and as the next day begins.
  const a = f.add(), b = f.add();
  f.at('2026-10-25T23:30'); f.take(a);
  f.at('2026-10-26T00:00'); f.take(b);
  f.at('2026-10-26T12:00');
  const autumn = f.trend(3);
  assert.deepEqual(autumn.map((r) => [r.day, r.ready, r.doing]), [['2026-10-24', 2, 0], ['2026-10-25', 1, 1], ['2026-10-26', 0, 2]]);
  assert.equal(Date.parse(autumn[1].until) - Date.parse(autumn[0].until), 25 * 3600_000);
  // The 28th of March has 23.
  f.at('2027-03-28T23:30'); f.work(a, (s, id) => releaseTask(s, id, 'Later'));
  f.at('2027-03-29T00:00'); f.work(b, (s, id) => releaseTask(s, id, 'Later'));
  f.at('2027-03-29T12:00');
  const spring = f.trend(3);
  assert.deepEqual(spring.map((r) => [r.day, r.ready, r.doing]), [['2027-03-27', 0, 2], ['2027-03-28', 1, 1], ['2027-03-29', 2, 0]]);
  assert.equal(Date.parse(spring[1].until) - Date.parse(spring[0].until), 23 * 3600_000);
});

test('an imported task began in the status its first change names, or in the one it still has', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  const imported = (status) => {
    const at = new Date().toISOString();
    const id = f.s.run("INSERT INTO tasks(workspace_id,title,status,creator,created_at,updated_at,completed_at) VALUES(?,'Purple title',?,'a',?,?,?)", f.s.ws, status, at, at, status === 'done' ? at : null).lastInsertRowid;
    f.s.tx(() => f.s.event('task', `T${id}`, 'imported', { source: 'old.md', line: 1 }));
    return `T${id}`;
  };
  const blocked = imported('blocked'); imported('blocked'); imported('done'); imported('open');
  f.at('2026-12-03T09:00'); f.as('human', () => dropTask(f.s, blocked, 'Not needed'));
  assert.deepEqual(f.trend(3).map(figures), [
    row({ ready: 1, blocked: 2, unfinished: 3, made: 4, finished: 1, change: 3 }), row({ ready: 1, blocked: 2, unfinished: 3 }), row({ ready: 1, blocked: 1, unfinished: 2, dropped: 1, change: -1 }),
  ]);
});

test('archived events count; topics and other workspaces do not', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  const id = f.add();
  f.take(id);
  f.at('2026-12-03T09:00'); f.done(id);
  f.as('a', () => addTopic(f.s, { title: 'Purple topic' }));
  f.s.use('other'); f.add(); f.s.use('team');
  const before = f.trend(3);
  assert.deepEqual(before.map((r) => r.doing), [1, 1, 0]);
  assert.equal(before.reduce((n, r) => n + r.made, 0), 1);
  f.s.db.exec("INSERT INTO archive_events SELECT * FROM events WHERE entity='task'; DELETE FROM events WHERE entity='task'");
  assert.deepEqual(f.trend(3), before);
});

test('the command: fourteen days unless told, 1 to 90, counts only, as text and as JSON, and not for a viewer role', (t) => {
  const f = fixture(t, '2026-12-01T09:00');
  f.take(f.add());
  const expected = figures(f.trend(1)[0]);
  f.s.close(); mock.timers.reset();
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--db', f.path, '--workspace', 'team'], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '' } });
  const trend = (...args) => cli('stats', 'trend', ...args, '--as', 'human');
  const out = trend('--json');
  assert.equal(out.status, 0, out.stderr);
  const r = JSON.parse(out.stdout);
  assert.deepEqual([r.days, r.rows.length, Object.keys(r).sort()], [14, 14, ['days', 'generated_at', 'rows']]);
  assert.deepEqual(figures(r.rows.at(-1)), { ...expected, made: r.rows.at(-1).made, change: r.rows.at(-1).change });
  assert.doesNotMatch(out.stdout + trend().stdout, /purple/i);
  for (const days of ['1', '90']) assert.equal(JSON.parse(trend('--days', days, '--json').stdout).rows.length, Number(days));
  for (const days of ['0', '91', '-1', '1.5', 'week']) assert.equal(trend(`--days=${days}`).status, 2, days);
  assert.equal(trend('--since', '2026-12-01').status, 2);
  assert.equal(cli('role', 'set', 'eye', '--viewer', '--as', 'human').status, 0);
  assert.equal(cli('stats', 'trend', '--as', 'eye').status, 3);
  const text = formatTaskTrend(r).split('\n');
  assert.match(text[2], /^day +ready +worked on +in review +blocked +for a human +unfinished +change +made +finished +dropped$/);
  assert.match(text.at(-1), /^now +0 +1 +0 +0 +0 +1 /);
  assert.equal(new Set(text.slice(2).map((line) => line.length)).size, 1, 'the columns line up');
});
