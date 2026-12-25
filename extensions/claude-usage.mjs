#!/usr/bin/env node
// The usage program for Claude Code (docs/providers.md): the figures scripts/claude-usage-statusline.mjs keeps.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const windows = [];
let read_at;
try {
  const kept = JSON.parse(readFileSync(join(process.env.SASSATO_USAGE_DIR || join(homedir(), '.local', 'state', 'sassato', 'usage'), 'claude.json'), 'utf8'));
  read_at = kept.read_at;
  for (const [name, minutes, fresh_minutes] of [['five_hour', 300, 60], ['seven_day', 10_080, 120]]) {
    const { used_percentage, resets_at } = kept[name] ?? {};
    if (typeof used_percentage === 'number' && typeof resets_at === 'number') windows.push({ name, minutes, used_percent: used_percentage, resets_at, fresh_minutes });
  }
} catch { /* no figures yet */ }
console.log(JSON.stringify({ version: 1, source: 'claude statusLine file', read_at, windows }));
