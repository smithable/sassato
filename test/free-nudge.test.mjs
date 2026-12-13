import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { inbox } from '../dist/coordination.js';
import { waitForWork } from '../dist/mail-wait.js';
import { addTask, noteTask, takeTask } from '../dist/tasks.js';
import { idleReason } from '../dist/wake.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { markBusy } from '../dist/busy.js';

// T2829: virtual time as in nudge.test.mjs. The quiet nudge is set far out (120 minutes), so only the free nudge shows.
function fixture(t, settings = {}) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-free-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  setWorkspaceSettings(s, { nudge_minutes: 120, nudge_escalate: 'lead', ...settings });
  const clock = { now: () => Date.now(), monotonic: () => Date.now(), sleep: async (ms) => { mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); } };
  const as = (role, fn) => {
    const before = s.actor; s.actor = role;
    let result;
    try { result = fn(); } catch (error) { s.actor = before; throw error; }
    if (result instanceof Promise) return result.finally(() => { s.actor = before; });
    s.actor = before; return result;
  };
  const latest = () => Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n);
  const wait = (role, timeout = 3600) => as(role, () => waitForWork(s, { settle: 0, timeout, since: latest(), nudge: true, clock, stopFile: join(dir, 'stop') }));
  const holds = () => as('b', () => takeTask(s, addTask(s, { title: 'Held' }).id));
  const events = (action) => s.all("SELECT detail FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id='b' AND action=? ORDER BY id", s.ws, action);
  return { s, as, wait, holds, events };
}
const minutes = (from) => (Date.now() - from) / 60_000;

test('a role free for 12 minutes with a task in hand is asked why, again after 10, and the third time the escalation role gets one mail', async (t) => {
  const f = fixture(t);
  f.holds(); f.as('b', () => markBusy(f.s, 'free'));
  const start = Date.now(), first = await f.wait('b');
  assert.equal(first.reason, 'nudge');
  assert.equal(minutes(start), 12);
  assert.equal(first.nudge.count, 1);
  assert.match(first.nudge.text, /marked free for 12 minutes, with T\d+ in hand \(nudge 1 of 2, then lead is told\)/);
  assert.match(first.nudge.text, /sassato idle-reason "why" --as b --workspace team/);
  assert.deepEqual(first.tasks.length, 1, 'it names the one task it holds');
  f.as('b', () => markBusy(f.s, 'busy')); f.as('b', () => markBusy(f.s, 'free')); // the nudged turn's hooks
  const between = Date.now(), second = await f.wait('b');
  assert.equal(second.nudge.count, 2);
  assert.equal(minutes(between), 10, 'repeats every 10 minutes');
  f.as('b', () => markBusy(f.s, 'busy')); f.as('b', () => markBusy(f.s, 'free'));
  assert.equal((await f.wait('b', 1500)).reason, 'timeout', 'the third is a mail, no wake');
  assert.equal(f.events('free-escalated').length, 1);
  const mail = f.as('lead', () => inbox(f.s, { peek: true }));
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /^b has been free for \d+ minutes with T\d+ in hand and answered neither of two nudges/);
  assert.equal(mail[0].urgent, false);
  assert.equal((await f.wait('b', 3000)).reason, 'timeout', 'and nothing more until it goes busy');
  assert.equal(f.events('free').length, 2);
});

test('an idle reason holds the free nudge until something changes for the role, as its own message says (T2903)', async (t) => {
  const f = fixture(t);
  f.holds(); f.as('b', () => markBusy(f.s, 'free'));
  assert.equal((await f.wait('b')).reason, 'nudge');
  f.as('b', () => idleReason(f.s, 'working on the held task'));
  assert.equal((await f.wait('b', 3 * 3600)).reason, 'timeout', 'three hours later, no second nudge');
  assert.equal(f.events('free').length, 1);
  f.as('lead', () => addTask(f.s, { title: 'New', forRole: 'b' }));
  const next = await f.wait('b', 1800);
  assert.notEqual(next.reason, 'timeout', 'a task assigned is a change');
});

test('a busy mark ends the stretch, and a role with no mark is left to the quiet nudge', async (t) => {
  const f = fixture(t);
  f.holds();
  assert.equal((await f.wait('b', 1800)).reason, 'timeout', 'no mark at all');
  f.as('b', () => markBusy(f.s, 'free')); f.as('b', () => markBusy(f.s, 'busy'));
  assert.equal((await f.wait('b', 1800)).reason, 'timeout', 'busy');
  assert.equal(f.events('free').length, 0);
});

test('a role free with nothing in hand is not free-nudged', async (t) => {
  const f = fixture(t);
  f.as('b', () => markBusy(f.s, 'free'));
  assert.equal((await f.wait('b', 1800)).reason, 'timeout');
  assert.equal(f.events('free').length, 0);
});

test('a wait the role recorded holds the nudge for its minutes, at most 10; the interval is a setting', async (t) => {
  const f = fixture(t, { free_nudge_minutes: 3 });
  f.holds(); f.as('b', () => markBusy(f.s, 'free'));
  f.s.actor = 'b'; f.s.event('waiter', 'b', 'armed', { expect_minutes: 30 }); f.s.actor = 'human';
  const start = Date.now(), nudge = await f.wait('b');
  assert.equal(nudge.reason, 'nudge');
  assert.equal(minutes(start), 10, 'held by the wait, capped at 10 minutes, not 3 and not 30');
  assert.throws(() => setWorkspaceSettings(f.s, { free_nudge_minutes: -1 }), /free_nudge_minutes/);
  assert.throws(() => setWorkspaceSettings(f.s, { free_nudge_repeat_minutes: 0 }), /free_nudge_repeat_minutes/);
});

test('a write of its own after a nudge starts the count again', async (t) => {
  const f = fixture(t);
  const held = f.holds(); f.as('b', () => markBusy(f.s, 'free'));
  assert.equal((await f.wait('b')).nudge.count, 1);
  f.as('b', () => noteTask(f.s, held.id, 'on it'));
  const again = Date.now(), second = await f.wait('b');
  assert.equal(second.nudge.count, 1, 'answered: the count restarts');
  assert.equal(minutes(again), 10, 'a write holds it one repeat interval');
});

test('a reason written inside the turn that ends free holds the nudge, with or without hours (T2956)', async (t) => {
  const f = fixture(t);
  f.holds();
  // As a real turn goes: busy, the reason, free.
  f.as('b', () => { markBusy(f.s, 'busy'); idleReason(f.s, 'a heavy job waits in the gate queue', 2); markBusy(f.s, 'free'); });
  assert.equal((await f.wait('b', 90 * 60)).reason, 'timeout', 'no free nudge inside its two hours');
  assert.equal(f.events('free').length, 0);
});

test('a reason with hours holds the free nudge for them across a later turn\'s busy and free marks, and the nudge comes after (T3079)', async (t) => {
  const f = fixture(t), given = Date.now();
  f.holds();
  f.as('b', () => { markBusy(f.s, 'busy'); idleReason(f.s, 'a heavy job waits in the gate queue', 2); markBusy(f.s, 'free'); });
  // An hour later a turn writes a note and a checkpoint, then is free again: the reason's two hours still hold.
  mock.timers.tick(60 * 60_000);
  f.as('b', () => { markBusy(f.s, 'busy'); noteTask(f.s, 'T1', 'still waiting'); markBusy(f.s, 'free'); });
  assert.equal((await f.wait('b', 50 * 60)).reason, 'timeout', 'no free nudge inside the two hours, after a later turn');
  assert.equal(f.events('free').length, 0);
  // Once they run out the role, still free with work, is asked.
  assert.equal((await f.wait('b', 30 * 60)).reason, 'nudge');
  assert.ok(minutes(given) >= 120, `the nudge came after the two hours, at ${minutes(given)} minutes`);
});

test('a plain reason written inside the turn that ends free holds until something changes (T2956)', async (t) => {
  const g = fixture(t);
  g.holds();
  g.as('b', () => { markBusy(g.s, 'busy'); idleReason(g.s, 'waiting for a read'); markBusy(g.s, 'free'); });
  assert.equal((await g.wait('b', 3 * 3600)).reason, 'timeout');
  assert.equal(g.events('free').length, 0);
});

test('with no busy mark before the free mark, a reason from before it does not hold the nudge (T2956)', async (t) => {
  const f = fixture(t);
  f.holds();
  f.as('b', () => { idleReason(f.s, 'an old reason, written before any busy mark'); markBusy(f.s, 'free'); });
  assert.equal((await f.wait('b')).reason, 'nudge');
});
