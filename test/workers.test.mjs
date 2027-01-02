// T4725: workers per model, step 1. The places are counted against made-up requests and generations, and the setting only
// reports: a round with numbers set records what a round without them does. No provider runs.
import { fixtureConfig } from './fixtures/team.mjs';
import { cli, fixture, moved, NEW, OLD, PAIR, ROOM, SOL } from './fixtures/workers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { barredRoles, offeredTask, pick } from '../dist/pick.js';
import { pickWithAdvice } from '../dist/placement-advice.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, setRole } from '../dist/coordination.js';
import { addDependency, reviewTask, submitTask, takeTask, answerQuestion } from '../dist/tasks.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { drainReported } from '../dist/placement.js';
import { proposeRule } from '../dist/rules.js';
import { assertRead, openReads, readerOf, readHeld } from '../dist/supervisor-reads.js';
import { idleOpenWork, nudgeWork, waitForWork } from '../dist/mail-wait.js';
import { startable } from '../dist/supervisor-start.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { setHold } from '../dist/install-hold.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { addSupervisorRoles, getSupervisorPolicy } from '../dist/supervisor-policy.js';
import { assertRunsOn, noPlace, openStart, placesTaken, requestStart } from '../dist/supervisor-start.js';
import { startAll } from '../dist/supervisor-startall.js';
import { startNext } from '../dist/supervisor-next.js';
import { startOutcome, successorRound } from '../dist/supervisor-successor.js';
import { idleBlocker, idleRequest, tellKept } from '../dist/supervisor-idle.js';
import { assertBySetting, freeName, waitsForRoom, workersRound } from '../dist/supervisor-workers.js';
import { assertFinishStart, reportLong, returnPicked } from '../dist/supervisor-next.js';
import { nextSettings, storeNext } from '../dist/role-next.js';
import { moveNames } from '../dist/workers-names.js';
import { inLook, once as askOnce, readOnce } from '../dist/look.js';
import { placementRoles, startCheckout } from '../dist/supervisor-placement.js';
import { registerCheckout } from '../dist/checkouts.js';
import { finishBySetting, parseWorkers, placesOf, setWorkers, settingRefusal, workersReport } from '../dist/workers.js';

const HOURS = 3_600_000;

const count = (f) => Object.fromEntries(workersReport(f.s).workers.concat(workersReport(f.s).not_listed).map((e) => [e.model, `${e.taken} of ${e.number}`]));

test('the list is exact models in an order, each once, with a number from 0 to 32', (t) => {
  assert.deepEqual(parseWorkers(`${NEW}=4, ${PAIR}=2,Claude Opus 5.5=0`), [
    { model: NEW, advisor: null, number: 4 }, { model: 'claude-sonnet-5-6', advisor: NEW, number: 2 }, { model: OLD, advisor: null, number: 0 }]);
  for (const [bad, why] of [['opus=1', /exact model/], [`${NEW}+opus=1`, /exact model/], [`${NEW}=33`, /0 to 32/], [`${NEW}=-1`, /0 to 32/], [NEW, /=N/], [`${NEW}=1,`, /empty entry/i],
    ['claude-sonnet-5-6=1', undefined], ['claude-haiku-5-5=1', /no class of task/], [`${SOL}+${NEW}=1`, /Only a Claude model/], [`${NEW}+=1`, /MODEL\+ADVISOR/], [`${NEW}+${NEW}+${NEW}=1`, /MODEL\+ADVISOR/], ['gemini-helium=1', /exact model/], ['astra=1', /exact model/], [`${NEW}-x=1`, /exact model/]])
    if (why) assert.throws(() => parseWorkers(bad), why, bad); else assert.equal(parseWorkers(bad).length, 1, 'the older sonnet class needs no advisor');
  const f = fixture(t);
  assert.throws(() => setWorkspaceSettings(f.s, { workers: parseWorkers(`${NEW}=1,${NEW}=2`) }), /each model once/);
});

test('a human or a role in workers_setters changes one number; only a human names the setters, the list and its order', (t) => {
  const f = fixture(t, { workers: `${NEW}=4,${OLD}=2` });
  const before = workspaceSettings(f.s);
  assert.throws(() => f.as('lead', () => setWorkers(f.s, NEW, '1')), /Only a human or a role in workers_setters/);
  setWorkspaceSettings(f.s, { workers_setters: ['lead'] });
  for (const role of ['lead', 'opus-1']) for (const patch of [{ workers_setters: ['opus-1'] }, { workers: [] }]) assert.throws(() => f.as(role, () => setWorkspaceSettings(f.s, patch)), /human/i);
  assert.throws(() => f.as('opus-1', () => setWorkers(f.s, NEW, '1')), /workers_setters/);
  assert.deepEqual(f.as('lead', () => setWorkers(f.s, OLD, '0')), { model: OLD, was: 2, number: 0, taken: 0 });
  assert.equal(setWorkers(f.s, PAIR, '2').was, null);
  assert.deepEqual(workspaceSettings(f.s), { ...before, workers_setters: ['lead'], workers: parseWorkers(`${NEW}=4,${OLD}=0,${PAIR}=2`) }, 'the order stands, a new model goes last, and nothing else moves');
  assert.equal(f.s.get("SELECT actor FROM events WHERE action='settings-updated' ORDER BY id DESC LIMIT 1 OFFSET 1").actor, 'lead');
  assert.throws(() => setWorkspaceSettings(f.s, { workers_setters: ['nobody'] }), /nobody/);
});

test('a place is taken by a record in any state and by a start asked for, and given back by a refusal or a removed record', (t) => {
  const f = fixture(t, { workers: `${NEW}=3,${OLD}=0,${PAIR}=1` });
  // The launch record counts, not the role: opus-1 was set to the new model while its generation runs the old one.
  f.live('opus-1', { model: OLD });
  f.live('opus-2', { model: `${NEW}[1m]`, state: 'stopped' });
  f.live('sonnet-opus-1', { model: 'claude-sonnet-5-6', advisor: NEW, generation: 2 });
  assert.deepEqual(count(f), { [NEW]: '1 of 3', [OLD]: '1 of 0', [PAIR]: '1 of 1' }, 'an uncertain state holds its place, a replacement takes one');
  // A start by a human names no model and by the supervisor names one; both take a place.
  f.asked('opus-3'); f.asked('sol-1', { by: 'finish', provider: 'codex', model: SOL });
  assert.deepEqual(count(f), { [NEW]: '2 of 3', [OLD]: '1 of 0', [PAIR]: '1 of 1', [SOL]: '1 of 0' });
  // The record of a start whose outcome is not written yet is the same place.
  f.live('opus-3', { model: NEW, state: 'starting' });
  assert.equal(count(f)[NEW], '2 of 3');
  f.s.event('supervisor-start', 'sol-1', 'refused', { reason: 'no' });
  assert.equal(count(f)[SOL], undefined, 'a refusal gives it back');
  f.s.run("DELETE FROM managed_transitions WHERE worker_id='w-opus-1'"); f.s.run("DELETE FROM managed_workers WHERE role='opus-1'");
  assert.equal(count(f)[OLD], '0 of 0', 'a verified retirement removes the record');
});

test('the orchestrator, the coordinators and the controller take no place', (t) => {
  const f = fixture(t, { workers: `${NEW}=3` });
  f.live('opus-1', { model: NEW }); f.live('opus-2', { model: NEW }); f.live('lead', { model: NEW });
  assert.deepEqual(placesOf(f.s).map((p) => p.role), ['opus-1', 'opus-2']);
  setWorkspaceSettings(f.s, { orchestrator: 'opus-2' });
  assert.deepEqual(placesOf(f.s).map((p) => p.role), ['opus-1']);
});

test('a ready task starts on the first entry with a free place, falls to the next of its tier, and else waits with the reason per model', (t) => {
  const f = fixture(t, { workers: `${NEW}=1,${SOL}=1,${PAIR}=1,${OLD}=0`, maximum: 6 });
  const [a, b, c, d, e] = [f.task('A'), f.task('B'), f.task('C'), f.task('D', { needs: 'tier-3' }), f.task('E', { needs: 'tier-1' })];
  assert.deepEqual(f.says(), {
    [a]: `start ${NEW}: 0 of 1 taken`, [b]: `start ${SOL}: 0 of 1 taken`,
    [c]: `wait: tier-2: ${NEW} 1 of 1, ${SOL} 1 of 1, ${OLD} 0 of 0`,
    [d]: `start ${PAIR}: 0 of 1 taken`, [e]: `wait: tier-1: ${NEW} 1 of 1`,
  });
  // Rotation: the order is the preference, and the places taken by the old model do not count for the new one.
  setWorkspaceSettings(f.s, { workers: parseWorkers(`${SOL}=1,${NEW}=2,${OLD}=0`) });
  f.live('opus-1', { model: OLD }); f.live('opus-2', { model: NEW });
  f.s.run("UPDATE tasks SET owner='opus-1',status='doing' WHERE id=?", Number(d.slice(1))); f.s.run("UPDATE tasks SET owner='opus-2',status='doing' WHERE id=?", Number(e.slice(1)));
  assert.deepEqual(f.says(), { [a]: `start ${SOL}: 0 of 1 taken`, [b]: `start ${NEW}: 1 of 2 taken`, [c]: `wait: tier-2: ${SOL} 1 of 1, ${NEW} 2 of 2, ${OLD} 1 of 0` });
});

test('older classes, a kind, a named role, the ceiling and the room are read as a start reads them', (t) => {
  const f = fixture(t, { workers: `${NEW}=2,${SOL}=2`, maximum: 2 });
  const core = f.task('Core', { needs: 'core' });
  const kind = f.task('For a kind', { forRole: 'sol-*' }), named = f.task('Named', { forRole: 'sonnet-opus-1' });
  assert.deepEqual(f.says(), { [core]: `start ${NEW}: 0 of 2 taken`, [kind]: `start ${SOL}: 0 of 2 taken`, [named]: `wait: tier-2: ${PAIR} does not do tier-2` });
  setWorkers(f.s, NEW, '0');
  const mine = f.task('Mine', { forRole: 'opus-3' });
  assert.equal(f.says()[mine], `wait: tier-2: ${NEW} 0 of 0`, 'a name with no session waits for a place of its own model');
  requestStop(f.s, ['opus-3']);
  assert.equal(f.says()[mine], 'wait: tier-2: a STOP is active for opus-3');
  resumeWork(f.s, ['opus-3']);
  f.asked('opus-3');
  assert.equal(f.says()[mine], undefined, 'a name with a start asked for has its worker');
  f.live('opus-1', { model: NEW });
  assert.match(f.says()[kind], /wait: tier-2: the policy's 2 workers are all in use or asked for/);
  const g = fixture(t, { workers: `${NEW}=2` }), heavy = [g.task('Heavy', { heavy: true }), g.task('Heavy too', { heavy: true })];
  assert.deepEqual(g.says(), { [heavy[0]]: `start ${NEW}: 0 of 2 taken`, [heavy[1]]: 'wait: tier-2: a heavy task was given already this round' });
  assert.match(g.says({ room: { load: 0, mem: 100 } })[heavy[0]], /wait: tier-2: 100 MB available/);
});

test('an Opus slot gives ready tier-one work precedence over a fresh high tier-two start', t => {
  const f = moved(t, `${NEW}=1`, ['opus-1']);
  const fallback = f.task('Tier two at high', { forRole: 'opus-*', effort: 'high', priority: 80 });
  const tierOne = f.task('Tier one for the same slot', { forRole: 'opus-*', needs: 'tier-1', priority: 10 });
  assert.match(f.says()[fallback], new RegExp(`Tier-1 task ${tierOne} is ready for opus-1`));
  assert.deepEqual([...f.round()], [`${tierOne} opus-1 ${NEW}`]);
});

test('a finished worker above its number ends; else it is offered a task on the same files within eight hours; else it ends', (t) => {
  const f = fixture(t, { workers: `${NEW}=2,${OLD}=0` });
  f.done('opus-1', 'studio'); f.done('opus-2', 'studio'); f.done('opus-3', 'studio');
  f.live('opus-1', { model: OLD }); f.live('opus-2', { model: NEW }); f.live('opus-3', { model: NEW, age: 9 * HOURS });
  const other = f.task('Other files', { area: 'spec' }), near = f.task('Same files', { area: 'studio' });
  assert.deepEqual(f.says(), {
    'opus-1': `retire: ${OLD}: 1 of 0, above its number`, 'opus-2': `offer ${near}: ${NEW}: on the same files`, 'opus-3': `retire: ${NEW}: eight hours old or more`,
    [other]: `wait: tier-2: ${NEW} 2 of 2, ${OLD} 1 of 0`,
  });
  // One that holds work is at no boundary, whatever its number.
  for (const [role, id] of [['opus-1', other], ['opus-2', near]]) f.s.run("UPDATE tasks SET owner=?,status='doing' WHERE id=?", role, Number(id.slice(1)));
  assert.deepEqual(Object.keys(f.says()), ['opus-3']);
});

test('nothing is said with no number set, during a STOP of the supervisor or during an install hold', (t) => {
  const none = fixture(t); none.task('Ready');
  assert.equal(none.would(), undefined);
  assert.equal(workersReport(none.s).none, 'no number is set');
  const f = fixture(t, { workers: `${NEW}=1` }); f.task('Ready');
  assert.equal(f.would().length, 1);
  setHold(f.s, 'install', 'a new build');
  assert.equal(f.would(), undefined);
  const g = fixture(t, { workers: `${NEW}=1` }); g.task('Ready');
  requestStop(g.s, ['lead']);
  assert.equal(g.would(), undefined);
});

test('a round with numbers set records what a round without them records, and logs both decisions once', async (t) => {
  const seen = [];
  for (const workers of [undefined, `${NEW}=1,${OLD}=0`]) {
    const f = fixture(t, { workers, placement: ['opus-1', 'opus-2'] });
    f.done('opus-1', 'studio'); f.live('opus-1', { model: OLD });
    f.task('Same files', { area: 'studio' }); f.task('Other files', { area: 'spec' });
    const from = f.s.get('SELECT max(id) id FROM events').id, log = [], io = { log: (e) => log.push(e), locks: [], room: ROOM };
    for (let i = 0; i < 3; i++) await f.as('lead', () => successorRound(f.s, Date.now(), io)).finally(() => { f.s.actor = 'human'; });
    const events = f.s.all('SELECT actor,entity,entity_id,action FROM events WHERE id>? ORDER BY id', from);
    seen.push({ events, tasks: f.s.all('SELECT id,owner,for_role,status,version FROM tasks ORDER BY id'), rest: log.filter((e) => e.event !== 'workers').map(({ event, step, task, outcome, role }) => ({ event, step, task, outcome, role })), said: log.filter((e) => e.event === 'workers') });
  }
  const [without, withNumbers] = seen;
  assert.ok(without.events.length, 'the rounds did something');
  for (const key of ['events', 'tasks', 'rest']) assert.deepEqual(withNumbers[key], without[key], key);
  assert.deepEqual(without.said, []);
  const first = withNumbers.said.map(({ finished, ready, setting, today, acted }) => ({ id: finished ?? ready, setting, today, acted }));
  assert.deepEqual(first.find((x) => x.id === 'opus-1'), { id: 'opus-1', setting: 'retire', today: 'kept: holds T3 (open)', acted: false });
  assert.deepEqual(first.find((x) => x.id === 'T3'), { id: 'T3', setting: `start ${NEW}`, today: 'assigned opus-1', acted: false });
  assert.equal(new Set(first.map((x) => JSON.stringify(x))).size, first.length, 'nothing is said twice');
});

test('the comparison is made in the first round and every tenth after it (T5214)', async (t) => {
  const f = fixture(t, { workers: `${NEW}=1` }), log = [], io = { log: (e) => log.push(e), locks: [], room: ROOM }, said = [];
  for (let round = 1; round <= 21; round++) {
    const id = f.task(`Ready ${round}`), from = log.length;
    await f.as('lead', () => successorRound(f.s, Date.now(), io)).finally(() => { f.s.actor = 'human'; });
    const ready = log.slice(from).filter((e) => e.event === 'workers' && e.acted === false).map((e) => e.ready);
    if (ready.length) said.push([round, ready.length, ready.includes(id)]);
  }
  assert.deepEqual(said, [[1, 1, true], [11, 10, true], [21, 10, true]], 'and nothing that still stands is left out');
});

test('a report that fails is logged and the round goes on', async (t) => {
  const f = fixture(t, { workers: `${NEW}=1`, placement: ['opus-1'] });
  f.live('opus-1', { model: NEW }); f.s.run("UPDATE managed_workers SET context='{' WHERE role='opus-1'");
  const log = [];
  await f.as('lead', () => successorRound(f.s, Date.now(), { log: (e) => log.push(e), locks: [], room: ROOM })).catch(() => {}).finally(() => { f.s.actor = 'human'; });
  assert.equal(log.filter((e) => e.event === 'workers' && e.step === 'skipped').length, 1);
  assert.ok(log.some((e) => e.event !== 'workers'), 'the round ran');
});

test('the commands: the report for a reader and as JSON, a number set by a named role, and refusals', (t) => {
  const f = fixture(t, { workers: `${NEW}=4,${OLD}=0` });
  f.live('opus-1', { model: OLD }); f.task('Ready');
  assert.equal(f.run(['workers', 'set', NEW, '3'], 'lead').status, 3);
  assert.equal(f.run(['workspace', 'set', '--workers-setters', 'lead']).status, 0);
  const set = f.run(['workers', 'set', NEW, '3', '--json'], 'lead');
  assert.deepEqual(JSON.parse(set.stdout), { model: NEW, was: 4, number: 3, taken: 0 }, set.stderr);
  assert.equal(f.run(['workers', 'set', 'opus', '3'], 'lead').status, 2);
  assert.equal(f.run(['workspace', 'set', '--workers', `${NEW}=1`], 'lead').status, 3);
  const last = f.s.get('SELECT max(id) id FROM events').id, text = f.run(['workers'], 'opus-2').stdout;
  assert.match(text, new RegExp(`${NEW}  0 of 3\\n  ${OLD}  1 of 0: opus-1\\n`));
  // The command reads this machine's own load and memory, so it may also wait for room.
  assert.match(text, /T2: (start claude-opus-5-6 \(0 of 3 taken\)|wait \(tier-2: .*\))\. Today: left to the pick/);
  const json = JSON.parse(f.run(['workers', '--json', '--limit', '1'], 'opus-2').stdout);
  assert.equal(json.acts, false); assert.equal(json.decisions.length, 1);
  assert.equal(f.s.get('SELECT max(id) id FROM events').id, last, 'the report writes nothing');
  assert.equal(f.run(['workspace', 'set', '--workers', 'none']).status, 0);
  assert.equal(workspaceSettings(f.s).workers, undefined);
});

// T4726, step 2: a place is taken in the transaction that asks, and the request says what the start runs on.
const own = (f, role, more = {}) => { const id = f.task(`For ${role}`, { needs: 'opus', ...more }); f.as(role, () => takeTask(f.s, id)); return id; };
const FULL = /workers are all in use or asked for/;

test('of two starts asked for at once, one takes the last place and the other is refused (T4726)', async (t) => {
  const f = fixture(t, { maximum: 2 });
  f.live('opus-3', { model: NEW });
  const url = (file) => JSON.stringify(new URL(`../dist/${file}.js`, import.meta.url).href);
  // Each has read that a place is free, and says so, before either writes.
  const ask = (role) => spawn(process.execPath, ['--input-type=module', '-e', `
    import { Store } from ${url('storage')}; import { noPlace, requestStart } from ${url('supervisor-start')};
    const s = new Store(${JSON.stringify(f.s.path)}, 'human'); s.use('team');
    console.log(noPlace(s, '${role}') ?? 'free');
    process.stdin.once('data', () => { try { requestStart(s, '${role}', '${own(f, role)}', '${f.checkout}'); console.log('asked'); } catch (e) { console.log(e.message); } s.close(); process.exit(0); });`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const children = ['opus-1', 'opus-2'].map(ask), out = children.map(() => '');
  children.forEach((c, i) => c.stdout.on('data', (d) => { out[i] += d; }));
  await Promise.all(children.map((c) => once(c.stdout, 'data')));
  assert.deepEqual(out.map((x) => x.trim()), ['free', 'free']);
  const ended = children.map((c) => once(c, 'close'));
  for (const c of children) c.stdin.write('go\n');
  await Promise.all(ended);
  const said = out.map((x) => x.trim().split('\n')[1]).sort((a, b) => (a === 'asked' ? -1 : 1));
  assert.equal(said[0], 'asked'); assert.match(said[1], FULL);
  assert.equal(placesTaken(f.s).size, 2);
});

test('every route that asks for a start is held to the ceiling, and a refusal or a removed record gives the place back (T4726)', (t) => {
  const f = fixture(t, { maximum: 1 });
  setWorkspaceSettings(f.s, { pick_start_roles: ['opus-2'] });
  const one = own(f, 'opus-1'), room = { load: 0, mem: 64_000 };
  f.task('Next work', { needs: 'opus' });
  const requests = () => f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-start' AND action='requested'").n;
  const routes = () => ({
    human: (() => { try { requestStart(f.s, 'opus-1', one, f.checkout); return 'asked'; } catch (e) { return e.message; } })(),
    finish: f.as('lead', () => f.s.tx(() => startNext(f.s, 'opus-2', f.checkout, room))).reason,
    service: f.as('lead', () => startAll(f.s, { log() {} }, ['claude'], () => ({ state: 'current' }))).find((x) => x.role === 'opus-1').reason,
  });
  f.asked('sol-1');
  const before = requests(), full = routes();
  assert.match(full.human, FULL); assert.match(full.finish, FULL);
  assert.equal(requests(), before, 'nothing is asked for');
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE owner='opus-2'").n, 0, 'and no task is given');
  f.s.event('supervisor-start', 'sol-1', 'refused', { reason: 'no' });
  assert.equal(noPlace(f.s, 'opus-1'), undefined);
  f.live('sol-2', { state: 'blocked' });
  assert.match(noPlace(f.s, 'opus-1'), FULL, 'a record in an uncertain state holds its place');
  assert.equal(noPlace(f.s, 'sol-2'), undefined, 'its own place is no hindrance to it');
  f.s.run("DELETE FROM managed_transitions WHERE worker_id='w-sol-2'"); f.s.run("DELETE FROM managed_workers WHERE role='sol-2'");
  assert.equal(routes().human, 'asked');
});

test('a request says what the start runs on, and its place is that model\'s until its outcome (T4726)', (t) => {
  const f = fixture(t, { workers: `${PAIR}=1,${OLD}=0` });
  requestStart(f.s, 'sonnet-opus-1', own(f, 'sonnet-opus-1', { needs: 'sonnet', effort: 'high' }), f.checkout);
  const { provider, model, advisor, effort } = openStart(f.s, 'sonnet-opus-1');
  assert.deepEqual({ provider, model, advisor, effort }, { provider: 'claude', model: 'claude-sonnet-5-6', advisor: NEW, effort: 'high' });
  setRole(f.s, 'sonnet-opus-1', { model: OLD }); setWorkspaceSettings(f.s, { advisor: {} });
  assert.deepEqual(count(f), { [PAIR]: '1 of 1', [OLD]: '0 of 0' });
  // The record made for it, its outcome not written yet, is the same place.
  f.live('sonnet-opus-1', { state: 'starting', model: 'claude-sonnet-5-6', advisor: NEW });
  assert.equal(placesTaken(f.s).size, 1); assert.equal(count(f)[PAIR], '1 of 1');
});

test('a number lowered under the places taken ends nothing and takes back no request (T4726)', (t) => {
  const f = fixture(t, { workers: `${NEW}=2` });
  f.live('opus-1', { model: NEW }); requestStart(f.s, 'opus-2', own(f, 'opus-2'), f.checkout);
  setWorkers(f.s, NEW, '0');
  assert.deepEqual(count(f), { [NEW]: '2 of 0' });
  assert.ok(openStart(f.s, 'opus-2')); assert.equal(getSupervisorPolicy(f.s).maximum_workers, 6);
  assert.equal(noPlace(f.s, 'opus-3'), undefined, 'the number decides nothing yet: the ceiling does');
});

test('an entry for reviews only is passed over for a task and keeps its flag when its number changes (T4727)', (t) => {
  const f = fixture(t, { workers: `${SOL}=2:reviews-only,${NEW}=1` });
  assert.deepEqual(workspaceSettings(f.s).workers, [{ model: SOL, advisor: null, number: 2, reviews_only: true }, { model: NEW, advisor: null, number: 1 }]);
  const first = f.task('First'), second = f.task('Second');
  assert.deepEqual(f.says(), { [first]: `start ${NEW}: 0 of 1 taken`, [second]: `wait: tier-2: ${SOL} reviews only, ${NEW} 1 of 1` });
  setWorkspaceSettings(f.s, { workers_setters: ['lead'] });
  f.as('lead', () => setWorkers(f.s, SOL, '1'));
  assert.deepEqual(workspaceSettings(f.s).workers[0], { model: SOL, advisor: null, number: 1, reviews_only: true });
  assert.match(f.run(['workers']).stdout, new RegExp(`${SOL}  0 of 1, reviews only`));
  // Named for a worker of that model, a task waits too; a worker of it that finished is offered none.
  const named = f.task('Named', { owner: 'sol-1' });
  assert.equal(f.says()[named], `wait: tier-2: ${SOL} reviews only`);
  f.done('sol-2', 'service'); f.live('sol-2'); f.task('Same files', { area: 'service' });
  assert.match(f.says()['sol-2'], /^retire: .*no ready task on the same files/);
  for (const bad of [`${SOL}=2:reads`, `${SOL}=2:`, `${SOL}:reviews-only`]) assert.throws(() => parseWorkers(bad), /reviews-only/, bad);
});

test('only a human moves names under the setting, and only workers can be moved (T4727)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1` });
  assert.equal('workers_names' in workspaceSettings(f.s), false, 'empty until a human names one');
  assert.throws(() => f.as('lead', () => setWorkspaceSettings(f.s, { workers_names: ['opus-1'] })), /human/i);
  setWorkspaceSettings(f.s, { workers_setters: ['lead'], workers_names: ['opus-1', 'opus-2'] });
  f.as('lead', () => setWorkers(f.s, NEW, '2'));
  assert.deepEqual(workspaceSettings(f.s).workers_names, ['opus-1', 'opus-2'], 'a number moves no name');
  for (const [names, why] of [[['human'], /only workers/], [['nobody'], /nobody/], [['opus-1', 'opus-1'], /distinct/], ['opus-1', /distinct/]]) assert.throws(() => setWorkspaceSettings(f.s, { workers_names: names }), why);
  assert.throws(() => setWorkspaceSettings(f.s, { named_roles: ['opus-1'] }), /only workers; opus-1/, 'a name kept apart is taken out first');
  assert.throws(() => setWorkspaceSettings(f.s, { orchestrator: 'opus-2' }), /only workers; opus-2/);
});

const asked = (f, role) => f.s.all("SELECT action,json_extract(detail,'$.task') task FROM events WHERE entity='supervisor-idle' AND entity_id=? ORDER BY id", role).map((e) => e.task ? `${e.action} ${e.task}` : e.action);
const worker = (f, role) => f.s.get('SELECT * FROM managed_workers WHERE role=?', role);
const finish = (f, role) => f.as('lead', () => f.s.tx(() => finishBySetting(f.s, worker(f, role), { room: ROOM })))?.setting;

test('a finished worker whose name is under the setting is ended above its number, offered the same files, or ended (T4727)', (t) => {
  const f = fixture(t, { workers: `${NEW}=3,${OLD}=0` });
  // In none of today's finish, pick or placement lists: the setting alone decides for them. opus-3 is not moved.
  setWorkspaceSettings(f.s, { finish_roles: [], workers_names: ['opus-1', 'opus-2', 'sol-1'] });
  for (const role of ['opus-1', 'opus-2', 'opus-3', 'sol-1']) f.done(role, 'studio');
  f.live('opus-1', { model: OLD }); f.live('opus-2', { model: NEW }); f.live('opus-3', { model: NEW }); f.live('sol-1', { model: SOL });
  const near = f.task('Same files', { area: 'studio' });
  assert.equal(finish(f, 'opus-1'), 'retire'); assert.deepEqual(asked(f, 'opus-1'), ['requested']);
  assert.equal(finish(f, 'opus-2'), `offer ${near}`); assert.deepEqual(asked(f, 'opus-2'), [`offered ${near}`]);
  assert.equal(finish(f, 'sol-1'), 'retire', 'a model that is not listed has the number 0');
  assert.equal(finish(f, 'opus-3'), undefined, 'a name that is not moved is not decided here'); assert.deepEqual(asked(f, 'opus-3'), []);
  assert.equal(f.s.task(near).owner, null, 'nothing is assigned');
  // The offer acknowledged and not taken: nothing else is on the same files, so it ends.
  assert.equal(finish(f, 'opus-2'), undefined, 'its mail is not done');
  f.s.run("UPDATE receipts SET state='done'");
  assert.equal(finish(f, 'opus-2'), 'retire');
});

test('with no number set at all, a moved name has the number 0; a STOP or an install hold decides nothing (T4727)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { workers_names: ['opus-1'] }); f.done('opus-1', 'studio'); f.live('opus-1', { model: NEW });
  requestStop(f.s, ['lead']);
  assert.equal(finish(f, 'opus-1'), undefined);
  resumeWork(f.s, ['lead']); setHold(f.s, 'install', 'a new build');
  assert.equal(finish(f, 'opus-1'), undefined);
  const g = fixture(t);
  setWorkspaceSettings(g.s, { workers_names: ['opus-1'] }); g.done('opus-1', 'studio'); g.live('opus-1', { model: NEW });
  assert.equal(finish(g, 'opus-1'), 'retire');
});

test('work in progress is never cut off when the number goes to 0 (T4727)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1` });
  setWorkspaceSettings(f.s, { workers_names: ['opus-1'] });
  const [doing, next] = [f.task('In progress'), f.task('Named for it', { owner: 'opus-1' })];
  f.as('opus-1', () => takeTask(f.s, doing)); f.live('opus-1', { model: NEW });
  setWorkers(f.s, NEW, '0');
  assert.equal(finish(f, 'opus-1'), undefined);
  f.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(doing.slice(1)));
  assert.equal(finish(f, 'opus-1'), undefined, 'a task assigned to it by name is finished first');
  f.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(next.slice(1)));
  assert.equal(finish(f, 'opus-1'), 'retire');
});

test('a parked task keeps the generation of every name but one under the setting (T4727)', (t) => {
  const f = fixture(t, { workers: `${NEW}=2` });
  for (const role of ['opus-1', 'opus-2']) {
    const id = f.task(`Parked by ${role}`); f.as(role, () => takeTask(f.s, id)); f.live(role, { model: NEW, launch: id });
    f.s.run("UPDATE tasks SET status='blocked' WHERE id=?", Number(id.slice(1)));
  }
  assert.match(idleBlocker(f.s, worker(f, 'opus-1')), /launch task T\d+ is not finished/);
  setWorkspaceSettings(f.s, { workers_names: ['opus-1'] });
  assert.equal(idleBlocker(f.s, worker(f, 'opus-1')), undefined);
  assert.match(idleBlocker(f.s, worker(f, 'opus-2')), /launch task T\d+ is not finished/, 'the other name keeps the rule of today');
  // Only parked work lets it go: open, doing or in review, the task still keeps it.
  for (const status of ['open', 'doing', 'review']) {
    f.s.run("UPDATE tasks SET status=? WHERE owner='opus-1' AND status!='done'", status);
    assert.match(idleBlocker(f.s, worker(f, 'opus-1')), new RegExp(`holds T\\d+ \\(${status}\\)`));
  }
});

const FUTURE = () => new Date(Date.now() + HOURS).toISOString(), PAST = () => new Date(Date.now() - HOURS).toISOString();
const set = (f, id, patch) => { for (const [key, value] of Object.entries(patch)) f.s.run(`UPDATE tasks SET ${key}=? WHERE id=?`, value, Number(id.slice(1))); };

test('an open task that cannot be started yet keeps only a name outside the setting; in progress it keeps every name (T6822)', (t) => {
  const f = fixture(t, { workers: `${NEW}=2` });
  setWorkspaceSettings(f.s, { workers_names: ['opus-1'] });
  const first = f.task('Comes first'); set(f, first, { status: 'blocked' });
  const held = (role) => idleBlocker(f.s, worker(f, role));
  // Named for it and owned by it alike.
  for (const [role, named] of [['opus-1', { forRole: 'opus-1' }], ['opus-2', { owner: 'opus-2' }]]) { f.live(role, { model: NEW }); addDependency(f.s, f.task(`Waits, for ${role}`, named), first); }
  const [mine, other] = ['opus-1', 'opus-2'].map((role) => `T${f.s.get('SELECT id FROM tasks WHERE title=?', `Waits, for ${role}`).id}`), holds = new RegExp(`^holds ${mine} \\(open\\)$`);
  assert.equal(held('opus-1'), undefined, 'waits on a task not done'); assert.equal(held('opus-2'), `holds ${other} (open)`, 'the rule of today for the other name');
  set(f, mine, { owner: 'opus-1' }); assert.equal(held('opus-1'), undefined, 'owned, it waits as well');
  set(f, mine, { status: 'doing' }); assert.equal(held('opus-1'), `holds ${mine} (doing)`, 'in progress it holds, whatever it waits on');
  set(f, mine, { status: 'open' }); set(f, first, { status: 'done' }); assert.match(held('opus-1'), holds, 'ready');
  set(f, mine, { not_before: FUTURE() }); assert.equal(held('opus-1'), undefined, 'its time is still to come');
  set(f, mine, { not_before: PAST() }); assert.match(held('opus-1'), holds, 'its time has come');
  // One that waits hides no other that is ready.
  set(f, mine, { not_before: FUTURE() }); const ready = f.task('Ready', { forRole: 'opus-1' }); assert.equal(held('opus-1'), `holds ${ready} (open)`);
});

test('a name let go with a waiting task is started for it when it is ready, and not before (T6822)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), first = f.task('Comes first'); set(f, first, { status: 'blocked' });
  const waits = f.task('Waits', { forRole: 'opus-1' }), later = f.task('Later', { forRole: 'opus-1' }); addDependency(f.s, waits, first); set(f, later, { not_before: FUTURE() });
  f.live('opus-1', { model: NEW }); assert.equal(finish(f, 'opus-1'), 'retire');
  f.s.run("DELETE FROM managed_transitions WHERE worker_id='w-opus-1'"); f.s.run("DELETE FROM managed_workers WHERE role='opus-1'");
  assert.deepEqual([f.round(), f.round()].map((r) => [...r]), [[], []], 'nothing to start yet');
  set(f, first, { status: 'done' });
  assert.deepEqual([...f.round()], [`${waits} opus-1 ${NEW}`]);
});

test('the log says why a name under the setting is kept, once for each time the reason changes (T6822)', (t) => {
  const f = moved(t, `${NEW}=2`, ['opus-1']), log = [], io = { log: (e) => log.push(e) }, kept = () => log.splice(0).filter((e) => e.kept).map((e) => `${e.kept} ${e.reason}`);
  const id = f.task('Work', { owner: 'opus-1' }); f.live('opus-1', { model: NEW }); f.live('opus-2', { model: NEW });
  f.round(io); f.round(io); assert.deepEqual(kept(), [`opus-1 holds ${id} (open)`], 'once, and not for a name outside the setting');
  set(f, id, { status: 'doing' }); f.round(io); f.round(io); assert.deepEqual(kept(), [`opus-1 holds ${id} (doing)`]);
  set(f, id, { status: 'done' }); f.round(io); assert.deepEqual(kept(), [], 'nothing keeps it');
});

test('a worker that only its mail keeps is named in the report with the reason, and told once what to acknowledge (T4844)', (t) => {
  const f = moved(t, `${NEW}=3`, ['opus-1', 'opus-2']), later = Date.now() + 11 * 60_000;
  const tell = (at = later) => f.as('lead', () => tellKept(f.s, at)).map((x) => `${x.role} ${x.mail}`), kept = () => workersReport(f.s).kept;
  f.done('opus-1', 'docs'); f.live('opus-1', { model: NEW }); f.live('opus-3', { model: NEW });
  const held = f.task('Work', { owner: 'opus-2' }); f.live('opus-2', { model: NEW });
  const old = ['opus-1', 'opus-2', 'opus-3'].map((role) => f.as('human', () => send(f.s, [role], 'For your information', {})).id);
  f.s.run("UPDATE receipts SET state='read'");
  assert.deepEqual(kept(), [{ role: 'opus-1', reason: `has mail not done: ${old[0]}` }, { role: 'opus-3', reason: `has mail not done: ${old[2]}` }], 'opus-2 has work');
  assert.match(f.run(['workers']).stdout, new RegExp(`With no task, and kept:\n  opus-1 has mail not done: ${old[0]}\n`));
  assert.deepEqual(tell(Date.now() + 9 * 60_000), [], 'the mail is not ten minutes old');
  f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,'opus-1','gate','[]','running',1,1,1,?,?)", f.s.ws, process.pid, new Date().toISOString());
  assert.deepEqual(tell(), [], 'its job still runs');
  f.s.run('DELETE FROM jobs');
  assert.deepEqual(tell(), [`opus-1 ${old[0]}`], 'not opus-2, which has work, nor opus-3, which nobody lets finish');
  const said = f.s.get('SELECT * FROM messages ORDER BY id DESC LIMIT 1');
  assert.equal(said.urgent, 1); assert.match(said.body, new RegExp(`keeps you from ending and your place from other work: ${old[0]}\\. .*sassato ack M1 M2`));
  assert.deepEqual(tell(later + HOURS), [], 'once for the generation');
  f.s.run("UPDATE receipts SET state='done' WHERE recipient='opus-1'");
  assert.equal(finish(f, 'opus-1'), 'retire', 'acknowledged, it ends'); assert.equal(f.s.task(held).status, 'open');
});

test('a task for a kind that does no such work says so when it is written, and is written all the same (T4783)', (t) => {
  const f = moved(t, `${NEW}=1,${PAIR}=2`, ['opus-1', 'sonnet-opus-1']);
  const add = (...more) => f.run(['add', 'For a kind', '--json', ...more]), said = /is for 'sonnet-opus-\*', and no worker of that kind does it: it asks for (.+?)\. It waits/;
  const unset = add('--for', 'sonnet-opus-*');
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(said.exec(unset.stdout + unset.stderr)?.[1], 'opus, as --needs is not set');
  const id = JSON.parse(unset.stdout).id;
  assert.equal(f.s.task(id).for_kind, 'sonnet-opus-*');
  for (const fits of [['--for', 'sonnet-opus-*', '--needs', 'sonnet'], ['--for', 'opus-*']]) { const r = add(...fits); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout + r.stderr, /no worker of that kind/, fits.join(' ')); }
  const changed = f.run(['update', id, '--expect', String(f.s.task(id).version), '--needs', 'sonnet', '--json']);
  assert.equal(changed.status, 0, changed.stderr); assert.doesNotMatch(changed.stdout + changed.stderr, /no worker of that kind/);
});

test('a name under the setting is in none of the lists it replaces, and a name that is not keeps them (T4727)', async (t) => {
  const f = fixture(t, { workers: `${NEW}=1`, placement: ['opus-1', 'opus-2'] });
  setWorkspaceSettings(f.s, { placement_start_roles: ['opus-1', 'opus-2'], pick_start_roles: ['opus-1', 'opus-2', 'opus-3'], workers_names: ['opus-1', 'opus-3'] });
  assert.deepEqual(placementRoles(f.s), ['opus-2']);
  f.task('Ready'); setWorkspaceSettings(f.s, { placement_roles: [], placement_start_roles: [] });
  assert.equal(f.as('lead', () => startNext(f.s, 'opus-3', f.checkout, ROOM)), undefined, 'its retirement asks for no start by the pick');
  assert.ok(f.as('lead', () => startNext(f.s, 'opus-2', f.checkout, ROOM)), 'the other name still does');
});

const model = (f, role, value) => f.s.run('UPDATE roles SET model=? WHERE name=?', value, role);

test('a ready task gets a fresh start of the first model with a free place, on the lowest free name, with the model written on it (T4727)', (t) => {
  const f = moved(t, `${NEW}=2,${SOL}=1,${OLD}=0`, ['opus-3', 'opus-2', 'opus-1', 'sol-1', 'sonnet-opus-1']);
  for (const role of ['opus-1', 'opus-2', 'opus-3']) model(f, role, OLD);
  // The old model at 0 with work in progress: it keeps its place and its task, and takes nothing from the new one.
  const held = f.task('In progress'); f.as('opus-1', () => takeTask(f.s, held)); f.live('opus-1', { model: OLD, launch: held });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((x) => f.task(x));
  assert.deepEqual([...f.round()], [`${a} opus-2 ${NEW}`, `${b} opus-3 ${NEW}`, `${c} sol-1 ${SOL}`]);
  assert.deepEqual([f.s.role('opus-2').model, f.s.role('opus-1').model], [NEW, OLD], 'written on the name that starts, and on no other');
  const { by, task, checkout, provider, model: on, advisor } = openStart(f.s, 'opus-2');
  assert.deepEqual({ by, task, checkout, provider, on, advisor }, { by: 'workers', task: a, checkout: f.checkouts['opus-2'], provider: 'claude', on: NEW, advisor: null });
  assert.deepEqual([f.s.task(a).owner, f.s.task(d).owner, f.s.task(held).owner, worker(f, 'opus-1').state], ['opus-2', null, 'opus-1', 'running']);
  assert.deepEqual([...f.round()], [], 'every place is taken, so the last task waits');
  assert.deepEqual(f.waits(), [`${d} tier-2: ${NEW} 2 of 2, ${SOL} 1 of 1, ${OLD} 1 of 0`]);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='role' AND action='updated' AND json_extract(detail,'$.by_workers') IS NOT NULL").n, 2, 'a model that is right already is not written again');
});

for (const [whom, clause] of [['an unnamed start', { allow: [{ role: 'opus-1' }] }], ['the slot', { deny: [{ role: 'opus-1' }] }]]) test(`tier-one work that a rule keeps from ${whom} holds back no tier-two work of the same slot (T6615)`, (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), middle = f.task('Tier two', { effort: 'high', priority: 9 }), top = f.task('Tier one', { needs: 'tier-1', priority: 1 });
  const question = f.as('lead', () => proposeRule(f.s, 'placement.one-slot', JSON.stringify({ act: 'take', level: 'refuse', match: { needs: ['tier-1'] }, ...clause }))).question_id;
  const first = f.waits();
  assert.ok(first.some((x) => x.startsWith(`${middle} `) && x.includes(top)), first.join(' | '));
  answerQuestion(f.s, question, 'approve');
  // Also when the tier-one work comes first: it takes no place that it cannot use.
  if (whom === 'the slot') f.s.run('UPDATE tasks SET priority=20 WHERE id=?', Number(top.slice(1)));
  assert.deepEqual([...f.round()], [`${middle} opus-1 ${NEW}`]);
});

test('work that a rule keeps from the lowest free slot starts on the next one (T6615)', (t) => {
  const f = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']), top = f.task('Tier one', { needs: 'tier-1' });
  answerQuestion(f.s, f.as('lead', () => proposeRule(f.s, 'placement.one-slot', JSON.stringify({ act: 'take', level: 'refuse', match: { needs: ['tier-1'] }, deny: [{ role: 'opus-1' }] }))).question_id, 'approve');
  assert.deepEqual([...f.round()], [`${top} opus-2 ${NEW}`]);
});

test('with no name moved nothing is started, and a name that is not moved is never used (T4727)', (t) => {
  const f = fixture(t, { workers: `${NEW}=4` }); f.task('Ready'); f.task('Named', { owner: 'opus-2' });
  const before = f.s.get('SELECT max(id) id FROM events').id;
  assert.deepEqual(f.as('lead', () => workersRound(f.s, { log() {}, room: ROOM, blocked: () => false })), []);
  assert.equal(f.s.get('SELECT max(id) id FROM events').id, before, 'nothing is written');
  const g = moved(t, `${NEW}=4`, ['opus-1']);
  const [a, , named] = [g.task('A'), g.task('B'), g.task('Named', { owner: 'opus-2' })];
  assert.deepEqual([...g.round()], [`${a} opus-1 ${NEW}`]);
  assert.equal(openStart(g.s, 'opus-2'), undefined); assert.equal(g.s.task(named).version, 1);
});

test('a task named for a moved name starts it on the entry of its family with a free place, or waits (T4727)', (t) => {
  const f = moved(t, `${SOL}=1,${NEW}=1,${OLD}=0`, ['opus-1', 'opus-2', 'sol-1']);
  model(f, 'opus-2', OLD);
  const named = f.task('Named', { owner: 'opus-2' }), routed = f.task('Routed', { forRole: 'opus-1' });
  assert.deepEqual([...f.round()], [`${named} opus-2 ${NEW}`], 'not on another family, and not on the model it had');
  assert.equal(openStart(f.s, 'opus-2').picked, false);
  assert.equal(f.s.task(routed).owner, null); assert.deepEqual([...f.round()], []);
});

test('a start is not asked for during a STOP or an install hold, on a name that is blocked, stopped or in use, or for a task on offer (T4727)', (t) => {
  const f = moved(t, `${NEW}=3`, ['opus-1', 'opus-2', 'opus-3']), a = f.task('A');
  assert.deepEqual([...f.round({ blocked: () => true })], []);
  requestStop(f.s, ['opus-1']);
  assert.deepEqual([...f.round({ blocked: (role) => role === 'opus-2' })], [`${a} opus-3 ${NEW}`]);
  const g = moved(t, `${NEW}=1`, ['opus-1']); g.task('A'); requestStop(g.s, ['lead']); assert.deepEqual([...g.round()], []);
  const h = moved(t, `${NEW}=1`, ['opus-1']); h.task('A'); setHold(h.s, 'install', 'a new build'); assert.deepEqual([...h.round()], []);
  // On offer to the worker that finished on the same files: held until it answers.
  const o = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']); o.done('opus-1', 'studio'); o.live('opus-1', { model: NEW });
  const near = o.task('Same files', { area: 'studio' });
  assert.equal(finish(o, 'opus-1'), `offer ${near}`);
  assert.deepEqual([...o.round()], []);
  o.s.run("UPDATE receipts SET state='done'");
  assert.deepEqual([...o.round()], [`${near} opus-2 ${NEW}`]);
});

test('work for a kind is held for the start as today, and one heavy task is started in a round (T4727)', (t) => {
  const f = moved(t, `${SOL}=1,${NEW}=2`, ['sol-1', 'opus-1', 'opus-2']);
  const kind = f.task('For the kind', { forRole: 'opus-*' });
  assert.deepEqual([...f.round()], [`${kind} opus-1 ${NEW}`]);
  assert.deepEqual([openStart(f.s, 'opus-1').reserved.kind, f.s.task(kind).owner, f.s.task(kind).for_kind], ['opus-*', 'opus-1', 'opus-*']);
  const [x, y] = [f.task('Heavy', { heavy: true }), f.task('Heavy too', { heavy: true })];
  assert.deepEqual([...f.round()], [`${x} sol-1 ${SOL}`]);
  assert.equal(f.s.task(y).owner, null);
});

test('the setting is asked again at the claim and at the commit of its start, and a refusal frees the task and the place (T4727)', (t) => {
  for (const [name, alter, why] of [
    ['a lower number', (f) => setWorkers(f.s, NEW, '0'), /1 places taken of 0/],
    ['the name taken out', (f) => setWorkspaceSettings(f.s, { workers_names: ['opus-2'] }), /no longer under it/],
    ['reviews only', (f) => setWorkspaceSettings(f.s, { workers: parseWorkers(`${NEW}=1:reviews-only`) }), /for reviews only now/],
    ['the task\'s incompatible tier', (f, id) => f.s.run("UPDATE tasks SET needs='tier-3' WHERE id=?", Number(id.slice(1))), /tier-3, which opus-1 .* does not do/],
    ['the task\'s new effort from its tier', (f, id) => f.s.run("UPDATE tasks SET needs='tier-1' WHERE id=?", Number(id.slice(1))), /asked for with effort medium.*run with high/],
  ]) {
    const f = moved(t, `${NEW}=1`, ['opus-1', 'opus-2']), id = f.task('A');
    f.round();
    const asked = openStart(f.s, 'opus-1'), check = () => f.as('lead', () => {
      assertFinishStart(f.s, 'opus-1', asked);
      assertBySetting(f.s, 'opus-1', asked);
      assertRunsOn(f.s, 'opus-1', asked);
    });
    check(); alter(f, id);
    assert.throws(check, why, name);
    f.as('lead', () => f.s.tx(() => { f.s.event('supervisor-start', 'opus-1', 'refused', { request: asked.id, reason: name }); returnPicked(f.s, 'opus-1', asked, name); }));
    assert.equal(f.s.task(id).owner, null, name); assert.equal(placesTaken(f.s).size, 0, name);
  }
});

test('a start waits for room on the machine, and a task whose starts were refused twice is not started a third time (T4727)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), id = f.task('A', { category: 'engine' });
  assert.deepEqual([...f.round({ room: { load: 999, mem: 64_000 } })], []);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual([...f.round()], [`${id} opus-1 ${NEW}`]);
    const asked = openStart(f.s, 'opus-1');
    assert.match(waitsForRoom(f.s, asked, { load: 999, mem: 64_000 }), /load is high/); assert.equal(waitsForRoom(f.s, asked, ROOM), undefined);
    f.as('lead', () => f.s.tx(() => { f.s.event('supervisor-start', 'opus-1', 'refused', { request: asked.id, reason: 'test' }); returnPicked(f.s, 'opus-1', asked, 'test'); }));
  }
  assert.deepEqual([...f.round()], []);
  setWorkspaceSettings(f.s, { workers_setters: ['lead'] });
  assert.equal(f.round().length, 1, 'a changed setting tries again');
});

test('a change stored for the next start is refused for a name under the setting (T4727)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']); f.live('opus-1', { model: NEW }); f.live('opus-2', { model: NEW });
  assert.throws(() => storeNext(f.s, 'opus-1', { model: OLD }), /workers set MODEL N/);
  assert.equal(storeNext(f.s, 'opus-2', { model: OLD }).at_next_start.model, OLD);
});

/** Work by `author`, submitted for review. */
function submitted(f, author, reviewers, more = {}) {
  const id = f.task(`Work of ${author}`, more); f.as(author, () => { takeTask(f.s, id); submitTask(f.s, id, 'ready to read', reviewers); }); return id;
}
/** A write of a role as its own live generation, with the token of its record. */
const acting = (f, role, fn) => {
  const token = 'x'.repeat(64), w = worker(f, role);
  if (!w) return f.as(role, () => fn(f.s));
  f.s.run('UPDATE managed_workers SET token_hash=? WHERE role=?', workerTokenHash(token), role);
  const s = new Store(join(f.dir, 'state.db'), role, { managedCredentials: { generation: String(w.generation), token } }); s.use('team');
  try { return fn(s); } finally { s.close(); }
};
const verdict = (f, role, id, approve) => acting(f, role, (s) => reviewTask(s, id, { approve, note: 'read it', expected_version: f.s.task(id).version }));
const setModels = (f, workers) => setWorkspaceSettings(f.s, { workers: parseWorkers(workers) });

test('a name under the setting needs no place in open_work_roles, and a name outside it is refused as before (T6207)', (t) => {
  const f = moved(t, `${NEW}=2,${SOL}=1`, ['opus-1', 'sol-1']);
  setWorkspaceSettings(f.s, { open_work_roles: ['opus-3'], placement_roles: [], placement_start_roles: [] });
  const barred = barredRoles(f.s);
  assert.deepEqual(['opus-1', 'opus-2', 'opus-3', 'sol-1', 'lead', 'human'].filter((r) => !barred.includes(r)), ['opus-1', 'opus-3', 'sol-1'], 'a person and a name outside the setting stay out');
  // A ready task and a read each start, and nothing is said of the list.
  const ready = f.task('Ready'), read = submitted(f, 'opus-3', ['sol-1']), outside = f.task('Named for a name outside', { owner: 'opus-2' });
  assert.equal(offeredTask(f.s, 'opus-1', ROOM), ready); assert.equal(offeredTask(f.s, 'opus-2', ROOM), undefined);
  assert.doesNotMatch(JSON.stringify(f.says()), /open_work_roles/);
  assert.ok(!f.would().some((x) => x.id === outside), 'its task is left out of the pick');
  assert.deepEqual([...f.round()], [`${read} sol-1 ${SOL}`, `${ready} opus-1 ${NEW}`]);
  // STOP holds as before, and a name taken out of the setting is outside again.
  const g = moved(t, `${NEW}=1`, ['opus-1']); setWorkspaceSettings(g.s, { open_work_roles: [] });
  const own = g.task('Named', { owner: 'opus-1' });
  requestStop(g.s, ['opus-1']); assert.deepEqual([...g.round()], []);
  resumeWork(g.s, ['opus-1']); setWorkspaceSettings(g.s, { workers_names: [] });
  assert.ok(barredRoles(g.s).includes('opus-1')); assert.deepEqual([...g.round()], []);
  setWorkspaceSettings(g.s, { workers_names: ['opus-1'] });
  assert.deepEqual([...g.round()], [`${own} opus-1 ${NEW}`]);
});

test('the usage advice names a live worker under the setting that is in no placement list (T6207)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1,${SOL}=1` }), now = Date.now();
  for (const [provider, used] of [['claude', 96], ['codex', 10]]) {
    const reading = { provider, window: 'fixture', used_percent: used, resets_at: now / 1000 + 3600, read_at: new Date(now).toISOString(), source: 'fixture' };
    keepUsageSample(f.s, { provider, at: now, windows: { short: reading, weekly: reading } }, now);
  }
  const id = f.task('Ready'); f.live('sol-1', { model: SOL });
  const names = () => pickWithAdvice(f.s, { ...ROOM, slots: 4 }, now).picked.find((x) => x.task === id).usage_advice.alternate?.role;
  assert.equal(names(), undefined);
  setWorkspaceSettings(f.s, { open_work_roles: [], workers_names: ['sol-1'] });
  assert.equal(names(), 'sol-1');
});

test('a requested read starts its reader before a task to do, on an entry for reviews only too, and its task stays its author\'s (T4727)', (t) => {
  const f = moved(t, `${NEW}=1,${SOL}=1:reviews-only`, ['opus-1', 'opus-2', 'sol-1', 'sol-2']);
  const build = f.task('To do', { priority: 9 }), read = submitted(f, 'opus-3', ['sol-2']);
  const version = f.s.task(read).version;
  assert.deepEqual([...f.round()], [`${read} sol-2 ${SOL}`, `${build} opus-1 ${NEW}`], 'the reader asked for, not the lowest free name');
  const { by, task, read: ref, model: on, picked } = openStart(f.s, 'sol-2');
  assert.deepEqual({ by, task, on, picked }, { by: 'workers', task: read, on: SOL, picked: undefined });
  assert.equal(ref.submission, f.s.get("SELECT max(id) id FROM events WHERE entity='task' AND action='submitted'").id);
  assert.deepEqual([f.s.task(read).owner, f.s.task(read).version], ['opus-3', version]);
  assert.deepEqual([...f.round()], [], 'asked once');
  // One place for both: the read takes it.
  const g = moved(t, `${SOL}=1`, ['sol-1', 'sol-2']); g.task('To do', { priority: 9 }); const only = submitted(g, 'opus-3', ['sol-*']);
  assert.deepEqual([...g.round()], [`${only} sol-1 ${SOL}`]); assert.equal(openStart(g.s, 'sol-1').read.kind, 'sol-*');
});

test('a read is never given to its author\'s model, checked on the request at the claim and the commit (T4727)', (t) => {
  // The name was of another model when it was asked; the setting would now start it on the author's.
  const f = moved(t, `${NEW}=2`, ['opus-1']); model(f, 'opus-1', SOL); f.s.run("UPDATE roles SET provider='codex' WHERE name='opus-1'");
  const id = submitted(f, 'opus-3', ['opus-1']); f.s.run("UPDATE roles SET provider='claude' WHERE name='opus-1'");
  assert.deepEqual([...f.round()], []);
  assert.match(f.waits().join(), new RegExp(`${id} asked of opus-1: ${NEW} may not read it`));
  for (const [name, alter, why] of [
    ['a verdict', (g, x) => verdict(g, 'opus-1', x, false), /no longer in review at submission/],
    ['a new submission', (g, x) => { verdict(g, 'opus-1', x, false); g.as('sol-2', () => submitTask(g.s, x, 'again', ['opus-1'])); }, /no longer in review at submission/],
    ['the name taken out', (g) => setWorkspaceSettings(g.s, { workers_names: ['opus-2'] }), /no longer under it/],
    ['a lower number', (g) => setWorkers(g.s, NEW, '0'), /1 places taken of 0/],
    ['the author\'s model on the request', (g, x, asked) => { asked.model = SOL; setModels(g, `${NEW}=1,${SOL}=1`); }, /may not read/],
  ]) {
    const g = moved(t, `${NEW}=1`, ['opus-1', 'opus-2']), x = submitted(g, 'sol-2', ['opus-1']);
    assert.deepEqual([...g.round()], [`${x} opus-1 ${NEW}`], name);
    const asked = openStart(g.s, 'opus-1'), check = () => g.as('lead', () => assertBySetting(g.s, 'opus-1', asked));
    check(); alter(g, x, asked); assert.throws(check, why, name);
  }
});

test('a name that is not moved gets no start for a read, and one asked for it is refused as today (T4727)', (t) => {
  const f = moved(t, `${NEW}=2,${SOL}=2`, ['opus-1']), id = submitted(f, 'opus-3', ['sol-1', 'sol-*']);
  assert.deepEqual([...f.round()], []);
  const read = { submission: f.s.get("SELECT max(id) id FROM events WHERE action='submitted'").id };
  assert.throws(() => startable(f.s, 'sol-1', id, f.checkout, true, (c, run) => { if (c === 'task') run(); }, { read, model: SOL }), /only for a name under the workers setting/);
  assert.throws(() => startable(f.s, 'sol-1', id, f.checkout, true, (c, run) => { if (c === 'task') run(); }), /must be assigned to the role/);
  f.live('sol-1', { model: SOL }); assert.equal(readHeld(f.s, 'sol-1'), undefined, 'and its live generation is not kept for one');
  assert.equal(idleBlocker(f.s, worker(f, 'sol-1')), 'not in finish_roles');
});

test('a reread goes on with the live reader, at number 0 too, while it may still read the author; then it ends and is offered nothing (T4727)', (t) => {
  const f = moved(t, `${NEW}=1,${SOL}=1`, ['opus-1', 'opus-2', 'sol-1']), id = submitted(f, 'sol-2', ['opus-*'], { area: 'studio' });
  f.round(); f.live('opus-1', { model: NEW, launch: id });
  const context = JSON.parse(worker(f, 'opus-1').context); context.read = openStart(f.s, 'opus-1').read;
  f.s.run("UPDATE managed_workers SET context=? WHERE role='opus-1'", JSON.stringify(context)); f.s.event('supervisor-start', 'opus-1', 'started', {});
  setModels(f, `${NEW}=0,${SOL}=1`);
  assert.equal(idleBlocker(f.s, worker(f, 'opus-1')), `has the read of ${id} to give`);
  assert.equal(finish(f, 'opus-1'), undefined, 'nothing is asked of it while the read waits');
  verdict(f, 'opus-1', id, false);
  assert.equal(idleBlocker(f.s, worker(f, 'opus-1')), undefined, 'the verdict ends its work');
  f.as('sol-2', () => submitTask(f.s, id, 'fixed', ['opus-*']));
  assert.equal(readHeld(f.s, 'opus-1'), id); setModels(f, `${NEW}=2`); assert.deepEqual([...f.round()], [], 'and no second reader is started');
  // It counts the author's model as its own now: it is not its read any more.
  f.s.run("UPDATE roles SET model=? WHERE name='opus-1'", SOL);
  assert.equal(readHeld(f.s, 'opus-1'), undefined);
  f.task('Same files', { area: 'studio' }); setModels(f, `${NEW}=2`);
  assert.equal(finish(f, 'opus-1'), 'retire');
});

test('a read asked by name of a session that has declared ready to end is asked of its kind, and says so (T6719)', (t) => {
  const f = moved(t, `${NEW}=2,${SOL}=1`, ['opus-1', 'opus-2', 'sol-1']);
  f.live('opus-1', { model: NEW });
  const mail = f.as('lead', () => send(f.s, ['opus-1'], 'finish', { handover: true }));
  const w = worker(f, 'opus-1');
  const words = (reviewers) => { drainReported(); return { id: submitted(f, 'sol-2', reviewers), said: drainReported().join('\n') }; };
  const asks = (id) => { const { named, kinds } = openReads(f.s).find((read) => read.task === id); return { named, kinds }; };
  f.s.run("UPDATE managed_workers SET state='ready' WHERE role='opus-1'");
  // Ready for a hand-over, not an end: a successor of the same name comes and gives it.
  assert.deepEqual(asks(words(['opus-1']).id), { named: ['opus-1'], kinds: [] });
  f.s.event('supervisor-idle', 'opus-1', 'requested', { worker_id: w.id, generation: w.generation, message: mail.id });
  const { id, said } = words(['opus-1', 'sonnet-opus-1']);
  assert.match(said, new RegExp(`opus-1 has declared ready and ends: the read of ${id} is asked of 'opus-\\*' instead`));
  assert.deepEqual(asks(id), { named: ['sonnet-opus-1'], kinds: ['opus-*'] });
  // Two reads asked are two reads: the name keeps its own beside a kind that is asked too.
  const both = words(['opus-1', 'opus-*']); assert.equal(both.said.includes('declared ready'), false); assert.deepEqual(asks(both.id), { named: ['opus-1'], kinds: ['opus-*'] });
  // And two readers: a slot that is asked by name does not give the kind's read too.
  const { id: two } = words(['opus-1', 'opus-2']); assert.deepEqual(asks(two), { named: ['opus-2'], kinds: ['opus-*'] });
  f.live('opus-2', { model: NEW, launch: two });
  assert.equal(readerOf(f.s, openReads(f.s).find((read) => read.task === two), 'opus-*'), undefined);
  assert.throws(() => assertRead(f.s, 'opus-2', two, { submission: openReads(f.s).find((read) => read.task === two).submission, kind: 'opus-*' }, { model: NEW, advisor: null }), /not asked of opus-2/);
  f.s.run("DELETE FROM managed_transitions WHERE worker_id='w-opus-2'"); f.s.run("DELETE FROM managed_workers WHERE role='opus-2'");
  f.s.run("UPDATE tasks SET status='doing' WHERE id=?", Number(two.slice(1)));
  f.s.run("UPDATE tasks SET status='doing' WHERE id=?", Number(both.id.slice(1)));
  assert.equal(readHeld(f.s, 'opus-1'), undefined, 'neither it nor the read by name holds the session');
  f.live('opus-2', { model: NEW, launch: id });
  assert.equal(readHeld(f.s, 'opus-2'), id, 'the slot that runs gives it');
  verdict(f, 'opus-2', id, true);
});

test('a read of a kind goes to a live slot with no work before a start, not to one above its number, and is started twice at most (T4727)', (t) => {
  const f = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']); f.live('opus-1', { model: NEW });
  const id = submitted(f, 'sol-2', ['opus-*']);
  assert.deepEqual([...f.round()], []); assert.equal(readHeld(f.s, 'opus-1'), id);
  verdict(f, 'opus-1', id, true);
  // Another's read while it has work of its own.
  const busy = f.task('Busy'); acting(f, 'opus-1', (s) => takeTask(s, busy)); const second = submitted(f, 'sol-2', ['opus-*']);
  assert.deepEqual([...f.round()], [`${second} opus-2 ${NEW}`]);
  f.s.event('supervisor-start', 'opus-2', 'refused', { reason: 'test' }); assert.equal(f.round().length, 1);
  f.s.event('supervisor-start', 'opus-2', 'refused', { reason: 'test' }); assert.deepEqual([...f.round()], []);
  assert.match(f.waits().join(), /started twice for this submission/);
  const g = moved(t, `${NEW}=0,${OLD}=1`, ['opus-1', 'opus-2']); g.live('opus-1', { model: NEW });
  const other = submitted(g, 'sol-2', ['opus-*']);
  assert.equal(readHeld(g.s, 'opus-1'), undefined); assert.deepEqual([...g.round()], [`${other} opus-2 ${OLD}`]);
});

test('the report and the pick name what the setting decides for the names under it, a read among them (T4727)', (t) => {
  const f = moved(t, `${NEW}=0,${SOL}=0:reviews-only`, ['opus-1', 'sol-1']);
  // A document: the pick reads this machine's own load, and gives light work at any.
  const build = f.task('To do', { category: 'docs' }), read = submitted(f, 'opus-3', ['sol-1']), report = workersReport(f.s, 50, { room: ROOM });
  assert.deepEqual([report.acts, report.workers_names], [true, ['opus-1', 'sol-1']]);
  const text = f.run(['workers']).stdout;
  assert.match(text, /The setting decides for opus-1, sol-1; for every other name it is a report/);
  assert.match(text, new RegExp(`${read} to read: wait \\(asked of sol-1: ${SOL} 0 of 0\\)`));
  assert.match(f.run(['pick']).stdout, new RegExp(`${build} [^]*the workers setting starts none now: tier-2: ${NEW} 0 of 0`));
  // T5100: the supervisor asks for the tasks alone: the same ones for the same places, without the setting's reasons.
  const room = { load: 0, mem: 9000, slots: 5 }, full = pick(f.s, room), plain = pick(f.s, { ...room, plain: true });
  assert.ok(full.picked.length);
  assert.deepEqual(plain.picked.map((x) => [x.task, x.to]), full.picked.map((x) => [x.task, x.to]));
  assert.match(full.picked.map((x) => x.why).join(), /the workers setting/); assert.doesNotMatch(plain.picked.map((x) => x.why).join(), /the workers setting/);
  setWorkspaceSettings(f.s, { workers_names: [] });
  assert.doesNotMatch(f.run(['pick']).stdout, /workers setting/);
  assert.match(f.run(['workers']).stdout, /no name is under the setting, so it decides nothing/);
});

/** The queries `fn` makes on this store. */
function queries(s, fn) {
  let n = 0; const { get, all } = s;
  s.get = (...a) => { n += 1; return get.apply(s, a); }; s.all = (...a) => { n += 1; return all.apply(s, a); };
  try { fn(); } finally { delete s.get; delete s.all; }
  return n;
}

test('the pick, the report and a round ask the database no more questions when more tasks are ready (T6687)', (t) => {
  // Two workers that finished, one name with no free place and one that is free, and ready work of every sort.
  const f = moved(t, `${NEW}=9,${SOL}=9`, ['opus-1', 'opus-2', 'sol-1']);
  for (const role of ['opus-1', 'opus-2']) { f.done(role, 'studio'); f.live(role, { model: NEW }); }
  const HIGH = { load: 999, mem: 64_000 };
  const sorts = [{}, { area: 'studio' }, { forRole: 'opus-*' }, { forRole: 'opus-1' }, { forRole: 'opus-3' }, { needs: 'tier-1', category: 'docs' }, { heavy: true }];
  const add = () => {
    sorts.forEach((more, i) => f.task(`Sort ${i}`, { category: 'engine', ...more }));
    // One whose start was refused twice since it last changed.
    const refused = f.task('Refused', { category: 'engine' });
    f.as('lead', () => { for (let i = 0; i < 2; i++) f.s.event('supervisor-start', 'sol-2', 'refused', { request: f.asked('sol-2', { task: refused, by: 'workers' }) }); });
    assert.match(f.says({ room: HIGH })[refused], /refused twice in a day/);
  };
  const looks = {
    // At a high load nothing is offered or started, so every task is looked at to the end.
    decide: () => f.would({ room: HIGH }), 'decide, with room': () => f.would(), round: () => assert.deepEqual([...f.round({ room: HIGH })], []),
    pick: () => pick(f.s, { load: 0, mem: 9000 }), 'pick, plain': () => pick(f.s, { load: 0, mem: 9000, plain: true }), 'pick, high load': () => pick(f.s, { load: 999, mem: 9000 }),
    // What is decided today is worked out for each line shown, so for the same five lines.
    report: () => f.as('lead', () => workersReport(f.s, 5, { room: HIGH })),
  };
  const asks = () => Object.fromEntries(Object.entries(looks).map(([name, look]) => [name, queries(f.s, look)]));
  add(); const few = asks();
  for (let i = 0; i < 5; i++) add();
  assert.ok(f.would({ room: HIGH }).length >= 30);
  assert.deepEqual(asks(), few);
});

test('two readings in one look share no answer that a time, a machine, a check or a workspace changes (T6687)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), id = f.task('A'), now = Date.now(), start = `start ${NEW} as opus-1`;
  f.s.event('usage-reading', 'claude', 'read', { provider: 'claude', window: 'weekly', used_percent: 100, out: true, resets_at: Math.floor(now / 1000) - 60, read_at: new Date(now - 180_000).toISOString(), source: 'test' });
  const before = now - 120_000, blocked = (role) => role === 'opus-1', says = (io) => f.says(io)[id];
  readOnce(f.s, () => {
    assert.match(says({ now: before }), /claude is out of its limit/); assert.ok(says({ now }).startsWith(start), says({ now }));
    assert.match(says({ now, room: { load: 0, mem: 1 } }), /1 MB available/); assert.ok(says({ now }).startsWith(start));
    const name = (check) => f.as('lead', () => freeName(f.s, { model: NEW }, null, null, check));
    assert.deepEqual(name(), { role: 'opus-1' }); assert.deepEqual(name(() => false), { role: 'opus-1' }); assert.match(name(blocked).why, /opus-1 is blocked/); assert.deepEqual(name(), { role: 'opus-1' });
  });
  // The memory of the machine is no record: each task asks it anew.
  const second = f.task('B', { priority: 1 }); let reads = 0;
  const got = f.says({ room: { load: 0, get mem() { reads += 1; return reads > 1 ? 64_000 : 1; } } });
  assert.match(got[second === f.would()[0].id ? second : id], /1 MB available/); assert.equal(Object.values(got).filter((x) => x.startsWith(start)).length, 1);
  initWorkspace(f.s, 'other', fixtureConfig); f.s.use('team');
  const plain = (answer) => askOnce(f.s, ['question'], () => answer), ask = (answer) => inLook(f.s, () => plain(answer));
  readOnce(f.s, () => {
    assert.equal(ask('team'), 'team');
    f.s.use('other'); assert.equal(ask('other'), 'other'); assert.equal(plain('other, asked directly'), 'other, asked directly');
    f.s.use('team'); assert.equal(ask('again'), 'team');
  });
  assert.equal(ask('later'), 'later');
  // A memory given is kept for the workspace it was first used for.
  const kept = new Map(), given = (answer) => readOnce(f.s, () => plain(answer), kept);
  assert.equal(given('team'), 'team'); assert.equal(given('again'), 'team');
  f.s.use('other'); assert.equal(given('other'), 'other'); f.s.use('team'); assert.equal(given('back'), 'team');
});

test('what holds one ready task back is read for all of them and holds only that one, and the next look reads it anew (T6687)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), [a, b, c] = [f.task('A'), f.task('B'), f.task('C')];
  const start = `start ${NEW} as opus-1`, says = () => Object.values(f.says());
  const e = f.s.event('task-handoff', a, 'pending', { from: 'opus-1', to: 'opus-2' });
  const session = Number(f.s.run("INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at,ended_at) VALUES(?,'sol-2','codex','x',?,?,?)", f.s.ws, ...Array(3).fill(new Date().toISOString())).lastInsertRowid);
  f.s.run("INSERT INTO checkout_bindings VALUES('b1',?,?,'sol-2',?,'/x','0','0',?,'codex','x','coding',?,NULL)", f.s.ws, Number(b.slice(1)), f.checkout, session, new Date().toISOString());
  const got = f.says();
  assert.match(got[a], /a hand-over of it is open/); assert.match(got[b], /a checkout is bound to it/); assert.doesNotMatch(got[c], /hand-over|checkout is bound to it/);
  f.s.event('task-handoff', a, 'cancelled', { pending_event: `E${e}` });
  f.s.run("UPDATE checkout_bindings SET released_at=? WHERE id='b1'", new Date().toISOString());
  assert.ok(f.says()[a].startsWith(start)); assert.deepEqual(says().filter((x) => /hand-over|bound to it/.test(x)), []);
});

test('a start that fails is logged once a round and takes no place from the next task (T4727)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1']), [a, b] = [f.task('A'), f.task('B')];
  f.s.run(`CREATE TRIGGER no_a BEFORE UPDATE ON tasks WHEN OLD.id=${a.slice(1)} BEGIN SELECT raise(ABORT,'a broken row'); END`);
  const got = f.round();
  assert.deepEqual([...got], [`${b} opus-1 ${NEW}`]);
  assert.deepEqual(got.log.filter((e) => e.step === 'stand-down').map((e) => [e.task, /a broken row/.test(e.reason)]), [[a, true]]);
  assert.equal(f.s.task(a).owner, null);
});

/** What the role's own waiter would be woken for since `since`. */
async function woken(f, role, since) {
  const reader = new Store(join(f.dir, 'state.db'), role, { readonly: true }); reader.use('team');
  try { return (await waitForWork(reader, { settle: 0, since, timeout: 1, stopFile: join(f.dir, 'stop') })).reason; } finally { reader.close(); }
}
const latest = (f) => f.s.get('SELECT max(id) id FROM events').id;

test('a reread of a kind wakes only its last reader and takes only that one\'s verdict, also at number 0; a name not moved keeps today\'s rule (T4727)', async (t) => {
  const f = moved(t, `${NEW}=0`, ['opus-1', 'opus-2']);
  for (const role of ['opus-1', 'opus-2', 'opus-3']) f.live(role, { model: NEW });
  const id = f.task('Work', { needs: 'tier-2' }); f.as('sol-2', () => { takeTask(f.s, id); submitTask(f.s, id, 'ready', ['opus-2']); });
  verdict(f, 'opus-2', id, false);
  const since = latest(f); f.as('sol-2', () => submitTask(f.s, id, 'fixed', ['opus-*']));
  assert.equal(readHeld(f.s, 'opus-2'), id); assert.equal(readHeld(f.s, 'opus-1'), undefined);
  assert.deepEqual([await woken(f, 'opus-1', since), await woken(f, 'opus-2', since), await woken(f, 'opus-3', since)], ['timeout', 'review-submitted', 'review-submitted']);
  assert.throws(() => verdict(f, 'opus-1', id, true), /opus-\* read of T\d+ is opus-2's/);
  assert.deepEqual([...f.round()], []); assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-read'").n, 0, 'the wake is its notice');
  verdict(f, 'opus-2', id, true); assert.equal(f.s.task(id).reviewed_by, 'opus-2');
  // Named beside the kind, a role gives its own read.
  verdict(f, 'opus-1', f.as('sol-2', () => { const x = f.task('Other'); takeTask(f.s, x); submitTask(f.s, x, 'ready', ['opus-1', 'opus-*']); return x; }), false);
  // A name that is not moved gives a kind's read as before, whoever read last.
  f.as('sol-2', () => { const x = f.task('Third'); takeTask(f.s, x); submitTask(f.s, x, 'ready', ['opus-*']); verdict(f, 'opus-3', x, true); });
});

test('a slot that becomes free is told of the kind\'s read once, stays its reader, and nothing is told under a STOP (T4727)', (t) => {
  const f = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']); f.live('opus-1', { model: NEW }); f.live('opus-2', { model: NEW });
  const busy = ['opus-1', 'opus-2'].map((role) => { const x = f.task(`Busy ${role}`); acting(f, role, (s) => takeTask(s, x)); return Number(x.slice(1)); });
  const id = submitted(f, 'sol-2', ['opus-*']), told = () => f.s.all("SELECT entity_id role FROM events WHERE entity='supervisor-read'").map((e) => e.role);
  f.round(); assert.deepEqual(told(), [], 'nobody is free');
  f.s.run("UPDATE tasks SET status='done' WHERE id=?", busy[1]);
  requestStop(f.s, ['lead']); f.round(); assert.deepEqual(told(), []); resumeWork(f.s, ['lead']);
  assert.deepEqual(f.round().log.filter((e) => !e.kept).map((e) => [e.step, e.task, e.role]), [['read-given', id, 'opus-2']]);
  // The other one is free too now, and comes first by name: the read stays where it was given.
  f.s.run("UPDATE tasks SET status='done' WHERE id=?", busy[0]); f.round();
  assert.deepEqual(told(), ['opus-2']); assert.equal(readHeld(f.s, 'opus-2'), id); assert.equal(readHeld(f.s, 'opus-1'), undefined);
  assert.throws(() => verdict(f, 'opus-1', id, true), /is opus-2's/); verdict(f, 'opus-2', id, true);
});

test('two workers that finish one after the other are not offered the same task (T4727)', (t) => {
  const f = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']);
  for (const role of ['opus-1', 'opus-2']) { f.done(role, 'studio'); f.live(role, { model: NEW }); }
  const one = f.task('Same files', { area: 'studio' });
  assert.equal(finish(f, 'opus-1'), `offer ${one}`); assert.equal(finish(f, 'opus-2'), 'retire');
  const g = moved(t, `${NEW}=2`, ['opus-1', 'opus-2']);
  for (const role of ['opus-1', 'opus-2']) { g.done(role, 'studio'); g.live(role, { model: NEW }); }
  const [a, b] = [g.task('First', { area: 'studio' }), g.task('Second', { area: 'studio' })];
  assert.deepEqual([finish(g, 'opus-1'), finish(g, 'opus-2')], [`offer ${a}`, `offer ${b}`]);
});

test('an offer is taken only while the setting still allows it; work that names the role goes on (T4727)', (t) => {
  for (const [workers, why] of [[`${NEW}=0`, /more workers than its number/], [`${NEW}=1:reviews-only`, /for reviews only/]]) {
    const f = moved(t, `${NEW}=1`, ['opus-1']); f.done('opus-1', 'studio'); f.live('opus-1', { model: NEW });
    const id = f.task('Same files', { area: 'studio' }), named = f.task('Named', { forRole: 'opus-1' });
    f.s.run("UPDATE tasks SET for_role=NULL WHERE id=?", Number(named.slice(1))); assert.equal(finish(f, 'opus-1'), `offer ${id}`);
    f.s.run("UPDATE tasks SET for_role='opus-1' WHERE id=?", Number(named.slice(1)));
    setModels(f, workers);
    assert.throws(() => acting(f, 'opus-1', (s) => takeTask(s, id)), why); assert.equal(f.s.task(id).owner, null);
    setModels(f, `${NEW}=1`); assert.equal(settingRefusal(f.s, 'opus-1'), undefined);
    assert.equal(settingRefusal(f.s, 'opus-2'), undefined, 'a name that is not moved is not asked');
    assert.equal(acting(f, 'opus-1', (s) => takeTask(s, named)).status, 'doing');
  }
});

test('an over-capacity model is not woken or nudged for unassigned work (T6364)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  const f = moved(t, `${NEW}=1`, ['opus-1']);
  f.live('opus-1', { model: NEW });
  const since = latest(f), open = f.task('Unassigned document', { category: 'docs' });
  assert.equal(offeredTask(f.s, 'opus-1', ROOM), open);
  setModels(f, `${NEW}=0`);
  assert.equal(offeredTask(f.s, 'opus-1', ROOM), undefined);
  assert.equal(nudgeWork(f.s, 'opus-1'), undefined);
  assert.deepEqual(idleOpenWork(f.s, 'opus-1'), []);

  const token = 'fixture-token-'.repeat(4);
  f.s.run('UPDATE managed_workers SET token_hash=? WHERE role=?', workerTokenHash(token), 'opus-1');
  const reader = new Store(join(f.dir, 'state.db'), 'opus-1', { managedCredentials: { generation: '1', token } });
  reader.use('team');
  const clock = {
    now: () => Date.now(), monotonic: () => Date.now(),
    sleep: async ms => { t.mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); },
  };
  try {
    const wake = await waitForWork(reader, { since, settle: 0, timeout: 1800, nudge: true, clock, stopFile: join(f.dir, 'stop') });
    assert.equal(wake.reason, 'timeout');
    assert.equal(reader.get("SELECT count(*) AS total FROM events WHERE entity='nudge' AND action='sent'").total, 0);
    assert.match(JSON.parse(reader.get("SELECT detail FROM events WHERE entity='nudge' AND action='no-work' ORDER BY id DESC LIMIT 1").detail).reason, /more workers than its number/);
  } finally { reader.close(); }

  const assigned = f.task('Existing explicit route', { forRole: 'opus-1' });
  assert.deepEqual(nudgeWork(f.s, 'opus-1').tasks, [assigned]);
});

test('the report says that no name is free, or that a task is on offer, as the round decides (T4727)', (t) => {
  const f = moved(t, `${NEW}=3`, ['opus-1']); f.live('opus-1', { model: NEW }); const own = f.task('Own'); acting(f, 'opus-1', (s) => takeTask(s, own));
  const id = f.task('Ready');
  assert.deepEqual([...f.round()], []);
  assert.deepEqual(f.waits(), [`${id} tier-2: ${NEW} has no free name: opus-1 has a generation already`]);
  assert.match(workersReport(f.s, 50, { room: ROOM }).decisions.find((d) => d.ready === id).reason, /no free name/);
  const g = moved(t, `${NEW}=3`, ['opus-1', 'opus-2']); g.done('opus-1', 'studio'); g.live('opus-1', { model: NEW });
  const near = g.task('Same files', { area: 'studio' }); finish(g, 'opus-1');
  assert.deepEqual([...g.round()], []); assert.deepEqual(g.waits(), [`${near} tier-2: it is on offer to a worker that has not answered`]);
});

test('a slot started for one read is given no other task\'s, with a spare slot or without (T4727)', (t) => {
  const f = moved(t, `${NEW}=3`, ['opus-1', 'opus-2', 'opus-3']), told = () => f.s.all("SELECT entity_id role,detail FROM events WHERE entity='supervisor-read' ORDER BY id").map((e) => `${JSON.parse(e.detail).task} ${e.role}`);
  // It once gave the last verdict on the other task too, as an earlier generation.
  const b = f.task('B', { needs: 'tier-2' }); f.as('sol-2', () => { takeTask(f.s, b); submitTask(f.s, b, 'ready', ['opus-1']); }); verdict(f, 'opus-1', b, false);
  const a = submitted(f, 'sol-2', ['opus-*']), submission = f.s.get("SELECT max(id) id FROM events WHERE action='submitted'").id;
  f.live('opus-1', { model: NEW }); f.s.run('UPDATE managed_workers SET context=? WHERE role=?', JSON.stringify({ task_id: a, read: { submission, kind: 'opus-*' } }), 'opus-1');
  f.as('sol-2', () => submitTask(f.s, b, 'fixed', ['opus-*']));
  // No spare slot: a reader is started for B.
  assert.deepEqual([...f.round()], [`${b} opus-2 ${NEW}`]); assert.deepEqual(told(), []); assert.equal(readHeld(f.s, 'opus-1'), a);
  f.s.event('supervisor-start', 'opus-2', 'refused', { reason: 'test' });
  // A spare slot: B is its.
  f.live('opus-3', { model: NEW }); assert.deepEqual([...f.round()], []); assert.deepEqual(told(), [`${b} opus-3`]);
  assert.throws(() => verdict(f, 'opus-1', b, true), /is opus-3's/);
  verdict(f, 'opus-1', a, true); assert.equal(readHeld(f.s, 'opus-1'), undefined, 'it ends after its verdict'); assert.equal(readHeld(f.s, 'opus-3'), b);
});

test('two reads of one round go to two free slots, a third waits for a free name, and a slot waited for by name is not free (T4727)', (t) => {
  const f = moved(t, `${NEW}=4`, ['opus-1', 'opus-2', 'opus-3']), told = () => f.s.all("SELECT entity_id role,detail FROM events WHERE entity='supervisor-read' ORDER BY id").map((e) => `${JSON.parse(e.detail).task} ${e.role}`);
  for (const role of ['opus-1', 'opus-2', 'opus-3']) f.live(role, { model: NEW });
  const named = submitted(f, 'sol-2', ['opus-1']), [a, b, c] = [1, 2, 3].map(() => submitted(f, 'sol-2', ['opus-*']));
  assert.deepEqual([...f.round()], []); assert.match(f.waits().join(), new RegExp(`^${c} .*no free name`)); assert.deepEqual(told(), [`${a} opus-2`, `${b} opus-3`]);
  assert.deepEqual(['opus-1', 'opus-2', 'opus-3'].map((role) => readHeld(f.s, role)), [named, a, b]);
  verdict(f, 'opus-3', b, true); verdict(f, 'opus-2', a, true); verdict(f, 'opus-1', named, true);
});

test('a human moves names under the setting and back; a dry run says the same and writes nothing (T4728)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1`, placement: ['opus-2'], homes: true });
  const events = () => f.s.get('SELECT max(id) id FROM events').id, names = () => workspaceSettings(f.s).workers_names ?? [], lists = () => { const { workers_names, ...rest } = workspaceSettings(f.s); return rest; };
  f.live('opus-1', { model: OLD });
  const before = lists(), at = events(), dry = f.as('lead', () => moveNames(f.s, 'opus-1, opus-2,sol-1', { dryRun: true }));
  assert.equal(events(), at); assert.deepEqual([names(), dry.dry_run, dry.workers_names], [[], true, ['opus-1', 'opus-2', 'sol-1']]);
  assert.throws(() => f.as('lead', () => moveNames(f.s, 'opus-1')), /human/i);
  const { dry_run, ...said } = dry; assert.deepEqual(moveNames(f.s, 'opus-1,opus-2,sol-1'), said);
  assert.deepEqual(names(), ['opus-1', 'opus-2', 'sol-1']); assert.deepEqual(lists(), before, 'no list is changed');
  const [one, two, sol] = said.names, text = (lines) => lines.join('\n');
  assert.deepEqual([one.model, one.session, two.session], [OLD, 'running', null]);
  assert.match(text(one.today), /ended when it has no work left[^]*given no ready task/); assert.match(text(two.today), /offered ready tasks \(--placement-roles\), not started for one/);
  assert.match(text(one.then), new RegExp(`${NEW} 0 of 1[^]*ends at its next task boundary: ${OLD} has 1 places taken of 0`)); assert.match(text(sol.then), /started for nothing: no entry of the setting fits its name/);
  const back = moveNames(f.s, 'opus-2', { back: true });
  assert.deepEqual([names(), back.moved], [['opus-1', 'sol-1'], 'back']); assert.match(text(back.names[0].then), /--placement-roles[^]*keeps claude-opus-5-6/);
  setWorkspaceSettings(f.s, { real_roles: ['opus-1'], finish_roles: [], placement_roles: [] });
  assert.match(text(f.as('lead', () => moveNames(f.s, 'opus-3', { dryRun: true })).names[0].today), /not started or replaced by the supervisor at all: not in --real-roles/);
});

test('names that cannot be moved are refused, and then none is (T4728)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1`, homes: true }); moveNames(f.s, 'opus-1');
  setWorkspaceSettings(f.s, { orchestrator: 'sol-1', named_roles: ['sol-2'] });
  for (const [given, back, why] of [['opus-2,opus-1', false, /opus-1 is under the workers setting already/], ['opus-1,opus-2', true, /opus-2 is not under/], ['opus-2,opus-2', false, /once/], ['opus-2,nobody', false, /nobody/],
    ['opus-2,sol-1', false, /only workers; sol-1/], ['opus-2,sol-2', false, /only workers; sol-2/], ['opus-2,human', false, /only workers; human/]]) {
    for (const dryRun of [true, false]) assert.throws(() => moveNames(f.s, given, { back, dryRun }), why, given);
    assert.deepEqual(workspaceSettings(f.s).workers_names, ['opus-1'], given);
  }
});

const outcomes = (f, role) => f.s.all("SELECT action,detail FROM events WHERE entity='supervisor-start' AND entity_id=? ORDER BY id", role).map((e) => ({ action: e.action, ...JSON.parse(e.detail) }));
test('moving a name under the setting cancels what was stored or asked for it, and leaves a restart alone (T4728)', (t) => {
  const f = fixture(t, { workers: `${NEW}=2`, homes: true }), free = f.task('Free'), named = f.task('Named', { forRole: 'opus-3' }), started = f.task('Started', { needs: 'tier-3' }); f.as('sonnet-opus-1', () => takeTask(f.s, started));
  f.live('opus-1', { model: NEW }); storeNext(f.s, 'opus-1', { model: OLD });
  // What today's finish asks for: a free task given to the name, with the request that picked it.
  f.s.run("UPDATE tasks SET owner='opus-2',for_role='opus-2' WHERE id=?", Number(free.slice(1))); f.asked('opus-2', { task: free, by: 'finish', picked: true });
  f.asked('opus-3', { task: named }); f.asked('sonnet-opus-1', { task: started, by: 'restart' });
  const [one, two, three, four] = moveNames(f.s, 'opus-1,opus-2,opus-3,sonnet-opus-1').names;
  assert.deepEqual(one.cancelled, [`the change stored for its next start: model ${OLD}`]); assert.equal(nextSettings(f.s, 'opus-1'), undefined);
  assert.match(two.cancelled[0], new RegExp(`the start asked for ${free}`)); assert.match(three.cancelled[0], new RegExp(named));
  for (const role of ['opus-2', 'opus-3']) { assert.equal(openStart(f.s, role), undefined); assert.equal(outcomes(f, role).at(-1).cancelled, true); }
  assert.equal(f.s.task(free).owner, null, 'the task it picked is free again'); assert.equal(f.s.task(named).for_role, 'opus-3', 'work named for it stays');
  assert.deepEqual(four.cancelled, []); assert.match(four.kept[0], /goes on with work in progress/); assert.ok(openStart(f.s, 'sonnet-opus-1'));
});

test('a start after a death or at the service\'s start is left alone for work in progress and cancelled for a task only assigned, both ways (T4728)', (t) => {
  for (const back of [false, true]) for (const by of ['restart', 'service-start']) for (const status of ['open', 'doing', 'review']) {
    const f = fixture(t, { workers: `${NEW}=0`, homes: true }), id = f.task('Its own', { forRole: 'opus-1' }), what = `${by} ${status} ${back ? 'back' : 'under'}`;
    f.s.run("UPDATE tasks SET owner='opus-1',status=? WHERE id=?", status, Number(id.slice(1)));
    if (back) moveNames(f.s, 'opus-1'); f.asked('opus-1', { task: id, by });
    const [row] = moveNames(f.s, 'opus-1', { back }).names, row2 = f.s.task(id);
    assert.equal(!!openStart(f.s, 'opus-1'), status !== 'open', what); assert.deepEqual([row.cancelled.length, row2.owner, row2.status], [status === 'open' ? 1 : 0, 'opus-1', status], what);
  }
});

test('moving a name back cancels the start the setting asked for, frees its task and place, and starts nothing on it again (T4728)', (t) => {
  const f = moved(t, `${NEW}=1`, ['opus-1'], { homes: true }), id = f.task('A'); f.round(); assert.equal(f.s.task(id).owner, 'opus-1');
  const asked = openStart(f.s, 'opus-1'), [row] = moveNames(f.s, 'opus-1', { back: true }).names;
  assert.match(row.cancelled[0], new RegExp(id)); assert.equal(f.s.task(id).owner, null); assert.equal(placesTaken(f.s).size, 0);
  // The supervisor that had read the request before says nothing twice, and frees nothing of a later holder.
  f.s.run("UPDATE tasks SET owner='opus-1' WHERE id=?", Number(id.slice(1)));
  f.as('lead', () => startOutcome(f.s, 'opus-1', { log() {} }, asked, 'refused', { reason: 'late' }));
  assert.deepEqual(outcomes(f, 'opus-1').map((e) => e.action), ['requested', 'refused']);
  f.s.run('UPDATE tasks SET owner=NULL WHERE id=?', Number(id.slice(1)));
  assert.equal(f.round().length, 0); assert.equal(openStart(f.s, 'opus-1'), undefined);
  moveNames(f.s, 'opus-1'); assert.equal(f.round().length, 1, 'under it again it is started: a cancelled start is no failed one');
});

test('a finish the setting asked for is withdrawn with the move back, unless the lists end the name too; other requests stand (T4728)', (t) => {
  for (const listed of [false, true]) {
    const f = moved(t, `${NEW}=0`, ['opus-1']); f.done('opus-1'); f.live('opus-1', { model: NEW });
    if (listed) setWorkspaceSettings(f.s, { finish_roles: ['opus-1'] });
    f.s.event('managed-transition', 'tr-opus-1', 'launch-intent', { worker_id: 'w-opus-1', generation: 1 });
    const other = send(f.s, ['opus-1'], 'Replace yourself now', { handover: true }); f.s.run("UPDATE receipts SET state='done'");
    assert.equal(finish(f, 'opus-1'), 'retire'); const withdrawn = () => f.s.all("SELECT entity_id id FROM events WHERE action='handover-withdrawn'").map((e) => e.id);
    const [row] = moveNames(f.s, 'opus-1', { back: true }).names;
    assert.equal(withdrawn().length, listed ? 0 : 1); assert.equal(withdrawn().includes(other.id), false);
    assert.equal(row.cancelled.some((x) => x.includes('request to finish')), !listed);
    assert.equal(!!idleRequest(f.s, worker(f, 'opus-1')), listed);
  }
});

test('the orchestrator is never ended at a task boundary, takes no place and waits for none (T4728)', (t) => {
  const f = fixture(t, { maximum: 1 }); f.done('sol-1'); const id = f.task('Goes on for days'); f.live('sol-1', { model: SOL, age: 30 * HOURS });
  assert.equal(idleBlocker(f.s, worker(f, 'sol-1')), undefined, 'a worker in finish_roles is ended'); assert.match(noPlace(f.s, 'opus-1'), /all in use/);
  setWorkspaceSettings(f.s, { orchestrator: 'sol-1' });
  assert.match(idleBlocker(f.s, worker(f, 'sol-1')), /run long/); assert.equal(noPlace(f.s, 'opus-1'), undefined);
  f.live('opus-1', { model: NEW }); assert.equal(noPlace(f.s, 'sol-1'), undefined, 'a full house keeps no orchestrator out'); assert.match(noPlace(f.s, 'opus-2'), /all in use/);
  f.s.run("UPDATE tasks SET owner='sol-1',status='doing' WHERE id=?", Number(id.slice(1)));
  const long = (role) => f.as('lead', () => reportLong(f.s, role, Date.now()));
  setWorkspaceSettings(f.s, { replace_tells: ['human'] }); assert.equal(long('sol-1'), undefined); setWorkspaceSettings(f.s, { orchestrator: null }); assert.equal(long('sol-1'), 'human');
});

test('the command that moves names: its text, JSON, the dry run for any role, and refusals (T4728)', (t) => {
  const f = fixture(t, { workers: `${NEW}=1`, homes: true }), ok = (r) => { assert.equal(r.status, 0, r.stderr); return r.stdout; };
  assert.match(ok(f.run(['workers', 'move', 'opus-1', '--dry-run'], 'lead')), /^Nothing is changed\. Moving under the workers setting would mean:\nopus-1 \(claude-opus-5-6, no session\)\n  today\n/);
  assert.equal(JSON.parse(ok(f.run(['workers', '--json']))).acts, false);
  const refused = f.run(['workers', 'move', 'opus-1'], 'lead'); assert.notEqual(refused.status, 0); assert.match(refused.stderr, /human/i);
  assert.match(ok(f.run(['workers', 'move', 'opus-1,opus-2'])), /^Moved under the workers setting:[^]*Under the setting: opus-1, opus-2\n$/);
  assert.deepEqual(JSON.parse(ok(f.run(['workers', 'move', 'opus-1', '--back', '--json']))).workers_names, ['opus-2']);
  assert.notEqual(f.run(['workers', 'move']).status, 0);
});

/** A name made and never used: in no list, not in the policy, with no folder. */
function fresh(t, workers = `${NEW}=1`, more = {}) {
  const f = fixture(t, { workers, homes: true, ...more });
  setRole(f.s, 'opus-7', { kind: 'agent', provider: 'claude', model: OLD, permission_mode: 'auto' });
  f.dry = (names = 'opus-7', options = {}) => f.as('lead', () => moveNames(f.s, names, { dryRun: true, ...options }));
  f.round = () => f.as('lead', () => workersRound(f.s, { log() {}, room: ROOM, blocked: () => false })).map((x) => `${x.task} ${x.role} ${x.model}`);
  f.starts = (role = 'opus-7') => f.as('lead', () => startCheckout(f.s, role));
  return f;
}
const LISTS = ['supervised_roles', 'replace_roles', 'actuate_roles', 'real_roles'];

test('a fresh name with no history is started by the supervisor after one command of a human (T6717)', (t) => {
  const f = fresh(t), id = f.task('Ready'), limit = getSupervisorPolicy(f.s).maximum_workers, others = workspaceSettings(f.s).supervised_roles;
  assert.deepEqual(f.round(), []);
  const made = f.run(['workers', 'move', 'opus-7', '--checkout', f.home.spare.path]); assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /also done\n {4}- put in --supervised, --replace-roles, --actuate-roles, --real-roles[^]*worker roles; its limit stays 6[^]*given its folder[^]*home-spare/);
  const settings = workspaceSettings(f.s), policy = getSupervisorPolicy(f.s);
  for (const list of LISTS) assert.deepEqual(settings[list], [...others, 'opus-7'], list);
  assert.deepEqual([settings.workers_names, settings.finish_roles, policy.worker_roles.at(-1), policy.maximum_workers], [['opus-7'], others, 'opus-7', limit]);
  assert.equal(f.s.role('opus-7').working_dir, f.home.spare.path);
  assert.deepEqual(f.round(), [`${id} opus-7 ${NEW}`]);
  const asked = openStart(f.s, 'opus-7'); assert.deepEqual([asked.checkout, asked.by], [f.home.spare.checkout, 'workers']);
  // What the claim of the start asks of the records.
  f.as('lead', () => { startable(f.s, 'opus-7', id, asked.checkout, true, undefined, asked); assertFinishStart(f.s, 'opus-7', asked); assertBySetting(f.s, 'opus-7', asked); });
  // Once it has run, it goes back to where it ran.
  f.s.event('supervisor-replace', 'opus-7', 'retired', { worker_id: 'old', generation: 1, checkout_id: f.home['opus-3'].checkout });
  assert.equal(f.starts(), f.home['opus-3'].checkout);
});

test('work named for a fresh name starts it, and a name that is only configured is never started by itself (T6717)', (t) => {
  const f = fresh(t), id = f.task('Named', { forRole: 'opus-7' });
  setRole(f.s, 'opus-7', { working_dir: f.home.spare.path });
  setWorkspaceSettings(f.s, { ...Object.fromEntries(LISTS.map((list) => [list, ['opus-7']])), finish_roles: [], placement_roles: ['opus-7'], placement_start_roles: ['opus-7'] });
  assert.equal(f.starts(), undefined, 'the lists alone are no word for a first start');
  assert.match(f.dry().names[0].added.join(), /its folder is where it starts first/);
  moveNames(f.s, 'opus-7'); assert.deepEqual(f.round(), [`${id} opus-7 ${NEW}`]);
  moveNames(f.s, 'opus-7', { back: true });
  assert.equal(f.starts(), undefined, 'nor is a folder left by a move that was taken back');
});

test('a dry run names all that is missing at once, for any role, and the move is refused as a whole until it is there (T6717)', (t) => {
  const f = fresh(t), at = () => f.s.get('SELECT max(id) id FROM events').id;
  setRole(f.s, 'sol-7', { kind: 'agent', provider: 'codex', model: SOL, working_dir: f.home['sol-1'].path });
  const before = at(), [opus, sol] = f.dry('opus-7,sol-7').names;
  assert.match(opus.missing.join('\n'), /^a folder of its own: name a registered checkout with --checkout DIR/);
  assert.match(sol.missing.join('\n'), /home-sol-1 is also that of sol-1/);
  assert.throws(() => moveNames(f.s, 'opus-1,opus-7'), /Nothing is moved[^]*opus-7: a folder of its own/);
  assert.equal(at(), before, 'neither wrote anything'); assert.equal(workspaceSettings(f.s).workers_names, undefined);
  const said = f.run(['workers', 'move', 'opus-7', '--dry-run'], 'lead'); assert.equal(said.status, 0, said.stderr);
  assert.match(said.stdout, /missing, and the move is refused until it is there\n {4}- a folder of its own/);
  const missing = (role, checkout) => f.dry(role, { checkout }).names[0].missing.join('\n');
  assert.equal(missing('opus-7', f.home.spare.checkout), '', 'an ID does as well as a folder');
  assert.match(missing('opus-7', '/nowhere'), /no registered checkout is \/nowhere/);
  assert.match(missing('sol-7', f.home.spare.path), /Codex sandbox mode is missing[^]*Codex approval policy is missing/);
  const other = join(f.dir, 'other'); spawnSync('git', ['init', '-q', other]); registerCheckout(f.s, other);
  assert.match(missing('opus-7', other), /policy does not include the checkout repository/);
  f.s.event('wake-enrollment', 'opus-7', 'opened', {}); assert.match(missing('opus-7', f.home.spare.path), /open waiter enrollment/);
  // Git and Codex are asked before the write begins, and what changed since then refuses it.
  const tx = f.s.tx; f.s.tx = (fn) => { f.s.tx = tx; setRole(f.s, 'opus-2', { model: OLD }); return f.s.tx(fn); };
  assert.throws(() => moveNames(f.s, 'opus-1'), /changed while the names were checked/);
  assert.equal(workspaceSettings(f.s).workers_names, undefined);
  assert.throws(() => f.dry('opus-1,opus-2', { checkout: f.home.spare.path }), /one name/);
  assert.throws(() => moveNames(f.s, 'opus-1', { back: true, checkout: f.home.spare.path }), /one name/);
});

test('a name that has run goes back to its last folder and is given no other, and one with a session keeps its own (T6717)', (t) => {
  const f = fresh(t); f.s.event('supervisor-replace', 'opus-1', 'retired', { worker_id: 'old', generation: 1, checkout_id: f.home['opus-1'].checkout }); f.live('opus-2', { model: NEW });
  assert.match(f.dry('opus-1', { checkout: f.home.spare.path }).names[0].missing.join(), /goes back to its last folder, \S+home-opus-1/);
  assert.match(f.dry('opus-2', { checkout: f.home.spare.path }).names[0].missing.join(), /has a session of the supervisor/);
  assert.deepEqual(f.dry('opus-1,opus-2').names.map((n) => [n.added, n.missing]), [[[], []], [[], []]]);
  moveNames(f.s, 'opus-1,opus-2');
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='workers-name'").n, 0);
});

test('the lists take as many names as the policy, and a policy that is full is said before a human is asked (T6717)', (t) => {
  const f = fresh(t), more = Array.from({ length: 26 }, (_, i) => `worker-${i}`), six = workspaceSettings(f.s).supervised_roles;
  for (const role of more) setRole(f.s, role, { kind: 'agent', provider: 'claude' });
  setWorkspaceSettings(f.s, { supervised_roles: [...six, ...more] });
  assert.throws(() => f.dry('opus-7', { checkout: f.home.spare.path }), /supervised_roles lists at most 32/);
  setWorkspaceSettings(f.s, { supervised_roles: six }); addSupervisorRoles(f.s, more, 6);
  assert.match(f.dry('opus-7', { checkout: f.home.spare.path }).names[0].missing.join(), /names 32 worker roles already/);
});
