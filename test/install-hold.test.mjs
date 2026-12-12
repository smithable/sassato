import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask } from '../dist/tasks.js';
import { context } from '../dist/coordination.js';
import { contextDelta } from '../dist/context-brief.js';
import { pick } from '../dist/pick.js';
import { runJob, enqueue, admit, machine } from '../dist/jobs.js';
import { setHold, clearHold, holdActive, settleHold, showHold, HOLD_MINUTES } from '../dist/install-hold.js';
import { successorRound } from '../dist/supervisor-successor.js';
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
const mailTo = (s, role) => s.all("SELECT m.body,m.urgent,m.sender FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE r.recipient=? ORDER BY m.id", role);
const holdEvents = s => s.all("SELECT actor,action,detail FROM events WHERE entity='hold' ORDER BY id");
const room = { load: 0.5, mem: 8000 };

test('only a human or hassist sets or clears it; one at a time; an unknown hold or a second line is refused', t => {
  const f = fixture(t);
  assert.throws(() => setHold(f.store('a'), 'install', 'new build'), /Only a human or hassist/);
  assert.throws(() => setHold(f.store('human'), 'deploy', 'x'), /Unknown hold/);
  assert.throws(() => setHold(f.store('human'), 'install', 'one\ntwo'), /one line/);
  assert.throws(() => clearHold(f.store('human'), 'install'), /No install hold is set/);
  const set = setHold(f.store('hassist'), 'install', 'sassato 1.2.3', 'build-1');
  assert.equal(set.state, 'set'); assert.equal(set.set_by, 'hassist');
  assert.throws(() => setHold(f.store('human'), 'install', 'again', 'build-1'), /set already/);
  assert.throws(() => clearHold(f.store('a'), 'install'), /Only a human or hassist/);
  assert.equal(clearHold(f.store('human'), 'install').state, 'cleared');
  assert.deepEqual(holdEvents(f.store('human')).map(e => [e.actor, e.action]), [['hassist', 'set'], ['human', 'cleared']], 'the audit log has both');
});

test('every agent role gets one urgent line when it is set and one when it is cleared, and context shows it meanwhile', t => {
  const f = fixture(t), human = f.store('human');
  setHold(human, 'install', 'sassato 1.2.3'); // from the running build, which reads it as in force
  const [line] = mailTo(human, 'a');
  assert.equal(line.urgent, 1); assert.match(line.body, /Install hold set by human: sassato 1\.2\.3\. Finish the run you are in; start no build, lint or test run/);
  assert.equal(mailTo(human, 'b').length, 1); assert.equal(mailTo(human, 'human').length, 0, 'humans are not mailed');
  const a = f.store('a'), full = context(a), brief = contextDelta(a, { since: 0 });
  assert.match(full.sections.hold[0].instruction, /start no build, lint or test run/); assert.equal(full.sections.hold[0].reason, 'sassato 1.2.3');
  assert.equal(brief.sections.hold[0].reason, 'sassato 1.2.3');
  clearHold(human, 'install');
  assert.equal(mailTo(human, 'a').length, 2); assert.match(mailTo(human, 'a')[1].body, /Install hold cleared \(by human\)/);
  assert.equal(context(a).sections.hold, undefined);
});

test('pick and a new heavy job are refused while it holds, with its reason, and not after', async t => {
  const f = fixture(t), human = f.store('human');
  addTask(human, { title: 'ready work' });
  assert.equal(pick(human, room).picked.length, 1);
  setHold(human, 'install', 'sassato 1.2.3');
  const refused = pick(human, room);
  assert.equal(refused.picked.length, 0); assert.match(refused.reason, /nothing picked: install hold \(sassato 1\.2\.3\), set by human/);
  await assert.rejects(() => runJob(f.store('a'), { kind: 'test', wait: false, command: [process.execPath, '-e', ''] }), /Job not started: install hold \(sassato 1\.2\.3\)/);
  assert.equal(human.get('SELECT count(*) n FROM jobs').n, 0, 'nothing was queued');
  clearHold(human, 'install');
  assert.equal(pick(human, room).picked.length, 1);
});

test(`it ends by itself after ${HOLD_MINUTES} minutes: recorded once, every role told, and hassist told which way`, t => {
  const f = fixture(t), human = f.store('human');
  const set = setHold(human, 'install', 'sassato 1.2.3', 'build-1');
  const later = Date.parse(set.ends_at) + 1000, sup = f.store('supervisor');
  assert.ok(holdActive(sup, Date.parse(set.ends_at) - 1000, 'build-1'));
  assert.equal(holdActive(sup, later, 'build-1'), undefined);
  assert.equal(settleHold(sup, Date.parse(set.ends_at) - 1000, 'build-1'), undefined, 'not before');
  assert.match(settleHold(sup, later, 'build-1').how, new RegExp(`${HOLD_MINUTES} minutes passed`));
  assert.equal(settleHold(sup, later, 'build-1'), undefined, 'once');
  const told = mailTo(sup, 'hassist');
  assert.match(told.at(-1).body, /ended by itself: 45 minutes passed/);
  assert.match(mailTo(sup, 'a').at(-1).body, /Install hold cleared \(45 minutes passed\)/);
  assert.equal(JSON.parse(holdEvents(sup).at(-1).detail).by, 'itself');
  assert.equal(showHold(sup).state, 'none');
});

test('it ends by itself when a new build starts: a build other than the one that set it reads no hold and records the end', t => {
  const f = fixture(t), human = f.store('human');
  setHold(human, 'install', 'sassato 1.2.3', 'build-1');
  const sup = f.store('supervisor');
  assert.ok(holdActive(sup, Date.now(), 'build-1'), 'the old build still holds');
  assert.equal(holdActive(sup, Date.now(), 'build-2'), undefined);
  assert.match(settleHold(sup, Date.now(), 'build-2').how, /the new build build-2 started/);
  assert.match(mailTo(sup, 'hassist').at(-1).body, /ended by itself: the new build build-2 started/);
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

test('a job queued before the hold is refused at admission: the hold is read in the transaction that would start it', t => {
  const f = fixture(t), a = f.store('a');
  const id = enqueue(a, 'test', [process.execPath, '-e', ''], machine());
  setHold(f.store('human'), 'install', 'sassato 1.2.3');
  const decision = admit(a, id, machine());
  assert.equal(decision.start, false); assert.equal(decision.never, true); assert.match(decision.reason, /install hold \(sassato 1\.2\.3\)/);
});

test('the hold is machine-wide: another workspace in the database is held too, and is not the one to end or clear it', t => {
  const f = fixture(t), human = f.store('human');
  const other = new Store(f.db, 'human'); t.after(() => { try { other.close(); } catch {} });
  initWorkspace(other, 'other', fixtureConfig); other.use('other');
  setHold(human, 'install', 'sassato 1.2.3');
  addTask(other, { title: 'work elsewhere' });
  assert.match(pick(other, room).reason, /install hold/);
  assert.throws(() => clearHold(other, 'install'), /set in another workspace/);
  assert.equal(settleHold(other, Date.now() + HOLD_MINUTES * 60_000 + 1000), undefined, 'the setting workspace records its end');
  assert.equal(holdActive(other, Date.now() + HOLD_MINUTES * 60_000 + 1000), undefined, 'but it reads as ended');
});

test('a hold that ended by itself keeps its own end when a new one is set or a clear comes late, and the writer is told too', t => {
  const f = fixture(t), human = f.store('human');
  setHold(human, 'install', 'first', 'build-1');
  // The running build is not build-1: for it the first hold has ended. A new set records that end first.
  setHold(f.store('hassist'), 'install', 'second');
  assert.deepEqual(holdEvents(human).map(e => [e.action, JSON.parse(e.detail).by ?? null]), [['set', null], ['cleared', 'itself'], ['set', null]]);
  assert.match(mailTo(human, 'hassist').find(m => /ended by itself/.test(m.body)).body, /first\) ended by itself: the new build/);
  const sup = f.store('supervisor'), late = Date.now() + HOLD_MINUTES * 60_000 + 1000;
  settleHold(sup, late);
  assert.match(mailTo(sup, 'supervisor').at(-1).body, /second\) ended by itself: 45 minutes passed/, 'the supervisor that recorded it is told as well');
});
