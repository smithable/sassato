import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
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

test('a worker run reports the result written by the test process and requires that result', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-test-result-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'systemd-run'), `#!/bin/sh
if [ "$XDG_RUNTIME_DIR" != "$EXPECTED_RUNTIME_DIR" ]; then
  echo "incorrect systemd-run runtime directory: $XDG_RUNTIME_DIR" >&2
  exit 1
fi
if [ "$SKIP_TEST_PAYLOAD" = 1 ]; then exit 0; fi
while [ "$1" != -- ]; do shift; done
shift
"$@"
exit 1
`, { mode: 0o700 });
  const run = (source, { skip = '', runtime } = {}) => {
    writeFileSync(join(dir, 'test', 'case.test.mjs'), source);
    return spawnSync('/usr/bin/env', [
      '-i', `HOME=${process.env.HOME}`, `PATH=${dir}${delimiter}${process.env.PATH}`, 'SASSATO_ROLE=fixture',
      `EXPECTED_RUNTIME_DIR=${runtime ?? `/run/user/${process.getuid()}`}`, `SKIP_TEST_PAYLOAD=${skip}`,
      ...(runtime ? [`XDG_RUNTIME_DIR=${runtime}`] : []), process.execPath, resolve('scripts/test-run.mjs'),
    ], {
      cwd: dir, encoding: 'utf8', timeout: 20000,
    });
  };
  const cleanRuntime = 'if (process.env.XDG_RUNTIME_DIR) throw new Error("launcher env leaked into the suite");';
  const passed = run(cleanRuntime);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  const configured = run(cleanRuntime, { runtime: join(dir, 'runtime') });
  assert.equal(configured.status, 0, configured.stdout + configured.stderr);
  const failed = run('throw new Error("fixture failed");');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout + failed.stderr, /fixture failed/);
  const absent = run('export {};', { skip: '1' });
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /did not record its exit status/);
});
