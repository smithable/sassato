import assert from 'node:assert/strict';
import test from 'node:test';
import { concurrency } from '../scripts/test-run.mjs';

test('the suite runs two files at once here, three in CI, and a given count wins', () => {
  assert.equal(concurrency({}), 2);
  assert.equal(concurrency({ CI: 'true' }), 3);
  assert.equal(concurrency({ SASSATO_TEST_CONCURRENCY: '1', CI: 'true' }), 1);
  assert.equal(concurrency({ SASSATO_TEST_CONCURRENCY: 'x' }), 2);
});
