// T4672: a change of model, advisor or effort stored for a supervised role's next start.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixture, until } from './fixtures/controller.mjs';
import { asHuman, json, refused, successorKit } from './fixtures/successor.mjs';
import { setRole } from '../dist/coordination.js';
import { addTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { roleAdvisor, setRoleRemoteControl, workspaceSettings } from '../dist/workspace-settings.js';
import { supervisorDigest } from '../dist/supervisor-snapshot.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { cancelNext, configurationWith, forgetNext, nextSettings, roleAtNextStart, storeNext } from '../dist/role-next.js';

const { worker, successor, service, supervise, handingOver, finished } = successorKit('builder');
const OLD = 'claude-opus-5-5', NEW = 'claude-opus-5-6';
const advisorOf = (f) => roleAdvisor(workspaceSettings(f.s), 'builder');
const store = (f, change) => asHuman(f, () => storeNext(f.s, 'builder', change));
const events = (f, action) => f.s.all("SELECT detail FROM events WHERE entity='role-next' AND action=? ORDER BY id", action).map((e) => JSON.parse(e.detail));
const runCli = (f, ...args) => {
  const { SASSATO_ROLE, ...env } = process.env;
  const r = spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--workspace', 'demo', '--json'], { env: { ...env, SASSATO_DB: f.db }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const after = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('a hand-over with a stored model, advisor and effort: the running generation keeps its own, the successor has the new', async (t) => {
  const run = await successor(t, OLD), { f, fake, io, log } = run;
  const before = { ...f.s.role('builder') }, digest = worker(f).configuration_digest;
  store(f, { model: NEW, advisor: 'claude-fable-5-2', effort: 'high' });
  assert.deepEqual({ ...f.s.role('builder') }, before);
  assert.equal(advisorOf(f), null);
  assert.equal(roleAtNextStart(f.s, 'builder').model, NEW);
  const { ready, endWaiter } = await handingOver(run, 2);
  await endWaiter();
  assert.equal(json(await ready()).state, 'ready');
  assert.equal(worker(f).configuration_digest, digest);
  log.length = 0; rmSync(fake.seen);
  await successorRound(f.s, Date.now(), io);
  assert.equal(worker(f).generation, 3, JSON.stringify(log));
  await until(() => existsSync(fake.seen), 'the successor started');
  const { argv } = JSON.parse(readFileSync(fake.seen, 'utf8'));
  assert.deepEqual(['--model', '--advisor', '--effort'].map((flag) => after(argv, flag)), [NEW, 'claude-fable-5-2', 'high']);
  assert.equal(argv.filter((a) => a === '--model').length, 1);
  assert.ok(argv.includes('--fake'), 'every other recorded argument stays');
  assert.equal(f.s.role('builder').model, NEW);
  assert.equal(advisorOf(f), 'claude-fable-5-2');
  assert.equal(nextSettings(f.s, 'builder'), undefined);
  // The log and the event name both.
  const change = { from: { model: OLD, advisor: null, effort: null }, to: { model: NEW, advisor: 'claude-fable-5-2', effort: 'high' } };
  const said = log.find((e) => e.step === 'settings');
  assert.deepEqual({ from: said.from, to: said.to }, change);
  const intent = JSON.parse(f.s.get("SELECT detail FROM events WHERE action='fixture-replacement-intent' ORDER BY id DESC LIMIT 1").detail);
  assert.deepEqual(intent.settings, change);
  assert.equal(events(f, 'applied').length, 1);
  // The new generation matches its own record: it takes over and hands over in its turn, with nothing changed again.
  const next = await handingOver(run, 3);
  await next.endWaiter();
  assert.equal(json(await next.ready()).state, 'ready');
  await successorRound(f.s, Date.now(), io);
  assert.equal(worker(f).generation, 4, JSON.stringify(log.slice(-3)));
  assert.equal(JSON.parse(worker(f).context).configuration.model, NEW);
  assert.equal(events(f, 'applied').length, 1);
});

test('an idle finish with a stored model and advisor: the next task is picked for the new model, and the start has both', async (t) => {
  let sonnet, opus;
  const run = await finished(t, { arrange: ({ f }) => asHuman(f, () => {
    opus = addTask(f.s, { title: 'For the old model', needs: 'opus', priority: 9 }).id;
    sonnet = addTask(f.s, { title: 'For the new model', needs: 'sonnet', priority: 1 }).id;
  }) }), { f, fake, io, log } = run;
  store(f, { model: 'claude-sonnet-5-6', advisor: NEW });
  rmSync(fake.seen, { force: true });
  await run.retire();
  assert.equal(worker(f), undefined, JSON.stringify(log));
  assert.equal(f.s.role('builder').model, 'claude-sonnet-5-6');
  assert.equal(advisorOf(f), NEW);
  assert.equal(f.s.task(sonnet).owner, 'builder', JSON.stringify(log));
  assert.equal(f.s.task(opus).owner, null);
  assert.deepEqual(log.find((e) => e.event === 'retired').settings.to, { model: 'claude-sonnet-5-6', advisor: NEW, effort: null });
  await successorRound(f.s, Date.now(), io);
  await until(() => existsSync(fake.seen), 'the next start: ' + JSON.stringify(log.slice(-3)));
  const { argv } = JSON.parse(readFileSync(fake.seen, 'utf8'));
  assert.deepEqual([after(argv, '--model'), after(argv, '--advisor')], ['claude-sonnet-5-6', NEW]);
});

test('any other difference still refuses the hand-over, and the stored change waits', async (t) => {
  const run = await successor(t, OLD), { f, io } = run;
  const { ready, endWaiter } = await handingOver(run, 2);
  store(f, { model: NEW });
  await endWaiter();
  asHuman(f, () => setRole(f.s, 'builder', { permission_mode: 'plan' }));
  refused(await ready(), /Effective configuration changed for builder \(.*permission_mode/);
  await successorRound(f.s, Date.now(), io);
  assert.equal(worker(f).generation, 2);
  assert.equal(f.s.role('builder').model, OLD);
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW });
});

test('a difference that comes after ready, or a STOP, stops the replacement with nothing applied', async (t) => {
  for (const [name, act] of [
    ['another setting', (f) => asHuman(f, () => setRole(f.s, 'builder', { permission_mode: 'plan' }))],
    ['a STOP', (f) => asHuman(f, () => requestStop(f.s, ['builder']))],
  ]) await t.test(name, async (t) => {
    const run = await successor(t, OLD), { f, io } = run;
    const { ready, endWaiter } = await handingOver(run, 2);
    store(f, { model: NEW });
    await endWaiter(); json(await ready());
    act(f);
    await successorRound(f.s, Date.now(), io);
    assert.equal(worker(f).generation, 2);
    assert.equal(f.s.role('builder').model, OLD);
    assert.equal(events(f, 'applied').length, 0);
  });
});

test('only a human stores or cancels one, only for a role with a supervised generation, and only what the role can take', async (t) => {
  const { f, fake } = await successor(t, OLD);
  // The controller's role, and the worker itself from its own session.
  assert.throws(() => storeNext(f.s, 'builder', { model: NEW }), /human/i);
  assert.throws(() => cancelNext(f.s, 'builder'), /human/i);
  json(await fake.ask(2, 'supervise', 'reconcile', '--session-id', 'conversation-2'));
  refused(await fake.ask(2, 'role', 'set', 'builder', '--model', NEW, '--at-next-start'), /human/i);
  assert.equal(nextSettings(f.s, 'builder'), undefined);
  f.s.actor = 'human';
  assert.throws(() => storeNext(f.s, 'first', { model: NEW }), /no supervised generation/);
  for (const [change, why] of [[{}, /takes --model/], [{ model: '--x' }, /model name/], [{ advisor: '-x' }, /model name or off/], [{ effort: 'huge' }, /Invalid reasoning_effort/]])
    assert.throws(() => storeNext(f.s, 'builder', change), why);
  assert.equal(nextSettings(f.s, 'builder'), undefined);
});

test('a later change joins the stored one, what is set directly is taken out of it, and it can be cancelled', async (t) => {
  const { f } = await successor(t, OLD);
  store(f, { model: NEW }); store(f, { advisor: NEW, effort: 'high' });
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW, advisor: NEW, effort: 'high' });
  // A role may set its own model, which takes nothing out of a human's change.
  forgetNext(f.s, 'builder', ['model', 'effort']);
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW, advisor: NEW, effort: 'high' });
  asHuman(f, () => forgetNext(f.s, 'builder', ['effort']));
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW, advisor: NEW });
  assert.deepEqual(asHuman(f, () => cancelNext(f.s, 'builder')).cancelled, { model: NEW, advisor: NEW });
  assert.equal(nextSettings(f.s, 'builder'), undefined);
  assert.throws(() => asHuman(f, () => cancelNext(f.s, 'builder')), /no change stored/);
});

test('the command: stored, shown, taken back by a direct setting, and refused with any other option', async (t) => {
  const { f } = await successor(t, OLD), cli = (...args) => runCli(f, ...args, '--as', 'human');
  assert.deepEqual(json(cli('role', 'set', 'builder', '--model', NEW, '--advisor', 'off', '--at-next-start')).at_next_start, { model: NEW, advisor: null });
  assert.deepEqual(json(cli('roles')).find((r) => r.name === 'builder').at_next_start, { model: NEW, advisor: null });
  refused(cli('role', 'set', 'builder', '--model', NEW, '--dir', f.root, '--at-next-start'), /not --dir/);
  refused(cli('role', 'set', 'builder', '--cancel-next-start', '--model', NEW), /takes no --model/);
  json(cli('role', 'set', 'builder', '--advisor', 'off'));
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW });
  json(cli('role', 'set', 'builder', '--cancel-next-start'));
  assert.equal(json(cli('roles')).find((r) => r.name === 'builder').at_next_start, undefined);
});

test('a direct setting and what it takes out of the stored change are one transaction', async (t) => {
  const { f } = await successor(t, OLD), direct = ['role', 'set', 'builder', '--model', 'claude-opus-5-7', '--advisor', NEW, '--as', 'human'];
  store(f, { model: NEW });
  f.s.db.exec("CREATE TRIGGER fail_clearing BEFORE INSERT ON events WHEN NEW.entity='role-next' BEGIN SELECT RAISE(ABORT,'cut off here'); END");
  refused(runCli(f, ...direct), /cut off here/);
  assert.equal(f.s.role('builder').model, OLD, 'the setting is undone with the clearing');
  assert.equal(advisorOf(f), null);
  assert.deepEqual(nextSettings(f.s, 'builder').change, { model: NEW });
  f.s.db.exec('DROP TRIGGER fail_clearing');
  json(runCli(f, ...direct));
  assert.equal(f.s.role('builder').model, 'claude-opus-5-7');
  assert.equal(advisorOf(f), NEW);
  assert.equal(nextSettings(f.s, 'builder'), undefined);
});

test('a successor starts with Remote Control as the role is set when it is made, by its name (T5833)', async (t) => {
  const run = await successor(t, OLD), { f, fake, io, log } = run, digest = worker(f).configuration_digest;
  const round = async (generation) => {
    const { ready, endWaiter } = await handingOver(run, generation);
    await endWaiter();
    assert.equal(json(await ready()).state, 'ready');
    rmSync(fake.seen, { force: true });
    await successorRound(f.s, Date.now(), io);
    assert.equal(worker(f).generation, generation + 1, JSON.stringify(log.slice(-3)));
    await until(() => existsSync(fake.seen), 'the successor started');
    return JSON.parse(readFileSync(fake.seen, 'utf8')).argv;
  };
  asHuman(f, () => setRoleRemoteControl(f.s, 'builder', 'on'));
  assert.equal(worker(f).configuration_digest, digest, 'the running generation keeps its own');
  const argv = await round(2);
  assert.equal(after(argv, '--remote-control'), 'builder');
  assert.ok(argv.includes('--fake'), 'every other recorded argument stays');
  asHuman(f, () => setRoleRemoteControl(f.s, 'builder', 'off'));
  assert.ok(!(await round(3)).includes('--remote-control'));
});

test('the retry of a start keeps its recorded arguments and digest, whatever Remote Control was set to meanwhile (T5833)', async (t) => {
  for (const [was, now] of [['on', 'off'], ['off', 'on']]) {
    const f = fixture(t), secret = await f.launch(), child = f.start(secret);
    const transition = () => f.s.get('SELECT * FROM managed_transitions WHERE id=?', secret.transition_id);
    await until(() => transition().bootstrap_pid);
    const gone = once(child, 'exit'); child.send({ type: 'exit' }); await gone;
    const fake = supervise(t, f); service(t, f, { keepLocks: true }); fake.real();
    asHuman(f, () => setRoleRemoteControl(f.s, 'builder', was));
    const configuration = { ...fake.configuration, argv_template: [...(was === 'on' ? ['--remote-control', 'builder'] : []), '--fake'] };
    const payload = JSON.parse(transition().payload), configuration_digest = supervisorDigest(configuration);
    Object.assign(payload.context, { evidence_kind: 'supervised', configuration, configuration_digest });
    f.s.run('UPDATE managed_transitions SET payload=? WHERE id=?', JSON.stringify(payload), secret.transition_id);
    f.s.run('UPDATE managed_workers SET context=?,configuration_digest=?', JSON.stringify(payload.context), configuration_digest);
    asHuman(f, () => setRoleRemoteControl(f.s, 'builder', now));
    assert.equal((await f.controller.retryUnreleasedStartup(secret.transition_id, f.maintenance)).generation, 2);
    assert.equal(worker(f).configuration_digest, configuration_digest);
    assert.deepEqual(JSON.parse(worker(f).context).configuration.argv_template, configuration.argv_template);
  }
});

test('only the three options move in the recorded arguments, for either provider', (t) => {
  const f = fixture(t), base = (provider, argv_template) => ({ evidence_kind: 'supervised', provider, model: 'a', effort: 'low', sandbox: 's', argv_template });
  const to = (model, advisor, effort) => ({ request: 1, from: {}, to: { model, advisor, effort } });
  const args = (configuration, change) => configurationWith(f.s, 'builder', configuration, change).argv_template;
  const claude = base('claude', ['--model', 'a', '--name', 'builder', '--advisor', 'b', '--effort', 'low', '--permission-mode', 'auto', '--autocompact', '200000']);
  assert.deepEqual(args(claude, to('claude-sonnet-5-6', 'claude-opus-5-6', 'high')), ['--model', 'claude-sonnet-5-6', '--name', 'builder', '--advisor', 'claude-opus-5-6', '--effort', 'high', '--permission-mode', 'auto', '--autocompact', '200000']);
  assert.deepEqual(args(claude, to('claude-sonnet-5-6', null, null)), ['--model', 'claude-sonnet-5-6', '--name', 'builder', '--permission-mode', 'auto', '--autocompact', '200000']);
  // A Claude generation with no model, or a family word, would leave the version to Claude Code (T4624).
  assert.throws(() => args(claude, to(null, null, null)), /builder: model is not set/);
  assert.throws(() => args(claude, to('claude-sonnet-5-6', 'opus', null)), /builder: advisor is "opus"/);
  const codex = base('codex', ['--model', 'a', '--config', 'other=1', '--config', 'model_reasoning_effort="low"', '--sandbox', 's', '--no-daemon']);
  assert.deepEqual(args(codex, to('n', null, 'high')), ['--model', 'n', '--config', 'other=1', '--config', 'model_reasoning_effort="high"', '--sandbox', 's', '--no-daemon']);
  const { model, effort, sandbox } = configurationWith(f.s, 'builder', codex, to('n', null, 'high'));
  assert.deepEqual([model, effort, sandbox], ['n', 'high', 's']);
});

test('a change that would leave the model to Claude Code is refused when stored, and nothing is stored (T4624)', async (t) => {
  const { f } = await successor(t, OLD);
  for (const [change, why] of [[{ model: 'opus' }, /builder: model is "opus".*--model claude-opus-5-6\)/], [{ advisor: 'opus' }, /builder: advisor is "opus".*--advisor claude-opus-5-6\)/], [{ model: null }, /builder: model is not set/]])
    assert.throws(() => store(f, change), why);
  assert.equal(nextSettings(f.s, 'builder'), undefined);
});

test('a bad change stored before T4624 stands the replacement down before the signal, with the generation still running', async (t) => {
  const run = await successor(t, OLD), { f, io } = run;
  const { ready, endWaiter } = await handingOver(run, 2);
  asHuman(f, () => f.s.tx(() => f.s.event('role-next', 'builder', 'stored', { provider: 'claude', change: { advisor: 'opus' } })));
  await endWaiter(); json(await ready());
  await successorRound(f.s, Date.now(), io);
  assert.equal(worker(f).generation, 2);
  assert.equal(f.s.role('builder').model, OLD);
  assert.equal(events(f, 'applied').length, 0);
  assert.deepEqual(nextSettings(f.s, 'builder').change, { advisor: 'opus' });
});
