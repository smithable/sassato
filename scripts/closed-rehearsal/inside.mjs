// Runs in the closed copy, as the child of init.py: is it closed? build; closed still? the settings, the guard, the steps.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate, setTimeout as wait } from 'node:timers/promises';
import { inspect } from 'node:util';
import { endOthers, ENVIRONMENT, mustBeClosed } from './closed.mjs';
import { Rehearsal, words } from './kit.mjs';

const plan = JSON.parse(readFileSync('/opt/plan.json', 'utf8')), candidate = '/rehearsal/candidate';
const report = { rehearsal: true, commit: plan.commit, tree: plan.tree, closed: [], build: null, configurationFingerprint: null, guard: [], steps: [], failures: [], calls: [], uncovered: [], failed: 'the run was cut off before its end' };
const OUT = '/rehearsal/out', CALLS = `${OUT}/calls.jsonl`, fail = (error, what = '') => { why ??= `${what}${words(error)}`.slice(0, 8000) || 'a failure without a word'; };
// The report says failed from its first word on; only the last lines of finish() make it passed, when nothing was found against it.
let ended = false, ending = false, why = null, before, limit;
/** The worker threads that run: a thread is no process, so no look at the processes shows it and no signal ends it. */
const workers = new Set();
process.on('worker', (worker) => { workers.add(worker); worker.once('exit', () => workers.delete(worker)); });
/** Puts the report in place whole, whatever the steps left there. It is kept after every step, so a run that is cut off still shows how far it came. */
function write(now) {
  let text; try { text = JSON.stringify(now); } catch (error) { text = JSON.stringify({ ...now, steps: now.steps.map((step) => inspect(step)), failed: why ?? `the report held what cannot be written: ${error}` }); }
  for (const name of ['next', 'report.json']) if (name === 'next' || !lstatSync(`${OUT}/${name}`, { throwIfNoEntry: false })?.isFile()) rmSync(`${OUT}/${name}`, { recursive: true, force: true });
  writeFileSync(`${OUT}/next`, text, { flag: 'wx' }); renameSync(`${OUT}/next`, `${OUT}/report.json`);
}
/** The stand-ins' calls; what is no plain file is no record. */
function calls() {
  const found = lstatSync(CALLS, { throwIfNoEntry: false }); if (!found) return;
  let raw = '';
  try {
    if (!found.isFile()) throw new Error('the record is no file any more');
    raw = readFileSync(CALLS, 'utf8'); report.calls = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) { report.calls = [{ unread: raw.slice(0, 100_000) }]; fail(error, 'the stand-ins\' calls cannot be read: '); }
}
/** What runs beside this process now. One that has ended counts until its parent, this process or the first, has cleared it away: closed.mjs counts it too. */
const others = () => [...readdirSync('/proc').filter((pid) => /^\d+$/.test(pid) && !['1', String(process.pid)].includes(pid))
  .flatMap((pid) => { try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return [stat.slice(0, stat.lastIndexOf(')') + 1)]; } catch { return []; } }), ...[...workers].map((worker) => `worker thread ${worker.threadId}`)];
/** What still runs after ten seconds to end. One look can miss a process that starts another and ends, so only two empty ones in a row count. */
async function running() {
  for (let turn = 0, empty = 0; ; turn++) {
    const left = others(); empty = left.length ? 0 : empty + 1;
    if (empty === 2 || (left.length && turn >= 100)) return left;
    await wait(100);
  }
}
/** The end, once: who is left running is named; when nobody is, all others are ended and the candidate is compared; then what was found is read and written. */
async function finish(error) {
  if (error !== undefined) fail(error);
  if (ending) return;
  ending = true; clearTimeout(limit);
  const left = await running(); if (left.length) fail(`the steps left something running: ${left.join(', ')}`);
  else if (before) try {
    // What the candidate wrote in the copy's own home (a cache) is no longer needed; the copy must be as it began.
    for (const name of readdirSync(ENVIRONMENT.HOME)) rmSync(join(ENVIRONMENT.HOME, name), { recursive: true, force: true });
    endOthers(plan, before, () => process.kill(-1, 'SIGKILL'));
    const still = await running(); if (still.length) fail(`what the steps left running cannot be ended: ${still.join(', ')}`);
    if (files(candidate).digest('hex') !== before) fail('the steps changed the candidate itself');
  } catch (error) { fail(error, 'the candidate could not be compared at the end: '); }
  if (Number(process.exitCode ?? 0) !== 0) fail(`the steps set the exit code ${process.exitCode}`);
  calls();
  if (report.failures.length) fail(`did not hold, and the steps went on: ${report.failures.map((each) => `${each.did}: ${each.why}`).join('; ')}`);
  report.failed = why; write(report);
  process.exit(why === null ? 0 : 1);
}
/** The end, begun from anywhere. When the end itself fails, the report still says what it said before: not passed. */
const finishes = (error) => { finish(error).catch((error) => { console.error(error); process.exit(1); }); };
/** Every file of a tree is there as Git has it. */
function whole(folder, entries) {
  for (const { path, mode, type, hash } of entries) {
    if (type !== 'blob') throw new Error(`${path} is no file of the commit`);
    const at = join(folder, path), found = lstatSync(at, { throwIfNoEntry: false }), data = !found ? undefined : mode === '120000' ? found.isSymbolicLink() && readlinkSync(at, 'buffer') : found.isFile() && readFileSync(at);
    if (!data || createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex') !== hash) throw new Error(`${path} in the copy is not the one Git has`);
  }
}
process.on('unhandledRejection', (error) => finishes(error ?? new Error('a promise of the steps failed')));
process.on('uncaughtException', (error) => finishes(error ?? new Error('the steps failed')));
// The run is over when nothing is left to wait for, so a promise nobody waited for has its say first, and so has a listener of
// the steps' own: this one goes behind it and waits for one more turn.
const over = () => {
  if (process.listeners('beforeExit').at(-1) === over) return finishes(ended ? undefined : new Error('the steps wait for something that never comes'));
  process.off('beforeExit', over); process.on('beforeExit', over); setImmediate();
};
process.on('beforeExit', over);
/** One hash over every file of the candidate, so that steps which change it are seen. */
function files(folder, hash = createHash('sha256')) {
  for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__pycache__') files(path, hash); } else if (entry.isFile()) hash.update(`${path}\0`).update(readFileSync(path));
  }
  return hash;
}
function build() {
  const { scripts } = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
  const done = spawnSync('/bin/sh', ['-c', scripts.build], { cwd: candidate, encoding: 'utf8', timeout: 180_000 });
  if (done.status !== 0) throw new Error(`the candidate does not build: ${(done.stdout + done.stderr).slice(-3000)}`);
  return JSON.parse(readFileSync(join(candidate, 'dist/build-info.json'), 'utf8')).build;
}
try {
  report.closed = mustBeClosed(plan);
  whole('/opt', plan.toolFiles); whole(candidate, plan.files);
  if (!plan.check) {
    report.build = build();
    before = files(candidate).digest('hex');
    mustBeClosed(plan);
    const rehearsal = new Rehearsal(plan, report, () => write(report));
    await rehearsal.setUp();
    rehearsal.guarded();
    const own = report.steps.length;
    await (await import('/opt/steps.mjs')).default(rehearsal);
    if (report.steps.length === own) throw new Error('the steps ran nothing');
  }
  ended = true;
  limit = setTimeout(() => finishes(new Error('the steps still wait for something after 30 seconds')), 30_000).unref();
} catch (error) { finishes(error ?? new Error('the steps failed without a word')); }
