// `npm test`: the whole suite, two test files at once on a machine of ours and three in CI (T3219):
// three beside other heavy work filled the machine's cores. SASSATO_TEST_CONCURRENCY, given, wins.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = testFiles(readdirSync('test'));
  // No file would make node --test look for tests everywhere; the shell's glob failed instead.
  if (files.length === 0) {
    console.error('npm test: no test/*.test.mjs file found.');
    process.exit(1);
  }
  const command = [process.execPath, ...nodeArgs(files, process.argv.slice(2), concurrency())];
  // Human CLI fixtures act from a terminal, including on the headless Linux CI runner.
  const quoted = command.map(arg => `'${arg.replaceAll("'", "'\"'\"'")}'`).join(' ');
  const run = process.platform === 'linux' && !process.stdin.isTTY
    ? spawnSync('script', ['-qefc', quoted, '/dev/null'], { stdio: 'inherit' })
    : spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
  // A test run ended by a signal ends this one the same way, as the shell's own run did.
  if (run.signal) process.kill(process.pid, run.signal);
  process.exit(run.status ?? 1);
}
