import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { compileCacheFolder, supervisedLaunch } from '../dist/supervised-launch.js';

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
});

test('only the Codex branch of the bootstrap sets NODE_COMPILE_CACHE (T2847)', () => {
  const source = readFileSync(new URL('../src/supervised-bootstrap.ts', import.meta.url), 'utf8');
  const codex = source.slice(source.indexOf("if (configuration0.provider === 'codex')"));
  assert.ok(codex.indexOf('NODE_COMPILE_CACHE') > 0 && codex.indexOf('NODE_COMPILE_CACHE') < codex.indexOf('seedThread'));
  assert.equal(source.split('NODE_COMPILE_CACHE').length - 1, 2, 'set once, logged once, nowhere else');
});
