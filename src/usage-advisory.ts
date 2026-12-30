import type { Store } from './storage.js';
import type { Reading } from './usage-readings.js';

const providers = ['codex', 'claude'] as const;
const windows = ['short', 'weekly'] as const;
const freshnessMs = 15 * 60_000;
const hourMs = 60 * 60_000;
const paceLookbackMs = 3 * hourMs;
const paceMinSpanMs = 30 * 60_000;
const tiers = ['normal', 'prefer-other', 'reserve', 'out'] as const;
type Provider = typeof providers[number];
type Window = typeof windows[number];
type Tier = typeof tiers[number];

export interface UsageSample {
  provider: Provider;
  at: number;
  windows: Partial<Record<Window, Reading>>;
  refused?: boolean;
}

interface WindowState {
  reading?: Reading;
  severity: number;
  heldUntil?: number;
}

export interface Snapshot {
  at: number;
  windows: Record<Window, WindowState>;
  refusal?: { severity: number; retryAt?: number; recoveryAt?: number };
}

const entrySeverity = (used: number) => used >= 99 ? 3 : used >= 95 ? 2 : used >= 85 ? 1 : 0;
const recoverySeverity = (used: number) => used >= 97 ? 3 : used >= 90 ? 2 : used >= 80 ? 1 : 0;

function unknownReason(reading: Reading | undefined, now: number): string | undefined {
  if (!reading) return 'missing window';
  const at = Date.parse(reading.read_at), reset = reading.resets_at * 1000;
  if (!Number.isFinite(at) || at > now || !Number.isFinite(new Date(reset).getTime()) || at >= reset ||
      !Number.isFinite(reading.used_percent) || reading.used_percent < 0 || reading.used_percent > 100) return 'invalid reading';
  if (now >= reset) return 'window reset since reading';
  if (now - at > freshnessMs) return 'stale reading';
  return undefined;
}

function updateWindow(before: WindowState | undefined, reading: Reading | undefined, now: number): WindowState {
  const severity = before?.severity ?? 0, heldUntil = before?.heldUntil;
  if (!reading || unknownReason(reading, now)) return { reading, severity, heldUntil };
  const used = reading.used_percent, at = Date.parse(reading.read_at);
  if (used >= 99) return { reading, severity: 3, heldUntil: Math.max(heldUntil ?? 0, reading.resets_at * 1000) };
  if (heldUntil !== undefined && at < heldUntil) return { reading, severity: 3, heldUntil };

  const entry = entrySeverity(used);
  const previous = before?.reading;
  // Count two observations in this window only. A missing window, lapse or reset breaks the pair.
  if (!previous || unknownReason(previous, at) || (heldUntil !== undefined && Date.parse(previous.read_at) < heldUntil)) {
    return { reading, severity: Math.max(entry, severity), heldUntil };
  }
  const recovery = recoverySeverity(Math.max(used, previous.used_percent));
  return { reading, severity: Math.max(entry, Math.min(severity, recovery)), heldUntil };
}

function updateRefusal(before: Snapshot | undefined, sample: UsageSample, now: number): Snapshot['refusal'] {
  const refusal = before?.refusal;
  if (now - sample.at > freshnessMs) return refusal;
  const current = Object.values(sample.windows).filter(reading => !unknownReason(reading, now));
  if (sample.refused) {
    // The local summary flags an account refusal without identifying its window.
    // Use the first known reset as a recheck time and wait for evidence of recovery.
    const reset = Math.min(...current.map(reading => reading.resets_at * 1000));
    const retryAt = Number.isFinite(reset) ? reset : refusal?.retryAt;
    return { retryAt, severity: 3 };
  }
  if (!refusal) return undefined;
  const { retryAt } = refusal;
  if (sample.at < (retryAt ?? 0) || !current.length) return { retryAt, severity: refusal.severity };

  const used = Math.max(...current.map(reading => reading.used_percent));
  let severity = Math.max(entrySeverity(used), refusal.severity);
  if (refusal.recoveryAt === before.at) {
    const previous = windows.flatMap(window => {
      const reading = before.windows[window].reading;
      return reading && !unknownReason(reading, sample.at) ? [{ window, used: reading.used_percent }] : [];
    });
    const sameWindow = previous.some(({ window }) => !unknownReason(sample.windows[window], now));
    if (sameWindow) {
      const recovery = recoverySeverity(Math.max(used, ...previous.map(reading => reading.used)));
      severity = Math.max(entrySeverity(used), Math.min(refusal.severity, recovery));
    }
  }
  return severity === 0 ? undefined : { severity, retryAt, recoveryAt: sample.at };
}

export function latestUsage(s: Store, provider: Provider): Snapshot | undefined {
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-advisory' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
  return row ? JSON.parse(row.detail) : undefined;
}

export function keepUsageSample(s: Store, sample: UsageSample, now: number): boolean {
  if (!Number.isFinite(sample.at) || sample.at > now) return false;
  return s.tx(() => {
    const before = latestUsage(s, sample.provider);
    if (before && sample.at <= before.at) return false;
    const snapshot: Snapshot = {
      at: sample.at,
      windows: {
        short: updateWindow(before?.windows.short, sample.windows.short, now),
        weekly: updateWindow(before?.windows.weekly, sample.windows.weekly, now),
      },
      refusal: updateRefusal(before, sample, now),
    };
    s.event('usage-advisory', sample.provider, 'sample', snapshot);
    return true;
  });
}

function windowStatus(state: WindowState | undefined, now: number) {
  const reading = state?.reading, why = unknownReason(reading, now);
  const heldUntil = state?.heldUntil !== undefined && now < state.heldUntil ? state.heldUntil : undefined;
  const headroom = reading && !why ? {
    left_percent: 100 - reading.used_percent,
    read_at: reading.read_at,
    resets_at: new Date(reading.resets_at * 1000).toISOString(),
    source: reading.source,
  } : undefined;
  const placement: Tier | 'unknown' = heldUntil !== undefined ? 'out' : headroom && state ? tiers[state.severity] : 'unknown';
  return {
    placement,
    headroom,
    why,
    held_until: heldUntil === undefined ? undefined : new Date(heldUntil).toISOString(),
  };
}

/** Evaluate what the advice could know at one recorded observation time. */
export function describeUsageSnapshot(provider: Provider, snapshot: Snapshot | undefined, now: number) {
  const reports = { short: windowStatus(snapshot?.windows.short, now), weekly: windowStatus(snapshot?.windows.weekly, now) };
  const headroom = Object.values(reports).flatMap(report => report.headroom ? [report.headroom.left_percent] : []);
  const complete = headroom.length === windows.length;
  const refusal = snapshot?.refusal;
  const refusalTier = refusal && (refusal.severity === 3 || headroom.length) ? tiers[refusal.severity] : undefined;
  const placement = [...tiers].reverse().find(tier => tier === refusalTier || windows.some(window => reports[window].placement === tier));
  const displayed: Tier | 'unknown' = placement && (complete || placement !== 'normal') ? placement : 'unknown';
  return {
    provider,
    windows: reports,
    placement: displayed,
    complete,
    // The review trial is keyed to actual fresh headroom, independent of placement hysteresis.
    review: headroom.some(left => left <= 10) ? 'compare' : complete ? 'ordinary' : 'unknown',
    quota_refusal: refusal?.severity === 3 ? { retry_at: refusal.retryAt === undefined ? undefined : new Date(refusal.retryAt).toISOString() } : undefined,
  };
}

/** Advisory only. A missing window cannot qualify a provider as healthy for new work. */
export function advisoryUsageStatus(s: Store, now = Date.now()) {
  return providers.map(provider => describeUsageSnapshot(provider, latestUsage(s, provider), now));
}

interface PaceAdvice {
  window: Window;
  reset: number;
  runsOut: number;
  text: string;
}

/**
 * How fast each window with a valid reading is used, from its readings of the last three hours: `rate` in percentage points
 * per hour and when that uses the window up (Infinity when it does not). No rate while they span less than half an hour.
 */
export function usagePace(s: Store, provider: Provider, now: number): { window: Window; reset: number; left: number; rate?: number; since?: number; runsOut?: number }[] {
  const recent = s.all(`SELECT detail FROM events
    WHERE workspace_id=? AND entity='usage-advisory' AND entity_id=? ORDER BY id DESC LIMIT 512`, s.ws, provider)
    .map(row => JSON.parse(row.detail) as Snapshot);
  const [current] = recent;
  return windows.flatMap(window => {
    const reading = current?.windows[window]?.reading;
    if (!reading || unknownReason(reading, now)) return [];
    const at = Date.parse(reading.read_at), reset = reading.resets_at * 1000, left = 100 - reading.used_percent;
    const oldest = recent.findLast(snapshot => {
      const earlier = snapshot.windows[window]?.reading;
      if (!earlier || earlier.resets_at !== reading.resets_at) return false;
      const span = at - Date.parse(earlier.read_at);
      return span >= paceMinSpanMs && span <= paceLookbackMs &&
        Number.isFinite(earlier.used_percent) && earlier.used_percent >= 0 && earlier.used_percent <= 100;
    })?.windows[window]?.reading;
    if (!oldest) return [{ window, reset, left }];
    const since = Date.parse(oldest.read_at), rate = (reading.used_percent - oldest.used_percent) * hourMs / (at - since);
    return [{ window, reset, left, rate, since, runsOut: rate > 0 ? at + left * hourMs / rate : Infinity }];
  });
}

export function usagePaceTransition(s: Store, provider: Provider, now: number): PaceAdvice | null | undefined {
  const prior = activePaceAdvice(s, provider);
  const assessed = new Set<Window>();
  let next: PaceAdvice | undefined;
  for (const { window, reset, left, rate, runsOut } of usagePace(s, provider, now)) {
    if (left <= 0 || rate !== undefined) assessed.add(window);
    if (left <= 0 || rate === undefined || runsOut! >= reset) continue;
    if (next && runsOut! >= next.runsOut) continue;
    const number = (value: number) => Number(value.toFixed(2));
    next = { window, reset, runsOut: runsOut!, // Not the provider first: a mail may not begin with a role's name, and codex can be one (T6740).
      text: `Usage of ${provider}, ${window}: ${number(left)}% left at ${number(rate)} percentage points per hour. Projected to run out at ${new Date(runsOut!).toISOString()}, before reset at ${new Date(reset).toISOString()}.` };
  }
  if (next) return prior?.window === next.window && prior.reset === next.reset ? undefined : next;
  if (prior && (prior.reset <= now || assessed.has(prior.window))) return null;
  return undefined;
}

function activePaceAdvice(s: Store, provider: Provider): PaceAdvice | undefined {
  const last = s.get(`SELECT action,detail FROM events
    WHERE workspace_id=? AND entity='usage-pace' AND entity_id=? ORDER BY id DESC LIMIT 1`, s.ws, provider);
  return last?.action === 'warned' ? JSON.parse(last.detail) as PaceAdvice : undefined;
}

/** T6227: 'saving' while a fresh reading confirms the warning that usage runs out before its reset; 'over' when no warning stands; else unknown. */
export function savingState(s: Store, provider: Provider, now = Date.now()): 'saving' | 'over' | 'unknown' {
  const advice = activePaceAdvice(s, provider);
  if (!advice || now >= advice.reset) return 'over';
  return usagePaceContext(s, now).some(({ id }) => id === provider) ? 'saving' : 'unknown';
}

export function usagePaceContext(s: Store, now = Date.now()) {
  return providers.flatMap(provider => {
    const advice = activePaceAdvice(s, provider);
    if (!advice || now >= advice.reset) return [];
    const reading = latestUsage(s, provider)?.windows[advice.window]?.reading;
    return reading && reading.resets_at * 1000 === advice.reset && !unknownReason(reading, now)
      ? [{ id: provider, text: advice.text }] : [];
  });
}
