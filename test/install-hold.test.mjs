import { supervisorStatus } from '../dist/supervisor-monitor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { addTask, blockTask } from '../dist/tasks.js';
import { context, processIdentity, send } from '../dist/coordination.js';
import { contextDelta } from '../dist/context-brief.js';
import { pick } from '../dist/pick.js';
import { runJob, enqueue, admit, machine } from '../dist/jobs.js';
import { ownBuildInfo, setHold, clearHold, holdActive, settleHold, showHold, liveRoles, endedBy, HOLD_MINUTES } from '../dist/install-hold.js';
import { actWithStartAll } from '../dist/supervisor-startall.js';
import { START } from '../dist/supervisor-start.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig } from './fixtures/team.mjs';

// T3102: the install hold. Its refusals, the lines it sends, and the two ways it ends by itself.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-hold-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal: ${20_000 * 1024} kB\nMemAvailable: ${16_000 * 1024} kB\n`);
  process.env.SASSATO_JOB_MEMINFO = meminfo; process.env.SASSATO_JOB_CORES = '8';
  const config = JSON.parse(readFileSync(fixtureConfig, 'utf8'));
  config.roles.push(...['hassist', 'supervisor'].map(name => ({ name, provider: 'claude', model: 'fixture-model' })));
  const init = new Store(db, 'human', { create: true }); initWorkspace(init, 'team', config); init.close();
  const store = role => { const x = new Store(db, role); x.use('team'); t.after(() => { try { x.close(); } catch {} }); return x; };
  return { db, store };
}
/** A role with an armed waiter whose process (this one) still runs: it would read the line now. */
const live = (f, ...roles) => { for (const role of roles) f.store(role).event('waiter', role, 'armed', { pid: process.pid, identity: processIdentity(process.pid) }); };
const mailTo = (s, role) => s.all("SELECT m.body,m.urgent,m.sender FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE r.recipient=? ORDER BY m.id", role);
const holdEvents = s => s.all("SELECT actor,action,detail FROM events WHERE entity='hold' ORDER BY id");
const room = { load: 0.5, mem: 8000 };
const after = () => Date.now() + HOLD_MINUTES * 60_000 + 1000;

test('only a human or hassist sets or clears it; one at a time; an unknown hold or a second line is refused', t => {
  const f = fixture(t);
  assert.throws(() => setHold(f.store('a'), 'install', 'new build'), /Only a human or hassist/);
  assert.throws(() => setHold(f.store('human'), 'deploy', 'x'), /Unknown hold/);
  assert.throws(() => setHold(f.store('human'), 'install', 'one\ntwo'), /one line/);
  assert.throws(() => clearHold(f.store('human'), 'install'), /No install hold is set/);
  const set = setHold(f.store('hassist'), 'install', 'sassato 1.2.3');
  assert.equal(set.state, 'set'); assert.equal(set.set_by, 'hassist');
  assert.throws(() => setHold(f.store('human'), 'install', 'again'), /set already/);
  assert.throws(() => clearHold(f.store('a'), 'install'), /Only a human or hassist/);
  assert.equal(clearHold(f.store('human'), 'install').how, 'by human');
  assert.deepEqual(holdEvents(f.store('human')).map(e => [e.actor, e.action]), [['hassist', 'set'], ['human', 'cleared']], 'the audit log has both');
});

test('only live roles get the urgent line when it is set and when it is cleared; context shows it meanwhile', t => {
  const f = fixture(t), human = f.store('human');
  live(f, 'a');
  assert.deepEqual(liveRoles(human), ['a']);
  setHold(human, 'install', 'sassato 1.2.3');
  const [line] = mailTo(human, 'a');
  assert.equal(line.urgent, 1); assert.match(line.body, /Install hold set by human: sassato 1\.2\.3\. Finish the run you are in; start no build, lint or test run/);
  assert.equal(mailTo(human, 'b').length, 0, 'a role with no session or waiter is not mailed');
  const a = f.store('a'), full = context(a), brief = contextDelta(a, { since: 0 });
  assert.match(full.sections.hold[0].instruction, /start no build, lint or test run/); assert.equal(full.sections.hold[0].reason, 'sassato 1.2.3');
  assert.equal(brief.sections.hold[0].reason, 'sassato 1.2.3');
  assert.equal(context(f.store('b')).sections.hold[0].reason, 'sassato 1.2.3', 'one not mailed reads it in context');
  clearHold(human, 'install');
  assert.equal(mailTo(human, 'a').length, 2); assert.match(mailTo(human, 'a')[1].body, /Install hold cleared \(by human\)/);
  assert.equal(context(a).sections.hold, undefined);
});

test('pick and a new heavy job are refused while it holds, with its reason, and not after', async t => {
  const f = fixture(t), human = f.store('human');
  addTask(human, { title: 'ready work' });
  assert.equal(pick(human, room).picked.length, 1);
  setHold(human, 'install', 'sassato 1.2.3');
  const refused = pick(human, { load: 99, mem: 8000 });
  assert.equal(refused.picked.length, 0); assert.match(refused.reason, /nothing picked: install hold \(sassato 1\.2\.3\), set by human/, 'the hold is named before the load');
  // T3220: a light task too is refused during the hold, at any load.
  addTask(human, { title: 'light read', category: 'research' });
  for (const load of [0.5, 99]) assert.match(pick(human, { load, mem: 8000 }).reason, /nothing picked: install hold/);
  await assert.rejects(() => runJob(f.store('a'), { kind: 'test', wait: false, command: [process.execPath, '-e', ''] }), /Job not started: install hold \(sassato 1\.2\.3\)/);
  assert.equal(human.get('SELECT count(*) n FROM jobs').n, 0, 'nothing was queued');
  clearHold(human, 'install');
  assert.equal(pick(human, room).picked.length, 1);
});

test('a job already waiting keeps waiting through the hold and is admitted after it (Fable)', t => {
  const f = fixture(t), a = f.store('a'), human = f.store('human');
  const id = enqueue(a, 'test', [process.execPath, '-e', ''], machine());
  setHold(human, 'install', 'sassato 1.2.3');
  const held = admit(a, id, machine());
  assert.equal(held.start, false); assert.notEqual(held.never, true, 'it waits, it is not refused'); assert.match(held.reason, /install hold \(sassato 1\.2\.3\)/);
  clearHold(human, 'install');
  assert.equal(admit(a, id, machine()).start, true);
});

test(`it ends by itself after ${HOLD_MINUTES} minutes: recorded once, live roles and hassist told which way`, t => {
  const f = fixture(t), human = f.store('human');
  live(f, 'a');
  const set = setHold(human, 'install', 'sassato 1.2.3');
  const sup = f.store('supervisor'), later = Date.parse(set.ends_at) + 1000;
  assert.ok(holdActive(sup, Date.parse(set.ends_at) - 1000));
  assert.equal(holdActive(sup, later), undefined);
  assert.equal(settleHold(sup, Date.parse(set.ends_at) - 1000), undefined, 'not before');
  assert.match(settleHold(sup, later).how, new RegExp(`${HOLD_MINUTES} minutes passed`));
  assert.equal(settleHold(sup, later), undefined, 'once');
  assert.match(mailTo(sup, 'hassist').at(-1).body, /\(sassato 1\.2\.3\) ended by itself: 45 minutes passed/, 'hassist is told, live or not');
  assert.match(mailTo(sup, 'a').at(-1).body, /ended by itself: 45 minutes passed/);
  assert.equal(mailTo(sup, 'b').length, 0);
  assert.equal(JSON.parse(holdEvents(sup).at(-1).detail).by, 'itself');
  assert.equal(showHold(sup).state, 'none');
});

/** A build built long ago, and one built just after a hold was set (install.sh builds after the hold). */
const old = { build: 'old', built_at: '2026-01-01T00:00:00.000Z' };
const newer = (set, build = 'new') => ({ build, built_at: new Date(Date.parse(set.set_at) + 1).toISOString() });

test('a build built after the hold ends it; an older build, any of its processes, never does', t => {
  const f = fixture(t), sup = f.store('supervisor');
  settleHold(sup, Date.now(), old); // the old supervisor ran before the install
  const set = setHold(f.store('hassist'), 'install', 'install build new', old);
  assert.equal(settleHold(sup, Date.now(), old), undefined, 'the old build keeps it');
  assert.equal(settleHold(f.store('a'), Date.now(), old), undefined, 'so does another process of it');
  assert.ok(holdActive(sup, Date.now(), old));
  assert.ok(holdActive(sup), 'a new build is held until its first writing command records it');
  assert.match(settleHold(sup, undefined, newer(set)).how, /the new build new started/);
  assert.match(mailTo(sup, 'hassist').at(-1).body, /ended by itself: the new build new started/);
  assert.equal(holdActive(sup, Date.now(), old), undefined, 'recorded, the old build reads no hold either');
});

test('a new build seen in another workspace ends the hold for the old supervisor, which records it in its own', t => {
  const f = fixture(t), sup = f.store('supervisor');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  const set = setHold(f.store('hassist'), 'install', 'install build new', old);
  assert.equal(settleHold(other, undefined, newer(set)), undefined, 'the other workspace says the build exists and writes no end');
  assert.equal(holdActive(sup, Date.now(), old), undefined, 'the old supervisor reads it as ended');
  assert.match(settleHold(sup, Date.now(), old).how, /the new build new started/, 'and records the end where it was set');
});

test('a new build first seen after the 45 minutes did not end the hold: its time did, read alike everywhere', t => {
  const f = fixture(t), sup = f.store('supervisor');
  const set = setHold(f.store('hassist'), 'install', 'install build new', old), hold = holdActive(sup);
  // The new build's record as a writer that first ran a minute after the deadline leaves it.
  sup.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'build','new','a','seen',?,?)", sup.ws, JSON.stringify({ built_at: newer(set).built_at }), new Date(Date.parse(set.ends_at) + 60_000).toISOString());
  assert.equal(endedBy(sup, hold, Date.parse(set.ends_at) - 1000), undefined, 'not before its time');
  assert.equal(endedBy(sup, hold, after() + 120_000), '45 minutes passed');
});

test('a late clear is not refused: it records the end it found, or returns the end already recorded', t => {
  const f = fixture(t), human = f.store('human');
  const first = setHold(human, 'install', 'first', old);
  settleHold(f.store('supervisor'), Date.parse(first.ends_at) + 1000, old);
  const again = clearHold(human, 'install', old);
  assert.equal(again.already, true); assert.match(again.how, /45 minutes passed/);
  const second = setHold(human, 'install', 'second', old);
  const late = clearHold(f.store('hassist'), 'install', newer(second));
  assert.equal(late.state, 'cleared'); assert.equal(late.how, 'the new build new started');
  const third = setHold(human, 'install', 'third', old);
  setHold(f.store('hassist'), 'install', 'fourth', newer(third, 'newer'));
  assert.deepEqual(holdEvents(human).map(e => [e.action, JSON.parse(e.detail).by ?? null]),
    [['set', null], ['cleared', 'itself'], ['set', null], ['cleared', 'itself'], ['set', null], ['cleared', 'itself'], ['set', null]], 'a new set keeps the earlier end');
});

test('the hold is machine-wide: another workspace is held and reads its end; the lines, the end and the clear stay with the setter', t => {
  const f = fixture(t), human = f.store('human');
  live(f, 'a');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  setHold(human, 'install', 'sassato 1.2.3');
  addTask(other, { title: 'work elsewhere' });
  assert.match(pick(other, room).reason, /install hold/);
  assert.match(context(other).sections.hold[0].reason, /sassato 1\.2\.3/, 'the other workspace reads it in context');
  assert.throws(() => clearHold(other, 'install'), /set in workspace team; clear it there/);
  assert.throws(() => setHold(other, 'install', 'mine'), /set in workspace team/);
  assert.equal(settleHold(other, after()), undefined, 'the other workspace writes no end');
  assert.equal(holdActive(other, after()), undefined, 'but reads it as ended');
  assert.equal(showHold(other).state, 'set', 'hold show reads it from the other workspace');
  assert.match(settleHold(f.store('supervisor'), after()).how, /45 minutes passed/, 'the setter records it');
  assert.match(mailTo(human, 'a').at(-1).body, /ended by itself: 45 minutes passed/, 'and its live roles are told');
  assert.equal(showHold(other).last.action, 'cleared', 'hold show reads every workspace');
  setHold(other, 'install', 'again');
  assert.throws(() => clearHold(human, 'install'), /set in workspace other/);
  assert.equal(clearHold(other, 'install').how, 'by human');
});

test('the supervisor starts no worker while it holds: start-all waits and an asked start is left open', async t => {
  const f = fixture(t), human = f.store('human');
  setWorkspaceSettings(human, { supervised_roles: ['a'], replace_roles: ['a'], actuate_roles: ['a'] });
  setHold(human, 'install', 'sassato 1.2.3');
  const sup = f.store('supervisor');
  sup.event(START, 'a', 'requested', { task: 'T1', checkout: 'C1' });
  const log = [], io = { log: entry => log.push(entry), locks: [] };
  await actWithStartAll()(sup, Date.now(), io);
  assert.deepEqual(log.filter(e => e.event === 'start-all').map(e => e.waits), ['install hold'], JSON.stringify(log));
  const waited = log.find(e => e.event === 'actuation' && e.role === 'a');
  assert.equal(waited.step, 'waiting'); assert.match(waited.reason, /install hold \(sassato 1\.2\.3\)/);
  assert.equal(sup.get(`SELECT action FROM events WHERE entity=? ORDER BY id DESC LIMIT 1`, START).action, 'requested', 'the request is still open');
});

test('once the hold has ended, a new build writes nothing in any workspace: no waiter cursor moves', t => {
  const f = fixture(t), sup = f.store('supervisor');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  const set = setHold(f.store('hassist'), 'install', 'install build new', old);
  settleHold(other, undefined, newer(set, 'first')); // the first new build, in the other workspace: the end stays unrecorded
  assert.equal(holdEvents(sup).at(-1).action, 'set');
  const count = () => other.get('SELECT count(*) n FROM events').n;
  const before = count();
  assert.equal(settleHold(other, undefined, newer(set, 'second')), undefined);
  assert.equal(count(), before, 'a second new build after the end writes no event');
  settleHold(sup, undefined, old); // its workspace records that end
  const late = setHold(f.store('hassist'), 'install', 'again', old), lateHold = holdActive(sup);
  const expiredOnly = count();
  assert.equal(settleHold(other, Date.parse(late.ends_at) + 1000, newer(late, 'third')), undefined, 'expired, not yet recorded by its workspace');
  assert.equal(count(), expiredOnly, 'and nothing is written for it either');
  // Judged two seconds before the deadline and written whenever: the record carries the time it was judged by.
  settleHold(other, Date.parse(late.ends_at) - 2000, newer(late, 'fourth'));
  const record = other.get("SELECT created_at FROM events WHERE entity='build' AND entity_id='fourth'");
  assert.equal(Date.parse(record.created_at), Date.parse(late.ends_at) - 2000);
  assert.equal(endedBy(sup, lateHold, Date.parse(late.ends_at) + 60_000), 'the new build fourth started', 'read alike everywhere');
});

test('before its workspace records the end, hold show marks the cause provisional; the recorded cause is the one that counts', t => {
  const f = fixture(t), sup = f.store('supervisor');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  const set = setHold(f.store('hassist'), 'install', 'install build new', old);
  settleHold(other, undefined, newer(set)); // seen in the other workspace; the end is not recorded yet
  const shown = showHold(sup);
  assert.equal(shown.last.recorded, false); assert.match(shown.last.provisional, /final once/); assert.match(shown.last.ended, /the new build new started/);
  const recorded = settleHold(sup, undefined, old);
  assert.equal(recorded.how, 'the new build new started');
  assert.equal(showHold(sup).last.how, 'the new build new started', 'and hold show now gives the recorded one');
});

test('a different client clearing the hold cannot release starts from an older supervisor (T3877)', async t => {
  const f = fixture(t), human = f.store('human'), sup = f.store('supervisor');
  setWorkspaceSettings(human, { supervised_roles: ['a'], replace_roles: ['a'], actuate_roles: ['a'] });
  assert.equal(supervisorStatus(sup).install_advice, undefined);
  const set = setHold(human, 'install', 'upgrade', old);
  sup.event(START, 'a', 'requested', { task: 'T1', checkout: 'C1' });
  settleHold(human, undefined, newer(set));
  assert.equal(holdActive(sup), undefined);
  const log = [], act = actWithStartAll(), io = { log: entry => log.push(entry), locks: [] };
  await act(sup, Date.now() + 1000, io);
  await act(sup, Date.now() + 2000, io);
  assert.equal(log.filter(e => e.event === 'install-hold' && /Restart the supervisor/.test(e.waits)).length, 2);
  assert.match(supervisorStatus(sup).install_advice, /older build defers starts/);
  assert.equal(log.some(e => e.event === 'start-all' && e.summary), false);
  assert.equal(sup.get('SELECT action FROM events WHERE entity=? ORDER BY id DESC LIMIT 1', START).action, 'requested');
  setHold(human, 'install', 'rollback', old);
  clearHold(human, 'install', old);
  assert.equal(supervisorStatus(sup).install_advice, undefined);
});

test('the round recording a new build defers start-all and the next fresh round runs it once (T3877)', async t => {
  const f = fixture(t), human = f.store('human'), sup = f.store('supervisor');
  // Simulate this supervisor having been built just after the hold was set.
  const before = Date.parse(ownBuildInfo().built_at) - 1;
  t.mock.timers.enable({ apis: ['Date'], now: before });
  setHold(human, 'install', 'upgrade', old);
  t.mock.timers.tick(10);
  const log = [], act = actWithStartAll(), io = { log: entry => log.push(entry), locks: [] };
  sup.event(START, 'a', 'requested', { task: 'T1', checkout: 'C1' });
  const now = Date.now();
  await act(sup, now, io);
  assert.equal(holdActive(sup), undefined);
  assert.ok(log.some(e => e.event === 'install-hold' && e.cleared));
  assert.ok(log.some(e => e.waits === 'fresh supervisor round after install'));
  assert.equal(log.some(e => e.event === 'actuation'), false);
  assert.equal(log.some(e => e.event === 'start-all' && e.summary), false);
  await act(sup, Date.now() + 1000, io);
  await act(sup, Date.now() + 2000, io);
  assert.equal(log.filter(e => e.event === 'start-all' && e.summary).length, 1);
});

/** A hold whose 45 minutes are over and whose end nothing has recorded. */
const over = (s) => s.event('hold', 'install', 'set', { reason: 'upgrade', build: null }, new Date(Date.now() - (HOLD_MINUTES + 1) * 60_000).toISOString());

test('with nothing to record, no command takes the write lock for the hold (T6526)', t => {
  const f = fixture(t), human = f.store('human'), other = f.store('b');
  const s = f.store('a'), asked = t.mock.method(s.db, 'exec');
  const none = () => { assert.equal(settleHold(s, undefined, old), undefined); assert.equal(asked.mock.callCount(), 0); };
  other.db.exec('BEGIN IMMEDIATE');
  none(); // no hold was ever set
  other.db.exec('ROLLBACK');
  setHold(human, 'install', 'upgrade', old);
  other.db.exec('BEGIN IMMEDIATE');
  none(); // one in force, and this build is not the new one
  other.db.exec('ROLLBACK');
  clearHold(human, 'install', old);
  other.db.exec('BEGIN IMMEDIATE');
  none(); // cleared
  other.db.exec('ROLLBACK');
});

test('a busy database leaves an ended hold to the next command, and that command its own retries (T6526)', t => {
  const f = fixture(t), other = f.store('b'), busy = [];
  over(f.store('human'));
  const s = new Store(f.db, 'a', { busyTimeout: 1, onBusy: n => busy.push(n) }); s.use('team'); t.after(() => s.close());
  other.db.exec('BEGIN IMMEDIATE');
  assert.equal(settleHold(s), undefined);
  assert.deepEqual(busy, [], 'one wait, no retry');
  assert.throws(() => s.tx(() => {}), e => (e.errcode & 255) === 5);
  assert.deepEqual(busy, [1, 2, 3], 'the command still has all of its own');
  other.db.exec('ROLLBACK');
  assert.match(settleHold(s).how, /45 minutes passed/);
  assert.equal(settleHold(s), undefined, 'once');
  assert.equal(holdEvents(s).filter(e => e.action === 'cleared').length, 1);
});

test('an error that is not a busy database is still told (T6526)', t => {
  const f = fixture(t); over(f.store('human'));
  const s = f.store('a');
  t.mock.method(s, 'event', () => { throw new Error('disk full'); });
  assert.throws(() => settleHold(s), /disk full/);
});

for (const [name, args] of [['wake', (_, since) => ['wake', '--since', String(since), '--settle', '0', '--timeout', '20']], ['resolve', blocker => ['resolve', blocker, 'answered']]])
  test(`${name} succeeds without a word about the hold when its end finds the database locked (T6526)`, async t => {
    const f = fixture(t), human = f.store('human'), a = f.store('a');
    const task = addTask(human, { title: 'Waits', owner: 'a' });
    const blocker = blockTask(a, task.id, { kind: 'other', waitingOn: 'b', body: 'an answer' });
    const since = human.get('SELECT max(id) id FROM events').id;
    saveNotificationProgress(a, { cursor: since, expected_version: 0 });
    send(human, ['a'], 'News for the wake', { urgent: true });
    over(human);
    const waited = join(f.db, '..', 'waited');
    human.db.exec('BEGIN IMMEDIATE');
    const run = spawn(process.execPath, ['--import', new URL('./fixtures/first-lock-short.mjs', import.meta.url).href, 'bin/sassato.js', ...args(blocker.id, since), '--db', f.db, '--as', 'a', '--workspace', 'team'],
      { env: { ...process.env, SASSATO_TEST_FIRST_LOCK: waited }, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = ''; for (const stream of [run.stdout, run.stderr]) stream.on('data', d => { said += d; });
    const ended = new Promise(done => run.on('exit', done));
    // The lock is let go only after the hold's end has met it.
    while (!existsSync(waited) && run.exitCode === null) await new Promise(r => setTimeout(r, 20));
    human.db.exec('ROLLBACK');
    assert.equal(await ended, 0, said);
    assert.equal(existsSync(waited), true, 'the lock was met');
    assert.doesNotMatch(said, /hold|locked/);
    assert.equal(holdEvents(human).some(e => e.action === 'cleared'), false, 'not recorded by this command');
    assert.match(settleHold(a).how, /45 minutes passed/, 'the next one records it');
  });
