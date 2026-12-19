import type { Store } from './storage.js';
import type { Reading } from './usage-readings.js';

const providers = ['codex', 'claude'] as const;
const windows = ['short', 'weekly'] as const;
const freshnessMs = 15 * 60_000;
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

interface Snapshot {
  at: number;
  windows: Record<Window, WindowState>;
  refusal?: { retryAt?: number; recoveryAt?: number };
}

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

  const entry = used >= 95 ? 2 : used >= 85 ? 1 : 0;
  const previous = before?.reading;
  // Count two observations in this window only. A missing window, lapse or reset breaks the pair.
  if (!previous || unknownReason(previous, at) || (heldUntil !== undefined && Date.parse(previous.read_at) < heldUntil)) {
    return { reading, severity: Math.max(entry, severity), heldUntil };
  }
  const recoveryUsed = Math.max(used, previous.used_percent);
  const recovery = recoveryUsed >= 97 ? 3 : recoveryUsed >= 90 ? 2 : recoveryUsed >= 80 ? 1 : 0;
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
    return { retryAt };
  }
  if (!refusal) return undefined;
  if (sample.at < (refusal.retryAt ?? 0) || !current.length || current.some(reading => reading.used_percent >= 97)) {
    return { retryAt: refusal.retryAt };
  }
  if (refusal.recoveryAt === before.at &&
      windows.some(window => {
        const previous = before.windows[window].reading, reading = sample.windows[window];
        return previous && !unknownReason(previous, sample.at) && reading && !unknownReason(reading, now);
      })) return undefined;
  return { ...refusal, recoveryAt: sample.at };
}

function latest(s: Store, provider: Provider): Snapshot | undefined {
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-advisory' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
  return row ? JSON.parse(row.detail) : undefined;
}

export function keepUsageSample(s: Store, sample: UsageSample, now: number): void {
  if (!Number.isFinite(sample.at) || sample.at > now) return;
  s.tx(() => {
    const before = latest(s, sample.provider);
    if (before && sample.at <= before.at) return;
    const snapshot: Snapshot = {
      at: sample.at,
      windows: {
        short: updateWindow(before?.windows.short, sample.windows.short, now),
        weekly: updateWindow(before?.windows.weekly, sample.windows.weekly, now),
      },
      refusal: updateRefusal(before, sample, now),
    };
    s.event('usage-advisory', sample.provider, 'sample', snapshot);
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
  return {
    placement: (heldUntil !== undefined ? 'out' : headroom && state ? tiers[state.severity] : 'unknown') as Tier | 'unknown',
    headroom,
    why,
    held_until: heldUntil === undefined ? undefined : new Date(heldUntil).toISOString(),
  };
}

/** Advisory only. A missing window cannot qualify a provider as healthy for new work. */
export function advisoryUsageStatus(s: Store, now = Date.now()) {
  return providers.map(provider => {
    const snapshot = latest(s, provider);
    const reports = { short: windowStatus(snapshot?.windows.short, now), weekly: windowStatus(snapshot?.windows.weekly, now) };
    const headroom = Object.values(reports).flatMap(report => report.headroom ? [report.headroom.left_percent] : []);
    const complete = headroom.length === windows.length;
    const placement = [...tiers].reverse().find(tier => windows.some(window => reports[window].placement === tier));
    const refusal = snapshot?.refusal;
    return {
      provider,
      windows: reports,
      placement: refusal ? 'out' : placement && (complete || placement !== 'normal') ? placement : 'unknown',
      complete,
      // The review trial is keyed to actual fresh headroom, independent of placement hysteresis.
      review: headroom.some(left => left <= 10) ? 'compare' : complete ? 'ordinary' : 'unknown',
      quota_refusal: refusal ? { retry_at: refusal.retryAt === undefined ? undefined : new Date(refusal.retryAt).toISOString() } : undefined,
    };
  });
}
