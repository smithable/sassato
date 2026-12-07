#!/usr/bin/env node
// T2519: a Claude Code statusLine command. Claude Code pipes a JSON document to it on stdin; this keeps only the
// rate-limit figures (used_percentage and resets_at of the 5-hour and 7-day windows) and the time, in one small file,
// written atomically, and prints nothing. Any error is swallowed and the exit status is 0: a status line must never fail.
// The supervisor (sassato) reads the file; it is never asked for a token or a credential, and no transcript is touched.
//   file: $SASSATO_USAGE_DIR or ~/.local/state/sassato/usage, name claude.json
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const limits = JSON.parse(raw)?.rate_limits, out = { read_at: new Date().toISOString() };
    for (const key of ['five_hour', 'seven_day']) {
      const w = limits?.[key];
      if (w && typeof w.used_percentage === 'number' && typeof w.resets_at === 'number') out[key] = { used_percentage: w.used_percentage, resets_at: w.resets_at };
    }
    if (!out.five_hour && !out.seven_day) return;
    const dir = process.env.SASSATO_USAGE_DIR || join(homedir(), '.local', 'state', 'sassato', 'usage'), tmp = join(dir, `claude.json.${process.pid}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(out));
    renameSync(tmp, join(dir, 'claude.json'));
  } catch { /* never fail */ }
});
process.stdin.on('error', () => {});
