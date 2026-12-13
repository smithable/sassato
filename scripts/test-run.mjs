// `npm test`: the whole suite, two test files at once on a machine of ours and three in CI (T3219):
// three beside other heavy work filled the machine's cores. SASSATO_TEST_CONCURRENCY, given, wins.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** How many test files run at once. */
export function concurrency(env = process.env) {
  const given = Number(env.SASSATO_TEST_CONCURRENCY);
  if (Number.isInteger(given) && given > 0) return given;
  return env.CI ? 3 : 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = readdirSync('test').filter((name) => name.endsWith('.test.mjs')).sort().map((name) => `test/${name}`);
  const run = spawnSync(process.execPath, ['--test', `--test-concurrency=${concurrency()}`, ...files], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
