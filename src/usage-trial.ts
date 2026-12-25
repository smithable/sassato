import { check } from './errors.js';
import { describeUsageSnapshot, type Snapshot } from './usage-advisory.js';

const providers = ['codex', 'claude'] as const;
const windows = ['short', 'weekly'] as const;
type Provider = typeof providers[number];
type Window = typeof windows[number];
type Period = [number, number];
const dateInTrial = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Mariehamn', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

interface UsageEvent { entity_id: Provider; created_at: string; detail: Snapshot }
interface Interval { from: string; to?: string }
type Observation = { at: string };
interface Review extends Observation {
  task: string;
  final_commit: string;
  shadow_pass?: boolean;
  actual_pass?: boolean;
  added_delay_minutes?: number;
  tokens?: number;
  token_source?: string;
  findings?: { id: string; severity: 'high' | 'medium' | 'low' }[];
}
export interface TrialInput {
  since: string;
  until: string;
  source: 'synthetic' | 'trial';
  usage_events?: UsageEvent[];
  alerts?: (Observation & { provider: Provider; transition_id: string })[];
  blocked_reviews?: (Interval & { task: string })[];
  assistant_coverage?: (Required<Interval> & { available: boolean })[];
  reviews?: Review[];
  placements?: (Observation & { task: string; suggested_provider?: Provider; actual_provider?: Provider; guard_violation?: boolean })[];
  tier_evidence?: string;
  rollback?: (Observation & { ordinary_pick_restored: boolean; existing_holds_preserved: boolean; review_gates_preserved: boolean })[];
  task_stats?: { tasks: { task: string; closed_at: string; model?: string; category?: string; size?: string; risk?: string; effort?: string; minutes?: number | null; blocked_minutes?: number | null; review_rounds?: number | null; reopenings?: number | null }[] };
}

function instant(value: string): number {
  check(typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)), 'Use a timestamp with an explicit UTC offset', 2);
  return Date.parse(value);
}

function localDate(ms: number): { key: string; midnight: boolean } {
  const parts = Object.fromEntries(dateInTrial.formatToParts(ms).map(part => [part.type, part.value]));
  return { key: `${parts.year}-${parts.month}-${parts.day}`, midnight: parts.hour === '00' && parts.minute === '00' && parts.second === '00' && ms % 1000 === 0 };
}

const minutes = (ms: number) => ms / 60_000;
const knownNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const nonblank = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const knownProvider = (value: unknown): value is Provider => value === 'codex' || value === 'claude';
const validTime = (value: unknown): boolean => knownNumber(value) && Number.isFinite(new Date(value).getTime());
const severity = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3;
const count = <T>(items: T[], test: (item: T) => boolean) => items.filter(test).length;
function measure(values: unknown[]) {
  const sorted = values.filter(knownNumber).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { eligible: values.length, observed: sorted.length, median: sorted.length ? (sorted[mid] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2 : null };
}

function clip(item: Interval, start: number, end: number): Period | undefined {
  const began = instant(item.from), finished = item.to === undefined ? end : instant(item.to);
  check(item.to === undefined || began < finished, 'An observation interval must end after it begins', 2);
  const from = Math.max(start, began), to = Math.min(end, finished);
  return from < to ? [from, to] : undefined;
}

function union(items: Period[]): number {
  let total = 0, last = -Infinity;
  for (const [from, to] of items.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, last));
    last = Math.max(last, to);
  }
  return total;
}

function coverage(input: NonNullable<TrialInput['assistant_coverage']>, start: number, end: number) {
  const observed = input.flatMap(item => {
    check(typeof item.available === 'boolean', 'Assistant coverage needs an observed availability state', 2);
    check(typeof item.to === 'string', 'Assistant coverage needs a recorded end timestamp', 2);
    const time = clip(item, start, end);
    return time ? [{ time, available: item.available }] : [];
  });
  const up = observed.filter(row => row.available).map(row => row.time);
  const down = observed.filter(row => !row.available).map(row => row.time);
  check(!up.some(([a, b]) => down.some(([c, d]) => a < d && c < b)), 'Assistant coverage contains conflicting overlapping observations', 2);
  const upMs = union(up), downMs = union(down);
  return { available_minutes: minutes(upMs), unavailable_minutes: minutes(downMs), unknown_minutes: minutes(end - start - upMs - downMs) };
}

function blocked(input: NonNullable<TrialInput['blocked_reviews']>, start: number, end: number) {
  const byTask = new Map<string, Period[]>(), censored = new Set<string>();
  for (const item of input) {
    check(nonblank(item.task), 'A blocked review needs a stable task key', 2);
    const time = clip(item, start, end);
    if (!time) continue;
    byTask.set(item.task, [...(byTask.get(item.task) ?? []), time]);
    if (item.to === undefined || instant(item.to) > end) censored.add(item.task);
  }
  const durations = [...byTask.values()].map(item => minutes(union(item)));
  return { tasks: byTask.size, blocked_task_minutes: durations.reduce((sum, n) => sum + n, 0), still_blocked: censored.size };
}

function usageReport(input: UsageEvent[], start: number, end: number) {
  for (const event of input) {
    const snapshot = event?.detail, recorded = instant(event?.created_at);
    check(knownProvider(event?.entity_id) && snapshot &&
      validTime(snapshot.at) && snapshot.at <= recorded && snapshot.windows, 'Invalid provider usage observation', 2);
    for (const window of windows) {
      const state = snapshot.windows[window];
      check(state && severity(state.severity) && (state.heldUntil === undefined || validTime(state.heldUntil)),
        'Invalid usage window evidence', 2);
    }
    if (snapshot.refusal !== undefined) {
      check(snapshot.refusal && severity(snapshot.refusal.severity), 'Invalid quota refusal evidence', 2);
    }
  }
  return providers.map(provider => {
    const observations = input.filter(e => e.entity_id === provider)
      .map(e => ({ snapshot: e.detail, at: instant(e.created_at) })).filter(e => e.at < end).sort((a, b) => a.at - b.at);
    const baseline = observations.findLastIndex(e => e.at < start);
    const resets = new Map<string, { window: Window; reset: number; recovery: number | null }>();
    let previous: string | undefined, transitions = 0, samples = 0, incomplete = 0;
    for (const { snapshot, at } of observations.slice(Math.max(0, baseline))) {
      const report = describeUsageSnapshot(provider, snapshot, at);
      if (at >= start) {
        samples++;
        if (!report.complete) incomplete++;
        if (previous !== undefined && previous !== report.placement) transitions++;
      }
      previous = report.placement;
      for (const window of windows) {
        const state = snapshot.windows[window], hold = state?.heldUntil;
        if (hold === undefined || hold < start || hold >= end) continue;
        const key = `${window}:${hold}`;
        const row = resets.get(key) ?? { window, reset: hold, recovery: null };
        const fresh = report.windows[window].headroom;
        if (row.recovery === null && at >= hold && fresh && Date.parse(fresh.read_at) >= hold && report.windows[window].placement !== 'out') {
          row.recovery = minutes(at - hold);
        }
        resets.set(key, row);
      }
    }
    const recovery = Object.fromEntries(windows.map(window => {
      const rows = [...resets.values()].filter(row => row.window === window);
      return [window, measure(rows.map(row => row.recovery))];
    }));
    return { provider, samples, incomplete, observed_transitions: transitions, reset_recovery_minutes: recovery };
  });
}

function reviewReport(rows: Review[]) {
  const unique = new Map<string, Review>();
  for (const row of rows) {
    check(nonblank(row.task) && typeof row.final_commit === 'string' && /^[0-9a-f]{40}$/i.test(row.final_commit),
      'A review observation requires a stable task key and full final commit SHA', 2);
    if (row.findings !== undefined) {
      check(Array.isArray(row.findings) && row.findings.every(finding =>
        nonblank(finding?.id) && ['high', 'medium', 'low'].includes(finding.severity)),
      'Review findings need a stable ID and a high, medium or low severity', 2);
    }
    unique.set(`${row.task}/${row.final_commit.toLowerCase()}`, row);
  }
  const reviews = [...unique.values()], matrix = { pass_pass: 0, pass_hold: 0, hold_pass: 0, hold_hold: 0, unknown: 0 };
  for (const row of reviews) {
    if (typeof row.shadow_pass !== 'boolean' || typeof row.actual_pass !== 'boolean') matrix.unknown++;
    else matrix[`${row.shadow_pass ? 'pass' : 'hold'}_${row.actual_pass ? 'pass' : 'hold'}`]++;
  }
  const findings = rows.flatMap(row => (row.findings ?? [])
    .filter(finding => finding.severity === 'high' || finding.severity === 'medium')
    .map(finding => `${row.task}/${finding.id}`));
  const tokenRows = reviews.filter(row => knownNumber(row.tokens) && nonblank(row.token_source));
  return {
    paired: reviews.length - matrix.unknown, outcomes: matrix,
    added_delay_minutes: measure(reviews.map(row => row.added_delay_minutes)),
    tokens: { observed: tokenRows.length, total: tokenRows.length ? tokenRows.reduce((sum, row) => sum + row.tokens!, 0) : null },
    unique_serious_findings: rows.some(row => row.findings !== undefined) ? new Set(findings).size : null,
    finding_coverage: new Set(rows.filter(row => row.findings !== undefined).map(row => row.task)).size,
  };
}

function taskReport(tasks: NonNullable<TrialInput['task_stats']>['tasks'], eligible: number) {
  const groups = new Map<string, typeof tasks>();
  for (const task of tasks) {
    const axes = [task.model, task.category, task.size, task.risk, task.effort].map(value => value ?? 'unknown');
    const key = JSON.stringify(axes);
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  const summary = (rows: typeof tasks) => ({
    elapsed_minutes: measure(rows.map(row => row.minutes)),
    blocked_minutes: measure(rows.map(row => row.blocked_minutes)),
    review_rounds: measure(rows.map(row => row.review_rounds)),
    reopenings: measure(rows.map(row => row.reopenings)),
  });
  return {
    matched: tasks.length, eligible, ...summary(tasks),
    cohorts: [...groups.entries()].map(([key, rows]) => {
      const [model, category, size, risk, effort] = JSON.parse(key);
      return { model, category, size, risk, effort, count: rows.length, ...summary(rows) };
    }),
  };
}

/** Aggregate only supplied evidence. No database access, outbound delivery or trial activation. */
export function usageTrialReport(input: TrialInput) {
  check(input && (input.source === 'synthetic' || input.source === 'trial'), 'Report input source is synthetic or trial', 2);
  const from = instant(input.since), to = instant(input.until), first = localDate(from), last = localDate(to);
  check(first.midnight && last.midnight && Date.parse(last.key) - Date.parse(first.key) === 7 * 86_400_000,
    'Report covers seven complete Europe/Mariehamn calendar days', 2);
  const within = <T extends Observation>(rows: T[]) => rows.filter(row => {
    const at = instant(row.at);
    return at >= from && at < to;
  }).sort((a, b) => instant(a.at) - instant(b.at));
  const placements = input.placements && within(input.placements);
  check(!placements || placements.every(row => nonblank(row.task)), 'A placement observation needs a stable task key', 2);
  const datedStats = input.task_stats && within(input.task_stats.tasks.map(row => ({ ...row, at: row.closed_at })));
  const eligibleTasks = placements && new Set(placements.map(row => row.task));
  const tasks = datedStats && eligibleTasks && datedStats.filter(row => eligibleTasks.has(row.task));
  const pairedPlacements = nonblank(input.tier_evidence) && placements ? placements.filter(row => knownProvider(row.suggested_provider) && knownProvider(row.actual_provider)) : null;
  const checkedGuards = placements?.filter(row => typeof row.guard_violation === 'boolean');
  return {
    source: input.source, since: input.since, until: input.until,
    usage: input.usage_events ? usageReport(input.usage_events, from, to) : null,
    alerts: input.alerts ? new Set(within(input.alerts).map(row => {
      check(knownProvider(row.provider) && nonblank(row.transition_id), 'An alert needs a known provider and stable transition ID', 2);
      return `${row.provider}/${row.transition_id}`;
    })).size : null,
    blocked_reviews: input.blocked_reviews ? blocked(input.blocked_reviews, from, to) : null,
    assistant_coverage: input.assistant_coverage ? coverage(input.assistant_coverage, from, to) : null,
    placement_comparison: pairedPlacements && placements ? {
      observed: placements.length, paired: pairedPlacements.length, missing_pair: placements.length - pairedPlacements.length,
      matches: count(pairedPlacements, row => row.suggested_provider === row.actual_provider),
      daily: Object.fromEntries([...new Set(pairedPlacements.map(row => localDate(instant(row.at)).key))].map(day => {
        const daily = pairedPlacements.filter(row => localDate(instant(row.at)).key === day);
        return [day, { paired: daily.length, matches: count(daily, row => row.suggested_provider === row.actual_provider) }];
      })),
    } : null,
    guard_violations: checkedGuards ? { observed: checkedGuards.length, violations: checkedGuards.length ? count(checkedGuards, row => row.guard_violation === true) : null } : null,
    rollback: input.rollback ? within(input.rollback).map(row => {
      const outcomes = [row.ordinary_pick_restored, row.existing_holds_preserved, row.review_gates_preserved];
      check(outcomes.every(value => typeof value === 'boolean'), 'Rollback evidence needs three boolean outcomes', 2);
      return { verified: outcomes.every(value => value === true) };
    }) : null,
    reviews: input.reviews ? reviewReport(within(input.reviews)) : null,
    task_stats: tasks && eligibleTasks ? taskReport(tasks, eligibleTasks.size) : null,
  };
}
