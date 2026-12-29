// T2519: how much of a provider's limit is left, read locally. Codex: the latest rate_limits in its newest session record
// (the figures only; no message text is kept, no credential file is opened, no plan name is kept). Readings are events, not a table.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { keepUsageSample, usagePaceTransition, type UsageSample } from './usage-advisory.js';

export const WARN_USED = 85, OUT_USED = 99, TAIL_BYTES = 512 * 1024, HOUR = 3600_000;
/** A reading under the hold level counts as unknown after this; a reading that says out stays valid until its resets_at. */
export const OLD_AFTER_MS: Record<string, number> = { codex: 2 * HOUR, claude: HOUR };

export interface Reading { provider: string; window: string; used_percent: number; resets_at: number; read_at: string; out?: boolean; source: string }

interface UsageRead { legacy?: Reading; sample?: UsageSample }

const recent = (dir: string): string[] => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };

/** The newest rollout file of the last few days, by modification time. */
export function newestRollout(root: string): string | undefined {
  let best: { path: string; mtime: number } | undefined, days = 0;
  for (const y of recent(root)) for (const m of recent(join(root, y))) for (const d of recent(join(root, y, m))) {
    if (days++ >= 3) return best?.path;
    for (const f of recent(join(root, y, m, d))) {
      if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
      const path = join(root, y, m, d, f), mtime = statSync(path).mtimeMs;
      if (!best || mtime > best.mtime) best = { path, mtime };
    }
  }
  return best?.path;
}

/** Only lines that carry rate_limits are parsed (token_count events: figures, no message text); only the figures are kept. */
function lastCodexUsage(path: string): UsageRead {
  const fd = openSync(path, 'r');
  let tail: string;
  try {
    const size = statSync(path).size, len = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    tail = buf.toString('utf8');
  } finally { closeSync(fd); }
  const lines = tail.split('\n'), result: UsageRead = {};
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const line = JSON.parse(lines[i]), limits = line.payload?.rate_limits ?? line.rate_limits, at = Date.parse(line.timestamp);
      if (!limits || !Number.isFinite(at)) continue;
      const source = 'codex session record', read_at = new Date(at).toISOString(), p = limits.primary;
      if (!result.legacy && typeof p?.used_percent === 'number' && typeof p?.resets_at === 'number') {
        result.legacy = { provider: 'codex', window: `${p.window_minutes ?? '?'}m`, used_percent: p.used_percent, resets_at: p.resets_at, read_at, out: !!limits.rate_limit_reached_type || p.used_percent >= OUT_USED, source };
      }
      if (!result.sample && (limits.limit_id == null || limits.limit_id === 'codex')) {
        const windows: UsageSample['windows'] = {};
        for (const w of [p, limits.secondary]) {
          if (typeof w?.used_percent !== 'number' || typeof w?.resets_at !== 'number') continue;
          const key = w.window_minutes === 300 ? 'short' : w.window_minutes === 10080 ? 'weekly' : undefined;
          if (key && !windows[key]) windows[key] = { provider: 'codex', window: `${w.window_minutes}m`, used_percent: w.used_percent, resets_at: w.resets_at, read_at, source };
        }
        const refused = typeof limits.rate_limit_reached_type === 'string' && limits.rate_limit_reached_type.trim() !== '';
        result.sample = { provider: 'codex', at, windows, refused };
      }
      if (result.legacy && result.sample) break;
    } catch { /* a cut first line or an odd line: the next older one */ }
  }
  return result;
}

export function lastCodexReading(path: string): Reading | undefined {
  return lastCodexUsage(path).legacy;
}

/** Read the local statusLine summary once for both the legacy and advisory views. */
export function readClaudeSummary(dir = process.env.SASSATO_USAGE_DIR || join(homedir(), '.local', 'state', 'sassato', 'usage')): UsageRead {
  try {
    const doc = JSON.parse(readFileSync(join(dir, 'claude.json'), 'utf8'));
    const observed = new Date(doc.read_at), at = observed.getTime(), read_at = observed.toISOString();
    const windows: UsageSample['windows'] = {};
    for (const [key, window] of [['short', 'five_hour'], ['weekly', 'seven_day']] as const) {
      const w = doc[window];
      if (typeof w?.used_percentage === 'number' && typeof w?.resets_at === 'number') {
        windows[key] = { provider: 'claude', window, used_percent: w.used_percentage, resets_at: w.resets_at, read_at, out: w.used_percentage >= OUT_USED, source: 'claude statusLine file' };
      }
    }
    const legacy = Object.values(windows).sort((a, b) => b.used_percent - a.used_percent)[0];
    return { legacy, sample: { provider: 'claude', at, windows } };
  } catch { return {}; }
}

export function readClaudeUsage(dir?: string): Reading | undefined {
  return readClaudeSummary(dir).legacy;
}

export function readCodexSummary(root = join(homedir(), '.codex', 'sessions')): UsageRead {
  try { const path = newestRollout(root); return path ? lastCodexUsage(path) : {}; } catch { return {}; }
}

export function readCodexUsage(root?: string): Reading | undefined {
  return readCodexSummary(root).legacy;
}

export type UsageState = { state: 'unknown'; why: string } | { state: 'ok' | 'warn' | 'out'; reading: Reading; left_percent: number; age_minutes: number };

/** unknown never blocks: a reading is old after OLD_AFTER_MS unless it says out and its reset has not passed. */
export function judge(reading: Reading | undefined, now: number): UsageState {
  if (!reading) return { state: 'unknown', why: 'no reading' };
  const age = now - Date.parse(reading.read_at), resetMs = reading.resets_at * 1000;
  if (reading.out && now < resetMs) return { state: 'out', reading, left_percent: 0, age_minutes: Math.round(age / 60000) };
  if (now >= resetMs) return { state: 'unknown', why: 'the reading is from before its reset' };
  if (age > (reading.window === 'seven_day' ? 2 * HOUR : (OLD_AFTER_MS[reading.provider] ?? HOUR))) return { state: 'unknown', why: `the reading is ${Math.round(age / 60000)} minutes old` };
  return { state: reading.used_percent >= WARN_USED ? 'warn' : 'ok', reading, left_percent: Math.max(0, Math.round(100 - reading.used_percent)), age_minutes: Math.round(age / 60000) };
}

/** Keeps the reading as an event when it differs from the last kept one; returns the latest kept for the provider. */
export function keepReading(s: Store, reading: Reading | undefined): Row | undefined {
  if (reading) {
    const last = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, reading.provider);
    const before = last ? JSON.parse(last.detail) : undefined;
    // One event per change of the figure, or when the last kept is over ten minutes old (not every token_count).
    if (!before || before.used_percent !== reading.used_percent || Math.round(before.resets_at / 3600) !== Math.round(reading.resets_at / 3600) || Date.parse(reading.read_at) - Date.parse(before.read_at) > 10 * 60000) s.event('usage-reading', reading.provider, 'read', { ...reading });
  }
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, reading?.provider ?? 'codex');
  return row ? JSON.parse(row.detail) : undefined;
}

export function usageOf(s: Store, provider: string, now: number): UsageState {
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='usage-reading' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
  return judge(row ? JSON.parse(row.detail) : undefined, now);
}

/** Why a start or replacement of a role of this provider waits (the provider is out until its reset), or undefined. */
export function providerHold(s: Store, provider: string, now = Date.now()): string | undefined {
  const u = usageOf(s, provider, now);
  return u.state === 'out' ? `${provider} is out of its limit until ${new Date(u.reading.resets_at * 1000).toISOString()}` : undefined;
}

/** Status rows for `supervise status` and the view: percent left, reset and the reading's age per provider. */
export function usageStatus(s: Store, now = Date.now()): Row[] {
  return ['codex', 'claude'].map((provider) => {
    const u = usageOf(s, provider, now);
    return u.state === 'unknown' ? { provider, state: 'unknown', why: u.why } : { provider, state: u.state, left_percent: u.left_percent, resets_at: new Date(u.reading.resets_at * 1000).toISOString(), age_minutes: u.age_minutes, window: u.reading.window, source: u.reading.source };
  });
}

/** One supervisor-round step: read, keep, log a hold and its end, and tell HA (Fable where there is no HA) once per window past WARN_USED. */
type UsageReader = () => Reading | UsageRead | undefined;
export function usageRound(s: Store, now: number, log: (e: Row) => void, reads: UsageReader | UsageReader[] = [readCodexSummary, readClaudeSummary], to?: string): void {
  const there = (role: string) => Boolean(s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND viewer=0', s.ws, role)), ha = there('hassist') ? 'hassist' : 'fable';
  const samples: UsageSample[] = [];
  // A warning that cannot be sent is not marked as sent, and stops neither the reading nor the other provider's (T6740).
  const tell = (work: () => void) => {
    try { s.tx(work); } catch (error) { log({ event: 'error', error: `usage warning: ${String((error as Error).message ?? error)}` }); }
  };
  for (const read of [reads].flat()) {
    const result = read();
    if (!result || 'provider' in result) keepReading(s, result);
    else {
      keepReading(s, result.legacy);
      if (result.sample) samples.push(result.sample);
    }
  }
  for (const provider of ['codex', 'claude']) {
    const u = usageOf(s, provider, now), last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='usage-hold' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
    if (u.state === 'out' && last?.action !== 'held') { s.event('usage-hold', provider, 'held', { resets_at: u.reading.resets_at }); log({ event: 'usage-hold', provider, resets_at: new Date(u.reading.resets_at * 1000).toISOString() }); }
    if (u.state !== 'out' && last?.action === 'held') { s.event('usage-hold', provider, 'released', {}); log({ event: 'usage-hold-ended', provider }); }
    if (u.state === 'warn' || u.state === 'out') {
      const key = `${provider}:${Math.round(u.reading.resets_at / 3600)}:${u.state}`;
      if (!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='usage-warned' AND entity_id=?", s.ws, key)) {
        tell(() => {
          s.event('usage-warned', key, 'told', { used_percent: u.reading.used_percent });
          const mail = send(s, [to ?? ha], `Usage of ${provider}: ${Math.round(u.reading.used_percent)}% of its ${u.reading.window} window is used; it resets ${new Date(u.reading.resets_at * 1000).toISOString()}${u.state === 'out' ? '. Starts and replacements of its roles are held until then.' : '.'}`, { watcher: true });
          log({ event: 'usage-warned', provider, mail: mail.id });
        });
      }
    }
  }
  for (const sample of samples) {
    keepUsageSample(s, sample, now);
    // Also when this reading was kept before: a warning that could not be sent then is due still, and one that was is not told again.
    tell(() => {
      const advice = usagePaceTransition(s, sample.provider, now);
      if (advice === null) s.event('usage-pace', sample.provider, 'cleared', {});
      if (!advice) return;
      // With neither there the advice is still marked: the orchestrator's context shows it from the mark.
      if (there(ha)) {
        const mail = send(s, [ha], advice.text, { watcher: true });
        log({ event: 'usage-pace-warned', provider: sample.provider, mail: mail.id });
      }
      s.event('usage-pace', sample.provider, 'warned', advice);
    });
  }
}
