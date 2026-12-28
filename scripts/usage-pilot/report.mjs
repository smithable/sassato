import { uniqueCalls } from './calls.mjs';

const add = (index, key, value) => {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
};
const executionKey = ({ provider, run, session }) => JSON.stringify([provider, run, session]);

function usage(calls) {
  const counters = {};
  for (const field of ['input', 'cache_read', 'cache_write', 'output']) {
    let tokens = 0, known = 0;
    for (const call of calls) {
      const value = call.usage[field];
      if (value === null) continue;
      tokens += value;
      known++;
    }
    counters[field] = { observed_tokens: known && Number.isSafeInteger(tokens) ? tokens : null, known_calls: known };
  }
  return { calls: calls.length, ...counters };
}

function executionLinks(closes, snapshots, reviews) {
  const index = new Map();
  function link(key, value) {
    if (!index.has(key)) index.set(key, new Map());
    index.get(key).set(JSON.stringify(value), value);
  }
  for (const close of closes.values()) {
    const snapshot = snapshots.get(close.task);
    for (const execution of close.executions) {
      if (!execution.session || !execution.claim || !execution.run) continue;
      const closingRole = snapshot?.role === execution.role && snapshot?.provider === execution.provider;
      link(executionKey(execution), {
        task: close.task, claim: execution.claim, role: execution.role, review: null, reviewer: null,
        link_source: 'provider-run-summary',
        configured_model: closingRole ? snapshot.model : null,
        configured_effort: closingRole ? close.configured_effort : null,
        verified_run_effort: execution.effort,
      });
    }
  }
  // An external review requires its own verified link, even when its launcher has no registered session.
  for (const review of reviews) {
    const close = closes.get(review.task);
    if (!close || !review.event || !review.reviewer || !review.run) continue;
    if (review.source === 'verdict') {
      if (!review.session || !close.verdicts.some(v => v.event === review.event)) continue;
    } else if (review.source !== 'external-advisory') continue;
    link(executionKey(review), {
      task: review.task, claim: null, role: review.reviewer, review: review.event, reviewer: review.reviewer,
      link_source: review.source,
      configured_model: review.configured_model, configured_effort: review.configured_effort,
      verified_run_effort: null,
    });
  }
  return index;
}

function compareCloses(closes, snapshots, pulls, byTask) {
  const comparisons = [], cohorts = new Map();
  const excluded = { administrative: 0, disposition_unknown: 0, no_linked_merge: 0, unmatched_dimensions: 0 };
  for (const close of closes.values()) {
    if (close.disposition !== 'work') {
      excluded[close.disposition === 'administrative' ? 'administrative' : 'disposition_unknown']++;
      continue;
    }
    if (!close.pulls.length) {
      excluded.no_linked_merge++;
      continue;
    }
    const snapshot = snapshots.get(close.task);
    const calls = byTask.get(close.task) ?? [];
    const category = snapshot?.category ?? null, size = snapshot?.size ?? null;
    const repairs = calls.filter(call => call.repaired_review !== null);
    const attempts = close.pulls.flatMap(pull => (pulls.get(pull) ?? []).map(attempt => ({
      pull, head: attempt.head, run: attempt.run, attempt: attempt.attempt, conclusion: attempt.conclusion,
    })));
    const row = {
      task: close.task, category, size, requested_effort: close.requested_effort,
      usage: usage(calls), review_rounds: close.verdict_count,
      recorded_verdicts: close.verdicts.map(v => ({ event: v.event, verdict: v.verdict, severity: v.severity })),
      linked_review_executions: new Set(calls.filter(call => call.review !== null).map(executionKey)).size,
      repair_usage: usage(repairs), observed_repair_rounds: new Set(repairs.map(call => call.repaired_review)).size,
      unlinked_repair_calls: calls.filter(call => call.phase === 'repair' && call.repaired_review === null).length,
      reopenings: snapshot?.reopenings ?? null, ci_attempts: attempts,
      pulls_without_ci: close.pulls.filter(pull => !pulls.get(pull)?.length),
    };
    comparisons.push(row);
    if (category && size) add(cohorts, JSON.stringify([category, size]), row);
    else excluded.unmatched_dimensions++;
  }
  const matched = [...cohorts].map(([key, rows]) => {
    const [category, size] = JSON.parse(key);
    const measured = rows.filter(row => row.usage.calls > 0);
    const withInputAndOutput = measured.filter(row => row.usage.input.observed_tokens !== null && row.usage.output.observed_tokens !== null);
    return {
      category, size, accepted_results: rows.length, results_with_observed_calls: measured.length,
      results_with_measured_input_and_output: withInputAndOutput.length,
      observed_tokens_per_measured_result: withInputAndOutput.length ? withInputAndOutput.reduce((sum, row) =>
        sum + row.usage.input.observed_tokens + row.usage.output.observed_tokens, 0) / withInputAndOutput.length : null,
      recorded_review_rounds: rows.reduce((sum, row) => sum + row.review_rounds, 0),
      observed_repair_rounds: rows.reduce((sum, row) => sum + row.observed_repair_rounds, 0),
      results_with_missing_ci: rows.filter(row => row.pulls_without_ci.length || row.ci_attempts.some(a => a.conclusion === null)).length,
    };
  });
  return { comparisons, matched, excluded };
}

/** Dev fixture only. None of the installed commands or provider paths calls this. */
export function usagePilot({ enabled = false, records, taskStats, reportingStats, reviews } = {}) {
  if (!enabled) return { enabled: false };
  const { unique, coverage } = uniqueCalls(records);
  const closes = new Map(reportingStats.tasks.map(row => [row.task, row]));
  const snapshots = new Map(taskStats.tasks.filter(row => closes.get(row.task)?.closed_at === row.closed_at).map(row => [row.task, row]));
  const links = executionLinks(closes, snapshots, reviews);
  const pulls = new Map(reportingStats.pulls.map(row => [row.pull, row.attempts]));
  const attributed = [], unknown = [], ambiguous = [], byTask = new Map(), phases = new Map();
  for (const call of unique) {
    const key = executionKey(call);
    const candidates = call.run === null ? undefined : links.get(key);
    if (!candidates?.size) {
      unknown.push(call);
      continue;
    }
    if (candidates.size > 1) {
      ambiguous.push(call);
      continue;
    }
    const [link] = candidates.values();
    const repairedReview = closes.get(link.task).verdicts.find(v => v.event === call.repair_of && v.verdict === 'rejected');
    const assigned = { ...call, ...link, repaired_review: link.review === null ? repairedReview?.event ?? null : null };
    attributed.push(assigned);
    add(byTask, link.task, assigned);
    add(phases, JSON.stringify([call.phase, call.tool, call.provider, call.observed_model, call.observed_effort, link.review !== null]), assigned);
  }
  return {
    enabled: true, coverage: { ...coverage, attributed: attributed.length, unknown: unknown.length, ambiguous: ambiguous.length,
      attributed_with_phase: attributed.filter(call => call.phase !== null).length,
      attributed_with_tool: attributed.filter(call => call.tool !== null).length,
      attributed_with_observed_model: attributed.filter(call => call.observed_model !== null).length,
      attributed_with_observed_effort: attributed.filter(call => call.observed_effort !== null).length },
    usage: { attributed: usage(attributed), unknown: usage(unknown), ambiguous: usage(ambiguous) },
    calls: attributed,
    phases: [...phases].map(([key, calls]) => {
      const [phase, tool, provider, observed_model, observed_effort, reviewer] = JSON.parse(key);
      return { phase, tool, provider, observed_model, observed_effort, reviewer, usage: usage(calls) };
    }),
    ...compareCloses(closes, snapshots, pulls, byTask),
  };
}
