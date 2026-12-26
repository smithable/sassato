#!/usr/bin/env node
// The usage program for Codex (docs/providers.md): the latest rate_limits in its newest session record. Only lines that
// carry rate_limits are parsed, and only their figures are printed: no message text, no plan name, no credential file.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TAIL_BYTES = 512 * 1024;
const recent = (dir) => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };
/** The newest record of the last three days, by modification time. */
function newest(root) {
  let best, days = 0;
  for (const y of recent(root)) for (const m of recent(join(root, y))) for (const d of recent(join(root, y, m))) {
    if (days++ >= 3) return best?.path;
    for (const name of recent(join(root, y, m, d))) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const path = join(root, y, m, d, name), at = statSync(path).mtimeMs;
      if (!best || at > best.at) best = { path, at };
    }
  }
  return best?.path;
}
function tail(path) {
  const file = openSync(path, 'r');
  try {
    const { size } = statSync(path), bytes = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(file, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString('utf8').split('\n').reverse();
  } finally { closeSync(file); }
}
const figures = (w) => typeof w?.used_percent === 'number' && typeof w?.resets_at === 'number' ? { ...(w.window_minutes ? { name: `${w.window_minutes}m` } : {}), used_percent: w.used_percent, resets_at: w.resets_at, fresh_minutes: 120 } : undefined;
/** The newest first limit of any model decides whether Codex is held (main); the windows of Codex's own limit are the rest. */
function answer(lines) {
  let main, own;
  for (const text of lines) {
    if (main && own) break;
    if (!text.includes('"rate_limits"')) continue;
    try {
      const line = JSON.parse(text), limits = line.payload?.rate_limits ?? line.rate_limits;
      if (!limits) continue;
      const read_at = new Date(line.timestamp).toISOString(), first = figures(limits.primary);
      if (!main && first) main = { ...first, read_at, main: true, out: Boolean(limits.rate_limit_reached_type) };
      if (!own && (limits.limit_id == null || limits.limit_id === 'codex')) own = { read_at, refused: typeof limits.rate_limit_reached_type === 'string' && limits.rate_limit_reached_type.trim() !== '',
        windows: [limits.primary, limits.secondary].flatMap((w) => figures(w) && w.window_minutes ? [{ ...figures(w), minutes: w.window_minutes }] : []) };
    } catch { /* a cut first line or an odd line: the next older one */ }
  }
  return { read_at: own?.read_at ?? main?.read_at, ...(own ? { refused: own.refused } : {}), windows: [...(main ? [main] : []), ...(own?.windows ?? [])] };
}
let found = { windows: [] };
try { const path = newest(join(homedir(), '.codex', 'sessions')); if (path) found = answer(tail(path)); } catch { /* no record */ }
console.log(JSON.stringify({ version: 1, source: 'codex session record', ...found }));
