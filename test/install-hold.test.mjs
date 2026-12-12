import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask } from '../dist/tasks.js';
import { context, processIdentity } from '../dist/coordination.js';
import { contextDelta } from '../dist/context-brief.js';
import { pick } from '../dist/pick.js';
import { runJob, enqueue, admit, machine } from '../dist/jobs.js';
import { setHold, clearHold, holdActive, settleHold, showHold, liveRoles, HOLD_MINUTES } from '../dist/install-hold.js';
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

/** A process start just after the hold was set: a build started then is newer than the hold. */
const startedAfter = set => { const t = Date.parse(set.set_at) + 1; while (Date.now() <= t) { /* a millisecond */ } return t; };

test('it ends when a build first starts after it; a build that ran before, an older supervisor say, never ends it', t => {
  const f = fixture(t), sup = f.store('supervisor');
  settleHold(sup, Date.now(), 'build-1'); // build-1's supervisor was running before the install
  const set = setHold(f.store('hassist'), 'install', 'install build-3', 'build-2');
  assert.equal(settleHold(sup, Date.now(), 'build-1'), undefined, 'the older build keeps it');
  assert.ok(holdActive(sup, Date.now(), 'build-1'));
  assert.ok(holdActive(sup, Date.now(), 'build-3'), 'a build whose start is not recorded yet reads it as in force');
  assert.match(settleHold(sup, Date.now(), 'build-3', startedAfter(set)).how, /the new build build-3 started/);
  assert.match(mailTo(sup, 'hassist').at(-1).body, /ended by itself: the new build build-3 started/);
  assert.equal(holdActive(sup, Date.now(), 'build-1'), undefined, 'recorded, the older build reads no hold either');
});

test('an older process whose start is recorded only after the hold is set is still older: its own start time counts', t => {
  const f = fixture(t), sup = f.store('supervisor'), before = Date.now() - 60_000;
  setHold(f.store('hassist'), 'install', 'install build-3', 'build-2');
  assert.equal(settleHold(sup, Date.now(), 'build-5', before), undefined, 'build-5 ran before the hold; its record failed until now');
  assert.ok(holdActive(sup, Date.now(), 'build-5'));
});

test('a build first recorded after the 45 minutes did not end the hold: its time did', t => {
  const f = fixture(t), sup = f.store('supervisor');
  setHold(f.store('hassist'), 'install', 'install build-3', 'build-2');
  assert.match(settleHold(sup, after(), 'build-9', after()).how, /^45 minutes passed$/);
});

test('a late clear is not refused: it records the end it found, or returns the end already recorded', t => {
  const f = fixture(t), human = f.store('human');
  const first = setHold(human, 'install', 'first', 'build-1');
  // build-2 first runs as this clear: the hold has ended by then, and the clear records how.
  const late = clearHold(f.store('hassist'), 'install', 'build-2', startedAfter(first));
  assert.equal(late.state, 'cleared'); assert.match(late.how, /^the new build build-2 started$/);
  const second = setHold(human, 'install', 'second', 'build-2');
  settleHold(f.store('supervisor'), Date.parse(second.ends_at) + 1000, 'build-2');
  const again = clearHold(human, 'install', 'build-2');
  assert.equal(again.already, true); assert.match(again.how, /45 minutes passed/);
  const third = setHold(human, 'install', 'third', 'build-2');
  setHold(f.store('hassist'), 'install', 'fourth', 'build-4', startedAfter(third));
  assert.deepEqual(holdEvents(human).map(e => [e.action, JSON.parse(e.detail).by ?? null]),
    [['set', null], ['cleared', 'itself'], ['set', null], ['cleared', 'itself'], ['set', null], ['cleared', 'itself'], ['set', null]], 'a new set keeps the earlier end');
});

test('the hold is machine-wide: another workspace is held and reads its end; its lines and end stay with the setter', t => {
  const f = fixture(t), human = f.store('human');
  live(f, 'a');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  setHold(human, 'install', 'sassato 1.2.3');
  addTask(other, { title: 'work elsewhere' });
  assert.match(pick(other, room).reason, /install hold/);
  assert.match(context(other).sections.hold[0].reason, /sassato 1\.2\.3/, 'the other workspace reads it in context');
  assert.equal(settleHold(other, after()), undefined, 'the other workspace writes nothing');
  assert.equal(holdActive(other, after()), undefined, 'but reads it as ended');
  assert.match(settleHold(f.store('supervisor'), after()).how, /45 minutes passed/, 'the setter records it');
  assert.match(mailTo(human, 'a').at(-1).body, /ended by itself: 45 minutes passed/, 'and its live roles are told');
  assert.equal(showHold(other).last.action, 'cleared', 'hold show reads every workspace');
  setHold(other, 'install', 'again');
  assert.equal(clearHold(human, 'install').how, 'by human', 'any workspace may clear it');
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
