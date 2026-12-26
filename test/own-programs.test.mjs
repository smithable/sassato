import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fixtureConfig } from './fixtures/team.mjs';
import { asHuman, json, refused, successorKit } from './fixtures/successor.mjs';
import { fixture as managed, until } from './fixtures/controller.mjs';
import { initWorkspace } from '../dist/admin.js';
import { providerProcess, setRole } from '../dist/coordination.js';
import { checkProgram, launch, planLaunch } from '../dist/launch.js';
import { mergeProviders, parseProviders, programOf } from '../dist/providers.js';
import { Store } from '../dist/storage.js';
import { configurationWith, storeNext } from '../dist/role-next.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { parseModel } from '../dist/workers.js';
import { mergeModels } from '../dist/models.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const FOREST = { name: 'Forest', session: { args: ['--quiet'], model: ['--model={}'], effort: ['--think', '{}'], efforts: ['low', 'high'], resume: ['continue', '{}'], begin: ['--id', '{}'], prompt: ['--say', '{}'] } };
const WOKEN = { ...FOREST, session: { ...FOREST.session, background: true } };
const MODELS = { families: { oak: { provider: 'forest', models: ['oak-*'], does: ['standard'], tier: 'tier-2' } } };

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'own-program-')), db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true }), bin = join(dir, 'bin'), path = process.env.PATH;
  initWorkspace(s, 'team', fixtureConfig); s.use('team'); mkdirSync(bin);
  writeFileSync(join(bin, 'forest'), `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('forest 3');else{require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'seen'))},JSON.stringify(process.argv.slice(2))+'\\n');setTimeout(()=>{},250);}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`; t.after(() => { process.env.PATH = path; s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--workspace', 'team', '--db', db, '--json'], { encoding: 'utf8' });
  return { dir, bin, s, cli, seen: () => readFileSync(join(dir, 'seen'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}

test("a session of any provider is started, registered and resumed by the workspace's description of its program", async (t) => {
  const f = workspace(t), stopFile = join(f.dir, 'no-stop');
  assert.throws(() => setRole(f.s, 'a', { provider: 'forest', model: 'oak-1', reasoning_effort: 'high', working_dir: f.dir }), /not supported/);
  assert.notEqual(f.cli('workspace', 'set', '--providers', JSON.stringify({ forest: FOREST }), '--as', 'a').status, 0, 'a human only');
  json({ code: f.cli('workspace', 'set', '--providers', JSON.stringify({ forest: FOREST }), '--as', 'human').status, out: '{}' });
  setRole(f.s, 'a', { provider: 'forest', model: 'oak-1', reasoning_effort: 'high', working_dir: f.dir });
  assert.throws(() => setRole(f.s, 'a', { reasoning_effort: 'max' }), /choose low, high/);
  const checked = JSON.parse(f.cli('provider', 'check', 'forest').stdout);
  assert.deepEqual([checked.session.version, checked.session.supervised], ['forest 3', false]);
  assert.deepEqual(JSON.parse(f.cli('provider', 'list').stdout).map((row) => [row.provider, row.launch, row.supervised]), [['codex', true, true], ['claude', true, true], ['gemini', false, false], ['forest', true, false]]);
  const words = planLaunch(f.s, ['a'], { fresh: true })[0].args;
  assert.equal(words.at(-2), '--say'); assert.match(words.at(-1), /do not arm a background waiter/);
  const [started] = await launch(f.s, ['a'], { fresh: true, noPrompt: true, stopFile });
  assert.equal(started.status, 'exited');
  const [args] = f.seen(), session = f.s.get("SELECT * FROM sessions WHERE role='a' ORDER BY id DESC LIMIT 1");
  assert.deepEqual(args, ['--id', session.external_id, '--quiet', '--model=oak-1', '--think', 'high']); assert.ok(session.ended_at); assert.equal(session.provider, 'forest');
  assert.deepEqual(planLaunch(f.s, ['a'], { resume: true, noPrompt: true })[0].args, ['continue', session.external_id, '--quiet', '--model=oak-1', '--think', 'high']);
  setRole(f.s, 'a', { model: '--run-anything' });
  assert.throws(() => planLaunch(f.s, ['a'], { fresh: true }), /may not begin with a dash/);
});

test('a session that can be woken runs under the supervisor from its first start to its replacement', async (t) => {
  const { worker, service, supervise, handingOver } = successorKit('builder'), f = managed(t), fake = supervise(t, f), { log, units, io } = service(t, f); fake.real();
  // Off PATH: only the whole path in the setting finds it.
  const command = join(fake.bin, 'own', 'forest'); mkdirSync(join(fake.bin, 'own')); copyFileSync(join(fake.bin, 'claude'), command); rmSync(join(fake.bin, 'claude'));
  const configure = (forest) => asHuman(f, () => setWorkspaceSettings(f.s, { ...workspaceSettings(f.s), providers: { forest }, models: MODELS }));
  configure(FOREST);
  asHuman(f, () => setRole(f.s, 'builder', { provider: 'forest', model: 'oak-1', reasoning_effort: 'low' }));
  const ask = () => { const r = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'supervise', 'start', 'builder', '--task', f.task.id, '--checkout', f.checkout.checkout_id, '--as', 'human', '--workspace', 'demo', '--json'], { env: { ...process.env, SASSATO_DB: f.db }, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  refused(ask(), /Only a role of codex or claude can be started supervised/);
  configure({ ...WOKEN, session: { ...WOKEN.session, command } });
  json(ask()); await successorRound(f.s, Date.now(), io);
  await until(() => existsSync(fake.seen), 'the program started').catch((error) => { throw new Error(`${error.message} ${JSON.stringify(log)}`); });
  const { argv } = JSON.parse(readFileSync(fake.seen, 'utf8'));
  assert.deepEqual(argv.slice(0, 5), ['--quiet', '--model=oak-1', '--think', 'low', '--say']);
  assert.match(argv[5], /You are supervised generation 1/); assert.match(argv[5], /native Forest background tool-task running: sassato wake/);
  const { ready, endWaiter } = await handingOver({ f, fake, log, units, io }, 1);
  // The program is updated while its session runs, which an update in place may do.
  writeFileSync(command, readFileSync(command, 'utf8').replace("'1.0'", "'forest v1.1 (build 7)'"));
  await endWaiter();
  assert.deepEqual(json(await ready()).provider_update, { from: '1.0', to: '1.1' });
  // Still found on PATH, but nothing says how to start it: its session must not be ended.
  symlinkSync(command, join(fake.bin, 'forest')); asHuman(f, () => setWorkspaceSettings(f.s, { ...workspaceSettings(f.s), providers: undefined }));
  log.length = 0; await successorRound(f.s, Date.now(), io);
  assert.match(JSON.stringify(log), /No program is described any more/); assert.equal(log.some((e) => e.step === 'signal'), false); assert.equal(worker(f).state, 'ready');
  // A new model or effort waits, and the description has no place for it any more, or another: that is seen before the signal.
  for (const [described, change] of [[{ model: undefined }, { model: 'oak-2' }], [{ effort: ['-t', '{}'] }, { effort: 'high' }]]) {
    configure({ ...WOKEN, session: { ...WOKEN.session, command, ...described } }); asHuman(f, () => storeNext(f.s, 'builder', change));
    log.length = 0; await successorRound(f.s, Date.now(), io);
    assert.match(JSON.stringify(log), /described another way/); assert.equal(log.some((e) => e.step === 'signal'), false); assert.equal(worker(f).state, 'ready');
  }
  configure({ ...WOKEN, session: { ...WOKEN.session, command } });
  log.length = 0; await successorRound(f.s, Date.now(), io);
  assert.deepEqual(log.filter((e) => e.event === 'actuation').map((e) => e.step).filter((step) => step !== 're-read'), ['signal', 'settings', 'spawned', 'released'], JSON.stringify(log));
  assert.equal(worker(f).generation, 2);
  assert.deepEqual(JSON.parse(worker(f).context).configuration.argv_template, ['--quiet', '--model=oak-2', '--think', 'high']);
});

test('a program behind a link of another name is recognised as a script, and refused as a binary', async (t) => {
  const f = workspace(t), file = join(f.dir, 'cli.js'), from = mergeProviders({ forest: WOKEN, maple: { session: {} } });
  writeFileSync(file, `#!${process.execPath}\nif(process.argv[2]==='--version')console.log('3');else setTimeout(()=>{},20000);\n`, { mode: 0o755 });
  rmSync(join(f.bin, 'forest')); symlinkSync(file, join(f.bin, 'forest')); symlinkSync(realpathSync('/bin/sleep'), join(f.bin, 'maple'));
  assert.equal(checkProgram('forest', programOf('forest', from)).executable, realpathSync(file));
  const child = spawn(realpathSync(file), [], { stdio: 'ignore' }), other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { stdio: 'ignore' });
  t.after(() => { child.kill(); other.kill(); });
  await until(() => providerProcess(child.pid, 'forest'), 'the script is recognised');
  assert.equal(providerProcess(other.pid, 'forest'), false);
  assert.throws(() => checkProgram('maple', programOf('maple', from)), /would not be recognised/);
});

test('an agent moves its role neither to nor from a described program, and an id of its own form is resumed', (t) => {
  const f = workspace(t), as = (actor, input) => { f.s.actor = actor; try { return setRole(f.s, 'a', input); } finally { f.s.actor = 'human'; } };
  setWorkspaceSettings(f.s, { providers: { forest: FOREST } });
  setRole(f.s, 'a', { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: null, working_dir: f.dir });
  assert.throws(() => as('a', { provider: 'forest', model: 'oak-1' }), /human/i);
  as('human', { provider: 'forest', model: 'oak-1' }); as('a', { model: 'oak-2' });
  assert.throws(() => as('a', { provider: 'claude' }), /human/i);
  f.s.run("INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at,ended_at) VALUES(?,'a','forest','ses_abc123','2026-01-01','2026-01-01','2026-01-01')", f.s.ws);
  assert.deepEqual(planLaunch(f.s, ['a'], { noPrompt: true })[0].args.slice(0, 2), ['continue', 'ses_abc123']);
});

test('a described program changes its own arguments in place, and only what can be woken is a worker', () => {
  const from = mergeProviders({ forest: WOKEN }), program = programOf('forest', from), args = program.args('a', { model: 'oak-1', reasoning_effort: 'low' }, {});
  const was = { model: 'oak-1', effort: 'low' }, none = { model: null, effort: null };
  assert.deepEqual(program.withEffort(args, 'high', was), ['--quiet', '--model=oak-1', '--think', 'high']);
  assert.deepEqual(program.withChange(args, { model: 'oak-2', effort: null, advisor: null }, was), ['--quiet', '--model=oak-2']);
  assert.deepEqual(program.withChange(['--quiet'], { model: 'oak-2', effort: 'low', advisor: null }, none), ['--quiet', '--model=oak-2', '--think', 'low']);
  assert.deepEqual(program.prompt('a $& b'), ['--say', 'a $& b']);
  const models = mergeModels(MODELS);
  assert.deepEqual(parseModel(models, 'oak-1', from), { model: 'oak-1', advisor: null });
  assert.throws(() => parseModel(models, 'oak-1', mergeProviders({ forest: FOREST })), /only Claude and Codex workers/);
  assert.throws(() => parseModel(models, 'oak-1+oak-2', from), /has an advisor/);
});

test('a model and an effort are changed where they stand, whatever the fixed arguments look like', () => {
  const described = (session) => programOf('forest', mergeProviders({ forest: { session } }));
  const own = { args: ['run'], model: ['{}'], effort: ['--effort', '{}'], efforts: ['low', 'high'] }, was = { model: 'v1', effort: 'low' };
  const program = described(own), args = program.args('a', { model: 'v1', reasoning_effort: 'low' }, {});
  assert.deepEqual(args, ['run', 'v1', '--effort', 'low']);
  assert.deepEqual(program.withChange(args, { model: 'v2', effort: 'low', advisor: null }, was), ['run', 'v2', '--effort', 'low']);
  assert.deepEqual(program.withChange(args, { model: null, effort: 'high', advisor: null }, was), ['run', '--effort', 'high']);
  assert.deepEqual(program.withEffort(args, 'high', was), ['run', 'v1', '--effort', 'high']);
  // A role without a model: the first fixed argument is no model.
  assert.deepEqual(program.withChange(['run'], { model: 'v1', effort: null, advisor: null }, { model: null, effort: null }), ['run', 'v1']);
  // A fixed argument written like the effort, and a model that reads like one, stay what they are.
  const twice = described({ args: ['--effort', 'auto'], model: ['{}'], effort: ['{}'], efforts: ['low', 'high'] });
  assert.deepEqual(twice.withEffort(['--effort', 'auto', 'low', 'low'], 'high', { model: 'low', effort: 'low' }), ['--effort', 'auto', 'low', 'high']);
  // Described another way since: what stays the same needs no place, and a change is refused rather than guessed.
  const since = described({ ...own, args: ['go'], model: ['--model', '{}'] });
  assert.deepEqual(since.withEffort(args, 'low', was), args);
  assert.throws(() => since.withEffort(args, 'high', was), /described another way/);
  assert.throws(() => since.withChange(args, { model: 'v2', effort: 'low', advisor: null }, was), /described another way/);
  // Only the end still fits: without a place for the model any more, or with another one that ends the same.
  const effort = { effort: own.effort, efforts: own.efforts };
  assert.throws(() => described({ args: ['run'], ...effort }).withChange(args, { model: 'v2', effort: 'low', advisor: null }, was), /described another way/);
  assert.throws(() => described({ args: ['run'], model: ['{}'] }).withChange(['run', '-m', 'v1'], { model: null, effort: null, advisor: null }, { model: 'v1', effort: null }), /described another way/);
  assert.throws(() => described({ args: ['run'], ...effort }).withChange(['run', '--effort', 'low'], { model: 'v2', effort: 'low', advisor: null }, was), /does not say how to give it a new model/);
});

test('each next generation takes its change in the arguments of the one before', (t) => {
  const f = workspace(t), session = { args: ['run'], model: ['{}'], effort: ['--effort', '{}'], efforts: ['low', 'high'], background: true };
  setWorkspaceSettings(f.s, { providers: { forest: { session } } });
  setRole(f.s, 'a', { provider: 'forest', model: 'v1', reasoning_effort: 'low', working_dir: f.dir });
  const first = { evidence_kind: 'supervised', provider: 'forest', model: 'v1', effort: 'low', argv_template: planLaunch(f.s, ['a'], { fresh: true, noPrompt: true })[0].args };
  const next = (configuration, to) => configurationWith(f.s, 'a', configuration, { request: 1, from: {}, to: { advisor: null, ...to } });
  const second = next(first, { model: 'v2', effort: 'low' }), third = next(second, { model: 'v2', effort: null }), fourth = next(third, { model: 'v3', effort: 'high' });
  assert.deepEqual([first, second, third, fourth].map((one) => one.argv_template.join(' ')), ['run v1 --effort low', 'run v2 --effort low', 'run v2', 'run v3 --effort high']);
});

test('a wrong description of a program is refused whole', () => {
  const session = (value, key = 'forest') => JSON.stringify({ [key]: { session: value } });
  for (const right of [{}, { command: 'forest' }, { command: '/opt/forest/bin/forest' }, FOREST.session]) assert.ok(parseProviders(session(right)));
  for (const wrong of [null, [], { command: 'sh' }, { command: '/bin/sh' }, { command: './forest' }, { args: '--quiet' }, { model: ['--model'] }, { model: ['{}', '{}'] }, { effort: ['{}'] }, { efforts: ['low'] },
    { efforts: ['Low'], effort: ['{}'] }, { background: 'yes' }, { prompt: ['a\nb {}'] }, { waits: 'beside' }]) assert.throws(() => parseProviders(session(wrong)), (error) => error.code === 2, JSON.stringify(wrong));
  assert.throws(() => parseProviders(session({}, 'claude')), /built in/);
});
