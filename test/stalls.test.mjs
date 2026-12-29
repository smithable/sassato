import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { acknowledge, heartbeat, inbox, registerSession, send } from '../dist/coordination.js';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { getCheckpoint } from '../dist/checkpoints.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { waitForWork } from '../dist/mail-wait.js';
import { addTask, takeTask, noteTask, submitTask, doneTask, updateTask, addDependency, removeDependency, releaseTask } from '../dist/tasks.js';
import { findStalls, tellStalls } from '../dist/stalls.js';
import { tookSince } from '../dist/kinds.js';
import { context, renderContext } from '../dist/coordination.js';
import { setPace, setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { idleReason } from '../dist/wake.js';
import { requestStop } from '../dist/control.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { launchLockPath } from '../dist/launch-admission.js';
import { processIdentity } from '../dist/coordination.js';

// T1800 part 2: virtual time, as in nudge.test.mjs.
const HOUR = 3_600_000;
function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-stalls-'));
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
  const wait = (role, timeout = 600) => as(role, () => waitForWork(s, { settle: 0, timeout, since: latest(), nudge: true, clock, stopFile: join(dir, 'stop') }));
  // A waiter armed and never ended: the role counts as running from here.
  const running = (role) => as(role, () => s.tx(() => s.event('waiter', role, 'armed', { since: 0 })));
  const later = (hours) => mock.timers.tick(hours * HOUR);
  const keys = () => findStalls(s, Date.now()).map((x) => x.key);
  const doing = (role, title) => as(role, () => { const task = takeTask(s, addTask(s, { title }).id); noteTask(s, task.id, 'started'); return task.id; });
  const mail = (role = 'lead', start = 'Standing still') => as(role, () => inbox(s, { peek: true })).filter((m) => m.body.includes(start));
  return { s, as, wait, running, later, keys, doing, mail };
}

/** The SQL of one stall look. */
function asked(s) {
  const found = [], own = { all: s.all, get: s.get };
  for (const op of ['all', 'get']) s[op] = function (sql, ...params) { found.push(sql); return own[op].call(this, sql, ...params); };
  try { findStalls(s, Date.now()); } finally { delete s.all; delete s.get; }
  return found;
}

test('a stall look reads mail and session ends once for all roles, and more tasks ready or in progress, mail and session ends ask no more (T6688)', (t) => {
  const f = fixture(t);
  f.doing('b', 'Held'); f.running('b'); f.running('c'); f.running('lead');
  const add = (n) => { for (let i = 0; i < n; i++) {
    const { id } = f.as('lead', () => addTask(f.s, { title: `Ready ${Math.random()}`, forRole: 'c' }));
    f.as('c', () => { takeTask(f.s, id); releaseTask(f.s, id, 'later'); });
    const held = f.doing('b', `Held ${Math.random()}`);
    for (const task of [id, held]) f.as('lead', () => send(f.s, ['b'], 'About it', { task }));
    f.as('b', () => send(f.s, ['lead'], 'On it', { task: held }));
    f.s.event('session', String(900 + i), 'ended', { role: i % 2 ? 'b' : 'lead' });
  } };
  add(20); f.later(30); const few = asked(f.s); add(40); f.later(30); const many = asked(f.s);
  assert.equal(many.length, few.length);
  assert.equal(many.filter((sql) => /entity='session' AND action IN/.test(sql)).length, 1, 'the session ends of all roles are read once');
  assert.equal(many.filter((sql) => /FROM messages WHERE workspace_id=\? AND task_id/.test(sql)).length, 1, 'and so is the mail about all doing tasks');
  const released = many.find((sql) => /action='released'/.test(sql));
  assert.match(f.s.all(`EXPLAIN QUERY PLAN ${released}`, f.s.ws, '["T1"]', 'c', '2026').map((r) => r.detail).join(' | '), /event_entity \(workspace_id=\? AND entity=\? AND entity_id=\?\)/);
});

test('roles that wrote nothing for long share one walk back through the log, and their last write counts from when it was (T6688)', (t) => {
  const f = fixture(t);
  for (const role of ['b', 'c']) { f.as('lead', () => addTask(f.s, { title: `For ${role}`, forRole: role })); f.running(role); }
  f.later(3);
  f.as('b', () => send(f.s, ['lead'], 'My last write')); f.as('c', () => send(f.s, ['lead'], 'Mine'));
  // What another role wrote since, and what c only read and renewed: no write of its own.
  f.s.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) SELECT ${f.s.ws},'task','T1',CASE i%3 WHEN 0 THEN 'c' ELSE 'a' END,CASE i%3 WHEN 0 THEN 'renewed' ELSE 'note' END,'{}','${new Date().toISOString()}' FROM n`);
  const idle = () => f.keys().filter((key) => key.startsWith('idle:'));
  f.later(1); assert.deepEqual(idle(), [], 'three hours ready, one hour since the last write');
  f.later(1); assert.deepEqual(idle(), ['idle:b', 'idle:c']);
  // Steps of 2000, 4000 and 8000 events reach the start of the log; one walk for each role would be six.
  assert.equal(asked(f.s).filter((sql) => /GROUP BY actor/.test(sql)).length, 3);
  f.as('c', () => send(f.s, ['lead'], 'Back')); assert.deepEqual(idle(), ['idle:b']);
});

test('what a role claimed since its session began is searched from about that time, and is found where ids and times disagree (T6688)', (t) => {
  const f = fixture(t), row = (actor, id, at) => f.s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'task',?,?,'claimed','{}',?)", f.s.ws, id, actor, new Date(at).toISOString());
  const start = Date.now(), began = start + 26 * HOUR, since = new Date(began).toISOString();
  for (let i = 0; i < 500; i++) row('c', 'T7', start + i * 1000);
  const froms = [], get = f.s.get;
  f.s.get = function (sql, ...params) { if (/action='claimed'/.test(sql)) froms.push(params[3]); return get.call(this, sql, ...params); };
  t.after(() => { delete f.s.get; });
  assert.equal(tookSince(f.s, 'c', since), undefined, 'what it claimed before does not count');
  assert.ok(froms[0] >= 500, `began at ${froms[0]}`);
  // A claim just after the start, written before events of a clock that had been set back ten hours.
  row('c', 'T8', began + 1); for (let i = 30; i > 0; i--) row('a', 'T9', began - i * HOUR / 3);
  const fresh = new Store(f.s.path ?? f.s.db.location(), 'human'); fresh.use('team'); t.after(() => { if (fresh.db.isOpen) fresh.close(); });
  assert.equal(tookSince(fresh, 'c', since), 'T8'); assert.equal(tookSince(f.s, 'c', since), 'T8');
});

test('a doing task with no write for the stall time is found, counting only the time its owner ran', (t) => {
  const f = fixture(t);
  const task = f.doing('b', 'Held');
  f.later(6);
  assert.deepEqual(f.keys(), [], 'its owner never ran');
  f.running('b');
  f.later(3);
  assert.deepEqual(f.keys(), []);
  f.later(2);
  assert.deepEqual(f.keys(), [task]);
  f.as('b', () => noteTask(f.s, task, 'still on it'));
  assert.deepEqual(f.keys(), [], 'a write ends it');
  f.later(5);
  assert.deepEqual(f.keys(), [task]);
  f.as('b', () => send(f.s, ['a'], 'one question about it', { task }));
  assert.deepEqual(f.keys(), [], 'so does a mail about the task');
});

test('quiet hours are not counted, and nothing is mailed inside them', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', quiet_hours: { from: '11:00', to: '14:00', zone: 'UTC' } });
  const task = f.doing('b', 'Held');
  f.running('b');
  f.later(6);
  assert.deepEqual(f.keys(), [], '16:00: one hour before and two after the quiet hours');
  f.later(1);
  assert.deepEqual(f.keys(), [task]);
  f.later(19);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 0, '12:00 the next day is quiet');
  f.later(3);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 1);
});

test('one mail names all that stands still, each item once in 24 hours, and is not the sender’s write', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  const held = f.doing('b', 'Held');
  const review = f.as('a', () => { const task = takeTask(f.s, addTask(f.s, { title: 'Reviewed' }).id); submitTask(f.s, task.id, 'please'); return task.id; });
  f.running('b');
  f.later(25);
  f.as('lead', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 0, 'the recipient’s own waiter does not look');
  const writes = () => f.s.all("SELECT 1 FROM events WHERE workspace_id=? AND actor='c' AND entity='message' AND json_extract(detail,'$.watcher') IS NOT 1", f.s.ws).length;
  f.as('c', () => saveCheckpoint(f.s, { current: 'x', next: 'y', notes: 'z', expect: 0 }));
  f.as('c', () => tellStalls(f.s, Date.now()));
  f.as('a', () => tellStalls(f.s, Date.now()));
  assert.ok(!f.as('c', () => getCheckpoint(f.s)).own_changes_since, 'the mail does not age the sender’s checkpoint');
  assert.equal(f.mail().length, 1);
  assert.match(f.mail()[0].body, new RegExp(`^Standing still \\(2\\):\\n- ${held} \\(b\\): doing, no write on it for 4 h\\n- ${review} \\(a\\): in review for 24 h$`));
  assert.equal(writes(), 0);
  f.later(23);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 1);
  f.later(2);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 2);
});

test('a waiter told to stop mails nothing; another still does', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  f.as('human', () => requestStop(f.s, ['c']));
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 0);
  f.as('a', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 1);
});

test('one waiter looks per 5-minute mark (T2579)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  const marks = () => f.s.all("SELECT actor,action FROM events WHERE entity='stall' AND entity_id LIKE 'look:%' ORDER BY id").map((e) => `${e.actor}:${e.action}`);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.as('a', () => tellStalls(f.s, Date.now())), undefined, 'after a finished look no busy');
  assert.deepEqual(marks(), ['c:taken', 'c:looked'], 'the second waiter spent nothing on the look');
  assert.equal(f.mail().length, 1);
  // The next mark is looked at again, by whoever comes first.
  f.later(1);
  f.as('a', () => tellStalls(f.s, Date.now()));
  assert.deepEqual(marks(), ['c:taken', 'c:looked', 'a:taken', 'a:looked']);
});

test('a waiter that finds a mark held and unfinished is told to look again (T2579)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  // c took the mark and has not passed it on yet (a look in progress).
  f.as('c', () => f.s.tx(() => f.s.event('stall', `look:${Math.floor(Date.now() / 300000)}`, 'taken', {})));
  assert.equal(f.as('a', () => tellStalls(f.s, Date.now())), 'busy');
  f.as('c', () => f.s.tx(() => f.s.event('stall', `look:${Math.floor(Date.now() / 300000)}`, 'passed', {})));
  assert.equal(f.as('a', () => tellStalls(f.s, Date.now())), undefined);
  assert.equal(f.mail().length, 1, 'the stall is told once the mark is passed on');
});

test('quiet hours may cross midnight', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { quiet_hours: { from: '12:00', to: '06:00', zone: 'UTC' } });
  const task = f.doing('b', 'Held');
  f.running('b');
  f.later(12);
  assert.deepEqual(f.keys(), [], 'under the open hours the window leaves');
  f.later(36);
  assert.deepEqual(f.keys(), [task]);
});

test('nothing is mailed without an escalation role', (t) => {
  const f = fixture(t);
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.s.all("SELECT 1 FROM events WHERE entity='stall'").length, 0);
});

test('idle with ready work for 2 h, and the same idle reason three times running', (t) => {
  const f = fixture(t);
  const task = f.as('a', () => addTask(f.s, { title: 'For b', forRole: 'b' }));
  f.running('b');
  f.later(1);
  assert.deepEqual(f.keys(), []);
  f.later(2);
  assert.deepEqual(f.keys(), ['idle:b']);
  assert.match(findStalls(f.s, Date.now())[0].text, new RegExp(`b: idle for 2 h with ready work \\(${task.id}\\)`));
  for (const reason of ['waiting for the gate', 'Waiting for the  gate', 'waiting for the gate']) {
    assert.ok(!f.keys().includes('reason:b'));
    f.as('b', () => f.s.tx(() => f.s.event('nudge', 'b', 'sent', { count: 1 })));
    f.later(0.25);
    f.as('b', () => idleReason(f.s, reason));
  }
  assert.ok(f.keys().includes('reason:b'));
  // A nudge still waiting for its answer changes nothing; a second one unanswered ends the run.
  f.as('b', () => f.s.tx(() => f.s.event('nudge', 'b', 'sent', { count: 1 })));
  assert.ok(f.keys().includes('reason:b'));
  f.as('b', () => f.s.tx(() => f.s.event('nudge', 'b', 'sent', { count: 2 })));
  assert.ok(!f.keys().includes('reason:b'));
});

test('ready work counts from when it was freed, not from an edit', (t) => {
  const f = fixture(t);
  const first = f.as('a', () => addTask(f.s, { title: 'First', forRole: 'a' })).id;
  const then = f.as('a', () => addTask(f.s, { title: 'Then', forRole: 'b' })).id;
  f.as('a', () => addDependency(f.s, then, first));
  f.running('b');
  f.later(5);
  f.as('a', () => { takeTask(f.s, first); doneTask(f.s, first); });
  assert.ok(!f.keys().includes('idle:b'), 'freed a moment ago');
  f.later(3);
  f.as('a', () => updateTask(f.s, then, { title: 'Then, retitled', version: f.s.task(then).version }));
  assert.ok(f.keys().includes('idle:b'));
  f.as('a', () => removeDependency(f.s, then, first));
  assert.ok(f.keys().includes('idle:b'), 'removing a finished prerequisite frees nothing');
});

test('a finished prerequisite that is then removed still counts from when it finished', (t) => {
  const f = fixture(t);
  const first = f.as('a', () => addTask(f.s, { title: 'First', forRole: 'a' })).id;
  const then = f.as('a', () => addTask(f.s, { title: 'Then', forRole: 'b' })).id;
  f.as('a', () => addDependency(f.s, then, first));
  f.running('b');
  f.later(5);
  f.as('a', () => { takeTask(f.s, first); doneTask(f.s, first); });
  f.as('a', () => removeDependency(f.s, then, first));
  assert.ok(!f.keys().includes('idle:b'), 'freed a moment ago');
  f.later(3);
  assert.ok(f.keys().includes('idle:b'));
});

test('a waiter that returns at once still looks when the mark has passed', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', nudge_minutes: 0 });
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  const clock = { now: () => Date.now(), monotonic: () => Date.now(), sleep: async (ms) => { mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); } };
  const since = Number(f.s.get('SELECT max(id) n FROM events').n);
  // Armed just before a mark, with mail arriving just after it: the first look at the mail is past the mark.
  mock.timers.tick(5 * 60_000 - (Date.now() % (5 * 60_000)) - 1000);
  let sent = false;
  const sleep = async () => { if (!sent) { sent = true; mock.timers.tick(2000); f.as('a', () => send(f.s, ['c'], 'now', { urgent: true })); } await new Promise(setImmediate); };
  await f.as('c', () => waitForWork(f.s, { settle: 0, timeout: 60, since, nudge: true, clock: { ...clock, sleep }, stopFile: '/nonexistent' }));
  assert.equal(f.mail().length, 1);
});

test('a waiter that asks for nudges looks, and another role’s waiter does not wake for it', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', nudge_minutes: 0 });
  f.doing('b', 'Held');
  f.running('b');
  f.later(5);
  assert.equal((await f.wait('c')).reason, 'timeout');
  assert.equal(f.mail().length, 1);
});

test('the pace sets the nudge and the stall time; a human or a named role sets it', async (t) => {
  const f = fixture(t);
  assert.equal(workspaceSettings(f.s).pace, 'normal');
  assert.throws(() => f.as('lead', () => setPace(f.s, 'high')), /Only a human or a role in pace_setters/);
  setWorkspaceSettings(f.s, { pace_setters: ['lead'], nudge_escalate: 'lead' });
  assert.throws(() => f.as('b', () => setPace(f.s, 'high')), /pace_setters/);
  for (const role of ['b', 'lead']) assert.throws(() => f.as(role, () => setWorkspaceSettings(f.s, { pace_setters: ['b'] })), /human/i, 'only a human names the setters');
  assert.ok(!renderContext(f.as('b', () => context(f.s, { brief: true }))).includes('pace:'), 'the default is not shown');
  f.as('lead', () => setPace(f.s, 'high'));
  assert.match(renderContext(f.as('b', () => context(f.s, { brief: true }))), /pace: high · nudge=after 5 min, 3 · stall_after=2 h/);

  const task = f.doing('b', 'Held');
  const spare = f.as('a', () => addTask(f.s, { title: 'Spare', spare: true })).id;
  const start = Date.now();
  for (const count of [1, 2, 3]) {
    const woke = await f.wait('b', 1000);
    assert.match(woke.nudge.text, new RegExp(`nudge ${count} of 3`));
    assert.match(woke.nudge.text, new RegExp(`Spare: ${spare}\\.`));
  }
  assert.ok(Date.now() - start < 20 * 60_000, 'every five minutes');
  await f.wait('b', 600);
  const escalated = f.as('lead', () => inbox(f.s, { peek: true })).filter((m) => m.body.startsWith('b has written nothing'));
  assert.match(escalated[0].body, /^b has written nothing for 20 minutes and answered none of 3 nudges/);
  f.running('b');
  f.later(2);
  assert.ok(f.keys().includes(task), 'two hours at high pace');

  f.as('lead', () => setPace(f.s, 'low'));
  f.as('a', () => noteTask(f.s, takeTask(f.s, addTask(f.s, { title: 'Quiet' }).id).id, 'started'));
  const low = Date.now();
  assert.match((await f.wait('a', 3000)).nudge.text, /nudge 1 of 1/);
  assert.ok(Date.now() - low >= 30 * 60_000);
});

test('a waiter whose stalls another told meanwhile leaves without looking again under the write lock', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  f.doing('b', 'Held');
  f.running('b');
  f.later(25);
  let looks = 0;
  // The other waiter tells between this one's look and its write.
  f.s.snapshot = (fn) => {
    delete f.s.snapshot;
    const seen = f.s.snapshot(fn);
    f.as('c', () => tellStalls(f.s, Date.now()));
    // A look lists the workspace's rows with all(); the early way out asks with get() alone.
    const all = f.s.all.bind(f.s);
    f.s.all = (...args) => { looks++; return all(...args); };
    return seen;
  };
  f.as('a', () => tellStalls(f.s, Date.now()));
  delete f.s.all;
  assert.equal(f.mail().length, 1);
  assert.equal(looks, 0);
});

// T2225: a role with no waiter is never nudged, so another role's look reports it once the nudges' time has passed.
test('a silent role with no waiter is found after its nudges would have run out, and a write or a waiter ends it (T2225)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  const ended = (reason = 'timeout') => f.as('b', () => f.s.tx(() => f.s.event('waiter', 'b', 'ended', { reason })));
  const armed = (idle = 50) => f.as('b', () => f.s.tx(() => f.s.event('waiter', 'b', 'armed', { idle_minutes: idle })));
  const silent = () => f.keys().includes('silent:b');
  armed(); ended();
  f.later(0.5);
  assert.equal(silent(), false, 'the nudges have not run out');
  f.later(0.5);
  assert.equal(silent(), true, 'an hour after its waiter ended, with no write');
  f.as('b', () => noteTask(f.s, addTask(f.s, { title: 'Own work' }).id, 'a write'));
  assert.equal(silent(), false, 'a write ends it');
  f.later(2);
  assert.equal(silent(), true);
  f.later(0);
  armed();
  assert.equal(silent(), false, 'a waiter running again ends it');
  f.later(1);
  assert.equal(silent(), false, 'a live waiter is nudged by itself');
  f.later(2);
  assert.equal(silent(), true, 'a waiter armed long ago with no end is gone (a reboot)');
});

test('a silent role is mailed once in 24 hours, and not when its wake ended on a stop or it has been gone a week (T2225)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
  for (const role of ['a', 'b']) { waiter(role, 'armed', { idle_minutes: 50 }); waiter(role, 'ended', { reason: 'timeout' }); }
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  const first = f.mail().filter((m) => m.body.includes('silent:') || m.body.includes("silent since"));
  assert.equal(first.length, 1);
  assert.match(first[0].body, /a: silent since/);
  assert.match(first[0].body, /b: silent since/);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 1, 'once in 24 hours');
  f.later(25);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail().length, 2, 'and again the next day');
  waiter('b', 'armed', { idle_minutes: 50 }); waiter('b', 'ended', { reason: 'stop' });
  f.later(5);
  assert.equal(f.keys().includes('silent:b'), false, 'a wake that ended on a stop');
  f.later(24 * 8);
  assert.equal(f.keys().includes('silent:a'), false, 'no waiter for a week is retired');
});

test('a live long-running or unreadable modern waiter is not reported silent (T3696)', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  const arm = (identity) => f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity, beat: true, idle_minutes: 50 }));
  arm(processIdentity(process.pid));
  f.later(4);
  assert.equal(f.keys().includes('silent:b'), false, 'the same process is still waiting');
  arm(null);
  f.later(4);
  assert.equal(f.keys().includes('silent:b'), false, 'missing identity cannot prove death');
});

test('the chain setting reads as a list or as the one role older records hold, and the two stay one setting (T2227)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  assert.equal(workspaceSettings(f.s).nudge_escalate, 'lead');
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  assert.equal(workspaceSettings(f.s).nudge_escalate, 'lead');
  setWorkspaceSettings(f.s, { nudge_escalate: 'b' });
  assert.equal(workspaceSettings(f.s).nudge_chain, undefined, 'naming one role replaces the list');
  assert.equal(workspaceSettings(f.s).nudge_escalate, 'b');
  setWorkspaceSettings(f.s, { nudge_chain: [] });
  assert.equal(workspaceSettings(f.s).nudge_escalate, null, 'an empty list is nobody');
  assert.throws(() => setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'lead'] }), /different role names/);
  assert.throws(() => setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'nobody'] }));
});

test('a silent first role is reported to the next, and the others still go to the first (T2227)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
  for (const role of ['lead', 'b']) { waiter(role, 'armed', { idle_minutes: 50 }); waiter(role, 'ended', { reason: 'timeout' }); }
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.match(f.mail('lead')[0].body, /b: silent since/);
  assert.doesNotMatch(f.mail('lead')[0].body, /lead: silent/, 'never its own silence');
  assert.match(f.mail('a')[0].body, /lead: silent since/);
  assert.doesNotMatch(f.mail('a')[0].body, /b: silent/);
  // The last role's own waiter does not mail itself, and the other groups still go.
  f.later(25);
  f.as('a', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a').length, 1, 'a sends nothing to itself');
  assert.equal(f.mail('lead').length, 2, 'what is for the first role goes on from the last');
});

test('a report the first role neither acknowledges nor writes after goes on to the next, once (T2227)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
  waiter('b', 'armed', { idle_minutes: 50 }); waiter('b', 'ended', { reason: 'timeout' });
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('lead').length, 1);
  f.later(0.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a').length, 0, 'not before the nudges would have run out (45 minutes)');
  f.later(0.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.match(f.mail('a', 'Not acknowledged by')[0].body, /Not acknowledged by lead \(M\d+\), so it goes on to you:\nStanding still \(1\):\n- b: silent since/);
  f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(1);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a', 'Not acknowledged by').length, 1, 'once');
  f.later(25);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a', 'Not acknowledged by').length, 1, 'not again for the same role the next day, which is told again by the first hop');
});

test('a write by the first role answers the reports before it, not the one after, and is read once for all of them (T5228)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const silent = (role) => { for (const [action, detail] of [['armed', { idle_minutes: 50 }], ['ended', { reason: 'timeout' }]]) f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail))); };
  silent('b');
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(0.1);
  f.as('lead', () => noteTask(f.s, addTask(f.s, { title: 'Own work' }).id, 'writing'));
  f.later(0.1);
  f.as('c', () => f.s.tx(() => f.s.event('nudge', 'd', 'escalated', { to: 'lead', mail: Number(send(f.s, ['lead'], 'd has written nothing', { watcher: true }).id.slice(1)) })));
  f.later(1);
  const get = f.s.get.bind(f.s); let reads = 0;
  f.s.get = (sql, ...values) => { if (/SELECT created_at FROM events WHERE workspace_id=\? AND id>\? AND actor=\?/.test(sql) && values[2] === 'lead') reads++; return get(sql, ...values); };
  f.as('c', () => tellStalls(f.s, Date.now()));
  delete f.s.get;
  const on = f.mail('a', 'Not acknowledged by lead');
  assert.equal(on.length, 1);
  assert.match(on[0].body, /d has written nothing/);
  assert.equal(reads, 2, 'once for the look and once again inside the write');
});

test('an acknowledgement, or a write by the first role, keeps the report where it is (T2227)', (t) => {
  for (const answer of ['ack', 'write']) {
    const f = fixture(t);
    setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
    const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
    waiter('b', 'armed', { idle_minutes: 50 }); waiter('b', 'ended', { reason: 'timeout' });
    f.later(1.5);
    f.as('c', () => tellStalls(f.s, Date.now()));
    const id = f.mail('lead')[0].id;
    f.later(0.5);
    if (answer === 'ack') f.as('lead', () => acknowledge(f.s, id));
    else f.as('lead', () => noteTask(f.s, addTask(f.s, { title: 'Own work' }).id, 'writing'));
    f.later(1);
    f.as('c', () => tellStalls(f.s, Date.now()));
    assert.equal(f.mail('a', 'Not acknowledged by').length, 0, answer);
    mock.timers.reset();
  }
});

test('a report waits out quiet hours before it goes on, and a chain of one has nowhere to go (T2227)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead'] });
  const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
  waiter('b', 'armed', { idle_minutes: 50 }); waiter('b', 'ended', { reason: 'timeout' });
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(3);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a', 'Not acknowledged by').length, 0, 'nobody after the only role');
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'], quiet_hours: { from: '11:00', to: '14:00', zone: 'UTC' } });
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a', 'Not acknowledged by').length, 0, 'inside the quiet hours (14:30 UTC is after them, so only the time that counts)');
});

test('a chain of three goes on hop by hop, and never to the role the report is about (T2227)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a', 'b'] });
  const waiter = (role, action, detail) => f.as(role, () => f.s.tx(() => f.s.event('waiter', role, action, detail)));
  waiter('b', 'armed', { idle_minutes: 50 }); waiter('b', 'ended', { reason: 'timeout' });
  f.later(1.5);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('lead').length, 1, 'the report about b goes to the first role');
  f.later(1);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('a', 'Not acknowledged by lead').length, 1, 'hop one');
  assert.equal(f.mail('b', 'Not acknowledged').length, 0, 'never back to b itself');
  f.later(1);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('b', 'Not acknowledged').length, 0, 'b is what it is about, so the chain ends at a');
  assert.equal(f.mail('a', 'Not acknowledged by lead').length, 1, 'once');
});

test('a heartbeating session gone quiet is told itself first, then the chain one role per step, and those told hear when it is back (T2419)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  // A process the provider check takes for codex, as the fixture's registry holds it.
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: child.pid }));
  const own = () => f.mail('b', 'Your session (').length, told = (to) => f.mail(to, 'Session of b (').filter((m) => !m.body.includes('running again')).length, back = (to) => f.mail(to, 'Session of b (').filter((m) => m.body.includes('running again')).length;
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(2);
  f.as('b', () => heartbeat(f.s, 'x'));
  f.later(0.4); look();
  assert.equal(own(), 0, 'twenty-four minutes is within the time');
  f.later(0.2); look(); look();
  assert.equal(own(), 1, 'the session itself is told first, once');
  assert.match(f.mail('b', 'Your session (')[0].body, /^Your session \(S\d+, pid \d+\) has a heartbeat that went quiet: last seen 2026-11-22T12:00:00/);
  assert.equal(told('lead') + told('a'), 0, 'the chain waits for the session to answer');
  f.later(0.2); look();
  assert.equal(told('lead'), 0, 'not before the step has passed');
  f.later(0.1); f.as('lead', () => tellStalls(f.s, Date.now()));
  assert.equal(told('lead'), 0, 'a role is never mailed by its own look: another waiter sends it');
  look(); look();
  assert.equal(told('lead'), 1, 'then the first of the chain, once');
  const m = f.mail('lead', 'Session of b (')[0];
  assert.match(m.body, /^Session of b \(S\d+, pid \d+\) is marked running but its heartbeat is quiet: last seen 2026-11-22T12:00:00.*its own session was mailed first/);
  assert.ok(m.urgent || m.urgency >= 5, 'urgent');
  assert.equal(told('a'), 0, 'the second role waits its step');
  f.later(0.3); f.as('lead', () => tellStalls(f.s, Date.now())); look();
  assert.equal(told('a'), 1, 'then the next role, once, whichever role looks');
  assert.equal(told('lead'), 1, 'and the first one is not mailed twice');
  f.later(5); look();
  assert.equal(own() + told('lead') + told('a'), 3, 'nobody is told again while it stays quiet');
  f.as('b', () => heartbeat(f.s, 'x')); look(); look();
  assert.equal(back('lead') + back('a'), 2, 'those told hear that it is back, once');
  assert.equal(back('b' ), 0, 'the session is not told about itself');
  f.later(1); look();
  assert.equal(own(), 2, 'quiet again: told again from the first step');
});

test('a replacement session after a stale-session warning gives those told the running-again mail, once (T2431)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const kids = [1, 2].map(() => spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' }));
  t.after(() => { for (const k of kids) k.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: kids[0].pid }));
  const back = (to) => f.mail(to, 'Session of b (').filter((m) => m.body.includes('running again')).length;
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(0.4); f.as('b', () => heartbeat(f.s, 'x')); f.later(0.6); look(); look();
  f.later(0.3); f.as('lead', () => tellStalls(f.s, Date.now())); look();
  assert.equal(f.mail('lead', 'Session of b (').length, 1, 'the first of the chain was told');
  kids[0].kill(); await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'y', pid: kids[1].pid, replace: true }));
  look(); look();
  assert.equal(back('lead'), 0, 'no watch yet (T2456): not running again');
  f.as('b', () => heartbeat(f.s, 'y')); look(); look();
  assert.equal(back('lead'), 1, 'the one told hears that a new session is running, once');
  assert.equal(back('a'), 0, 'one the chain never reached is not mailed');
  assert.equal(back('b'), 0, 'the role is not told about itself');
});

test('a replacement that goes quiet itself keeps the recipients of the earlier warning for its recovery mail (T2431)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const kids = [1, 2].map(() => spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' }));
  t.after(() => { for (const k of kids) k.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: kids[0].pid }));
  const back = (to) => f.mail(to, 'Session of b (').filter((m) => m.body.includes('running again')).length;
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(0.4); f.as('b', () => heartbeat(f.s, 'x')); f.later(0.6); look(); look();
  f.later(0.3); f.as('lead', () => tellStalls(f.s, Date.now())); look();
  kids[0].kill(); await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'y', pid: kids[1].pid, replace: true }));
  f.as('b', () => heartbeat(f.s, 'y')); f.later(0.6); look(); look(); // the replacement is quiet in its turn: its own warning is now the latest record
  assert.equal(back('lead'), 0, 'nothing yet');
  f.as('b', () => heartbeat(f.s, 'y')); look(); look();
  assert.equal(back('lead'), 1, 'the one the earlier warning told still hears, once');
});

test('a Codex session that never heartbeats is told it has no watch, as a quiet one is (T2440)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: child.pid }));
  const own = () => f.mail('b', 'Your session (').length, told = (to) => f.mail(to, 'Session of b (').length;
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(0.4); look();
  assert.equal(own(), 0, 'twenty-four minutes after its start is within the time');
  f.later(0.2); look(); look();
  assert.equal(own(), 1, 'it is told first, once');
  assert.match(f.mail('b', 'Your session (')[0].body, /has no watch running for it \(no heartbeat since it started\): last seen 2026-11-22T/);
  f.later(0.3); f.as('lead', () => tellStalls(f.s, Date.now())); look(); look();
  assert.equal(told('lead'), 1, 'then the first of the chain, with the same reason');
  assert.match(f.mail('lead', 'Session of b (')[0].body, /no watch is running for it/);
  f.as('b', () => heartbeat(f.s, 'x')); look();
  assert.equal(f.mail('lead', 'running again').length, 1, 'a watch that starts beating is heard as back');
});

test('a Codex session that never heartbeated and whose process is gone is named, and answering without a watch is not running again (T2456)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const kids = [1, 2].map(() => spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' }));
  t.after(() => { for (const k of kids) k.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  // (2) quiet and unwatched: told; it answers (last seen moves, still no heartbeat or watch): the chain does not hear running again.
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: kids[0].pid }));
  f.later(0.6); look(); look();
  assert.equal(f.mail('b', 'Your session (').length, 1);
  f.s.run('UPDATE sessions SET last_seen_at=? WHERE workspace_id=? AND role=?', new Date(Date.now()).toISOString(), f.s.ws, 'b');
  look(); look();
  assert.equal(f.mail('lead', 'running again').length, 0, 'it still has no watch');
  // (1) its process goes without an end: gone, told at once though it never beat.
  kids[0].kill(); await new Promise((done) => setTimeout(done, 300));
  f.later(0.3); f.as('lead', () => tellStalls(f.s, Date.now())); look(); look();
  assert.match(f.mail('lead', 'Session of b (')[0].body, /is gone without ending/, 'the chain hears gone, not no watch');
});

test('a Claude session that never heartbeats is never named (T2440)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-claude-'));
  writeFileSync(join(dir, 'claude.js'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(dir, 'claude.js')], { stdio: 'ignore' });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'claude', external_id: 'y', pid: child.pid }));
  f.later(2); f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('b', 'Your session (').length + f.mail('lead', 'Session of b (').length, 0, 'no heartbeat, claude: nobody is told');
});

test('a Codex session whose launch-watch runs is watched: no warning; the warning returns when the watch is gone (T2460)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: child.pid }));
  const id = Number(f.s.get("SELECT id FROM sessions WHERE workspace_id=? AND role='b' ORDER BY id DESC LIMIT 1", f.s.ws).id);
  const lock = launchLockPath(f.s, 'b');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, identity: processIdentity(process.pid), token: 'k', phase: 'native' }));
  f.s.event('wake-enrollment', 'b', 'opened', { session: id, thread: 'x' });
  const own = () => f.mail('b', 'Your session (').length;
  const look = () => f.as('c', () => tellStalls(f.s, Date.now()));
  f.later(0.8); look(); look();
  assert.equal(own(), 0, 'a running launch-watch with an open enrollment for this session is a watch');
  rmSync(lock);
  look();
  assert.equal(own(), 1, 'the watch gone (no launcher lock): warned');
  f.later(0.3); look();
  assert.equal(f.mail('lead', 'Session of b (').length, 1, 'the next in the chain is told');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, identity: processIdentity(process.pid), token: 'k', phase: 'native' }));
  look();
  assert.equal(f.mail('lead', 'running again').length, 1, 'a launch-watch that starts after the warning is heard as back');
});

test('T2644: a standing task its role released today is not ready work for it until tomorrow', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { quiet_hours: { from: '03:00', to: '04:00', zone: 'UTC' } });
  const standing = f.as('a', () => addTask(f.s, { title: 'Daily', forRole: 'b' }));
  const fresh = f.as('a', () => addTask(f.s, { title: 'Never taken', forRole: 'b' }));
  f.running('b');
  f.as('b', () => { takeTask(f.s, standing.id); noteTask(f.s, standing.id, 'the day\'s result'); releaseTask(f.s, standing.id, 'done for today'); });
  f.later(3);
  const text = () => findStalls(f.s, Date.now()).map((x) => x.text).join('\n');
  assert.match(text(), new RegExp(`ready work \\(${fresh.id}\\)`), 'a task never taken counts, the released one does not');
  assert.ok(!text().includes(standing.id), 'released today with a note: not counted');
  assert.equal(f.s.task(standing.id).status, 'open', 'it stays open');
  f.later(14);
  assert.match(text(), new RegExp(`${standing.id}`), 'released yesterday: counted');
  assert.ok(findStalls(f.s, Date.now()).length > 0);
});

test('an unreadable launcher lock is no watch for the stall warning, though the stop views still read it as pending (T2474)', async (t) => {
  const f = fixture(t), { pendingLauncher } = await import('../dist/control.js');
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  const dir = mkdtempSync(join(tmpdir(), 'sassato-codex-'));
  writeFileSync(join(dir, 'codex.js'), 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [join(dir, 'codex.js')], { stdio: 'ignore' });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((done) => setTimeout(done, 300));
  f.as('b', () => registerSession(f.s, { provider: 'codex', external_id: 'x', pid: child.pid }));
  const id = Number(f.s.get("SELECT id FROM sessions WHERE workspace_id=? AND role='b' ORDER BY id DESC LIMIT 1", f.s.ws).id);
  const lock = launchLockPath(f.s, 'b');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '{ not json');
  f.s.event('wake-enrollment', 'b', 'opened', { session: id, thread: 'x' });
  assert.equal(pendingLauncher(f.s, 'b'), true, 'the stop views keep reading an unreadable lock as a launcher');
  assert.equal(pendingLauncher(f.s, 'b', false), false);
  f.later(0.8); f.as('c', () => tellStalls(f.s, Date.now())); f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('b', 'Your session (').length, 1, 'a corrupt lock is not a watch: warned');
});

test('T3767 no missing-session alarm for a previous boot, without ending it', t => {
  const f=fixture(t);
  setWorkspaceSettings(f.s,{nudge_chain:['lead','a']});
  const now=new Date().toISOString();
  f.s.run("INSERT INTO sessions(workspace_id,role,provider,pid,process_start,started_at,last_seen_at) VALUES(?,'b','codex',?,?,?,?)",
    f.s.ws,process.pid,'00000000-0000-0000-0000-000000000000:100',now,now);
  f.as('c',()=>tellStalls(f.s,Date.now()));
  assert.equal(f.mail('b','Your session (').length,0);
  assert.equal(f.s.get("SELECT ended_at FROM sessions WHERE role='b'").ended_at,null);
});
