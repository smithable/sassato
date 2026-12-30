import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEED_PROMPT, seedThread, startChildren } from '../dist/supervised-codex.js';
import { windowUp } from '../dist/supervised-watch.js';

// A Codex that answers the three calls the bootstrap makes, by what FAKE_CODEX says: a seed that ends well or not, an app server that opens its socket or not.
function fake(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sas-codex-')), codex = join(dir, 'codex'), log = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(codex, `#!${process.execPath}
const { createServer } = require('node:net');
const args = process.argv.slice(2), mode = process.env.FAKE_CODEX ?? 'ok';
require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify(args) + '\\n');
if (args[0] === 'exec') {
  const tries = require('node:fs').readFileSync(${JSON.stringify(join(dir, 'calls'))}, 'utf8').split('\\n').filter((line) => line.startsWith('["exec"')).length;
  if (mode === 'seed-fails') process.exit(3);
  if (mode === 'seed-hangs') return setInterval(() => {}, 1000);
  if (mode !== 'no-thread') console.log(JSON.stringify({ type: 'thread.started', thread_id: tries > 1 ? 'thread-second' : 'thread-seeded' }));
  process.exitCode = mode === 'fails-once' && tries === 1 ? 3 : 0;
  return;
}
if (args[0] === 'app-server') {
  if (mode === 'no-socket') setInterval(() => {}, 1000);
  else if (mode === 'server-exits') process.exit(1);
  else createServer().listen(args[args.indexOf('--listen') + 1].slice(7));
}
`, { mode: 0o755 });
  chmodSync(codex, 0o755);
  return { dir, codex, calls: () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}
const entries = () => { const out = []; return { out, log: (entry) => out.push(entry) }; };
const kill = (t, ...children) => t.after(() => { for (const child of children) try { child.kill('SIGKILL'); } catch { /* gone */ } });

test('the seed is one fixed line, run with the role settings, and its thread is the one kept (T2425)', async t => {
  const f = fake(t), { out, log } = entries();
  const thread = await seedThread(f.codex, f.dir, ['-c', 'model="m"'], { ...process.env, FAKE_CODEX: 'ok' }, join(f.dir, 'seed.log'), log, { role: 'x' });
  assert.equal(thread, 'thread-seeded');
  const [call] = f.calls();
  assert.deepEqual(call.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '-C', f.dir]);
  assert.equal(call.at(-1), SEED_PROMPT);
  assert.ok(call.includes('model="m"'));
  assert.deepEqual(out.map((entry) => entry.step), ['seed started', 'seed ended']);
  assert.equal(out[1].code, 0);
  assert.equal(out[1].thread, 'thread-seeded');
});

for (const mode of ['seed-fails', 'no-thread']) test(`a seed that ${mode === 'seed-fails' ? 'exits non-zero' : 'leaves no thread line'} ends the generation before it registers (T2425)`, async t => {
  const f = fake(t), { out, log } = entries();
  await assert.rejects(seedThread(f.codex, f.dir, [], { ...process.env, FAKE_CODEX: mode }, join(f.dir, 'seed.log'), log, { role: 'x' }, 30_000, { pauseMs: 0 }), /The seed turn ended with .* after 2 attempt/);
  assert.equal(f.calls().length, 2, 'tried once more, and no more than that');
  assert.equal(out.at(-1).step, 'seed ended', 'the end is logged with its code and thread');
  assert.equal(out.at(-1).thread, null);
});

test('a seed that fails once is tried again, and only the thread of the attempt that ended well is kept (T2487)', async t => {
  const f = fake(t), { out, log } = entries();
  let asked = 0;
  const thread = await seedThread(f.codex, f.dir, [], { ...process.env, FAKE_CODEX: 'fails-once' }, join(f.dir, 'seed.log'), log, { role: 'x' }, 30_000, { pauseMs: 0, again: () => { asked++; } });
  assert.equal(thread, 'thread-second');
  assert.equal(asked, 1);
  assert.equal(f.calls().length, 2);
  assert.deepEqual(out.map((entry) => [entry.step, entry.attempt]), [['seed started', 1], ['seed ended', 1], ['seed started', 2], ['seed ended', 2]]);
});

test('no second seed call is made when the check before it refuses, as under a STOP (T2487)', async t => {
  const f = fake(t), { log } = entries();
  await assert.rejects(seedThread(f.codex, f.dir, [], { ...process.env, FAKE_CODEX: 'fails-once' }, join(f.dir, 'seed.log'), log, { role: 'x' }, 30_000, { pauseMs: 0, again: () => { throw new Error('STOP prevents the bootstrap'); } }), /STOP prevents/);
  assert.equal(f.calls().length, 1);
});

test('a seed that runs out the budget is not tried again (T2487)', async t => {
  const f = fake(t), { out, log } = entries();
  await assert.rejects(seedThread(f.codex, f.dir, [], { ...process.env, FAKE_CODEX: 'seed-hangs' }, join(f.dir, 'seed.log'), log, { role: 'x' }, 2000, { pauseMs: 0, minMs: 500 }), /a timeout and no thread after 1 attempt/);
  assert.deepEqual(out.map((entry) => entry.step), ['seed started', 'seed ended']);
});

test('a fast failure with too little of the budget left for another attempt is not tried again (T2487)', async t => {
  const f = fake(t), { log } = entries();
  await assert.rejects(seedThread(f.codex, f.dir, [], { ...process.env, FAKE_CODEX: 'seed-fails' }, join(f.dir, 'seed.log'), log, { role: 'x' }, 10_000), /after 1 attempt/);
  assert.equal(f.calls().length, 1);
});

test('the app server opens its socket in the generation folder and the sidecar is started with the thread (T2425)', async t => {
  const f = fake(t), { out, log } = entries();
  const kids = await startChildren({ codex: f.codex, args: ['-c', 'model="m"'], cwd: f.dir, directory: f.dir, thread: 'thread-seeded', env: { ...process.env, FAKE_CODEX: 'ok' }, log, base: { role: 'x' }, waitMs: 5000 });
  kill(t, kids.server, kids.sidecar);
  assert.equal(kids.endpoint, `unix://${join(f.dir, 'codex.sock')}`);
  const call = f.calls().find((args) => args[0] === 'app-server');
  assert.deepEqual(call.slice(-2), ['--listen', kids.endpoint]);
  assert.deepEqual(out.map((entry) => entry.step), ['app server started', 'sidecar started']);
  assert.equal(out[1].thread, 'thread-seeded');
});

for (const mode of ['no-socket', 'server-exits']) test(`an app server that ${mode === 'no-socket' ? 'never opens its socket' : 'exits at once'} is logged as not ready and no sidecar starts (T2425)`, async t => {
  const f = fake(t), { out, log } = entries();
  await assert.rejects(startChildren({ codex: f.codex, args: [], cwd: f.dir, directory: f.dir, thread: 'thread-seeded', env: { ...process.env, FAKE_CODEX: mode }, log, base: { role: 'x' }, waitMs: 700 }), /did not open its socket/);
  assert.deepEqual(out.map((entry) => entry.step), ['app server started', 'app server not ready']);
});

test('the window is up only as the exact attach form for the seeded thread (T2425)', t => {
  assert.equal(windowUp(process.pid, 'thread-seeded', 'unix:///x/codex.sock'), false, 'this process is not a codex window');
  assert.equal(windowUp(2 ** 22 + 7, 'thread-seeded', 'unix:///x/codex.sock'), false, 'a pid that is not there');
});
