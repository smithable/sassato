import assert from 'node:assert/strict';
import { delimiter } from 'node:path';
import test from 'node:test';
import { concurrency, nodeArgs, testEnvironment, testFiles } from '../scripts/test-run.mjs';

test('the suite runs two files at once here, three in CI, and a given count wins', () => {
  assert.equal(concurrency({}), 2);
  assert.equal(concurrency({ CI: 'true' }), 3);
  assert.equal(concurrency({ SASSATO_TEST_CONCURRENCY: '1', CI: 'true' }), 1);
  assert.equal(concurrency({ SASSATO_TEST_CONCURRENCY: 'x' }), 2);
});

test('the suite is every test file in test/, no hidden one, in a fixed order', () => {
  assert.deepEqual(testFiles(['b.test.mjs', '.x.test.mjs', 'a.test.mjs', 'helper.mjs']), ['test/a.test.mjs', 'test/b.test.mjs']);
  // UTF-8 byte order, as the shell's: a full-width Z (EF BC BA) before an emoji (F0 9F 98 80).
  assert.deepEqual(testFiles(['\u{1F600}.test.mjs', '\uFF3A.test.mjs']), ['test/\uFF3A.test.mjs', 'test/\u{1F600}.test.mjs']);
});

test("the caller's arguments follow the suite, as npm test -- … passed them before", () => {
  assert.deepEqual(nodeArgs(['test/a.test.mjs'], ['test/extra.mjs'], 2), ['--test', '--test-concurrency=2', 'test/a.test.mjs', 'test/extra.mjs']);
});

test('fixture processes get the worktree CLI path and no caller identity', () => {
  const inherited = {
    PATH: '/installed', CI: 'true', SASSATO_TEST_CONCURRENCY: '1',
    SASSATO_DB: '/worker/state.db', SASSATO_WORKSPACE: 'team', SASSATO_ROLE: 'sol-1',
    SASSATO_WORKER_GENERATION: '1', SASSATO_WORKER_TOKEN: 'fixture-token',
  };
  assert.deepEqual(testEnvironment('/test-bin', inherited), {
    PATH: `/test-bin${delimiter}/installed`, CI: 'true', SASSATO_TEST_CONCURRENCY: '1',
  });
  assert.equal(inherited.SASSATO_ROLE, 'sol-1');
});
