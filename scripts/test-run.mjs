// `npm test`: the whole suite, two test files at once on a machine of ours and three in CI (T3219):
// three beside other heavy work filled the machine's cores. SASSATO_TEST_CONCURRENCY, given, wins.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The suite's files, as the shell's test/*.test.mjs gave them: no hidden file, in byte order. */
export function testFiles(names) {
  return names.filter((name) => name.endsWith('.test.mjs') && !name.startsWith('.')).sort().map((name) => `test/${name}`);
}

/** How many test files run at once. */
export function concurrency(env = process.env) {
  const given = Number(env.SASSATO_TEST_CONCURRENCY);
  if (Number.isInteger(given) && given > 0) return given;
  return env.CI ? 3 : 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = spawnSync(process.execPath, ['--test', `--test-concurrency=${concurrency()}`, ...testFiles(readdirSync('test'))], { stdio: 'inherit' });
  // A test run ended by a signal ends this one the same way, as the shell's own run did.
  if (run.signal) process.kill(process.pid, run.signal);
  process.exit(run.status ?? 1);
}
