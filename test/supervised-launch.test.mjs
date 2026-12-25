import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync, statSync, symlinkSync as link } from 'node:fs';
import { supervisedLaunch } from '../dist/supervised-launch.js';
import { compileCacheFolder } from '../dist/compile-cache.js';

test('a new generation keeps its worker\'s three newest runtime directories and nobody else\'s are touched', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = 'abcdef012345-rest', at = (name) => join(dir, name);
  for (const n of [1, 2, 7, 8]) { mkdirSync(at(`.sup-abcdef012345-${n}`)); writeFileSync(at(`.sup-abcdef012345-${n}/terminal.log`), 'x'); }
  mkdirSync(at('.sup-zzzzzz999999-1')); mkdirSync(at('.sup-abcdef012345-1.bak'));
  supervisedLaunch({ path: at('db'), workspace: 'w' }, 'builder', { worker_id: worker, generation: 9 }, {});
  assert.deepEqual([1, 2, 7, 8, 9].map((n) => existsSync(at(`.sup-abcdef012345-${n}`))), [false, false, true, true, true]);
  assert.equal(existsSync(at('.sup-zzzzzz999999-1')), true);
  assert.equal(existsSync(at('.sup-abcdef012345-1.bak')), true);
});

test('the compile cache folder is one place under the home, made with mode 700, and the same on a second call (T2847)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cc-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = compileCacheFolder(home);
  assert.equal(folder, join(home, '.cache', 'smithable', 'node-compile-cache'));
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(compileCacheFolder(home), folder);
  chmodSync(folder, 0o755);
  assert.equal(compileCacheFolder(home), folder);
  assert.equal(statSync(folder).mode & 0o777, 0o700, 'a wider existing folder is tightened');
});

test('a compile cache folder others can write is not used, and an owner-only mode is made 700 (review of #249)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cc-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = compileCacheFolder(home);
  chmodSync(folder, 0o775);
  assert.equal(compileCacheFolder(home), null, 'group-writable');
  chmodSync(folder, 0o757);
  assert.equal(compileCacheFolder(home), null, 'world-writable');
  chmodSync(folder, 0o500);
  assert.equal(compileCacheFolder(home), folder);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
});

test('a compile cache path that is a file or a link, or cannot be made, gives no cache instead of an error (T2847)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cc-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.cache', 'smithable'), { recursive: true });
  writeFileSync(join(home, '.cache', 'smithable', 'node-compile-cache'), 'x');
  assert.equal(compileCacheFolder(home), null);
  rmSync(join(home, '.cache', 'smithable', 'node-compile-cache'));
  link(home, join(home, '.cache', 'smithable', 'node-compile-cache'));
  assert.equal(compileCacheFolder(home), null);
  writeFileSync(join(home, 'afile'), 'x');
  assert.equal(compileCacheFolder(join(home, 'afile')), null, 'a home that is a file cannot hold the folder');
});

test('only the Codex branch of the bootstrap sets NODE_COMPILE_CACHE (T2847)', () => {
  const source = readFileSync(new URL('../src/supervised-bootstrap.ts', import.meta.url), 'utf8');
  assert.ok(source.includes("if (program.waits === 'beside')"));
  const codex = source.slice(source.indexOf("if (program.waits === 'beside')"));
  assert.ok(codex.indexOf('NODE_COMPILE_CACHE') > 0 && codex.indexOf('NODE_COMPILE_CACHE') < codex.indexOf('seedThread'));
  assert.equal(source.split('NODE_COMPILE_CACHE').length - 1, 1, 'set once, nowhere else');
});

test('NODE_DISABLE_COMPILE_CACHE keeps the CLI from making or changing the cache folder (review of #249)', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'cc-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (extra) => spawnSync(process.execPath, [new URL('../bin/sassato.js', import.meta.url).pathname, '--help'], { encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: home, NODE_COMPILE_CACHE: '', ...extra } });
  assert.equal(run({ NODE_DISABLE_COMPILE_CACHE: '1' }).status, 0);
  assert.equal(existsSync(join(home, '.cache')), false);
  assert.equal(run({}).status, 0);
  assert.equal(existsSync(join(home, '.cache', 'smithable', 'node-compile-cache')), true, 'without the opt-out it is made');
});
