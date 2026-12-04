import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupPulls } from '../dist/pull-requests.js';

function fakeGh(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-lookup-')), log = join(dir, 'asked');
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv[4] + '\\n');
console.log(JSON.stringify({ state: 'OPEN', mergedAt: null, closedAt: null }));
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const path = process.env.PATH; process.env.PATH = dir;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  return log;
}
const ref = number => ({ repo: 'example/app', number });

test('lookupPulls checks the `first` pull requests before the newer ones, within the same eight lookups (T2223)', async t => {
  const log = fakeGh(t), { readFileSync } = await import('node:fs');
  const refs = [...[101, 102, 103, 104, 105, 106, 107, 108, 109].map(ref), ref(5), ref(4)];
  const { states, unchecked } = lookupPulls(refs, 8000, p => p.number < 10);
  assert.equal(states.length, 8);
  assert.equal(unchecked.length, 3);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').slice(0, 2), ['5', '4']);
  assert.ok(states.some(p => p.number === 5) && states.some(p => p.number === 4));
});

test('without `first`, the newest numbers go first as before', async t => {
  const log = fakeGh(t), { readFileSync } = await import('node:fs');
  lookupPulls([ref(5), ref(9), ref(7)], 8000);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['9', '7', '5']);
});
