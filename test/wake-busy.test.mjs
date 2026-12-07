import test from 'node:test';
import assert from 'node:assert/strict';
import { retryBusy } from '../dist/wake.js';

test('a busy database is retried with a growing pause, not the end of a waiter (T2512)', async () => {
  let calls = 0; const pauses = [];
  const value = await retryBusy(() => { if (++calls < 4) throw new Error('database is locked'); return 'ok'; }, async (ms) => { pauses.push(ms); });
  assert.equal(value, 'ok'); assert.equal(calls, 4); assert.deepEqual(pauses, [1000, 2000, 3000]);
});

test('any other error ends at once, and a database busy for good ends after 40 tries (T2512)', async () => {
  let calls = 0;
  await assert.rejects(retryBusy(() => { calls++; throw new Error('Unknown role x'); }, async () => {}), /Unknown role/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryBusy(() => { calls++; throw new Error('database is locked'); }, async () => {}), /locked/);
  assert.equal(calls, 40);
});
