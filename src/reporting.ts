// T4399: retain only normalized observations. Configuration and the provider's observed execution are distinct.
import { check, id, integer } from './errors.js';
import { REPOSITORY, pullName } from './pull-requests.js';
import { PROVIDER_EFFORTS } from './role-options.js';
import type { Row, Store } from './storage.js';
import { CLOSE_DISPOSITIONS, REVIEW_SEVERITIES } from './tasks.js';

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const CI_CONCLUSIONS = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure'];
const EXECUTION_SOURCE = 'provider-run-summary', CI_SOURCE = 'github-actions';
const DAY = 86_400_000;

function exact(value: unknown, fields: string[]): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field)), 'Use only the documented reporting evidence fields', 2);
  return value as Record<string, unknown>;
}
function matches(value: unknown, pattern: RegExp, field: string): string {
  check(typeof value === 'string' && pattern.test(value), `Invalid reporting ${field}`, 2);
  return value;
}
function instant(value: unknown, field: string): string {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) &&
    Number.isFinite(Date.parse(value)), `Invalid reporting ${field}`, 2);
  return new Date(value).toISOString();
}
const data = (e?: Row): Row => e?.detail ? JSON.parse(e.detail) : {};
const eventName = (e: Row): string => `E${e.id}`;

function recordExecution(s: Store, raw: unknown): boolean {
  const item = exact(raw, ['source', 'task', 'claim', 'run', 'observed_at', 'effort']);
  check(item.source === EXECUTION_SOURCE, `Use the ${EXECUTION_SOURCE} evidence source`, 2);
  const task = matches(item.task, /^T[1-9]\d*$/, 'task'), claim = matches(item.claim, /^E[1-9]\d*$/, 'claim event');
  const run = matches(item.run, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/, 'execution ID');
  check(typeof item.observed_at === 'string' && item.observed_at.includes('T'), 'Execution evidence needs an observation timestamp', 2);
  const at = instant(item.observed_at, 'execution time'), effort = matches(item.effort, /^[a-z]+$/, 'effort');
  s.task(task);
  const origin = s.get(`SELECT * FROM events_all WHERE workspace_id=? AND id=? AND entity='task' AND entity_id=? AND action='claimed'`,
    s.ws, id(claim, 'E'), task);
  const sessionId = data(origin).actor_model?.session;
  check(origin && typeof sessionId === 'string' && /^S[1-9]\d*$/.test(sessionId), 'The claim has no registered session evidence', 4);
  const session = s.get('SELECT provider,started_at,ended_at FROM sessions WHERE workspace_id=? AND id=? AND role=?',
    s.ws, id(sessionId, 'S'), origin.actor);
  check(session && Object.hasOwn(PROVIDER_EFFORTS, session.provider) && PROVIDER_EFFORTS[session.provider].includes(effort),
    'The session or provider execution effort is unknown', 4);
  check(at >= origin.created_at && at >= session.started_at && at <= new Date().toISOString() && (!session.ended_at || at < session.ended_at),
    'The execution falls outside the claimed session', 4);
  const transitions = s.all(`SELECT action,CASE WHEN json_valid(detail) THEN detail END AS detail FROM events_all
    WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>? AND created_at<=?
    AND (action IN ('claimed','released','completed','close-rejected','close-confirmed','reopened','dropped') OR
      CASE WHEN json_valid(detail) THEN json_type(detail,'$.after.owner') IS NOT NULL AND json_extract(detail,'$.after.owner') IS NOT ? END)
    ORDER BY id`,
    s.ws, task, origin.id, at, origin.actor);
  let pendingClose = false;
  for (const transition of transitions) {
    const change = data(transition);
    if (transition.action === 'completed' && !pendingClose && change?.closing === true) {
      pendingClose = true;
    } else if (transition.action === 'close-rejected' && pendingClose && change?.before?.owner === origin.actor &&
      change.after?.owner === origin.actor && change.after.status === 'doing') {
      pendingClose = false;
    } else {
      check(false, 'The execution falls outside the claim', 4);
    }
  }
  check(!pendingClose, 'The execution falls outside the claim', 4);
  const detail = { source: EXECUTION_SOURCE, claim, session: sessionId, provider: session.provider, role: origin.actor, run, observed_at: at, effort };
  const prior = s.get(`SELECT entity_id,detail FROM events_all WHERE workspace_id=? AND entity='execution-effort' AND action='observed'
    AND json_valid(detail) AND json_extract(detail,'$.session')=? AND json_extract(detail,'$.run')=? LIMIT 1`, s.ws, sessionId, run);
  if (prior) {
    check(prior.entity_id === task && Object.entries(detail).every(([key, value]) => data(prior)[key] === value), 'Conflicting observation for this execution', 4);
    return false;
  }
  s.event('execution-effort', task, 'observed', detail);
  return true;
}

function recordCi(s: Store, raw: unknown): boolean {
  const item = exact(raw, ['source', 'repository', 'pull', 'head', 'run', 'attempt', 'conclusion']);
  check(item.source === CI_SOURCE, `Use the ${CI_SOURCE} evidence source`, 2);
  const repo = matches(item.repository, REPOSITORY, 'repository').toLowerCase();
  const number = integer(item.pull, 'pull request', 1), run = integer(item.run, 'workflow run', 1), attempt = integer(item.attempt, 'workflow attempt', 1);
  const head = matches(item.head, SHA, 'head commit'), conclusion = item.conclusion;
  check(conclusion === null || (typeof conclusion === 'string' && CI_CONCLUSIONS.includes(conclusion)), 'Invalid reporting CI conclusion', 2);
  const pull = pullName({ repo, number });
  const history = s.all(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='ci-attempt' AND entity_id=? AND action='observed'
    AND json_valid(detail) AND json_extract(detail,'$.run')=? ORDER BY id DESC`, s.ws, pull, run).map(data);
  check(history.every(observation => observation.head === head), 'The workflow run already belongs to a different head', 4);
  const prior = history.find(observation => observation.attempt === attempt);
  if (prior && (prior.conclusion === conclusion || conclusion === null)) return false;
  check(!prior || prior.conclusion === null, 'Conflicting conclusion for this CI attempt', 4);
  s.event('ci-attempt', pull, 'observed', { source: CI_SOURCE, head, run, attempt, conclusion });
  return true;
}

/** Record an operator's verified metadata summary in the existing workspace audit log. */
export function importReportingEvidence(s: Store, payload: unknown): Row {
  return s.tx(() => {
    s.requireHuman();
    const input = exact(payload, ['version', 'executions', 'ci']);
    const executions = input.executions, ci = input.ci;
    check(input.version === 1 && Array.isArray(executions) && Array.isArray(ci) && executions.length + ci.length <= 1000,
      'Use reporting evidence version 1 with at most 1000 observations', 2);
    let executionsAdded = 0, ciAdded = 0;
    for (const item of executions) executionsAdded += Number(recordExecution(s, item));
    for (const item of ci) ciAdded += Number(recordCi(s, item));
    return { executions_added: executionsAdded, ci_observations_added: ciAdded };
  });
}

function closeReport(s: Store, row: Row) {
  const task = `T${row.id}`;
  const timeline = s.all(`SELECT id,action,actor,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? ORDER BY id`, s.ws, task);
  const end = timeline.findLastIndex(e => e.action === 'completed' && data(e).after?.completed_at === row.completed_at);
  const span = end < 0 ? [] : timeline.slice(timeline.slice(0, end).findLastIndex(e => e.action === 'reopened') + 1, end + 1);
  const closing = span.at(-1), claims = new Set(span.filter(e => e.action === 'claimed').map(eventName));
  const disposition = data(closing).disposition;
  const verdicts = span.filter(e => e.action === 'review-approved' || e.action === 'review-rejected').map(e => {
    const severity = data(e).severity;
    return { event: eventName(e), verdict: e.action === 'review-approved' ? 'approved' : 'rejected',
      severity: REVIEW_SEVERITIES.includes(severity) ? severity : null };
  });
  const executions = s.all(`SELECT id,actor,detail FROM events_all WHERE workspace_id=? AND entity='execution-effort' AND entity_id=?
    AND action='observed' ORDER BY id`, s.ws, task).flatMap<Row>(e => {
    const observation = data(e);
    return claims.has(observation.claim) && observation.observed_at <= row.completed_at
      ? [{ ...observation, event: eventName(e), recorded_by: e.actor }] : [];
  });
  const pulls = s.all(`SELECT g.repository,g.number FROM merge_tasks m JOIN merges g ON g.id=m.merge_id AND g.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.task_id=? AND ? IS NOT NULL AND g.merged_at BETWEEN ? AND ? ORDER BY g.repository,g.number`,
    s.ws, row.id, row.taken_at, row.taken_at, row.completed_at).map(m => pullName({ repo: m.repository.toLowerCase(), number: m.number }));
  return { task, closed_at: row.completed_at, counted_at: row.counted_at, close_event: closing ? eventName(closing) : null,
    has_closing_snapshot: row.closing_id !== null, disposition: CLOSE_DISPOSITIONS.includes(disposition) ? disposition : null,
    requested_effort: row.task_effort, configured_effort: row.effort, executions, verdicts,
    verdict_count: Math.max(verdicts.length, row.review_rounds ?? 0), pulls };
}

function pullReport(s: Store, pull: string) {
  const attempts = new Map<string, Row>();
  for (const e of s.all(`SELECT id,actor,detail FROM events_all WHERE workspace_id=? AND entity='ci-attempt' AND entity_id=?
    AND action='observed' ORDER BY id`, s.ws, pull)) {
    const observation = data(e);
    attempts.set(`${observation.head}:${observation.run}:${observation.attempt}`, { ...observation, event: eventName(e), recorded_by: e.actor });
  }
  return { pull, attempts: [...attempts.values()].sort((a, b) => a.head.localeCompare(b.head) || a.run - b.run || a.attempt - b.attempt) };
}

/** Report on the latest confirmed closes in [since, until), with explicit evidence coverage. */
export function reportingStats(s: Store, options: { since?: string; until?: string; now?: Date } = {}): Row {
  const clock = options.now ?? new Date();
  const until = instant(options.until ?? clock.toISOString(), 'end date');
  const since = instant(options.since ?? new Date(Date.parse(until) - 7 * DAY).toISOString(), 'start date');
  check(since < until, 'Reporting start must precede the end date', 2);
  return s.snapshot(() => {
    const rows = s.all(`SELECT t.id,t.completed_at,coalesce(t.confirmed_at,t.completed_at) AS counted_at,c.id AS closing_id,
        c.task_effort,c.effort,c.review_rounds,c.taken_at FROM tasks t LEFT JOIN task_closings c
      ON c.id=(SELECT max(x.id) FROM task_closings x WHERE x.workspace_id=t.workspace_id AND x.task_id=t.id AND x.closed_at=t.completed_at)
      WHERE t.workspace_id=? AND t.kind='work' AND t.status='done' AND t.closing_since IS NULL
        AND coalesce(t.confirmed_at,t.completed_at)>=? AND coalesce(t.confirmed_at,t.completed_at)<? ORDER BY counted_at,t.id`, s.ws, since, until);
    const tasks = rows.map(row => closeReport(s, row)), work = tasks.filter(task => task.disposition === 'work');
    const pulls = [...new Set(tasks.flatMap(task => task.pulls))].sort().map(pull => pullReport(s, pull));
    const comparisons = work.filter(task => task.pulls.length > 0);
    const pullCoverage = pulls.filter(pull => pull.attempts.length > 0).length;
    const verdicts = tasks.flatMap(task => task.verdicts);
    const verdictTotal = tasks.reduce((sum, task) => sum + task.verdict_count, 0), severityKnown = verdicts.filter(verdict => verdict.severity !== null).length;
    const executionEfforts = tasks.flatMap(task => task.executions.map(execution => execution.effort));
    const effortCounts = (values: (string | null)[]) => {
      const observed = values.filter((value): value is string => value !== null), counts = new Map<string, number>();
      for (const value of observed) counts.set(value, (counts.get(value) ?? 0) + 1);
      return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
    };
    return { since, until, tasks, pulls, coverage: {
      closes: { total: tasks.length, with_snapshot: tasks.filter(task => task.has_closing_snapshot).length, work: work.length,
        administrative: tasks.filter(task => task.disposition === 'administrative').length, disposition_unknown: tasks.filter(task => task.disposition === null).length },
      effort: { total: tasks.length, requested_known: tasks.filter(task => task.requested_effort !== null).length,
        configured_known: tasks.filter(task => task.configured_effort !== null).length, with_verified_execution: tasks.filter(task => task.executions.length > 0).length,
        verified_executions: executionEfforts.length, requested_by_level: effortCounts(tasks.map(task => task.requested_effort)),
        configured_by_level: effortCounts(tasks.map(task => task.configured_effort)), verified_executions_by_level: effortCounts(executionEfforts) },
      linked_work: { total: work.length, with_linked_merge: comparisons.length },
      verdicts: { total: verdictTotal, severity_known: severityKnown, severity_unknown: verdictTotal - severityKnown,
        by_severity: Object.fromEntries(REVIEW_SEVERITIES.map(severity => [severity, verdicts.filter(verdict => verdict.severity === severity).length])) },
      ci: { linked_pulls: pulls.length, pulls_with_attempts: pullCoverage, pulls_without_attempts: pulls.length - pullCoverage,
        observed_attempts: pulls.reduce((sum, pull) => sum + pull.attempts.length, 0),
        observed_conclusions: pulls.reduce((sum, pull) => sum + pull.attempts.filter(attempt => attempt.conclusion !== null).length, 0) },
    } };
  });
}

export function formatReportingStats(r: Row): string {
  const { closes, effort, verdicts, ci, linked_work: linked } = r.coverage;
  return [`Reporting from ${r.since} to ${r.until} (exclusive)`,
    `Confirmed closes: ${closes.total}; ${closes.with_snapshot} with closing snapshots. Work ${closes.work}, administrative ${closes.administrative}, disposition unknown ${closes.disposition_unknown}.`,
    `Effort known at close: requested ${effort.requested_known}/${effort.total}, configured ${effort.configured_known}/${effort.total}. Verified executions: ${effort.verified_executions} across ${effort.with_verified_execution}/${effort.total} closes.`,
    `Explicit work closes with a linked merge: ${linked.with_linked_merge}/${linked.total}.`,
    `Review verdicts with explicit severity: ${verdicts.severity_known}/${verdicts.total}. ${Object.entries(verdicts.by_severity).map(([key, count]) => `${key} ${count}`).join(', ')}.`,
    `Linked pull requests with CI observations: ${ci.pulls_with_attempts}/${ci.linked_pulls}. Recorded conclusions: ${ci.observed_conclusions}/${ci.observed_attempts} observed attempts.`,
    'Coverage reflects retained evidence. Missing observations do not establish that work or CI did not run.',
  ].join('\n');
}
