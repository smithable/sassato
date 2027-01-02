import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { confirmCloses, LIVE_WRITE_MINUTES, rejectClose } from '../dist/close-confirm.js';
import { registerSession } from '../dist/coordination.js';
import { recordMerge } from '../dist/merges.js';
import { importReportingEvidence, reportingStats } from '../dist/reporting.js';
import { taskStats } from '../dist/stats.js';
import { Store } from '../dist/storage.js';
import { addTask, doneTask, reopenTask, reviewTask, submitTask, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig } from './fixtures/team.mjs';

const HEAD_A = 'a'.repeat(40), HEAD_B = 'b'.repeat(40);
const ci = (pull, head, run, attempt, conclusion) => ({ source: 'github-actions', repository: 'Example/Project', pull, head, run, attempt, conclusion });
const file = (executions = [], observations = []) => ({ version: 1, executions, ci: observations });
const window = () => ({ since: '2026-01-01', now: new Date(Date.now() + 60_000) });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-reporting-')), path = join(dir, 'state.db');
  const s = new Store(path, 'a', { create: true });
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, dir, path };
}

function claim(s, title, effort) {
  s.actor = 'a';
  const task = addTask(s, { title, forRole: 'a', effort }).id;
  takeTask(s, task);
  const event = s.get("SELECT id,created_at FROM events WHERE workspace_id=? AND entity_id=? AND entity='task' AND action='claimed'", s.ws, task);
  return { task, claim: `E${event.id}`, observed_at: event.created_at };
}

test('explicit verdicts, close disposition and observed effort keep independent provenance', t => {
  const { s } = fixture(t);
  registerSession(s, { provider: 'claude', external_id: 'synthetic-execution-session' });
  s.run("UPDATE roles SET reasoning_effort='medium' WHERE workspace_id=? AND name='a'", s.ws);
  const evidence = { ...claim(s, 'A reported build', 'high'), source: 'provider-run-summary', run: 'synthetic-run-1', effort: 'low' };
  const { task } = evidence;
  assert.throws(() => importReportingEvidence(s, file([evidence])), /requires a human/);
  s.actor = 'human';
  assert.deepEqual(importReportingEvidence(s, file([evidence])), { executions_added: 1, ci_observations_added: 0 });
  assert.deepEqual(importReportingEvidence(s, file([evidence])), { executions_added: 0, ci_observations_added: 0 });
  assert.throws(() => importReportingEvidence(s, file([{ ...evidence, effort: 'medium' }])), /Conflicting observation/);
  assert.throws(() => importReportingEvidence(s, file([{ ...evidence, transcript: 'disallowed field' }])), /documented reporting evidence fields/);
  assert.throws(() => importReportingEvidence(s, file([{ ...evidence, observed_at: '2026-01-01T00:00:00Z' }])), /outside the claimed session/);

  s.actor = 'a';
  let review = submitTask(s, task, 'Ready for review');
  s.actor = 'b';
  assert.throws(() => reviewTask(s, task, { approve: false, note: 'Change needed', expected_version: review.version, severity: 'bad' }), /severity/);
  reviewTask(s, task, { approve: false, note: 'Change needed', expected_version: review.version, severity: 'high' });
  s.actor = 'a';
  review = submitTask(s, task, 'Fixed');
  s.actor = 'b';
  reviewTask(s, task, { approve: true, note: 'Old prose says low', expected_version: review.version });
  s.actor = 'a';
  recordMerge(s, 'example/project#1', { commit: 'c'.repeat(40), tasks: [task] });
  assert.throws(() => doneTask(s, task, { disposition: 'other' }), /disposition/);
  doneTask(s, task, { disposition: 'work' });
  const admin = claim(s, 'An explicit administrative close').task;
  doneTask(s, admin, { disposition: 'administrative' });
  const legacy = claim(s, 'A close without recorded disposition').task;
  doneTask(s, legacy);
  s.run('DELETE FROM task_closings WHERE workspace_id=? AND task_id=?', s.ws, Number(legacy.slice(1)));

  const report = reportingStats(s, window());
  const work = report.tasks.find(row => row.task === task);
  assert.equal(work.requested_effort, 'high');
  assert.equal(work.configured_effort, 'medium');
  assert.equal(work.executions[0].effort, 'low');
  assert.equal(work.executions[0].claim, evidence.claim);
  assert.equal(work.executions[0].recorded_by, 'human');
  assert.deepEqual(work.verdicts.map(v => [v.verdict, v.severity]), [['rejected', 'high'], ['approved', null]]);
  assert.deepEqual(report.coverage.closes, { total: 3, with_snapshot: 2, work: 1, administrative: 1, disposition_unknown: 1 });
  assert.deepEqual(report.coverage.linked_work, { total: 1, with_linked_merge: 1 });
  assert.equal(report.coverage.effort.with_verified_execution, 1);
  assert.deepEqual(report.coverage.effort.verified_executions_by_level, { low: 1 });
  assert.equal(report.coverage.verdicts.severity_unknown, 1);
  assert.equal(report.coverage.verdicts.by_severity.high, 1);
  assert.equal(report.tasks.find(row => row.task === legacy).requested_effort, null);
  assert.equal(taskStats(s, window()).tasks.find(row => row.task === task).effort, 'high');

  reopenTask(s, task, 'A later close must use its own observations.');
  assert.equal(reportingStats(s, window()).tasks.some(row => row.task === task), false);
  takeTask(s, task);
  doneTask(s, task, { disposition: 'work' });
  const second = reportingStats(s, window()).tasks.find(row => row.task === task);
  assert.deepEqual(second.executions, []);
  assert.deepEqual(second.verdicts, []);
});

test('execution evidence resumes under the same claim after a close is rejected', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T08:00:00Z') });
  const { s } = fixture(t);
  registerSession(s, { provider: 'claude', external_id: 'synthetic-resumed-session' });
  s.actor = 'human';
  setWorkspaceSettings(s, { close_confirmers: ['b', 'c'] });
  const original = claim(s, 'Work returned to its holder'), { task } = original;
  const observation = (run, observed_at = new Date().toISOString()) => ({
    ...original, source: 'provider-run-summary', run, observed_at, effort: 'medium',
  });
  t.mock.timers.tick(1000);
  const proposed = doneTask(s, task);
  assert.equal(proposed.status, 'closing');
  t.mock.timers.tick(1000);
  const gap = observation('pending-close');
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([gap])), /outside the claim/);
  t.mock.timers.tick(1000);
  s.actor = 'b';
  assert.equal(rejectClose(s, `${task}@${proposed.version}`, 'Resume this work').status, 'doing');
  t.mock.timers.tick(1000);
  const resumed = observation('resumed');
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([gap])), /outside the claim/);
  assert.equal(importReportingEvidence(s, file([resumed])).executions_added, 1);
  assert.equal(importReportingEvidence(s, file([resumed])).executions_added, 0);
  assert.throws(() => importReportingEvidence(s, file([{ ...resumed, effort: 'high' }])), /Conflicting observation/);

  t.mock.timers.tick(1000);
  s.actor = 'a';
  const final = doneTask(s, task, { disposition: 'work' });
  t.mock.timers.tick(1000);
  s.actor = 'b';
  confirmCloses(s, [`${task}@${final.version}`]);
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([observation('after-confirm')])), /outside the claim/);
  assert.equal(importReportingEvidence(s, file([observation('before-close', original.observed_at)])).executions_added, 1);
  assert.deepEqual(reportingStats(s, window()).tasks[0].executions.map(e => e.run), ['resumed', 'before-close']);
});

test('a rejected close left open ends the old claim even if the same role takes it again', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T08:00:00Z') });
  const { s } = fixture(t);
  registerSession(s, { provider: 'claude', external_id: 'synthetic-open-session' });
  s.actor = 'human';
  setWorkspaceSettings(s, { close_confirmers: ['b', 'c'] });
  const { task, claim: original } = claim(s, 'Work left open for the pick');
  t.mock.timers.tick(1000);
  const proposed = doneTask(s, task);
  t.mock.timers.tick((LIVE_WRITE_MINUTES + 1) * 60_000);
  s.actor = 'b';
  assert.equal(rejectClose(s, `${task}@${proposed.version}`, 'Return this to the pick').status, 'open');
  const observation = (run, claim = original) => ({
    source: 'provider-run-summary', task, claim, run, observed_at: new Date().toISOString(), effort: 'medium',
  });
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([observation('left-open')])), /outside the claim/);
  t.mock.timers.tick(1000);
  s.actor = 'a';
  takeTask(s, task);
  const current = s.get("SELECT id FROM events WHERE workspace_id=? AND entity_id=? AND entity='task' AND action='claimed' ORDER BY id DESC LIMIT 1", s.ws, task);
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([observation('old-claim')])), /outside the claim/);
  assert.equal(importReportingEvidence(s, file([observation('new-claim', `E${current.id}`)])).executions_added, 1);
  t.mock.timers.tick(1000);
  s.actor = 'a';
  registerSession(s, { provider: 'claude', external_id: 'replacement-session', replace: true });
  s.actor = 'human';
  assert.throws(() => importReportingEvidence(s, file([observation('new-session', `E${current.id}`)])), /outside the claimed session/);
});

test('CI retries retain each attempt and head and indicate missing observations', t => {
  const { s } = fixture(t);
  const { task } = claim(s, 'Change with checks');
  recordMerge(s, 'example/project#12', { commit: 'c'.repeat(40), tasks: [task] });
  recordMerge(s, 'example/project#13', { commit: 'd'.repeat(40), tasks: [task] });
  doneTask(s, task, { disposition: 'work' });
  s.actor = 'human';
  const queued = ci(12, HEAD_A, 400, 1, null), failed = ci(12, HEAD_A, 400, 1, 'failure');
  assert.equal(importReportingEvidence(s, file([], [queued, failed])).ci_observations_added, 2);
  assert.equal(importReportingEvidence(s, file([], [queued, failed])).ci_observations_added, 0);
  assert.throws(() => importReportingEvidence(s, file([], [ci(12, HEAD_A, 401, 1, 'success'), ci(12, HEAD_B, 400, 2, 'success')])), /different head/);
  assert.throws(() => importReportingEvidence(s, file([], [ci(12, HEAD_A, 400, 1, 'success')])), /Conflicting conclusion/);
  assert.equal(importReportingEvidence(s, file([], [ci(12, HEAD_A, 400, 2, 'success'), ci(12, HEAD_B, 402, 1, null)])).ci_observations_added, 2);
  const report = reportingStats(s, window());
  assert.deepEqual(report.pulls.map(pull => [pull.pull, pull.attempts.map(a => [a.head, a.run, a.attempt, a.conclusion])]), [
    ['example/project#12', [[HEAD_A, 400, 1, 'failure'], [HEAD_A, 400, 2, 'success'], [HEAD_B, 402, 1, null]]],
    ['example/project#13', []],
  ]);
  assert.deepEqual(report.coverage.ci, { linked_pulls: 2, pulls_with_attempts: 1, pulls_without_attempts: 1, observed_attempts: 3, observed_conclusions: 2 });
  assert.equal(reportingStats(s, { since: '2026-01-01', until: '2026-01-02' }).coverage.closes.total, 0);
});

test('reporting is read-only and the CLI imports normalized summaries under an existing human identity', t => {
  const { s, dir, path } = fixture(t);
  const input = join(dir, 'observations.json');
  writeFileSync(input, JSON.stringify(file([], [ci(1, HEAD_A, 42, 1, 'success')])));
  const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', path, '--workspace', 'team', ...args], { encoding: 'utf8' });
  assert.equal(run('stats', 'import-evidence', input, '--as', 'a').status, 3);
  // T5868: token figures are a human's to import as well, and a refused file leaves nothing behind.
  const tokens = join(dir, 'tokens.tsv'), spans = () => s.get('SELECT count(*) n FROM token_spans').n;
  writeFileSync(tokens, 'a s1 2026-01-01T08:00:00Z 2026-01-01T09:00:00Z 10 2 5\n');
  const refused = run('stats', 'import-tokens', tokens, '--as', 'a');
  assert.deepEqual([refused.status, spans()], [3, 0], refused.stderr);
  assert.match(refused.stderr, /requires a human role/);
  const taken = run('stats', 'import-tokens', tokens, '--as', 'human');
  assert.deepEqual([taken.status, spans()], [0, 1], taken.stderr);
  const brought = run('stats', 'import-evidence', input, '--as', 'human', '--json');
  assert.equal(brought.status, 0, brought.stderr);
  assert.equal(JSON.parse(brought.stdout).ci_observations_added, 1);
  const before = s.get('SELECT count(*) n FROM events').n;
  const report = run('stats', 'reporting', '--since', '2026-01-01', '--json');
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).coverage.closes.total, 0);
  assert.equal(s.get('SELECT count(*) n FROM events').n, before);
});
