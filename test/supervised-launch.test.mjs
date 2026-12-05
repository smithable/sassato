import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supervisedLaunch } from '../dist/supervised-launch.js';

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
