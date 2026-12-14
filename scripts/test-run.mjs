// `npm test`: the whole suite, two test files at once on a machine of ours and three in CI (T3219):
// three beside other heavy work filled the machine's cores. SASSATO_TEST_CONCURRENCY, given, wins.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The suite's files, as the shell's test/*.test.mjs gave them: no hidden file, in UTF-8 byte order. */
export function testFiles(names) {
  return names
    .filter((name) => name.endsWith('.test.mjs') && !name.startsWith('.'))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((name) => `test/${name}`);
}

/** node's arguments: the suite, then what the caller gave (`npm test -- …`), as the old script line passed it. */
export function nodeArgs(files, given, count) {
  return ['--test', `--test-concurrency=${count}`, ...files, ...given];
}

/** How many test files run at once. */
export function concurrency(env = process.env) {
  const given = Number(env.SASSATO_TEST_CONCURRENCY);
  if (Number.isInteger(given) && given > 0) return given;
  return env.CI ? 3 : 2;
}

export function testEnvironment(bin, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) =>
    !name.startsWith('SASSATO_') || name.startsWith('SASSATO_TEST_')));
  env.PATH = [bin, inherited.PATH].filter(Boolean).join(delimiter);
  return env;
}

function runSuite(command, env, separateAncestry) {
  const quoted = command.map(arg => `'${arg.replaceAll("'", "'\"'\"'")}'`).join(' ');
  // Human CLI fixtures act from a terminal, including on the headless Linux CI runner.
  const argv = process.platform === 'linux' && (separateAncestry || !process.stdin.isTTY)
    ? ['script', '-qefc', quoted, '/dev/null']
    : command;
  if (!separateAncestry) return spawnSync(argv[0], argv.slice(1), { env, stdio: 'inherit' });

  // On Linux the CLI also reads roles from process ancestry. The user manager starts a clean tree.
  // Carry only the test run's settings into the service, even if the manager has its own environment.
  const names = ['PATH', 'HOME', 'TERM', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'CI', 'SASSATO_TEST_CONCURRENCY'];
  const settings = Object.entries(env).filter(([name]) => names.includes(name));
  return spawnSync('systemd-run', [
    '--user', '--quiet', '--pipe', '--wait', '--collect', '--expand-environment=no',
    `--working-directory=${process.cwd()}`, '--', '/usr/bin/env', '-i',
    ...settings.map(([name, value]) => `${name}=${value}`), ...argv,
  ], { env, stdio: 'inherit' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = testFiles(readdirSync('test'));
  // No file would make node --test look for tests everywhere; the shell's glob failed instead.
  if (files.length === 0) {
    console.error('npm test: no test/*.test.mjs file found.');
    process.exit(1);
  }
  const command = [process.execPath, ...nodeArgs(files, process.argv.slice(2), concurrency())];
  const { parentRole } = await import('../dist/write-origin.js');
  const separateAncestry = process.platform === 'linux' && Boolean(process.env.SASSATO_ROLE || parentRole());
  const bin = mkdtempSync(join(tmpdir(), 'sassato-test-bin-'));
  let run;
  try {
    const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
    for (const name of ['sassato', 'sas']) symlinkSync(cli, join(bin, name));
    run = runSuite(command, testEnvironment(bin), separateAncestry);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
  if (run.error) console.error(`npm test: ${run.error.message}`);
  // A test run ended by a signal ends this one the same way, as the shell's own run did.
  if (run.signal) process.kill(process.pid, run.signal);
  process.exit(run.status ?? 1);
}
