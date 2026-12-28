import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, noteTask, blockTask } from '../dist/tasks.js';
import { send } from '../dist/coordination.js';
import { idleReason } from '../dist/wake.js';
import { timeTable, formatTimeTable, causeOf, firstIdFrom, timeSums } from '../dist/stats-time.js';
import { touchBeat, dropBeat } from '../dist/waiter-beat.js';

process.env.TZ = 'UTC';
const MIN = 60_000;

function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-time-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const at = (hhmm) => mock.timers.tick(Date.parse(`2026-11-22T${hhmm}:00Z`) - Date.now());
  const event = (role, entity, id, action, detail) => as(role, () => s.tx(() => s.event(entity, id, action, detail)));
  return { s, dir, path, as, at, event };
}

test("a role's day sums to the day: working per held task, waiting per what for, not running; its nudges", (t) => {
  const f = fixture(t);
  const task = f.as('b', () => takeTask(f.s, f.as('a', () => addTask(f.s, { title: 'Held', forRole: 'b' })).id));
  f.at('10:15'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: `${task.id} on fable`, expect_minutes: null });
  f.event('b', 'checkpoint', 'b', 'saved', {});
  f.at('11:00'); f.event('b', 'waiter', 'b', 'ended', { reason: 'mail' });
  f.as('b', () => noteTask(f.s, task.id, 'more'));
  f.at('11:30'); f.event('b', 'nudge', 'b', 'sent', { minutes: 15, count: 1 });
  f.at('11:35'); f.as('b', () => idleReason(f.s, 'waiting for a review'));
  f.at('11:40'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: null });
  const day = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T12:00:00Z') });
  const b = day.roles[0];
  assert.equal(b.working_minutes + b.waiting_minutes + b.not_running_minutes, 12 * 60, 'the minutes sum to the part of the day gone');
  assert.equal(b.working_minutes, 30, 'two writes, fifteen minutes each; the checkpoint and the idle reason are not work');
  assert.deepEqual(b.working, [{ what: task.id, minutes: 30 }]);
  assert.deepEqual(b.waiting, [{ what: 'nothing named', minutes: 45 }, { what: 'waiting for a review', minutes: 20 }],
    'an old waiter that named a block with no blocker row names nothing; one with no text takes the idle reason given since the waiter before; a waiter never ended runs to now');
  assert.deepEqual(b.waiting_by_cause, [{ what: 'nothing named', minutes: 45 }, { what: 'review', minutes: 20 }]);
  assert.equal(b.not_running_minutes, 720 - 95);
  assert.deepEqual(b.nudges, { sent: 1, answered: 1, escalated: 0, reasons: ['waiting for a review'] });
  const text = formatTimeTable(day);
  assert.match(text, /b: working 30m · waiting 1h05 · not running 10h25/);
  assert.match(text, /waiting by cause: nothing named 45m, review 20m/);
  assert.match(text, /nudges: 1 sent, 1 answered, 0 escalated; reasons: "waiting for a review"/);
  assert.match(text, /Working means a write of the role's own in the 15 minutes before/);
});

test('only whole minutes count; a repeat claim keeps its start and another role\'s claim ends the hold; a nudge answered after midnight counts', (t) => {
  const f = fixture(t);
  const id = f.as('a', () => addTask(f.s, { title: 'Shared', forRole: 'b' })).id;
  f.as('b', () => takeTask(f.s, id));
  f.at('10:20'); f.event('a', 'task', id, 'claimed', {});
  f.at('10:40'); f.event('b', 'fact', 'k', 'set', {});
  f.at('23:59'); f.event('b', 'nudge', 'b', 'sent', { minutes: 15, count: 1 });
  const day = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-23T00:01:00Z') });
  const b = day.roles[0];
  assert.equal(b.working_minutes + b.waiting_minutes + b.not_running_minutes, 1440);
  assert.deepEqual(b.working, [{ what: id, minutes: 15 }, { what: 'no task', minutes: 15 }], "after a's claim, b's write is not on the task");
  assert.equal(b.nudges.answered, 0);
  mock.timers.tick(2 * 60_000); f.as('b', () => idleReason(f.s, 'night'));
  assert.equal(timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-23T00:05:00Z') }).roles[0].nudges.answered, 1);
  const partial = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T12:00:30Z') }).roles[0];
  assert.equal(partial.working_minutes + partial.waiting_minutes + partial.not_running_minutes, 720, 'a part minute is not counted');
});

test('working wins over a waiter in the background; a session end closes a waiter that never ended', (t) => {
  const f = fixture(t);
  f.event('c', 'waiter', 'c', 'armed', { waiting_for: 'CI on #70' });
  f.at('10:05'); f.event('c', 'fact', 'k', 'set', {});
  f.at('10:30'); f.event('c', 'session', 'S1', 'ended', { role: 'c' });
  const c = timeTable(f.s, { day: '2026-11-22', role: 'c', now: new Date('2026-11-22T11:00:00Z') }).roles[0];
  assert.equal(c.working_minutes, 15);
  assert.deepEqual(c.working, [{ what: 'no task', minutes: 15 }]);
  assert.deepEqual(c.waiting, [{ what: 'CI on #70', minutes: 15 }], '10:00-10:05 and 10:20-10:30');
  assert.equal(c.not_running_minutes, 11 * 60 - 30);
});

test('the all-role day keeps task holds and nudge answers separate by role', (t) => {
  const f = fixture(t);
  f.at('10:05'); f.event('b', 'task', 'T1', 'claimed', {});
  f.at('10:10'); f.event('a', 'task', 'T1', 'claimed', {});
  f.at('10:10'); f.event('a', 'task', 'T1', 'claimed', {});
  f.at('10:11'); f.event('b', 'fact', 'b', 'set', {});
  f.at('10:11'); f.event('a', 'fact', 'a', 'set', {});
  f.at('10:45'); f.event('b', 'nudge', 'a', 'sent', {});
  f.at('10:46'); f.event('b', 'idle', 'b', 'reason', { reason: 'b was idle' });
  f.at('10:47'); f.event('a', 'idle', 'a', 'reason', { reason: 'a answered' });
  const day = { day: '2026-11-22', now: new Date('2026-11-22T11:00:00Z') };
  const roles = timeTable(f.s, day).roles;
  const a = roles.find(row => row.role === 'a');
  const b = roles.find(row => row.role === 'b');
  assert.deepEqual(a.working, [{ what: 'T1', minutes: 16 }]);
  assert.deepEqual(b.working, [{ what: 'no task', minutes: 15 }, { what: 'T1', minutes: 6 }]);
  assert.deepEqual(a.nudges, { sent: 1, answered: 1, escalated: 0, reasons: ['a answered'] });
  assert.deepEqual(b.nudges, { sent: 0, answered: 0, escalated: 0, reasons: ['b was idle'] });
  assert.deepEqual(a, timeTable(f.s, { ...day, role: 'a' }).roles[0]);
  assert.deepEqual(b, timeTable(f.s, { ...day, role: 'b' }).roles[0]);
});

test('the CLI takes --day, refuses a bad day and --day with --since, and lists every agent role', (t) => {
  const f = fixture(t);
  f.s.close();
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), 'stats', ...args, '--db', f.path, '--as', 'human', '--workspace', 'team'], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  const out = cli('--day', '2026-11-21');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Time on 2026-11-21/);
  assert.match(out.stdout, /\na: working 0m · waiting 0m · not running 24h00/);
  assert.equal(cli('--day', '22 Nov').status, 2);
  assert.match(cli('--day', '2026-02-30').stderr, /Use --day with a date/, 'a date that does not exist is refused, not moved');
  assert.match(cli('--day', '2099-01-01').stderr, /has not begun/);
  assert.match(cli('--day', '2026-11-21', '--since', '2026-11-20').stderr, /--day or --since/);
});

test('a mail sent about a task counts under that task even when the role holds none (Fable M4156)', (t) => {
  const f = fixture(t);
  f.at('10:00'); f.event('b', 'message', 'M1', 'sent', { recipients: ['a'], task: 'T42' });
  f.at('10:30'); f.event('b', 'message', 'M2', 'sent', { recipients: ['a'], task: null });
  f.at('11:00'); f.event('b', 'message', 'M3', 'sent', { recipients: ['johan'], task_id: 'T43' });
  const b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T12:00:00Z') }).roles[0];
  assert.deepEqual(b.working, [{ what: 'T42', minutes: 15 }, { what: 'no task', minutes: 15 }, { what: 'T43', minutes: 15 }]);
});

test('an old waiter counts only blocks open when it armed and not parked; a new one is taken as stored; causes (T1534)', (t) => {
  const f = fixture(t);
  const reviewed = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Reviewed' }).id));
  const parked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Parked' }).id));
  const asked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Asked' }).id));
  f.as('b', () => blockTask(f.s, reviewed.id, { kind: 'agent', waitingOn: 'a', body: 'review' }));
  f.as('b', () => blockTask(f.s, parked.id, { kind: 'other', waitingOn: 'lead', body: 'parked' }));
  f.at('10:10'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: `${reviewed.id} on a, ${parked.id} on lead` });
  f.at('10:40'); f.event('b', 'waiter', 'b', 'ended', { reason: 'mail' });
  f.as('b', () => blockTask(f.s, asked.id, { kind: 'human', waitingOn: 'human', body: 'which?' }));
  f.at('10:45'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: `${asked.id} on human` });
  f.at('11:00'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: 'a gate job', waiting_source: 'job' });
  f.at('11:20'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: 'merge lock held by a', waiting_source: 'idle-reason' });
  const b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T11:30:00Z') }).roles[0];
  // The blocks are b's own writes (10:00, 10:40), so working takes 10:10-10:15 and 10:45-10:55 from the waits.
  assert.deepEqual(b.waiting, [{ what: 'on a', minutes: 25 }, { what: 'a gate job', minutes: 20 }, { what: 'merge lock held by a', minutes: 10 }, { what: 'on human', minutes: 5 }]);
  assert.deepEqual(b.waiting_by_cause, [{ what: 'another role', minutes: 25 }, { what: 'gate', minutes: 20 }, { what: 'merge lock', minutes: 10 }, { what: 'a human', minutes: 5 }]);
});

test('causeOf reads a wait\'s words in order: merge lock, CI, gate, merge-green, review, a human', () => {
  assert.equal(causeOf('waiting on the merge lock'), 'merge lock');
  assert.equal(causeOf("CI's full check on #1409"), 'CI');
  assert.equal(causeOf('gate exit pending, then merge-green'), 'gate');
  assert.equal(causeOf('merge-green running for #12'), 'merge lock');
  assert.equal(causeOf("waiting for Fable's verdict"), 'review');
  assert.equal(causeOf('H222 waits on Johan', ['johan']), 'a human');
  assert.equal(causeOf('waiting for CI checks'), 'CI');
  assert.equal(causeOf('waiting for the full check'), 'CI');
  assert.equal(causeOf('reading the logs'), undefined);
  assert.equal(causeOf('check the task before the review'), 'review');
  assert.equal(causeOf('waiting for a merge'), undefined);
  assert.equal(causeOf('emergency check'), undefined);
});

test("a watched role waits from its watch opening until it closes, and its launcher's mail is not its work", (t) => {
  const f = fixture(t);
  f.at('10:10'); f.event('b', 'wake-enrollment', 'b', 'opened', {});
  f.at('10:20'); f.as('b', () => send(f.s, ['human'], 'Waiter alert', { watcher: true }));
  f.at('10:40'); f.event('b', 'wake-enrollment', 'b', 'closed', {});
  f.at('10:45'); const epoch = f.event('b', 'wake-enrollment', 'b', 'opened', {});
  f.at('10:47'); f.event('b', 'watch-dispatch', 'b', 'exited', { epoch: epoch - 1 }); // an older watch's late word
  f.at('10:50'); f.event('b', 'watch-dispatch', 'b', 'exited', { epoch });
  const b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T11:00:00Z') }).roles[0];
  assert.equal(b.working_minutes, 0);
  assert.deepEqual(b.waiting, [{ what: "its launcher's watch", minutes: 35 }]);
  assert.equal(b.not_running_minutes, 11 * 60 - 35);
});

test('a dormant first blocker is not the cause of a wait the role never wrote to (T2541)', (t) => {
  const f = fixture(t);
  const dormant = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Dormant' }).id));
  f.as('b', () => blockTask(f.s, dormant.id, { kind: 'human', waitingOn: 'human', body: 'which?' }));
  f.at('10:50'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: `${dormant.id} on human`, waiting_source: 'block' });
  f.at('11:20');
  const b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T11:30:00Z') }).roles[0];
  assert.ok(b.waiting_by_cause.every(c => c.what !== 'a human'), JSON.stringify(b.waiting_by_cause));
  assert.ok(b.waiting_by_cause.some(c => c.what === 'unconfirmed: a blocker was open'), JSON.stringify(b.waiting_by_cause));
});

test('a wait over several arms stays confirmed while the role writes to no other task; work elsewhere ends it (T2541)', (t) => {
  const f = fixture(t);
  const asked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Asked' }).id));
  const other = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Other' }).id));
  f.as('b', () => blockTask(f.s, asked.id, { kind: 'human', waitingOn: 'human', body: 'which?' }));
  const w = `${asked.id} on human`;
  f.at('10:05'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' });
  f.at('10:55'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' });
  f.at('11:45'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' });
  let b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T12:30:00Z') }).roles[0];
  assert.ok(!b.waiting_by_cause.some(c => c.what.startsWith('unconfirmed')), JSON.stringify(b.waiting_by_cause));
  f.at('12:00'); f.as('b', () => noteTask(f.s, other.id, 'working'));
  f.at('12:50'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' });
  b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T13:40:00Z') }).roles[0];
  assert.ok(b.waiting_by_cause.some(c => c.what.startsWith('unconfirmed')), JSON.stringify(b.waiting_by_cause));
});

test('firstIdFrom finds the first event at or after a time by bisection, and a long wait over a large events table stays quick (T2568)', (t) => {
  const f = fixture(t);
  const asked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Asked' }).id));
  f.as('b', () => blockTask(f.s, asked.id, { kind: 'human', waitingOn: 'human', body: 'which?' }));
  // 200 000 events from another role stand before everything the role does later: an unbounded scan reads them at every arm and level.
  f.s.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200000)
    INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) SELECT ${f.s.ws},'task','T1','a','note','{}','2026-11-22T10:00:00.000Z' FROM n`);
  const w = `${asked.id} on human`;
  for (let m = 5; m <= 115; m += 5) { f.at(`${String(12 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`); f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' }); }
  assert.ok(firstIdFrom(f.s, '2026-11-22T00:00:00.000Z') <= 1);
  assert.ok(firstIdFrom(f.s, '2026-11-22T10:02:00.000Z') > 200000);
  assert.equal(firstIdFrom(f.s, '2999-01-01T00:00:00.000Z'), f.s.get('SELECT max(id) m FROM events').m + 1);
  mock.timers.reset();
  const began = performance.now();
  const b = timeTable(f.s, { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T15:00:00Z') }).roles[0];
  assert.ok(performance.now() - began < 3000, `took ${performance.now() - began} ms`);
  assert.ok(b.waiting_by_cause.length > 0);
});

test('firstIdFrom never lands after an event at or after the time, even when ids and times are a few ms out of order (T2583)', (t) => {
  const f = fixture(t);
  // 40 events 10 ms apart, with neighbours swapped here and there: the id order is not the time order.
  const base = Date.parse('2026-11-22T10:30:00.000Z'), ins = f.s.db.prepare("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES (?,'task','T1','a','note','{}',?)");
  const order = Array.from({ length: 40 }, (_, i) => i);
  for (const i of [3, 11, 12, 19, 27, 33]) [order[i], order[i + 1]] = [order[i + 1], order[i]];
  for (const i of order) ins.run(f.s.ws, new Date(base + i * 10).toISOString());
  for (let ms = -5; ms <= 405; ms++) {
    const from = new Date(base + ms).toISOString(), first = f.s.get('SELECT min(id) m FROM events WHERE created_at >= ?', from)?.m;
    if (first != null) assert.ok(firstIdFrom(f.s, from) <= first, `from ${from}: ${firstIdFrom(f.s, from)} is after the first event ${first}`);
  }
});

test('how far a carried wait reaches back does not depend on which arm was worked out first (T2583)', (t) => {
  const f = fixture(t);
  const asked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Asked' }).id));
  f.at('10:10'); f.as('b', () => blockTask(f.s, asked.id, { kind: 'human', waitingOn: 'human', body: 'which?' }));
  const w = `${asked.id} on human`;
  // 62 arms five minutes apart, the role writing nothing in between: each carries the block from the one before, but only 50 arms back.
  for (let i = 0; i < 62; i++) {
    const m = 15 + i * 5;
    f.at(`${String(10 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    f.event('b', 'waiter', 'b', 'armed', { waiting_for: w, waiting_source: 'block' });
  }
  const day = { day: '2026-11-22', role: 'b', now: new Date('2026-11-22T17:00:00Z') };
  // Worked out oldest first, as the table does: an older arm's answer must not carry the newest ones past the stop.
  const forward = timeTable(f.s, day).roles[0].waiting_by_cause;
  assert.ok(forward.some(c => c.what.startsWith('unconfirmed')), JSON.stringify(forward));
  assert.ok(forward.some(c => c.what === 'a human'), JSON.stringify(forward));
  // The same store again (every answer remembered) and a fresh one say the same.
  assert.deepEqual(timeTable(f.s, day).roles[0].waiting_by_cause, forward);
  const other = new Store(f.path, 'human'); other.use('team');
  t.after(() => { if (other.db.isOpen) other.close(); });
  assert.deepEqual(timeTable(other, day).roles[0].waiting_by_cause, forward);
});

test('waiter spans without causes cover the same time as the named ones, and work out no cause (T2579)', async (t) => {
  const { waiterSpans } = await import('../dist/stats-time.js');
  const f = fixture(t);
  const task = f.as('b', () => takeTask(f.s, f.as('a', () => addTask(f.s, { title: 'Held', forRole: 'b' })).id));
  f.at('10:15'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: `${task.id} on fable`, expect_minutes: null });
  f.at('11:00'); f.event('b', 'waiter', 'b', 'ended', { reason: 'mail' });
  f.at('11:40'); f.event('b', 'waiter', 'b', 'armed', { waiting_for: null });
  const start = Date.parse('2026-11-22T09:00:00Z'), end = Date.parse('2026-11-22T12:00:00Z');
  const named = waiterSpans(f.s, 'b', start, end), plain = waiterSpans(f.s, 'b', start, end, false);
  assert.ok(named.length >= 2);
  assert.deepEqual(plain.map(({ from, to }) => ({ from, to })), named.map(({ from, to }) => ({ from, to })));
  assert.ok(plain.every((x) => x.cause === ''), 'no cause is looked for');
  const calls = [];
  const get = f.s.get.bind(f.s);
  f.s.get = (sql, ...a) => { calls.push(String(sql)); return get(sql, ...a); };
  waiterSpans(f.s, 'b', start, end, false);
  assert.ok(!calls.some((q) => q.includes('id>=? ORDER BY id LIMIT 1')), 'no bisection per arm');
});

test('the sums for a longer time are the day table\'s, cause by cause, also for a block carried from wait to wait (T3799)', (t) => {
  const f = fixture(t), ids = [0, 1, 2].map((n) => f.as('b', () => takeTask(f.s, f.as('a', () => addTask(f.s, { title: `Work ${n}`, forRole: 'b' })).id)).id);
  const armed = (role, waiting_for, waiting_source) => f.event(role, 'waiter', role, 'armed', { waiting_for, ...(waiting_source ? { waiting_source } : {}) }), ended = (role) => f.event(role, 'waiter', role, 'ended', {});
  const both = `${ids[0]} on human, ${ids[1]} on a`;
  f.as('b', () => noteTask(f.s, ids[0], 'asked'));
  f.at('10:10'); armed('b', both, 'block');
  f.at('11:00'); ended('b'); f.at('11:01'); armed('b', both, 'block'); // carried on: nothing written in between
  f.at('12:00'); ended('b'); f.as('b', () => noteTask(f.s, ids[2], 'other work'));
  f.at('12:40'); armed('b', both, 'block'); // written to another task since: not confirmed
  f.at('13:30'); ended('b'); armed('b', 'CI of the pull request', 'text');
  f.at('14:00'); ended('b'); armed('b', null); f.at('14:05'); armed('a', 'a review', 'text');
  f.at('15:00'); f.event('b', 'waiter', 'b', 'ended', {}); f.at('15:20'); armed('b', `${ids[1]} on a`);
  f.at('16:00');
  const now = new Date(), day = timeTable(f.s, { day: '2026-11-22', now }), start = Date.parse('2026-11-22T00:00:00Z'), worked = { a: 0, b: 0 };
  const sums = timeSums(f.s, ['a', 'b'], start, now.getTime(), (role) => worked[role]++);
  for (const role of ['a', 'b']) {
    const table = day.roles.find((r) => r.role === role), got = sums.get(role);
    assert.deepEqual([got.working, got.not_running], [table.working_minutes, table.not_running_minutes], role);
    assert.deepEqual(Object.fromEntries(got.waiting), Object.fromEntries(table.waiting_by_cause.map((c) => [c.what, c.minutes])), role);
    assert.equal(worked[role], table.working_minutes);
  }
  for (const cause of ['a human', 'unconfirmed: a blocker was open', 'CI', 'nothing named']) assert.ok(sums.get('b').waiting.get(cause) > 0, cause);
});

test('a retirement of the role ends a waiter that never ended: a retired worker is not waiting (T4192)', (t) => {
  const f = fixture(t);
  f.event('c', 'waiter', 'c', 'armed', { waiting_for: 'CI on #70' });
  // Another role's retirement, before c's, ends nothing of c's.
  f.at('10:20'); f.event('human', 'supervisor-replace', 'd', 'retired', { reason: 'ended on purpose' });
  f.at('10:30'); f.event('human', 'supervisor-replace', 'c', 'retired', { reason: 'ended on purpose' });
  const c = timeTable(f.s, { day: '2026-11-22', role: 'c', now: new Date('2026-11-22T11:00:00Z') }).roles[0];
  assert.deepEqual(c.waiting, [{ what: 'CI on #70', minutes: 30 }]);
  assert.equal(c.not_running_minutes, 11 * 60 - 30);
});

test('a waiter never ended of a role with no live waiter, no session and no task is not running: it counts to the role\'s last write (T4322)', (t) => {
  const f = fixture(t);
  f.event('a', 'waiter', 'a', 'armed', { waiting_for: 'merge-green running' });
  f.at('10:10'); f.event('a', 'probe', 'x', 'wrote', {});
  const day = () => timeTable(f.s, { day: '2026-11-22', role: 'a', now: new Date('2026-11-22T14:00:00Z') }).roles[0];
  const dead = day();
  assert.deepEqual(dead.waiting, [{ what: 'merge-green running', minutes: 10 }], 'the waiter counts until the last write, not until now');
  assert.equal(dead.working_minutes, 15);
  assert.equal(dead.not_running_minutes, 14 * 60 - 25, 'the rest of the day is not running');
  // The same waiter with a live beat (this process stands in for it) runs to now, as before.
  touchBeat(f.s, 'a'); t.after(() => dropBeat(f.s, 'a'));
  const live = day();
  assert.equal(live.waiting_minutes, 4 * 60 - 15, 'a live waiter waits from ten to now (14:00), less the fifteen minutes of work');
});

test('a role that holds a task, or has an open session, keeps its never-ended waiter running to now (T4322)', (t) => {
  const f = fixture(t);
  f.event('a', 'waiter', 'a', 'armed', { waiting_for: 'CI on #70' });
  f.as('a', () => takeTask(f.s, addTask(f.s, { title: 'Held work' }).id));
  const held = timeTable(f.s, { day: '2026-11-22', role: 'a', now: new Date('2026-11-22T12:00:00Z') }).roles[0];
  assert.ok(held.waiting_minutes >= 100, 'a role that holds a task is not gone: ' + JSON.stringify(held.waiting));
});

test('a waiter armed on the day and ended by a record after the day keeps its waiting: the later end is a known boundary (T4322)', (t) => {
  const f = fixture(t);
  f.at('22:00'); f.event('a', 'waiter', 'a', 'armed', { waiting_for: 'CI on #70' });
  const day = () => timeTable(f.s, { day: '2026-11-22', role: 'a', now: new Date('2026-11-23T02:00:00Z') }).roles[0];
  // Nothing of the role is running and it ended nowhere yet: abandoned, counted to its last write (the arm itself).
  assert.equal(day().waiting_minutes, 0);
  // Its session's end, recorded the next day at 01:00, is past the report's cutoff but names when it stopped.
  mock.timers.tick(Date.parse('2026-11-23T01:00:00Z') - Date.now());
  f.event('human', 'session', 'a', 'ended', { role: 'a' });
  assert.equal(timeTable(f.s, { day: '2026-11-22', role: 'a', now: new Date('2026-11-23T02:00:00Z') }).roles[0].waiting_minutes, 120,
    'the two hours to the end of the day stay waiting');
});
