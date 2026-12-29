import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { uniqueCalls } from '../scripts/usage-pilot/calls.mjs';
import { usagePilot } from '../scripts/usage-pilot/report.mjs';
import { Store } from '../dist/storage.js';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';

const claude = (input, read, write, output) => ({
  input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output,
});
const codex = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output });
const call = (response, usage, context = {}) => ({
  record: 'call', provider: 'claude', response: `synthetic-${response}`, run: 'synthetic-build-a', session: 'S1',
  phase: 'edit', tool: 'edit', observed_model: 'observed-model', observed_effort: 'high', repair_of: null, usage, ...context,
});
const total = (input, output) => ({ record: 'session-total', provider: 'codex', input_tokens: input, output_tokens: output });

test('synthetic token totals agree with the T3812 Claude and Codex vectors', () => {
  const c = { provider: 'codex', session: 'S2' };
  const { unique, coverage } = uniqueCalls([
    call('m1', claude(10, 200, 30, 1)), call('m1', claude(10, 200, 30, 7)), call('m1', claude(10, 200, 30, 5)),
    call('m2', claude(1, 0, 0, 2)), call('m4', claude(5, 0, 0, 5)), call('m5', claude(2, 1, 0, 3)),
    total(500, 500), call('r1', codex(100, 80, 5), c), total(605, 605), call('r1', codex(100, 80, 5), c),
    call('r2', codex(10, 0, 1), c), total(616, 616), total(900, 900),
  ]);
  const totals = (provider, field) => unique.filter(row => row.provider === provider).reduce((sum, row) => sum + row.usage[field], 0);
  assert.deepEqual(['input', 'output', 'cache_read', 'cache_write'].map(field => totals('claude', field)), [249, 17, 201, 30]);
  assert.deepEqual(['input', 'output', 'cache_read'].map(field => totals('codex', field)), [110, 6, 80]);
  assert.ok(unique.filter(row => row.provider === 'codex').every(row => row.usage.cache_write === null));
  assert.equal(coverage.repeated_records, 3);
  assert.equal(coverage.session_totals_ignored, 4);
});

test('cross-session copies, counter conflicts and private fields do not produce call usage', () => {
  const privateText = 'private fixture text that must not be copied';
  const base = claude(2, 0, 0, 1), copy = call('copy', base);
  const c = { provider: 'codex' };
  const { unique, coverage } = uniqueCalls([
    copy, { ...copy, session: 'S2' },
    call('conflict', codex(2, 1, 1), c), call('conflict', codex(3, 1, 1), c),
    call('snapshots', claude(1, 2, 0, 3)), call('snapshots', claude(1, 3, 0, 1)), call('snapshots', claude(1, 2, 0, 1)),
    call('missing', { ...base, cache_read_input_tokens: null }), call('missing', base),
    call('invalid', codex(5, 6, 1), c), call('usage-payload', { ...base, output: privateText }),
    { ...call('prompt', base), prompt: privateText }, { ...call('arguments', base), arguments: [privateText] },
    call('observed-a', base), call('observed-b', base),
  ]);
  assert.deepEqual(unique.map(row => row.response), ['synthetic-observed-a', 'synthetic-observed-b']);
  assert.equal(coverage.conflicting_calls, 3);
  assert.equal(coverage.calls_without_usage, 3);
  assert.equal(coverage.invalid_records, 2);
  assert.ok(!JSON.stringify({ unique, coverage }).includes(privateText));
});

test('disabled pilot does no input work', () => {
  const unreadable = { get length() { throw new Error('records were touched'); } };
  assert.deepEqual(usagePilot({ records: unreadable }), { enabled: false });
});

test('candidate CLI closes synthetic work and the pilot links calls, reviewers and exact CI attempts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-usage-pilot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
  const config = fileURLToPath(new URL('./fixtures/team.json', import.meta.url));
  const db = join(dir, 'fixture.db');
  const env = { PATH: process.env.PATH, TERM: process.env.TERM || 'dumb' };
  const run = (as, args) => spawnSync(process.execPath, [bin, ...args, '--as', as, '--db', db, '--workspace', 'pilot', '--json'],
    { cwd: dir, env: as === 'b' && args[0] === 'review' ? { ...env, SASSATO_WORKER_GENERATION: fixtureCredentials.generation,
      SASSATO_WORKER_TOKEN: fixtureCredentials.token } : env, encoding: 'utf8', timeout: 5000 });
  const cli = (as, ...args) => {
    const result = run(as, args);
    assert.equal(result.status, 0, `${args[0]} ${result.stderr}${result.stdout}`);
    return JSON.parse(result.stdout);
  };

  cli('human', 'init', '--config', config, '--no-interactive');
  cli('human', 'role', 'set', 'a', '--effort', 'medium');
  cli('human', 'role', 'set', 'b', '--provider', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'high');
  const registered = cli('a', 'session', 'register', '--provider', 'claude', '--session-id', 'synthetic-session');
  const reviewer = cli('b', 'session', 'register', '--provider', 'codex', '--session-id', 'synthetic-reviewer');
  const store = new Store(db, 'human');
  try {
    store.use('pilot');
    managedEffort(store, dir, 'b', 'high');
  } finally { store.close(); }
  const builderSession = registered.id;
  const reviewSession = reviewer.id;
  function claim(title) {
    const { id } = cli('a', 'add', title, '--category', 'sassato', '--size', 'small', '--effort', 'high');
    cli('a', 'take', id);
    const event = cli('a', 'show', id).history.find(row => row.action === 'claimed');
    return { task: id, claim: event.id, observed_at: event.created_at };
  }
  const first = claim('Synthetic build A'), second = claim('Synthetic build B');
  const workWithoutUsage = claim('Synthetic build without call evidence');
  const admin = claim('Synthetic administrative close');
  const submit = task => cli('a', 'submit', task, 'Synthetic submission', '--reviewer', 'b');
  const review = (task, decision, version, severity) => cli('b', 'review', task, decision, '--expect', String(version),
    '--severity', severity, '--note', 'Synthetic verdict');
  const evidenceFile = join(dir, 'evidence.json'), tokenFile = join(dir, 'spans.tsv');
  const ci = (pull, head, runId, attempt, conclusion) => ({ source: 'github-actions', repository: 'example/project',
    pull, head: head.repeat(40), run: runId, attempt, conclusion });
  const evidence = { version: 1, executions: [first, second].map((claim, index) => ({
    source: 'provider-run-summary', ...claim, run: `synthetic-build-${index === 0 ? 'a' : 'b'}`, effort: 'low',
  })), ci: [ci(1, 'a', 100, 1, 'failure'), ci(1, 'a', 100, 2, 'success'), ci(1, 'b', 200, 1, null)] };
  writeFileSync(evidenceFile, JSON.stringify(evidence));
  writeFileSync(tokenFile, 'a synthetic-session 2026-01-02T10:00:00Z 2026-01-02T11:00:00Z 249 17 201\n');
  const refused = run('a', ['stats', 'import-evidence', evidenceFile]);
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /requires a human/i);
  assert.deepEqual(cli('human', 'stats', 'import-evidence', evidenceFile), { executions_added: 2, ci_observations_added: 3 });
  assert.equal(cli('human', 'stats', 'import-tokens', tokenFile).added, 1);

  review(first.task, '--reject', submit(first.task).version, 'medium');
  review(first.task, '--approve', submit(first.task).version, 'none');
  function finish(task, disposition, pull) {
    if (pull) cli('a', 'merge', 'record', `example/project#${pull}`, '--commit', String(pull).repeat(40), '--task', task);
    cli('a', 'done', task, '--disposition', disposition, '--result', 'Synthetic result', '--evidence', 'Synthetic evidence');
  }
  finish(first.task, 'work', 1);
  finish(second.task, 'work', 2);
  finish(workWithoutUsage.task, 'work', 3);
  finish(admin.task, 'administrative');

  const version = cli('a', '--version');
  assert.match(version.build, /^[a-f0-9]{16}$/);
  const reportingStats = cli('a', 'stats', 'reporting', '--since', '2026-01-01', '--until', new Date(Date.now() + 60_000).toISOString());
  const taskStats = cli('a', 'stats', 'tasks', '--since', '2026-01-01');
  const [reject, approve] = reportingStats.tasks.find(row => row.task === first.task).verdicts;
  const verdict = cli('a', 'show', first.task).history.find(row => row.id === approve.event);
  assert.equal(verdict.detail.actor_model.session, reviewSession);
  const local = { source: 'verdict', task: first.task, event: approve.event, reviewer: verdict.actor, provider: 'codex',
    session: verdict.detail.actor_model.session, run: 'synthetic-review', configured_model: verdict.detail.actor_model.model,
    configured_effort: 'high' };
  const external = { source: 'external-advisory', task: first.task, event: 'E9999', reviewer: 'synthetic-external-reviewer',
    provider: 'codex', session: null, run: 'synthetic-external-review', configured_model: null, configured_effort: null };
  const builder = (response, context) => call(response, claude(10, 20, 3, 2), { session: builderSession, ...context });
  const report = usagePilot({ enabled: true, taskStats, reportingStats, reviews: [local, external, { ...external, task: second.task,
    run: 'synthetic-ambiguous-review' }, { ...external, run: 'synthetic-ambiguous-review' }], records: [
    builder('locate-A', { phase: 'locate-files', tool: 'search' }),
    builder('test-B', { run: 'synthetic-build-b', phase: 'run-tests', tool: 'test', observed_effort: null }),
    builder('repair-A', { phase: 'repair', repair_of: reject.event }),
    builder('unlinked-repair', { phase: 'repair' }),
    call('local-review', codex(33, 20, 2), { provider: 'codex', run: local.run, session: reviewSession, phase: 'review', tool: 'review' }),
    call('external-review', codex(12, 4, 1), { provider: 'codex', run: external.run, session: null, phase: 'review', tool: 'review' }),
    call('ambiguous', codex(8, 1, 1), { provider: 'codex', run: 'synthetic-ambiguous-review', session: null, phase: 'review', tool: 'review' }),
    builder('unknown', { run: null, phase: null, tool: null }),
    builder('wrong-registration', { session: reviewSession }),
  ] });
  assert.deepEqual([report.coverage.attributed, report.coverage.unknown, report.coverage.ambiguous], [6, 2, 1]);
  const [buildA, buildB, repairA, , localReview, externalReview] = report.calls;
  assert.deepEqual([buildA.task, buildA.claim, buildB.task, buildB.claim, repairA.repaired_review],
    [first.task, first.claim, second.task, second.claim, reject.event]);
  assert.deepEqual([buildA.configured_model, buildA.observed_model, buildA.configured_effort, buildA.observed_effort, buildA.verified_run_effort],
    ['fixture-model', 'observed-model', 'medium', 'high', 'low']);
  assert.equal(buildB.observed_effort, null);
  assert.deepEqual([localReview.reviewer, localReview.review, externalReview.reviewer, externalReview.review],
    ['b', approve.event, external.reviewer, external.event]);
  const result = report.comparisons.find(row => row.task === first.task);
  assert.equal(result.review_rounds, 2);
  assert.equal(result.linked_review_executions, 2);
  assert.equal(result.observed_repair_rounds, 1);
  assert.equal(result.unlinked_repair_calls, 1);
  assert.equal(result.repair_usage.input.observed_tokens, 33);
  assert.deepEqual(result.ci_attempts.map(attempt => [attempt.head, attempt.run, attempt.attempt, attempt.conclusion]),
    [['a'.repeat(40), 100, 1, 'failure'], ['a'.repeat(40), 100, 2, 'success'], ['b'.repeat(40), 200, 1, null]]);
  const noUsage = report.comparisons.find(row => row.task === workWithoutUsage.task);
  assert.deepEqual(noUsage.usage.input, { observed_tokens: null, known_calls: 0 });
  assert.deepEqual(noUsage.pulls_without_ci, ['example/project#3']);
  assert.equal(report.excluded.administrative, 1);
  assert.deepEqual(report.matched[0], { category: 'sassato', size: 'small', accepted_results: 3,
    results_with_observed_calls: 2, results_with_measured_input_and_output: 2, observed_tokens_per_measured_result: 94,
    recorded_review_rounds: 2, observed_repair_rounds: 1, results_with_missing_ci: 3 });
});
