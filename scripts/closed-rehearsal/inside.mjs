// Runs in the closed copy, as the child of init.py: is it closed? build; closed still? the settings, the guard, the steps.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mustBeClosed } from './closed.mjs';
import { Rehearsal } from './kit.mjs';

const plan = JSON.parse(readFileSync('/opt/plan.json', 'utf8')), candidate = '/rehearsal/candidate';
const report = { rehearsal: true, commit: plan.commit, tree: plan.tree, closed: [], build: null, configurationFingerprint: null, guard: [], steps: [], calls: [], uncovered: [], failed: null };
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
    rehearsal.setUp();
    rehearsal.guarded();
    await (await import('/opt/steps.mjs')).default(rehearsal);
    if (files(candidate).digest('hex') !== before) throw new Error('the steps changed the candidate itself');
  }
} catch (error) { report.failed = String(error.stack ?? error).slice(0, 8000); }
try { report.calls = readFileSync('/rehearsal/out/calls.jsonl', 'utf8').trim().split('\n').map((line) => JSON.parse(line)); } catch { /* no stand-in was called */ }
writeFileSync('/rehearsal/out/report.json', JSON.stringify(report));
process.exit(report.failed ? 1 : 0);
