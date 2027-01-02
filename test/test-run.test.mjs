import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { concurrency, nodeArgs, testEnvironment, testFiles, testSelection } from '../scripts/test-run.mjs';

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

test('explicit files replace the suite and the runner passes test options before files to Node', () => {
  const all = ['test/a.test.mjs', 'test/b.test.mjs'];
  assert.deepEqual(testSelection([], all), { files: all, options: [] });
  assert.deepEqual(testSelection(['--test-name-pattern', 'test/b.test.mjs'], all),
    { files: all, options: ['--test-name-pattern', 'test/b.test.mjs'] });
  const { files, options } = testSelection(['test/b.test.mjs', 'test/c.test.mjs', '--test-name-pattern=fixture'], all);
  assert.deepEqual(nodeArgs(files, options, 2),
    ['--test', '--test-concurrency=2', '--test-name-pattern=fixture', '--', 'test/b.test.mjs', 'test/c.test.mjs']);
});

test('fixture processes get the worktree CLI path and no caller identity', () => {
  const inherited = {
    PATH: '/installed', CI: 'true', SASSATO_TEST_CONCURRENCY: '1',
    SASSATO_DB: '/worker/state.db', SASSATO_WORKSPACE: 'team', SASSATO_ROLE: 'sol-1',
    SASSATO_WORKER_GENERATION: '1', SASSATO_WORKER_TOKEN: 'fixture-token', CLAUDE_CODE_SESSION_ID: 'the-session-that-runs-the-tests',
  };
  assert.deepEqual(testEnvironment('/test-bin', inherited), {
    PATH: ['/test-bin', dirname(process.execPath), '/installed'].join(delimiter), CI: 'true', SASSATO_TEST_CONCURRENCY: '1',
    SASSATO_DB: join('/test-bin', 'scratch.db'),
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
  const run = (source, { skip = '', runtime, files = [] } = {}) => {
    writeFileSync(join(dir, 'test', 'case.test.mjs'), source);
    return spawnSync('/usr/bin/env', [
      '-i', `HOME=${process.env.HOME}`, `PATH=${dir}${delimiter}${process.env.PATH}`, 'SASSATO_ROLE=fixture',
      `EXPECTED_RUNTIME_DIR=${runtime ?? `/run/user/${process.getuid()}`}`, `SKIP_TEST_PAYLOAD=${skip}`,
      ...(runtime ? [`XDG_RUNTIME_DIR=${runtime}`] : []), process.execPath, resolve('scripts/test-run.mjs'), ...files,
    ], {
      cwd: dir, encoding: 'utf8', timeout: 20000,
    });
  };
  const cleanRuntime = `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
assert.equal(process.env.XDG_RUNTIME_DIR, undefined);
assert.equal(process.env.SASSATO_ROLE, undefined);
assert.equal(process.env.SASSATO_DB, join(process.env.PATH.split(delimiter)[0], 'scratch.db'));
assert.equal(existsSync(process.env.SASSATO_DB), false);
`;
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

  writeFileSync(join(dir, 'test', 'unselected.test.mjs'), 'throw new Error("unselected file ran");');
  const focused = run(cleanRuntime + `
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import test from 'node:test';
const bin = process.env.PATH.split(delimiter)[0];
assert.equal(realpathSync(join(bin, 'sassato')), ${JSON.stringify(resolve('bin/sassato.js'))});
assert.ok(execFileSync('sassato', ['--help'], { encoding: 'utf8' }).includes('sassato (sas)'));
test('selected fixture', () => {});
test('another fixture', () => { throw new Error('test filter was ignored'); });
`, { files: ['test/case.test.mjs', '--test-name-pattern=^selected fixture$'] });
  assert.equal(focused.status, 0, focused.stdout + focused.stderr);

  const missing = run(cleanRuntime, { files: ['test/missing.test.mjs'] });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /expected a test file/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /unselected file ran/);

  const misplaced = run(cleanRuntime, { files: ['test/case.test.mjs', '--test-name-pattern=fixture', 'test/unselected.test.mjs'] });
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /List test files before options/);
});

test('signals stop the named test service before the runner exits', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-test-stop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'test', 'case.test.mjs'), 'export {};');
  writeFileSync(join(dir, 'systemd-run'), `#!/bin/sh
for arg do
  case "$arg" in --unit=*) unit=\${arg#--unit=} ;; esac
done
echo "$unit"
if [ "$TEST_KILL_LAUNCHER" = 1 ]; then kill -TERM "$$"; fi
while [ ! -f "$TEST_STOP_LOG" ]; do sleep 0.02; done
`, { mode: 0o700 });
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
test "$1 $2 $3" = "--user --no-ask-password stop" || exit 1
printf '%s\\n' "$4" > "$TEST_STOP_LOG"
`, { mode: 0o700 });
  for (const [signal, launcherOnly] of [['SIGTERM', false], ['SIGINT', false], ['SIGHUP', false], ['SIGTERM', true]]) {
    const log = join(dir, launcherOnly ? 'launcher' : signal);
    const runner = spawn(process.execPath, [resolve('scripts/test-run.mjs')], {
      cwd: dir, stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, SASSATO_ROLE: 'fixture',
        TEST_STOP_LOG: log, TEST_KILL_LAUNCHER: launcherOnly ? '1' : '',
      },
    });
    const output = createInterface({ input: runner.stdout });
    const exited = once(runner, 'close', { signal: t.signal });
    try {
      const [unit] = await once(output, 'line', { signal: t.signal });
      assert.match(unit, /^sassato-test-bin-[a-zA-Z0-9]+\.service$/);
      if (!launcherOnly) runner.kill(signal);
      assert.deepEqual(await exited, [null, signal]);
      assert.equal(readFileSync(log, 'utf8').trim(), unit);
    } finally {
      output.close();
      if (runner.exitCode === null && runner.signalCode === null) {
        writeFileSync(log, '');
        runner.kill('SIGKILL');
      }
    }
  }
});
