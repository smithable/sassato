// `npm test [-- FILE...]`: two test files at once on a machine of ours and three in CI (T3219):
// three beside other heavy work filled the machine's cores. SASSATO_TEST_CONCURRENCY, given, wins.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { busyReason } from './test-guard.mjs';

/** The suite's files, as the shell's test/*.test.mjs gave them: no hidden file, in UTF-8 byte order. */
export function testFiles(names) {
  return names
    .filter((name) => name.endsWith('.test.mjs') && !name.startsWith('.'))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((name) => `test/${name}`);
}

/** Explicit files come first, followed by any Node test options. Options alone apply to the suite. */
export function testSelection(given, allFiles) {
  const firstOption = given.findIndex(arg => arg.startsWith('-'));
  const fileCount = firstOption === -1 ? given.length : firstOption;
  return { files: fileCount ? given.slice(0, fileCount) : allFiles, options: given.slice(fileCount) };
}

export function nodeArgs(files, options, count) {
  return ['--test', `--test-concurrency=${count}`, ...options, '--', ...files];
}

/** How many test files run at once. */
export function concurrency(env = process.env) {
  const given = Number(env.SASSATO_TEST_CONCURRENCY);
  if (Number.isInteger(given) && given > 0) return given;
  return env.CI ? 3 : 2;
}

export function testEnvironment(bin, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) =>
    name !== 'CLAUDE_CODE_SESSION_ID' && (!name.startsWith('SASSATO_') || name.startsWith('SASSATO_TEST_'))));
  env.PATH = [bin, dirname(process.execPath), inherited.PATH].filter(Boolean).join(delimiter);
  env.SASSATO_DB = join(bin, 'scratch.db');
  return env;
}

const shellQuote = arg => `'${arg.replaceAll("'", "'\"'\"'")}'`;

async function runSuite(command, env, separateAncestry, bin) {
  const statusPath = join(bin, 'suite-status');
  const startPath = join(bin, 'suite-start');
  let quoted = command.map(shellQuote).join(' ');
  if (separateAncestry) {
    // A unit still being registered at cancellation must not start the suite afterward.
    writeFileSync(startPath, '', { flag: 'wx' });
    quoted = `test -f ${shellQuote(startPath)} || exit 1; ${quoted}`;
    // The test process's status survives a transient launcher losing the service's exit status.
    quoted += `; result=$?; printf '%s\\n' "$result" > ${shellQuote(statusPath)} && exit "$result"`;
  }
  // Human CLI fixtures act from a terminal, including on the headless Linux CI runner.
  const argv = process.platform === 'linux' && (separateAncestry || !process.stdin.isTTY)
    ? ['script', '-qefc', quoted, '/dev/null']
    : command;
  if (!separateAncestry) return spawnSync(argv[0], argv.slice(1), { env, stdio: 'inherit' });

  // On Linux the CLI also reads roles from process ancestry. The user manager starts a clean tree.
  // Carry only the test run's settings into the service, even if the manager has its own environment.
  const names = ['PATH', 'HOME', 'TERM', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'CI', 'SASSATO_DB', 'SASSATO_TEST_CONCURRENCY',
    'SASSATO_TEST_GEMINI_RUNTIME'];
  const settings = Object.entries(env).filter(([name]) => names.includes(name));
  // The installer's env -i drops the runtime directory used to find the Linux user manager.
  const launcherEnv = { ...env, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
  const unit = `${basename(bin)}.service`;
  let child;
  let interrupted;
  const stop = () => {
    rmSync(startPath, { force: true });
    // A foreground systemd-run can exit without stopping its service.
    const stopped = spawnSync('systemctl', ['--user', '--no-ask-password', 'stop', unit], {
      env: launcherEnv, stdio: 'inherit', timeout: 8000,
    });
    if (stopped.error) console.error(`npm test: could not stop ${unit}: ${stopped.error.message}`);
    if (stopped.error || stopped.status !== 0) child?.kill();
  };
  const handlers = ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => [signal, () => {
    if (interrupted) return;
    interrupted = signal;
    stop();
  }]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  let run;
  try {
    child = spawn('systemd-run', [
      '--user', '--quiet', '--pipe', '--wait', '--collect', '--expand-environment=no',
      `--unit=${unit}`, '--property=TimeoutStopSec=5s',
      `--working-directory=${process.cwd()}`, '--', '/usr/bin/env', '-i',
      ...settings.map(([name, value]) => `${name}=${value}`), ...argv,
    ], { env: launcherEnv, stdio: 'inherit' });
    run = await new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', (status, signal) => resolve({ status, signal }));
    });
    // A group signal can reach systemd-run before the outer runner handles it.
    if (run.signal && !interrupted) stop();
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  if (interrupted) return { ...run, signal: interrupted };
  if (run.error || run.signal) return run;
  if (!existsSync(statusPath)) {
    console.error('npm test: the isolated test process did not record its exit status');
    return { ...run, status: run.status || 1 };
  }
  const status = readFileSync(statusPath, 'utf8').trim();
  return { ...run, status: /^[0-9]{1,3}$/.test(status) && Number(status) <= 255 ? Number(status) : 1 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const given = process.argv.slice(2);
  const build = given[0] === '--build';
  if (build) given.shift();
  const allFiles = testFiles(readdirSync('test'));
  const { files, options } = testSelection(given, allFiles);
  if (files !== allFiles && options.some(arg => arg === '--' || !arg.startsWith('-'))) {
    console.error('List test files before options and attach option values with =.');
    process.exit(1);
  }
  // No file would make node --test look for tests everywhere; the shell's glob failed instead.
  if (files.length === 0) {
    console.error('npm test: no test/*.test.mjs file found.');
    process.exit(1);
  }
  const missing = files.find(file => !statSync(file, { throwIfNoEntry: false })?.isFile());
  if (missing) {
    console.error(`npm test: expected a test file at ${missing}`);
    process.exit(1);
  }
  if (build) {
    const why = (files === allFiles || files.length > 3) && busyReason();
    if (why) {
      console.error(`npm test does not start beside other heavy work (${why}). Run up to three files with npm test -- FILE... or wait for the other run to end.`);
      process.exit(78);
    }
    const npm = process.env.npm_execpath;
    if (!npm) {
      console.error('Use npm test to build and run the tests.');
      process.exit(1);
    }
    const result = spawnSync(process.execPath, [npm, 'run', 'build'], { stdio: 'inherit' });
    if (result.error) console.error(`npm test: ${result.error.message}`);
    if (result.signal) process.kill(process.pid, result.signal);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  const command = [process.execPath, ...nodeArgs(files, options, concurrency())];
  const { parentRole } = await import('../dist/write-origin.js');
  const separateAncestry = process.platform === 'linux' && Boolean(process.env.SASSATO_ROLE || parentRole());
  const bin = mkdtempSync(join(tmpdir(), 'sassato-test-bin-'));
  let run;
  try {
    const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
    for (const name of ['sassato', 'sas']) symlinkSync(cli, join(bin, name));
    run = await runSuite(command, testEnvironment(bin), separateAncestry, bin);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
  if (run.error) console.error(`npm test: ${run.error.message}`);
  // A test run ended by a signal ends this one the same way, as the shell's own run did.
  if (run.signal) process.kill(process.pid, run.signal);
  process.exit(run.status ?? 1);
}
