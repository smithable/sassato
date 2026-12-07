import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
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
