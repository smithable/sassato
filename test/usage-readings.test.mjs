import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { readCodexUsage, judge, usageRound, providerHold, usageStatus } from '../dist/usage-readings.js';

const NOW = Date.parse('2026-12-07T08:00:00Z');
const line = (used, at, extra = {}) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: 10080, resets_at: NOW / 1000 + 86400 }, secondary: null, plan_type: 'secret-plan', rate_limit_reached_type: null, ...extra } } });
function sessions(lines) {
  const root = mkdtempSync(join(tmpdir(), 'codex-')), dir = join(root, '2026', '12', '07');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rollout-x.jsonl'), lines.join('\n') + '\n');
  return root;
}

test('the last rate_limits object of the newest record is read; no plan name, no message text', () => {
  const root = sessions([JSON.stringify({ timestamp: '2026-12-07T06:00:00Z', type: 'message', payload: { text: 'private words' } }), line(40, '2026-12-07T07:00:00Z'), line(62, '2026-12-07T07:30:00Z'), '{"cut']);
  const r = readCodexUsage(root);
  assert.equal(r.used_percent, 62); assert.equal(r.read_at, '2026-12-07T07:30:00.000Z'); assert.equal(r.out, false);
  assert.ok(!JSON.stringify(r).includes('secret-plan') && !JSON.stringify(r).includes('private'));
  assert.equal(readCodexUsage(join(root, 'nothing')), undefined);
  rmSync(root, { recursive: true });
});

test('judge: old is unknown, out stays valid until its reset, unknown never holds', () => {
  const base = { provider: 'codex', window: '10080m', used_percent: 50, resets_at: NOW / 1000 + 3600, source: 's' };
  assert.equal(judge({ ...base, read_at: new Date(NOW - 30 * 60000).toISOString() }, NOW).state, 'ok');
  assert.equal(judge({ ...base, used_percent: 90, read_at: new Date(NOW - 60000).toISOString() }, NOW).state, 'warn');
  assert.equal(judge({ ...base, read_at: new Date(NOW - 3 * 3600000).toISOString() }, NOW).state, 'unknown');
  assert.equal(judge({ ...base, used_percent: 99.5, out: true, read_at: new Date(NOW - 30 * 3600000).toISOString() }, NOW).state, 'out');
  assert.equal(judge({ ...base, out: true, read_at: new Date(NOW - 60000).toISOString() }, NOW + 7200000).state, 'unknown');
  assert.equal(judge(undefined, NOW).state, 'unknown');
});

test('a round keeps the reading, tells once per window past 85%, holds when out and logs its end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const logs = [], log = (e) => logs.push(e), at = new Date(NOW - 60000).toISOString();
  const read = (used, extra) => () => JSON.parse(JSON.stringify({ provider: 'codex', window: '10080m', used_percent: used, resets_at: NOW / 1000 + 3600, read_at: at, out: used >= 99, source: 's', ...extra }));
  usageRound(s, NOW, log, read(60), 'lead');
  assert.equal(providerHold(s, 'codex', NOW), undefined); assert.equal(usageStatus(s, NOW)[0].left_percent, 40);
  usageRound(s, NOW, log, read(88), 'lead'); usageRound(s, NOW, log, read(89), 'lead');
  assert.equal(logs.filter((l) => l.event === 'usage-warned').length, 1);
  usageRound(s, NOW, log, read(99.5), 'lead');
  assert.match(providerHold(s, 'codex', NOW), /codex is out of its limit until/);
  assert.equal(logs.filter((l) => l.event === 'usage-hold').length, 1);
  assert.equal(providerHold(s, 'claude', NOW), undefined);
  usageRound(s, NOW + 7200000, log, read(99.5), 'lead');
  assert.equal(providerHold(s, 'codex', NOW + 7200000), undefined);
  assert.equal(logs.filter((l) => l.event === 'usage-hold-ended').length, 1);
  s.close?.(); rmSync(dir, { recursive: true });
});

test('two readings of one window an hour apart and a second off tell once; warned then out tells once more', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const logs = [], log = (e) => logs.push(e);
  const at = (m) => new Date(NOW - m * 60000).toISOString();
  const rd = (used, reset, m) => () => ({ provider: 'codex', window: '10080m', used_percent: used, resets_at: reset, read_at: at(m), out: used >= 99, source: 's' });
  const reset = NOW / 1000 + 90000;
  usageRound(s, NOW, log, rd(90, reset, 5), 'lead');
  usageRound(s, NOW, log, rd(91, reset + 1, 1), 'lead');
  assert.equal(logs.filter((l) => l.event === 'usage-warned').length, 1);
  usageRound(s, NOW, log, rd(99.5, reset + 1, 0), 'lead');
  assert.equal(logs.filter((l) => l.event === 'usage-warned').length, 2);
  s.close?.(); rmSync(dir, { recursive: true });
});

test('a replacement waits while its provider is out: logged as waiting, nothing attempted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  setWorkspaceSettings(s, { supervised_roles: ['a'], replace_roles: ['a'], actuate_roles: ['a'] });
  s.event('usage-reading', s.role('a').provider, 'read', { provider: s.role('a').provider, window: '10080m', used_percent: 100, resets_at: Date.now() / 1000 + 3600, read_at: new Date().toISOString(), out: true, source: 's' });
  s.actor = 'lead';
  const logs = [];
  await successorRound(s, Date.now(), { log: (e) => logs.push(e), locks: [] });
  assert.match(logs.find((l) => l.step === 'waiting')?.reason ?? '', /held: .* is out of its limit/, JSON.stringify(logs));
  s.close?.(); rmSync(dir, { recursive: true });
});

test('the Claude statusLine script keeps only the figures; the reader takes the fullest window; an old one is unknown', async () => {
  const { spawnSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const { readClaudeUsage } = await import('../dist/usage-readings.js');
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-')), script = new URL('../scripts/claude-usage-statusline.mjs', import.meta.url).pathname;
  const input = JSON.stringify({ session_id: 'x', transcript_path: '/private/t.jsonl', rate_limits: { five_hour: { used_percentage: 23.5, resets_at: NOW / 1000 + 3600 }, seven_day: { used_percentage: 41.2, resets_at: NOW / 1000 + 86400 } } });
  const run = spawnSync('node', [script], { input, env: { ...process.env, SASSATO_USAGE_DIR: dir } });
  assert.equal(run.status, 0); assert.equal(run.stdout.length, 0);
  const file = readFileSync(join(dir, 'claude.json'), 'utf8');
  assert.ok(!file.includes('private') && !file.includes('session_id'));
  const r = readClaudeUsage(dir);
  assert.equal(r.window, 'seven_day'); assert.equal(r.used_percent, 41.2);
  assert.equal(spawnSync('node', [script], { input: 'not json', env: { ...process.env, SASSATO_USAGE_DIR: dir } }).status, 0);
  assert.equal(readClaudeUsage(join(dir, 'none')), undefined);
  assert.equal(judge({ ...r, read_at: new Date(Date.now() - 3 * 3600000).toISOString(), resets_at: Date.now() / 1000 + 3600 }, Date.now()).state, 'unknown');
  rmSync(dir, { recursive: true });
});
