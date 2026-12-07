// T2519: how much of a provider's limit is left, read locally. Codex: the last rate_limits object of its newest session record
// (the figures only; no message text is kept, no credential file is opened, no plan name is kept). Readings are events, not a table.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';

export const WARN_USED = 85, OUT_USED = 99, TAIL_BYTES = 512 * 1024, HOUR = 3600_000;
/** A reading under the hold level counts as unknown after this; a reading that says out stays valid until its resets_at. */
export const OLD_AFTER_MS: Record<string, number> = { codex: 2 * HOUR, claude: HOUR };

export interface Reading { provider: string; window: string; used_percent: number; resets_at: number; read_at: string; out?: boolean; source: string }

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
export function lastCodexReading(path: string): Reading | undefined {
  const fd = openSync(path, 'r');
  let tail: string;
  try {
    const size = statSync(path).size, len = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    tail = buf.toString('utf8');
  } finally { closeSync(fd); }
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const line = JSON.parse(lines[i]), limits = line.payload?.rate_limits ?? line.rate_limits, p = limits?.primary, at = Date.parse(line.timestamp);
      if (!p || typeof p.used_percent !== 'number' || typeof p.resets_at !== 'number' || Number.isNaN(at)) continue;
      return { provider: 'codex', window: `${p.window_minutes ?? '?'}m`, used_percent: p.used_percent, resets_at: p.resets_at, read_at: new Date(at).toISOString(), out: !!limits.rate_limit_reached_type || p.used_percent >= OUT_USED, source: 'codex session record' };
    } catch { /* a cut first line or an odd line: the next older one */ }
  }
  return undefined;
}

/** The file the statusLine script writes (scripts/claude-usage-statusline.mjs): the window with the most used, as one reading. */
export function readClaudeUsage(dir = process.env.SASSATO_USAGE_DIR || join(homedir(), '.local', 'state', 'sassato', 'usage')): Reading | undefined {
  try {
    const doc = JSON.parse(readFileSync(join(dir, 'claude.json'), 'utf8')), read_at = new Date(doc.read_at).toISOString();
    const ws = (['five_hour', 'seven_day'] as const).filter((k) => typeof doc[k]?.used_percentage === 'number' && typeof doc[k]?.resets_at === 'number').map((k) => ({ k, ...doc[k] }));
    if (!ws.length) return undefined;
    const w = ws.sort((a, b) => b.used_percentage - a.used_percentage)[0];
    return { provider: 'claude', window: w.k, used_percent: w.used_percentage, resets_at: w.resets_at, read_at, out: w.used_percentage >= OUT_USED, source: 'claude statusLine file' };
  } catch { return undefined; }
}

export function readCodexUsage(root = join(homedir(), '.codex', 'sessions')): Reading | undefined {
  try { const path = newestRollout(root); return path ? lastCodexReading(path) : undefined; } catch { return undefined; }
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

/** One supervisor-round step: read, keep, log a hold and its end, and tell Fable once per window past WARN_USED. */
export function usageRound(s: Store, now: number, log: (e: Row) => void, reads: (() => Reading | undefined) | (() => Reading | undefined)[] = [readCodexUsage, readClaudeUsage], to = 'fable'): void {
  for (const read of [reads].flat()) keepReading(s, read());
  for (const provider of ['codex', 'claude']) {
    const u = usageOf(s, provider, now), last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='usage-hold' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, provider);
    if (u.state === 'out' && last?.action !== 'held') { s.event('usage-hold', provider, 'held', { resets_at: u.reading.resets_at }); log({ event: 'usage-hold', provider, resets_at: new Date(u.reading.resets_at * 1000).toISOString() }); }
    if (u.state !== 'out' && last?.action === 'held') { s.event('usage-hold', provider, 'released', {}); log({ event: 'usage-hold-ended', provider }); }
    if (u.state === 'warn' || u.state === 'out') {
      const key = `${provider}:${Math.round(u.reading.resets_at / 3600)}:${u.state}`;
      if (!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='usage-warned' AND entity_id=?", s.ws, key)) {
        s.event('usage-warned', key, 'told', { used_percent: u.reading.used_percent });
        const mail = send(s, [to], `${provider} has used ${Math.round(u.reading.used_percent)}% of its ${u.reading.window} window; it resets ${new Date(u.reading.resets_at * 1000).toISOString()}${u.state === 'out' ? '. Starts and replacements of its roles are held until then.' : '.'}`, { watcher: true });
        log({ event: 'usage-warned', provider, mail: mail.id });
      }
    }
  }
}
