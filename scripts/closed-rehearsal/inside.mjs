// Runs in the closed copy, as the child of init.py: is it closed? build; closed still? the settings, the guard, the steps.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mustBeClosed } from './closed.mjs';
import { Rehearsal } from './kit.mjs';

const plan = JSON.parse(readFileSync('/opt/plan.json', 'utf8')), candidate = '/rehearsal/candidate';
const report = { rehearsal: true, commit: plan.commit, tree: plan.tree, closed: [], build: null, configurationFingerprint: null, guard: [], steps: [], calls: [], uncovered: [], failed: null };
const CALLS = '/rehearsal/out/calls.jsonl', fail = (error, what = '') => { report.failed ??= (what + String(error?.stack ?? error)).slice(0, 8000) || 'a failure without a word'; };
let loose; process.on('unhandledRejection', (error) => { loose ??= { error: error ?? new Error('a promise of the steps failed') }; });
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
  if (!plan.check) {
    report.build = build();
    const before = files(candidate).digest('hex');
    mustBeClosed(plan);
    const rehearsal = new Rehearsal(plan, report);
    await rehearsal.setUp();
    rehearsal.guarded();
    const own = report.steps.length;
    await (await import('/opt/steps.mjs')).default(rehearsal);
    // A promise nobody waited for ends the run too: one turn of the loop brings its failure out.
    await new Promise((turn) => setTimeout(turn, 100));
    if (loose) throw loose.error;
    if (report.steps.length === own) throw new Error('the steps ran nothing');
    const other = report.steps.filter((step) => step.exit !== step.expected);
    if (other.length) throw new Error(`ended otherwise than expected, and the steps went on: ${other.map((step) => step.command).join('; ')}`);
    if (files(candidate).digest('hex') !== before) throw new Error('the steps changed the candidate itself');
  }
} catch (error) { fail(error); }
try { report.calls = existsSync(CALLS) ? readFileSync(CALLS, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []; } catch (error) { report.calls = [{ unread: readFileSync(CALLS, 'utf8').slice(0, 100_000) }]; fail(error, 'the stand-ins\' calls cannot be read: '); }
writeFileSync('/rehearsal/out/report.json', JSON.stringify(report));
process.exit(report.failed ? 1 : 0);
