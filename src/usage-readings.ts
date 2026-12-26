// T2519: how much of a provider's limit is left, as its usage program says it (usage-programs.ts). Readings are events, not a table.
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { keepUsageSample, type UsageSample } from './usage-advisory.js';
import { coordinators, providersOf, workspaceSettings } from './workspace-settings.js';

export const WARN_USED = 85, OUT_USED = 99, HOUR = 3600_000;
export interface Reading { provider: string; window: string; used_percent: number; resets_at: number; read_at: string; out?: boolean; source: string; /** How long it counts, for a reading under the hold level; an hour unless given. */ fresh_ms?: number }

export interface UsageRead { legacy?: Reading; sample?: UsageSample }

export type UsageState = { state: 'unknown'; why: string } | { state: 'ok' | 'warn' | 'out'; reading: Reading; left_percent: number; age_minutes: number };

/** unknown never blocks: a reading is old after its fresh_ms unless it says out and its reset has not passed. */
export function judge(reading: Reading | undefined, now: number): UsageState {
  if (!reading) return { state: 'unknown', why: 'no reading' };
  const age = now - Date.parse(reading.read_at), resetMs = reading.resets_at * 1000;
  if (reading.out && now < resetMs) return { state: 'out', reading, left_percent: 0, age_minutes: Math.round(age / 60000) };
  if (now >= resetMs) return { state: 'unknown', why: 'the reading is from before its reset' };
  if (age > (reading.fresh_ms ?? HOUR)) return { state: 'unknown', why: `the reading is ${Math.round(age / 60000)} minutes old` };
  return { state: reading.used_percent >= WARN_USED ? 'warn' : 'ok', reading, left_percent: Math.max(0, Math.round(100 - reading.used_percent)), age_minutes: Math.round(age / 60000) };
}

/** Keeps the reading as an event when it differs from the last kept one; returns the latest kept for the provider. */
export function keepReading(s: Store, reading: Reading | undefined): Row | undefined {
  if (reading) {
    const last = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, reading.provider);
    const before = last ? JSON.parse(last.detail) : undefined;
    // One event per change of the figure or of whether it is out, or when the last kept is over ten minutes old (not every token_count).
    if (!before || !!before.out !== !!reading.out || before.used_percent !== reading.used_percent || Math.round(before.resets_at / 3600) !== Math.round(reading.resets_at / 3600) || Date.parse(reading.read_at) - Date.parse(before.read_at) > 10 * 60000) s.event('usage-reading', reading.provider, 'read', { ...reading });
  }
  if (!reading) return undefined;
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, reading.provider);
  return row ? JSON.parse(row.detail) : undefined;
}

export function usageOf(s: Store, provider: string, now: number): UsageState {
  // What was read last must not hold a provider a human has since taken out.
  if (workspaceSettings(s).providers?.[provider]?.usage === null || !Object.hasOwn(providersOf(s), provider)) return { state: 'unknown', why: 'its limits are not read' };
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
  return judge(row ? JSON.parse(row.detail) : undefined, now);
}

/** Why a start or replacement of a role of this provider waits (the provider is out until its reset), or undefined. */
export function providerHold(s: Store, provider: string, now = Date.now()): string | undefined {
  const u = usageOf(s, provider, now);
  return u.state === 'out' ? `${provider} is out of its limit until ${new Date(u.reading.resets_at * 1000).toISOString()}` : undefined;
}

/** The providers with a usage program. */
export const usageProviders = (s: Store): string[] => Object.entries(providersOf(s)).filter(([, { usage }]) => usage).map(([name]) => name);

/** Status rows for `supervise status` and the view: percent left, reset and the reading's age per provider. */
export function usageStatus(s: Store, now = Date.now()): Row[] {
  return usageProviders(s).map((provider) => {
    const u = usageOf(s, provider, now);
    return u.state === 'unknown' ? { provider, state: 'unknown', why: u.why } : { provider, state: u.state, left_percent: u.left_percent, resets_at: new Date(u.reading.resets_at * 1000).toISOString(), age_minutes: u.age_minutes, window: u.reading.window, source: u.reading.source };
  });
}

/** One supervisor-round step: read, keep, log a hold and its end, and tell the orchestrator, or without one the assistant, once per window past WARN_USED. */
type UsageReader = () => Reading | UsageRead | undefined;
export function usageRound(s: Store, now: number, log: (e: Row) => void, reads: UsageReader | UsageReader[], to = coordinators(workspaceSettings(s))[0]): void {
  const samples: UsageSample[] = [];
  for (const read of [reads].flat()) {
    const result = read();
    if (!result || 'provider' in result) keepReading(s, result);
    else {
      keepReading(s, result.legacy);
      if (result.sample) samples.push(result.sample);
    }
  }
  const held = s.all("SELECT DISTINCT entity_id FROM events WHERE workspace_id=? AND entity='usage-hold'", s.ws).map(row => String(row.entity_id));
  for (const provider of new Set([...usageProviders(s), ...held])) {
    const u = usageOf(s, provider, now), last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='usage-hold' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
    if (u.state === 'out' && last?.action !== 'held') { s.event('usage-hold', provider, 'held', { resets_at: u.reading.resets_at }); log({ event: 'usage-hold', provider, resets_at: new Date(u.reading.resets_at * 1000).toISOString() }); }
    if (u.state !== 'out' && last?.action === 'held') { s.event('usage-hold', provider, 'released', {}); log({ event: 'usage-hold-ended', provider }); }
    if (u.state === 'warn' || u.state === 'out') {
      const key = `${provider}:${Math.round(u.reading.resets_at / 3600)}:${u.state}`;
      if (!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='usage-warned' AND entity_id=?", s.ws, key)) {
        s.event('usage-warned', key, 'told', { used_percent: u.reading.used_percent });
        const mail = to && send(s, [to], `${provider} has used ${Math.round(u.reading.used_percent)}% of its ${u.reading.window} window; it resets ${new Date(u.reading.resets_at * 1000).toISOString()}${u.state === 'out' ? '. Starts and replacements of its roles are held until then.' : '.'}`, { watcher: true });
        log({ event: 'usage-warned', provider, ...(mail ? { mail: mail.id } : {}) });
      }
    }
  }
  for (const sample of samples) keepUsageSample(s, sample, now);
}
