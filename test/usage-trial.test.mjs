import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { usageTrialReport } from '../dist/usage-trial.js';

const period = { since: '2026-12-19T00:00:00+02:00', until: '2026-12-26T00:00:00+02:00', source: 'synthetic' };
const t = (time) => `2026-12-19T${time}:00+02:00`;
const head = 'a'.repeat(40);
const stamp = (value) => Date.parse(value);
const reading = (at, reset, used) => ({ read_at: at, resets_at: stamp(reset) / 1000, used_percent: used, source: 'fixture' });
const window = (at, reset, used, severity, heldUntil) => ({ reading: reading(at, reset, used), severity, ...(heldUntil ? { heldUntil: stamp(heldUntil) } : {}) });
const sample = (at, short, weekly) => ({
  entity_id: 'codex', created_at: at, detail: { at: stamp(at), windows: { short, weekly } },
});

test('seven local calendar days accept a daylight-saving boundary and distinguish unavailable data', () => {
  const report = usageTrialReport({
    since: '2026-10-23T00:00:00+03:00', until: '2026-10-30T00:00:00+02:00', source: 'synthetic',
    alerts: [], assistant_coverage: [],
  });
  assert.equal(report.alerts, 0);
  assert.equal(report.reviews, null);
  assert.equal(report.task_stats, null);
  assert.equal(report.assistant_coverage.unknown_minutes, 169 * 60);
  assert.throws(() => usageTrialReport({ ...period, until: '2026-12-26T01:00:00+02:00' }), /seven complete/);
});

test('separate windows record transitions and only count verified post-reset recovery', () => {
  const shortReset = t('01:10'), nextShort = t('05:00'), weeklyReset = t('04:00');
  const report = usageTrialReport({
    ...period,
    usage_events: [
      sample(t('01:00'), window(t('01:00'), shortReset, 98, 2), window(t('01:00'), weeklyReset, 60, 0)),
      sample(t('01:06'), window(t('01:06'), shortReset, 99, 3, shortReset), window(t('01:06'), weeklyReset, 99, 3, weeklyReset)),
      sample(t('01:11'), window(t('01:11'), nextShort, 20, 3, shortReset), window(t('01:11'), weeklyReset, 99, 3, weeklyReset)),
      sample(t('01:14'), window(t('01:14'), nextShort, 20, 1, shortReset), window(t('01:14'), weeklyReset, 99, 3, weeklyReset)),
    ],
    alerts: [
      { at: t('01:00'), provider: 'codex', transition_id: 'one' },
      { at: t('01:01'), provider: 'codex', transition_id: 'one' },
      { at: t('01:06'), provider: 'codex', transition_id: 'two' },
    ],
  });
  const codex = report.usage.find(item => item.provider === 'codex');
  assert.equal(codex.samples, 4);
  assert.equal(codex.observed_transitions, 1);
  assert.deepEqual(codex.reset_recovery_minutes.short, { eligible: 1, observed: 1, median: 4 });
  assert.deepEqual(codex.reset_recovery_minutes.weekly, { eligible: 1, observed: 0, median: null });
  assert.equal(report.alerts, 2);
});

test('open review blocks, HA gaps and rollback keep their observed scope', () => {
  const report = usageTrialReport({
    ...period,
    blocked_reviews: [{ task: 'T1', from: t('01:00'), to: t('01:30') }, { task: 'T1', from: t('01:20'), to: t('01:40') }, { task: 'T2', from: '2026-12-25T23:55:00+02:00' }],
    assistant_coverage: [{ from: t('01:00'), to: t('01:30'), available: true }, { from: t('01:30'), to: t('02:00'), available: false }],
    rollback: [{ at: t('02:00'), ordinary_pick_restored: true, existing_holds_preserved: true, review_gates_preserved: true },
      { at: t('02:10'), ordinary_pick_restored: true, existing_holds_preserved: false, review_gates_preserved: true }],
  });
  assert.deepEqual(report.blocked_reviews, { tasks: 2, blocked_task_minutes: 45, still_blocked: 1 });
  assert.deepEqual(report.assistant_coverage, { available_minutes: 30, unavailable_minutes: 30, unknown_minutes: 7 * 24 * 60 - 60 });
  assert.deepEqual(report.rollback, [{ verified: true }, { verified: false }]);
  assert.throws(() => usageTrialReport({
    ...period,
    assistant_coverage: [{ from: t('01:00'), to: t('01:30'), available: true }, { from: t('01:20'), to: t('01:40'), available: false }],
  }), /conflicting/);
});

test('review outcomes and coverage retain proof, count unique findings and gate placement comparisons', () => {
  const bundle = {
    ...period,
    reviews: [
      { at: t('01:05'), task: 'T1', final_commit: head, findings: [{ id: 'one', severity: 'high' }] },
      { at: t('01:15'), task: 'T1', final_commit: head, shadow_pass: false, actual_pass: true, added_delay_minutes: 4,
        tokens: 100, token_source: 'fixture-import', findings: [{ id: 'one', severity: 'high' }, { id: 'two', severity: 'medium' }] },
      { at: t('01:30'), task: 'T2', final_commit: head, shadow_pass: true, tokens: 900 },
    ],
    placements: [{ at: t('01:00'), task: 'T1', suggested_provider: 'codex', actual_provider: 'claude', guard_violation: false }],
    task_stats: { tasks: [
      { task: 'T1', closed_at: t('01:20'), minutes: 25, blocked_minutes: 5, review_rounds: 2 },
      { task: 'T3', closed_at: t('02:00'), minutes: 500 },
    ] },
  };
  const report = usageTrialReport(bundle);
  assert.deepEqual(report.reviews.outcomes, { pass_pass: 0, pass_hold: 0, hold_pass: 1, hold_hold: 0, unknown: 1 });
  assert.deepEqual(report.reviews.tokens, { observed: 1, total: 100 });
  assert.equal(report.reviews.unique_serious_findings, 2);
  assert.equal(report.reviews.added_delay_minutes.median, 4);
  assert.equal(report.task_stats.matched, 1);
  assert.equal(report.task_stats.elapsed_minutes.median, 25);
  assert.deepEqual(report.guard_violations, { observed: 1, violations: 0 });
  assert.equal(report.placement_comparison, null);
  const tier = usageTrialReport({ ...bundle, tier_evidence: 'synthetic integrated tests' });
  assert.equal(tier.placement_comparison.observed, 1);
  assert.equal(tier.placement_comparison.missing_pair, 0);
  assert.equal(tier.placement_comparison.paired, 1);
  assert.deepEqual(tier.placement_comparison.daily['2026-12-19'], { paired: 1, matches: 0 });
});

function offline(context) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-trial-report-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'synthetic.json');
  return (input) => {
    writeFileSync(path, JSON.stringify(input));
    return spawnSync(process.execPath, ['scripts/advisory-trial-report.mjs', path], { encoding: 'utf8' });
  };
}

test('the offline command prints an aggregate without copying task keys or raw findings', (context) => {
  const child = offline(context)({
    ...period,
    reviews: [{ at: t('01:00'), task: 'fixture-task-key', final_commit: head, findings: [{ id: 'fixture-finding', severity: 'medium' }] }],
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).reviews.unique_serious_findings, 1);
  assert.doesNotMatch(child.stdout, /fixture-task-key|fixture-finding/);
});

test('the offline command rejects incomplete HA and nonboolean rollback evidence', (context) => {
  const run = offline(context);
  const ha = run({ ...period, assistant_coverage: [{ from: period.since, available: true }] });
  assert.equal(ha.status, 2);
  assert.match(ha.stderr, /recorded end timestamp/);
  assert.equal(ha.stdout, '');
  const rollback = run({ ...period, rollback: [{ at: t('01:00'), ordinary_pick_restored: 'false', existing_holds_preserved: true, review_gates_preserved: true }] });
  assert.equal(rollback.status, 2);
  assert.match(rollback.stderr, /three boolean outcomes/);
  assert.equal(rollback.stdout, '');
});

test('the offline command requires tier evidence and two known providers to credit a placement pair', (context) => {
  const run = offline(context);
  const row = { at: t('01:00'), task: 'T1', suggested_provider: 'codex', actual_provider: 'codex' };
  const blank = run({ ...period, tier_evidence: '   ', placements: [row] });
  assert.equal(blank.status, 0, blank.stderr);
  assert.equal(JSON.parse(blank.stdout).placement_comparison, null);
  const unknown = run({ ...period, tier_evidence: 'fixture', placements: [{ ...row, suggested_provider: 'unverified', actual_provider: 'unverified' }] });
  assert.equal(unknown.status, 0, unknown.stderr);
  const comparison = JSON.parse(unknown.stdout).placement_comparison;
  assert.equal(comparison.observed, 1);
  assert.equal(comparison.paired, 0);
  assert.equal(comparison.matches, 0);
  assert.equal(comparison.missing_pair, 1);
});

test('malformed findings cannot be counted as observed zero serious findings', (context) => {
  const run = offline(context);
  const review = { at: t('01:00'), task: 'T1', final_commit: head };
  for (const findings of [[{ id: ' ', severity: 'high' }], [{ id: 'one', severity: 'unverified' }]]) {
    const invalid = run({ ...period, reviews: [{ ...review, findings }] });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /findings need a stable ID/);
    assert.equal(invalid.stdout, '');
  }
  const absent = run({ ...period, reviews: [review] });
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(JSON.parse(absent.stdout).reviews.unique_serious_findings, null);
  const observed = run({ ...period, reviews: [{ ...review, findings: [] }] });
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(JSON.parse(observed.stdout).reviews.unique_serious_findings, 0);
  assert.equal(JSON.parse(observed.stdout).reviews.finding_coverage, 1);
});

test('invalid usage metadata cannot be credited as a tier observation', (context) => {
  const run = offline(context);
  const row = sample(t('01:00'), { severity: '3' }, { severity: 0 });
  const invalid = run({ ...period, usage_events: [row] });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Invalid usage window evidence/);
});
