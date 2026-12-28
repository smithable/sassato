import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { context, send, inbox, processIdentity, setRole } from '../dist/coordination.js';
import { waitForWork, idleOpenWork } from '../dist/mail-wait.js';
import { addTask, listTaskPage, takeTask, updateTask, handoffTask, noteTask, blockTask, resolveBlocker, askHuman, answerQuestion } from '../dist/tasks.js';
import { pick, renderPick } from '../dist/pick.js';
import { setWorkspaceSettings, setRoleNudge, workspaceSettings } from '../dist/workspace-settings.js';
import { getNotificationProgress, saveNotificationProgress, IDLE_TASK_LIMIT } from '../dist/notification-progress.js';
import { idleReason, wake } from '../dist/wake.js';
import { lastEvent, waiterGap } from '../dist/waiter-gap.js';
import { spawnSync } from 'node:child_process';

// T1253: virtual time. Date is mocked, so stored event times and the wait's clock move together, and
// each sleep moves both on at once: fifteen quiet minutes take milliseconds.
function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-nudge-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { now: () => Date.now(), monotonic: () => Date.now(), sleep: async (ms) => { mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); } };
  // The actor stays set until an awaited wait has finished, so the waiter's own writes are its role's.
  const as = (role, fn) => {
    const before = s.actor; s.actor = role;
    let result;
    try { result = fn(); } catch (error) { s.actor = before; throw error; }
    if (result instanceof Promise) return result.finally(() => { s.actor = before; });
    s.actor = before; return result;
  };
  const latest = () => Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n);
  const wait = (role, timeout = 3600) => as(role, () => waitForWork(s, { settle: 0, timeout, since: latest(), nudge: true, clock, stopFile: join(dir, 'stop') }));
  const nudges = (role, action = 'sent') => s.all("SELECT detail FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action=? ORDER BY id", s.ws, role, action).map((e) => JSON.parse(e.detail));
  return { s, dir, path, clock, as, latest, wait, nudges };
}

test('a not-before task enters ready lists at the instant and then starts its quiet interval (T6364)', async t => {
  const f = fixture(t), initialCursor = f.latest();
  const task = addTask(f.s, { title: 'Future work', forRole: 'b', notBefore: '2026-11-22T13:00:00+02:00' });
  const time = '2026-11-22T11:00:00.000Z', room = { load: 0, mem: 64_000 };
  const available = () => f.as('b', () => listTaskPage(f.s, { available: true }));
  assert.equal(task.not_before, time);
  assert.deepEqual(pick(f.s, room).picked, []);
  assert.match(renderPick(pick(f.s, room)), new RegExp(`${task.id} is held until`));
  assert.deepEqual(available().items, []);
  assert.deepEqual(available().deferred, [{ task: task.id, not_before: time }]);
  assert.equal(f.as('b', () => context(f.s)).sections.deferred[0].id, task.id);
  assert.throws(() => f.as('b', () => takeTask(f.s, task.id)), /held until/);
  const first = await f.as('b', () => waitForWork(f.s, { settle: 0, timeout: 3600, since: initialCursor,
    nudge: true, clock: f.clock, stopFile: join(f.dir, 'stop') }));
  assert.equal(first.reason, 'timeout', 'assignment and nudge both stayed quiet');
  assert.equal(Date.now(), Date.parse(time));
  assert.equal(f.nudges('b').length, 0);
  assert.equal(f.nudges('b', 'no-work')[0].reason, `${task.id} is held until ${time} (--not-before).`);
  assert.deepEqual(pick(f.s, room).picked.map(line => line.task), [task.id]);
  assert.deepEqual(available().items.map(item => item.id), [task.id]);
  assert.equal(available().deferred, undefined);
  const next = await f.wait('b', 1200);
  assert.equal(next.reason, 'nudge');
  assert.deepEqual(next.tasks, [task.id]);
  assert.equal(Date.now(), Date.parse(time) + 15 * 60_000);
});

test('setting a later hold removes an open task, and clearing it allows a claim (T6364)', t => {
  const f = fixture(t);
  assert.throws(() => addTask(f.s, { title: 'Bad date', notBefore: '2026-11-23T12:00' }), /ISO instant/);
  const task = addTask(f.s, { title: 'Ready now' });
  assert.deepEqual(idleOpenWork(f.s, 'b'), [task.id]);
  const postponed = updateTask(f.s, task.id, { version: task.version, notBefore: '2026-11-23T12:00Z' });
  assert.deepEqual(idleOpenWork(f.s, 'b'), []);
  const cleared = updateTask(f.s, task.id, { version: postponed.version, notBefore: null });
  assert.equal(cleared.not_before, null);
  assert.equal(f.as('b', () => takeTask(f.s, task.id)).status, 'doing');
});

test('a quiet agent is nudged twice, then the escalation role gets one mail and the nudges stop', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead' });
  f.as('b', () => noteTask(f.s, f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id)).id, 'started'));
  const start = Date.now();
  const first = await f.wait('b');
  assert.equal(first.reason, 'nudge');
  assert.ok(Date.now() - start >= 15 * 60_000, 'not before fifteen minutes');
  assert.equal(first.nudge.count, 1);
  assert.match(first.nudge.text, /No write from you for 15 minutes \(nudge 1 of 2\)/);
  assert.match(first.nudge.text, /sassato idle-reason "why" --as b --workspace team/);
  assert.match(first.nudge.text, /Ready for you: T\d+/, 'its doing task is named');
  const between = Date.now();
  const second = await f.wait('b');
  assert.equal(second.nudge.count, 2, 'a re-armed waiter keeps the count');
  assert.ok(Date.now() - between >= 15 * 60_000, 'the second nudge waits its own interval');
  assert.equal(f.s.get("SELECT actor FROM events WHERE entity='nudge' ORDER BY id DESC LIMIT 1").actor, 'b');
  assert.equal((await f.wait('b', 3000)).reason, 'timeout', 'the third interval mails the escalation role and does not wake b');
  assert.equal(f.nudges('b', 'escalated').length, 1);
  const mail = f.as('lead', () => inbox(f.s, { peek: true }));
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /^b has written nothing for 45 minutes and answered neither of two nudges/);
  assert.equal(mail[0].urgent, false);
  assert.equal((await f.wait('b', 3000)).reason, 'timeout', 'no more nudges until b writes');
  assert.equal(f.nudges('b').length, 2);
});

test('new mail restarts the nudge inside the idle reason’s hour only when addressed and actionable', async (t) => {
  const f = fixture(t);
  addTask(f.s, { title: 'Ready', forRole: 'b' });
  assert.equal((await f.wait('b')).reason, 'nudge');
  const answer = f.as('b', () => idleReason(f.s, 'waiting for a review on T1'));
  assert.match(answer.event, /^E\d+$/);
  assert.equal((await f.wait('b', 900)).reason, 'timeout', 'answered: no nudge without a change');
  f.as('a', () => send(f.s, ['c'], 'mail for someone else'));
  assert.equal((await f.wait('b', 600)).reason, 'timeout', 'mail to another role is no change for b');
  f.as('a', () => send(f.s, ['b'], 'ordinary mail for b'));
  assert.equal((await f.wait('b', 600)).reason, 'timeout', 'ordinary mail is no change');
  f.as('a', () => send(f.s, ['b'], 'a question for b', { needsReply: true }));
  const asked = await f.wait('b');
  assert.equal(asked.reason, 'nudge', 'mail that asks for a reply is a change');
  f.as('b', () => idleReason(f.s, 'still waiting'));
  f.as('a', () => send(f.s, ['b'], 'urgent for b', { urgent: true }));
  f.s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='b'", f.s.ws);
  const again = await f.wait('b');
  assert.equal(again.reason, 'nudge', 'urgent mail is a change, also once handled');
  assert.equal(again.nudge.count, 1, 'the count starts again after the change');
  assert.match(again.nudge.text, /Ready for you: T/);
});

test('a plain idle reason holds a quiet nudge for one hour unless work becomes ready first (T3054)', async (t) => {
  const f = fixture(t);
  addTask(f.s, { title: 'Ready', forRole: 'b' });
  assert.equal((await f.wait('b')).reason, 'nudge');
  f.as('b', () => idleReason(f.s, 'nothing ready'));
  const given = Date.now();
  assert.equal((await f.wait('b', 59 * 60)).reason, 'timeout');
  assert.equal(f.nudges('b').length, 1);
  assert.equal((await f.wait('b', 120)).reason, 'nudge');
  assert.equal(Date.now() - given, 60 * 60_000);

  f.as('b', () => idleReason(f.s, 'still nothing ready'));
  const task = f.as('a', () => addTask(f.s, { title: 'Ready for b', forRole: 'b' }));
  const next = await f.wait('b', 30 * 60);
  assert.equal(next.reason, 'nudge');
  assert.equal(next.nudge.count, 1);
  assert.ok(next.tasks.includes(task.id));
});

test('a reason with hours holds through changes, then the interval counts from its end', async (t) => {
  const f = fixture(t);
  addTask(f.s, { title: 'Ready', forRole: 'b' });
  assert.equal((await f.wait('b')).reason, 'nudge');
  const start = Date.now();
  f.as('b', () => idleReason(f.s, 'only passing work on', 2));
  const mine = f.as('a', () => addTask(f.s, { title: 'For b', forRole: 'b' }));
  f.as('b', () => takeTask(f.s, mine.id));
  f.as('a', () => addTask(f.s, { title: 'Another for b', forRole: 'b' }));
  assert.equal((await f.wait('b', 6000)).reason, 'timeout', 'quiet inside the window, though b took a task and got another');
  const after = await f.wait('b');
  assert.equal(after.reason, 'nudge');
  assert.equal(after.nudge.count, 1);
  assert.ok(Date.now() - start >= (2 * 60 + 15) * 60_000, 'one interval after the window');
  assert.throws(() => f.as('b', () => idleReason(f.s, 'too long', 25)), /hours/);
});

test('taking a task after a nudge answers it, and a task made for the role is a change', async (t) => {
  const f = fixture(t);
  const task = f.as('a', () => addTask(f.s, { title: 'For b', forRole: 'b' }));
  const nudge = await f.wait('b');
  assert.deepEqual(nudge.tasks, [task.id]);
  f.as('b', () => takeTask(f.s, task.id));
  assert.equal((await f.wait('b', 3000)).reason, 'timeout');
  f.as('a', () => addTask(f.s, { title: 'Another for b', forRole: 'b' }));
  assert.equal((await f.wait('b')).reason, 'nudge');
});

test('no nudge when the setting is 0, for a human, or for a plain wait', async (t) => {
  const f = fixture(t);
  addTask(f.s, { title: 'Ready', forRole: 'b' });
  assert.equal((await f.as('b', () => waitForWork(f.s, { settle: 0, timeout: 3000, since: f.latest(), clock: f.clock }))).reason, 'timeout', 'only wake asks for the nudge');
  assert.equal((await f.wait('human', 3000)).reason, 'timeout');
  setWorkspaceSettings(f.s, { nudge_minutes: 0 });
  assert.equal((await f.wait('b', 3000)).reason, 'timeout');
  assert.throws(() => setWorkspaceSettings(f.s, { nudge_minutes: 2000 }), /nudge_minutes/);
  setWorkspaceSettings(f.s, { nudge_minutes: 5 });
  const short = await f.wait('b');
  assert.match(short.nudge.text, /for 5 minutes/);
});

test('wake records the waiter armed and ended, says what it waits for, and names ready work on a long wait', async (t) => {
  const f = fixture(t);
  const held = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id));
  f.as('b', () => blockTask(f.s, held.id, { kind: 'agent', waitingOn: 'a', body: 'review' }));
  const ready = f.as('a', () => addTask(f.s, { title: 'Ready for b', forRole: 'b' }));
  f.as('b', () => saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }));
  const notices = [];
  setWorkspaceSettings(f.s, { nudge_minutes: 0 });
  const out = await f.as('b', () => wake(f.s, { settle: 0, timeout: 1, clock: f.clock, stopFile: join(f.dir, 'stop'), expectMinutes: 30, armNotice: (line) => notices.push(line) }));
  assert.equal(out.result.reason, 'timeout');
  assert.deepEqual(notices, [`Waiting is not idle: ${ready.id} is ready for you while this wait (about 30 minutes) runs.`]);
  const events = f.s.all("SELECT action,detail FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id='b' ORDER BY id", f.s.ws).map((e) => ({ action: e.action, ...JSON.parse(e.detail) }));
  assert.deepEqual(events.map((e) => e.action), ['armed', 'ended']);
  assert.equal(events[0].waiting_for, `${held.id} on a`);
  assert.equal(events[0].expect_minutes, 30);
  assert.equal(events[1].reason, 'timeout');
  await f.as('b', () => wake(f.s, { settle: 0, timeout: 1, clock: f.clock, stopFile: join(f.dir, 'stop'), waitingFor: 'CI on #70' }));
  const again = JSON.parse(f.s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='waiter' AND action='armed' ORDER BY id DESC LIMIT 1", f.s.ws).detail);
  assert.equal(again.waiting_for, 'CI on #70');
  assert.equal(again.expect_minutes, null);
  assert.equal(f.s.get("SELECT count(*) n FROM documents WHERE type='event' AND entity_id IN (SELECT 'E'||id FROM events WHERE entity='waiter')").n, 0, 'waiter events stay out of search');
});

test('a session that starts or resumes gets the full interval from its start; a re-arm right after a wake keeps the count', async (t) => {
  const f = fixture(t);
  f.as('b', () => noteTask(f.s, f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id)).id, 'yesterday'));
  f.as('b', () => saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }));
  mock.timers.tick(10 * 3600_000);
  const rearm = () => f.as('b', () => wake(f.s, { settle: 0, timeout: 3600, clock: f.clock, stopFile: join(f.dir, 'stop') }));
  const started = Date.now();
  const first = await rearm();
  assert.equal(first.result.reason, 'nudge');
  assert.equal(first.result.nudge.count, 1);
  assert.ok(Date.now() - started >= 15 * 60_000, 'not at once after ten quiet hours: the start counts');
  const between = Date.now();
  const second = await rearm();
  assert.equal(second.result.nudge.count, 2, 'a re-arm right after a wake is no new start');
  assert.ok(Date.now() - between >= 15 * 60_000);
  // A waiter that never ended (its session died), then a new one hours later: a new start.
  f.as('b', () => f.s.tx(() => f.s.event('waiter', 'b', 'armed', {})));
  mock.timers.tick(5 * 3600_000);
  const resumed = Date.now();
  const third = await rearm();
  assert.equal(third.result.nudge.count, 1, 'the count starts again with the new session');
  assert.ok(Date.now() - resumed >= 15 * 60_000);
});

test('a waiter names what the role said, a job of its own, or a block that is not parked; a parked task never names it (T1534)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_minutes: 0 });
  const parked = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Parked' }).id));
  f.as('b', () => blockTask(f.s, parked.id, { kind: 'other', waitingOn: 'lead', body: 'parked for the lead' }));
  f.as('b', () => saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }));
  const arm = () => f.as('b', () => wake(f.s, { settle: 0, timeout: 1, clock: f.clock, stopFile: join(f.dir, 'stop') }));
  const last = () => JSON.parse(f.s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='waiter' AND action='armed' ORDER BY id DESC LIMIT 1", f.s.ws).detail);
  await arm();
  assert.deepEqual([last().waiting_for, last().waiting_source], [null, null], 'a parked block is not a wait');
  f.as('b', () => idleReason(f.s, 'waiting for CI on #70'));
  await arm();
  assert.deepEqual([last().waiting_for, last().waiting_source], ['waiting for CI on #70', 'idle-reason']);
  await arm();
  assert.equal(last().waiting_for, null, 'an idle reason counts once, for the waiter after it');
  for (const detail of ['not json', '{}']) {
    f.s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'idle','b','b','reason',?,?)", f.s.ws, detail, new Date().toISOString());
    await arm();
    assert.equal(last().waiting_for, null, `an idle reason row of ${detail} names nothing, never the word undefined`);
  }
  f.s.run(`INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    f.s.ws, 'b', 'gate', '["gate.sh"]', 'running', 1, 1, 1, 1, new Date().toISOString());
  await arm();
  assert.deepEqual([last().waiting_for, last().waiting_source], ['a gate job', 'job']);
  f.s.run("UPDATE jobs SET status='done' WHERE workspace_id=?", f.s.ws);
  const held = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id));
  f.as('b', () => blockTask(f.s, held.id, { kind: 'agent', waitingOn: 'a', body: 'review' }));
  await arm();
  assert.deepEqual([last().waiting_for, last().waiting_source], [`${held.id} on a`, 'block']);
});

test('a role a human turns the nudge off for is never nudged; on again, it is (T1539)', async (t) => {
  const f = fixture(t);
  addTask(f.s, { title: 'Ready', forRole: 'b' });
  assert.throws(() => f.as('a', () => setRoleNudge(f.s, 'b', 'off')), /human/, 'only a human sets it');
  assert.throws(() => setRoleNudge(f.s, 'b', 'maybe'), /on or off/);
  assert.throws(() => setRoleNudge(f.s, 'nobody', 'off'));
  assert.equal(setRoleNudge(f.s, 'b', 'off'), false);
  assert.deepEqual(workspaceSettings(f.s).nudge_off, ['b']);
  assert.equal((await f.wait('b', 3000)).reason, 'timeout');
  assert.deepEqual(f.nudges('b'), []);
  setWorkspaceSettings(f.s, { nudge_minutes: 10 });
  assert.deepEqual(workspaceSettings(f.s).nudge_off, ['b'], 'another settings change keeps it');
  assert.equal(setRoleNudge(f.s, 'b', 'on'), true);
  assert.deepEqual(workspaceSettings(f.s).nudge_off, []);
  assert.match((await f.wait('b')).nudge.text, /for 10 minutes/);
});

// T1958: a role whose wake ended and that works on with no new one is told on its own write.
test('a write more than ten minutes after a wake ended, with no new one, says how to start it', (t) => {
  const f = fixture(t);
  const task = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id)).id;
  f.as('b', () => saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }));
  const waiter = (action, detail) => f.as('b', () => f.s.event('waiter', 'b', action, detail));
  const gap = (write = () => noteTask(f.s, task, 'working')) => f.as('b', () => { const mark = lastEvent(f.s); write(); return waiterGap(f.s, mark); });
  assert.equal(gap(), undefined, 'a role that has run no waiter is not asked for one');
  waiter('armed', { idle_minutes: 50 });
  assert.equal(gap(), undefined, 'a waiter runs');
  waiter('ended', { reason: 'ready' });
  mock.timers.tick(9 * 60_000);
  assert.equal(gap(), undefined, 'not yet ten minutes');
  mock.timers.tick(2 * 60_000);
  assert.equal(gap(() => {}), undefined, 'a command that wrote nothing');
  assert.match(gap(), /no waiter for 11 minutes.* sassato wake --since \d+ --idle-minutes 50 --as b --workspace team$/);
  assert.equal(gap(), undefined, 'once in a nudge interval');
  mock.timers.tick(15 * 60_000);
  assert.match(gap(), /no waiter for 26 minutes/);
  mock.timers.tick(15 * 60_000);
  setRoleNudge(f.s, 'b', 'off');
  assert.equal(gap(), undefined, 'a role that is not nudged');
  setRoleNudge(f.s, 'b', 'on');
  waiter('armed', {});
  waiter('ended', { reason: 'stop' });
  mock.timers.tick(15 * 60_000);
  assert.equal(gap(), undefined, 'a wake that ended on a STOP');
});

test('the command line prints the reminder after its output, and the write stands', (t) => {
  const f = fixture(t);
  const task = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id)).id;
  f.as('b', () => { saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }); f.s.event('waiter', 'b', 'armed', {}); f.s.event('waiter', 'b', 'ended', { reason: 'ready' }); });
  f.s.close();
  // The fixture's records are dated by its mocked clock, long before the command's own.
  const run = spawnSync(process.execPath, ['bin/sassato.js', 'task', 'note', task, 'working', '--db', f.path, '--as', 'b', '--workspace', 'team'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /you have had no waiter/);
  assert.doesNotMatch(run.stdout, /no waiter/);
});

test('a reminder recorded after a running waiter does not let a second one arm', async (t) => {
  const f = fixture(t);
  f.as('b', () => saveNotificationProgress(f.s, { cursor: f.latest(), expected_version: 0 }));
  f.as('b', () => { f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity: processIdentity(process.pid) }); f.s.event('waiter', 'b', 'missed', {}); });
  // Where a process has no readable identity nothing is refused.
  if (!processIdentity(process.pid)) return t.skip('no process identity here');
  await assert.rejects(f.as('b', () => wake(f.s, { clock: f.clock, timeout: 1 })), /already running/);
});

test('the first role in the chain that is not the quiet one gets the escalation, so the first role has one too (T2227)', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'] });
  assert.equal(workspaceSettings(f.s).nudge_escalate, 'lead', 'the first role stays in nudge_escalate');
  f.as('lead', () => noteTask(f.s, f.as('lead', () => takeTask(f.s, addTask(f.s, { title: 'Held' }).id)).id, 'started'));
  await f.wait('lead'); await f.wait('lead');
  assert.equal((await f.wait('lead', 3000)).reason, 'timeout');
  assert.equal(f.as('lead', () => inbox(f.s, { peek: true })).length, 0, 'not to itself');
  const mail = f.as('a', () => inbox(f.s, { peek: true }));
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /^lead has written nothing for 45 minutes and answered neither of two nudges/);
  assert.equal(f.nudges('lead', 'escalated')[0].to, 'a');
  assert.equal(f.nudges('lead', 'escalated')[0].mail, Number(mail[0].id.slice(1)), 'the mail is named, so an unacknowledged one can go on');
});

test('T3767 an expired answer does not replay old notes at each nudge check', async t => {
  const f=fixture(t);
  f.as('b',()=>idleReason(f.s,'waiting'));
  mock.timers.tick(61*60_000);
  f.as('c',()=>{ for(let i=0;i<510;i++)f.s.event('task','T999','note',{note:'unrelated'}); });
  f.as('b',()=>f.s.event('task','T998','note',{note:'working'}));
  const all=f.s.all.bind(f.s), scans=[];
  f.s.all=(sql,...params)=>{
    const rows=all(sql,...params);
    if(sql.includes('FROM events WHERE workspace_id=? AND id>?')&&sql.includes('ORDER BY id LIMIT 500'))
      scans.push([params[1],rows.length]);
    return rows;
  };
  assert.equal((await f.wait('b',125)).reason,'timeout');
  assert.ok(scans.length>=2);
  assert.ok(scans[1][0]>scans[0][0]);
  assert.ok(scans.every(([,count])=>count===0));
});

import { timeTable } from '../dist/stats-time.js';
import { listIssues } from '../dist/issues.js';
import { requestStop } from '../dist/control.js';
import { markBusy } from '../dist/busy.js';
import { silentSince } from '../dist/stalls.js';
import { lookAt, decide } from '../dist/supervisor-service.js';
import { offeredTask } from '../dist/pick.js';

for (const provider of ['claude','codex']) {
  test(`T3737 ${provider} records no work without waking, resumes on assignment, preserves urgent and STOP`, async t => {
    const f=fixture(t), role=provider==='claude'?'fable':'worker';
    setRole(f.s,role,{kind:'agent',provider,model:provider==='claude'?'claude-opus':'codex'});
    setWorkspaceSettings(f.s,{nudge_escalate:'lead'});
    addTask(f.s,{title:'General Opus queue',needs:'opus'});
    const blocked=f.as(role,()=>takeTask(f.s,addTask(f.s,{title:'Blocked'}).id));
    f.as(role,()=>blockTask(f.s,blocked.id,{kind:'agent',waitingOn:'a',body:'waiting'}));
    f.as(role,()=>markBusy(f.s,'free'));
    let inspections=0;
    const watch=provider==='codex'?{inspect:()=>{inspections++;},deliveredMail:new Set()}:undefined;
    if(watch) f.as(role,()=>f.s.event('wake-enrollment',role,'opened',{}));
    const wait=(timeout)=>f.as(role,async()=>{
      const opts={clock:f.clock,timeout,settle:0,since:f.latest(),nudge:true,idleMinutes:50,stopFile:join(f.dir,'stop')};
      if(watch)return waitForWork(f.s,opts,watch);
      // The assignment itself was already delivered. Exercise the subsequent quiet check.
      const saved=getNotificationProgress(f.s);
      if(!saved || (!f.s.get('SELECT 1 FROM stop_requests') && saved.cursor<opts.since))
        saveNotificationProgress(f.s,{cursor:opts.since,expected_version:saved?.version??0});
      return (await wake(f.s,{...opts,since:undefined})).result;
    });
    const before=lookAt(f.s,role,Date.now(),[]).last_write;
    assert.equal((await wait(65*60)).reason,'timeout');
    if(watch) assert.ok(inspections>1);
    assert.equal(f.nudges(role,'no-work').length,1);
    for(const action of ['sent','escalated','free','free-escalated']) assert.deepEqual(f.nudges(role,action),[]);
    assert.equal(lookAt(f.s,role,Date.now(),[]).last_write,before);
    const summary=timeTable(f.s,{day:'2026-11-22',role}).roles[0].nudges;
    assert.equal(summary.sent,0);
    assert.match(summary.reasons.join(),/No actionable task/);
    assert.ok(listIssues(f.s,'2026-11-22').items.some(i=>i.source==='idle'&&i.role===role));
    addTask(f.s,{title:'For this role',forRole:role});
    const ready=Date.now();
    assert.equal((await wait(10*60)).reason,'timeout');
    const newer=addTask(f.s,{title:'Later',forRole:role,priority:99});
    const result=await wait(3*60);
    assert.equal(Date.now()-ready,12*60_000);
    assert.equal(f.nudges(role,'free').length,1);
    assert.equal(result.reason,'nudge');
    assert.deepEqual(result.tasks,[newer.id]);
    send(f.s,[role],'urgent',{urgent:true});
    assert.equal((await wait(10)).reason,'urgent');
    requestStop(f.s,[role]);
    assert.equal((await wait(10)).reason,'stop');
  });
}

test('T3737 pick offers obey the model, coordinator, routing, load, memory and open-work gates',t=>{
  const {s}=fixture(t), room={load:0,mem:5000};
  for(const name of ['fable','hassist','builder'])setRole(s,name,{kind:'agent',provider:'claude',model:'claude-opus'});
  setRole(s,'critic',{kind:'agent',provider:'codex',model:'codex'});
  addTask(s,{title:'Someone else',forRole:'a',priority:100});
  const task=addTask(s,{title:'General',needs:'opus'});
  for(const role of ['fable','hassist','critic'])assert.equal(offeredTask(s,role,room),undefined);
  assert.equal(offeredTask(s,'builder',room),task.id);
  assert.equal(offeredTask(s,'builder',{load:1e6,mem:5000}),undefined);
  assert.equal(offeredTask(s,'builder',{load:0,mem:1}),undefined);
  const review=addTask(s,{title:'Read',needs:'review'});
  assert.equal(offeredTask(s,'critic',room),review.id);
  setWorkspaceSettings(s,{open_work_roles:[]});
  assert.equal(offeredTask(s,'builder',room),undefined);
});

test('T3737 a no-work observation cannot disguise a lost waiter or silence',async t=>{
  const f=fixture(t);
  f.as('b',()=>f.s.event('waiter','b','armed',{idle_minutes:50}));
  assert.equal((await f.wait('b',1000)).reason,'timeout');
  assert.equal(f.nudges('b','no-work').length,1);
  f.as('b',()=>f.s.event('waiter','b','ended',{reason:'timeout'}));
  mock.timers.tick(60*60_000);
  assert.ok(silentSince(f.s,'b',workspaceSettings(f.s),Date.now(),()=>false));
  const look=lookAt(f.s,'b',Date.now(),[]);
  assert.ok(decide({...look,waiter:'gone',quiet:false},15).acts.includes('report-waiter'));
});

test('T3737 work taken by someone else ends the unanswered run before escalation',async t=>{
  const f=fixture(t);
  setWorkspaceSettings(f.s,{nudge_escalate:'lead'});
  const task=addTask(f.s,{title:'Assigned',forRole:'b'});
  f.as('b',()=>f.s.event('waiter','b','armed',{}));
  assert.equal((await f.wait('b')).nudge.count,1);
  assert.equal((await f.wait('b')).nudge.count,2);
  f.s.run("UPDATE tasks SET for_role='c' WHERE workspace_id=? AND id=?",f.s.ws,Number(task.id.slice(1)));
  assert.equal((await f.wait('b',1000)).reason,'timeout');
  assert.equal(f.nudges('b','escalated').length,0);
  assert.equal(f.nudges('b','no-work').length,1);
  const next=addTask(f.s,{title:'New assignment',forRole:'b'});
  const ready=Date.now();
  const fresh=await f.wait('b',16*60);
  assert.equal(Date.now()-ready,15*60_000);
  assert.deepEqual(fresh.tasks,[next.id]);
  assert.equal(fresh.nudge.count,1);
});

test('T4527 a tier-2 task handed to a named Gemini worker is taken there and no longer offered to a Claude worker',async t=>{
  const f=fixture(t),room={load:0,mem:5000};
  setRole(f.s,'opus-1',{kind:'agent',provider:'claude',model:'claude-opus-5-6'});
  setRole(f.s,'gemini-1',{kind:'agent',provider:'gemini',model:'gemini-4-neon'});
  const task=addTask(f.s,{title:'Check the list',type:'review',needs:'tier-2'});
  assert.equal(offeredTask(f.s,'opus-1',room),task.id,'open to every tier 2 worker until it is handed over');
  assert.throws(()=>f.as('gemini-1',()=>takeTask(f.s,task.id)),/requires a named assignment/);
  handoffTask(f.s,task.id,'gemini-1','A named manual launch');
  assert.equal(f.s.task(task.id).for_role,'gemini-1');
  assert.equal(offeredTask(f.s,'opus-1',room),undefined);
  assert.deepEqual(idleOpenWork(f.s,'opus-1'),[]);
  f.as('opus-1',()=>f.s.event('waiter','opus-1','armed',{}));
  assert.equal((await f.wait('opus-1')).reason,'timeout');
  assert.equal(f.nudges('opus-1').length,0,'no nudge names it');
  assert.equal(f.as('gemini-1',()=>takeTask(f.s,task.id)).owner,'gemini-1');
});

test('T4527 work kept for a kind of worker is in the idle list of its own slots only',t=>{
  const f=fixture(t);
  setRole(f.s,'opus-1',{kind:'agent',provider:'claude',model:'claude-opus-5-6'});
  setRole(f.s,'sol-1',{kind:'agent',provider:'codex',model:'gpt-6.2-sol'});
  const begin=(role,provider)=>f.s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)',
    f.s.ws,role,provider,new Date().toISOString(),new Date().toISOString());
  begin('opus-1','claude');
  const kept=Array.from({length:IDLE_TASK_LIMIT+1},(_,n)=>addTask(f.s,{title:`Kept ${n}`,needs:'tier-2',priority:50,forRole:'sol-*'}).id);
  const open=addTask(f.s,{title:'Open to all',needs:'tier-2',priority:1});
  assert.deepEqual(idleOpenWork(f.s,'opus-1'),[open.id],'the kept ones do not crowd it out either');
  assert.deepEqual(idleOpenWork(f.s,'sol-1'),[open.id],'a slot with no live session cannot take them');
  begin('sol-1','codex');
  assert.deepEqual(idleOpenWork(f.s,'sol-1'),kept.slice(0,IDLE_TASK_LIMIT));
});

for (const provider of ['claude','codex']) {
  test(`T4109 ${provider} delivers assignments immediately but waits for the oldest ready task before nudging`, async t => {
    const f=fixture(t), role=provider==='claude'?'fable':'worker';
    setRole(f.s,role,{kind:'agent',provider,model:provider==='claude'?'claude-opus':'codex'});
    setWorkspaceSettings(f.s,{nudge_escalate:'lead'});
    const watch=provider==='codex'?{inspect:()=>{},deliveredMail:new Set()}:undefined;
    f.as(role,()=>f.s.event(watch?'wake-enrollment':'waiter',role,watch?'opened':'armed',{}));
    const wait=(timeout,since=f.latest())=>f.as(role,()=>waitForWork(f.s,{clock:f.clock,timeout,settle:0,since,nudge:true,stopFile:join(f.dir,'stop')},watch));
    assert.equal((await wait(65*60)).reason,'timeout');
    const cursor=f.latest(), ready=Date.now();
    const first=addTask(f.s,{title:'First',forRole:role,priority:1});
    const delivery=await wait(10,cursor);
    assert.equal(delivery.reason,'task-assigned');
    assert.equal(delivery.task,first.id);
    assert.equal((await wait(10*60)).reason,'timeout');
    for(let i=0;i<21;i++)addTask(f.s,{title:'Later '+i,forRole:role,priority:90});
    const reminder=await wait(6*60);
    assert.equal(reminder.reason,'nudge');
    assert.equal(Date.now()-ready,15*60_000);
    assert.equal(reminder.nudge.count,1);
  });
}

test('T4109 an old task starts its nudge interval when its blocker clears', async t => {
  const f=fixture(t);
  setWorkspaceSettings(f.s,{nudge_escalate:'lead'});
  const task=f.as('b',()=>takeTask(f.s,addTask(f.s,{title:'Waiting'}).id));
  const blocker=blockTask(f.s,task.id,{kind:'agent',waitingOn:'a',body:'Waiting on a'});
  assert.equal((await f.wait('b',65*60)).reason,'timeout');
  const ready=Date.now();
  resolveBlocker(f.s,blocker.id,'Ready again');
  const reminder=await f.wait('b',16*60);
  assert.equal(reminder.reason,'nudge');
  assert.deepEqual(reminder.tasks,[task.id]);
  assert.equal(Date.now()-ready,15*60_000);
});

for (const provider of ['claude','codex']) {
  for (const free of [false,true]) {
    test(`T4220 ${provider} gives a capacity-only offer a full ${free?'free':'quiet'} interval across scans`,async t=>{
      const f=fixture(t), role='builder', needs=provider==='claude'?'opus':'review';
      const memory=join(f.dir,'meminfo');
      for(const [key,value] of Object.entries({SASSATO_JOB_MEMINFO:memory,SASSATO_JOB_CORES:'1000000'})){
        const before=process.env[key];
        t.after(()=>{if(before===undefined)delete process.env[key];else process.env[key]=before;});
        process.env[key]=value;
      }
      const capacity=kb=>writeFileSync(memory,`MemTotal: 16384000 kB\nMemAvailable: ${kb} kB\n`);
      capacity(1024);
      setRole(f.s,role,{kind:'agent',provider,model:provider==='claude'?'claude-opus':'codex'});
      setWorkspaceSettings(f.s,{nudge_escalate:'lead',nudge_minutes:free?120:15});
      const watch=provider==='codex'?{inspect:()=>{},deliveredMail:new Set()}:undefined;
      f.as(role,()=>f.s.event(watch?'wake-enrollment':'waiter',role,watch?'opened':'armed',{}));
      if(free)f.as(role,()=>markBusy(f.s,'free'));
      const wait=timeout=>f.as(role,()=>waitForWork(f.s,{clock:f.clock,timeout,settle:0,since:f.latest(),nudge:true,stopFile:join(f.dir,'stop')},watch));
      const first=addTask(f.s,{title:'Old work',needs,priority:1});
      mock.timers.tick(65*60_000);
      assert.equal((await wait(60)).reason,'timeout');
      const available=Date.now();
      capacity(8192000);
      assert.equal(offeredTask(f.s,role),first.id);
      assert.equal((await wait(10*60)).reason,'timeout');
      const newer=addTask(f.s,{title:'New priority',needs,priority:90});
      const reminder=await wait(6*60);
      assert.equal(reminder.reason,'nudge');
      assert.deepEqual(reminder.tasks,[newer.id]);
      assert.equal(Date.now()-available,(free?12:15)*60_000);
      assert.equal(f.nudges(role,'pick-available').length,1);
    });
  }
}

test('T4220 answering the final human question starts a full interval after long idle',async t=>{
  const f=fixture(t);
  setWorkspaceSettings(f.s,{nudge_escalate:'lead'});
  const task=f.as('b',()=>takeTask(f.s,addTask(f.s,{title:'Waiting'}).id));
  const question=f.as('b',()=>askHuman(f.s,task.id,{question:'Proceed?'}));
  mock.timers.tick(65*60_000);
  assert.equal((await f.wait('b',60)).reason,'timeout');
  const ready=Date.now();
  answerQuestion(f.s,question.id,'Yes');
  const reminder=await f.wait('b',16*60);
  assert.equal(reminder.reason,'nudge');
  assert.deepEqual(reminder.tasks,[task.id]);
  assert.equal(Date.now()-ready,15*60_000);
});
