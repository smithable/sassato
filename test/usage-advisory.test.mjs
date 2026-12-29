import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { context, setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig } from './fixtures/team.mjs';
import { advisoryUsageStatus, keepUsageSample, usagePaceContext } from '../dist/usage-advisory.js';
import { providerHold, readClaudeSummary, readCodexSummary, usageRound, usageStatus } from '../dist/usage-readings.js';

const start = Date.parse('2026-12-19T10:00:00Z');
const minute = 60_000;
const shortReset = start + 5 * minute;
const weekReset = start + 7 * 24 * 60 * minute;
const iso = (ms) => new Date(ms).toISOString();
const status = (store, provider, now) => advisoryUsageStatus(store, now).find(row => row.provider === provider);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-advisory-'));
  const store = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(store, 'team', fixtureConfig);
  store.use('team');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  return { dir, store };
}

function record(store, provider, { at = start, now = at, short, weekly, reset = shortReset, refused } = {}) {
  const reading = (window, used_percent, resets) => ({
    provider, window, used_percent, resets_at: resets / 1000, read_at: iso(at), source: 'fixture',
  });
  const windows = {};
  if (short !== undefined) windows.short = reading('short', short, reset);
  if (weekly !== undefined) windows.weekly = reading('weekly', weekly, weekReset);
  keepUsageSample(store, { provider, at, windows, refused }, now);
  return status(store, provider, now);
}

test('one local read retains both windows for both providers alongside the legacy view', (t) => {
  const { dir, store } = fixture(t);
  const day = join(dir, '2026', '12', '19');
  mkdirSync(day, { recursive: true });
  const short = { window_minutes: 300, used_percent: 95, resets_at: shortReset / 1000 };
  const weekly = { window_minutes: 10080, used_percent: 10, resets_at: weekReset / 1000 };
  const codex = (limits, at = start) => JSON.stringify({
    timestamp: iso(at), payload: { type: 'token_count', rate_limits: { limit_id: 'codex', ...limits } },
  });
  const rollout = join(day, 'rollout-fixture.jsonl');
  writeFileSync(rollout, [
    codex({ primary: weekly, secondary: short, plan_type: 'fixture-plan' }),
    codex({ limit_id: 'other-model', primary: { ...short, used_percent: 100 }, rate_limit_reached_type: 'quota' }, start + 1),
    '{"incomplete',
  ].join('\n'));
  const file = join(dir, 'claude.json');
  writeFileSync(file, JSON.stringify({
    read_at: iso(start), five_hour: { used_percentage: 20, resets_at: shortReset / 1000 },
    seven_day: { used_percentage: 90, resets_at: weekReset / 1000 }, session_id: 'fixture-session',
  }));
  const logs = [];
  const reads = [() => readCodexSummary(dir), () => readClaudeSummary(dir)];
  usageRound(store, start + 1, entry => logs.push(entry), reads, 'lead');
  const c = status(store, 'codex', start + 1), a = status(store, 'claude', start + 1);
  assert.equal(c.windows.short.headroom.left_percent, 5);
  assert.equal(c.windows.weekly.headroom.left_percent, 90);
  assert.equal(c.placement, 'reserve');
  assert.equal(c.quota_refusal, undefined);
  assert.equal(a.windows.short.headroom.left_percent, 80);
  assert.equal(a.windows.weekly.headroom.left_percent, 10);
  assert.equal(a.placement, 'prefer-other');
  assert.equal(a.review, 'compare');
  assert.equal(usageStatus(store, start + 1)[1].window, 'seven_day');
  assert.equal(providerHold(store, 'claude', start + 1), undefined);
  assert.equal(logs.filter(l => l.event === 'usage-hold').length, 1);
  usageRound(store, start + 1, () => {}, reads, 'lead');
  const events = store.all("SELECT detail FROM events WHERE entity='usage-advisory'");
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /fixture-plan|fixture-session|other-model/);

  writeFileSync(rollout, codex({ primary: null, secondary: weekly }, start + minute));
  usageRound(store, start + minute, () => {}, reads, 'lead');
  assert.equal(status(store, 'codex', start + minute).windows.short.why, 'missing window');
  assert.equal(status(store, 'codex', start + minute).windows.weekly.headroom.left_percent, 90);

  writeFileSync(rollout, codex({ primary: weekly, secondary: short, rate_limit_reached_type: 'quota' }, start + 2 * minute));
  usageRound(store, start + 2 * minute, () => {}, reads, 'lead');
  assert.equal(status(store, 'codex', start + 2 * minute).quota_refusal.retry_at, iso(shortReset));
});

test('entry thresholds and review comparison include their exact edges without rounding', async (t) => {
  const cases = [
    [84.999, 'normal', 'ordinary'],
    [85, 'prefer-other', 'ordinary'],
    [89.999, 'prefer-other', 'ordinary'],
    [90, 'prefer-other', 'compare'],
    [94.999, 'prefer-other', 'compare'],
    [95, 'reserve', 'compare'],
    [98.999, 'reserve', 'compare'],
    [99, 'out', 'compare'],
  ];
  for (const [used, placement, review] of cases) await t.test(String(used), (sub) => {
    const { store } = fixture(sub);
    const s = record(store, 'codex', { short: used, weekly: 0 });
    assert.equal(s.placement, placement);
    assert.equal(s.review, review);
    assert.equal(s.complete, true);
    assert.equal(providerHold(store, 'codex', start), undefined);
  });
});

test('a remaining weekly signal survives the short reset and ages at the exact freshness boundary', (t) => {
  const { store } = fixture(t);
  assert.equal(status(store, 'claude', start).placement, 'unknown');
  record(store, 'claude', { short: 98, weekly: 91 });
  const reset = status(store, 'claude', shortReset);
  assert.equal(reset.windows.short.why, 'window reset since reading');
  assert.equal(reset.windows.weekly.headroom.left_percent, 9);
  assert.equal(reset.placement, 'prefer-other');
  assert.equal(reset.complete, false);
  assert.equal(reset.review, 'compare');
  assert.equal(status(store, 'claude', start + 15 * minute).review, 'compare');
  assert.equal(status(store, 'claude', start + 15 * minute + 1).review, 'unknown');
  const invalid = record(store, 'claude', { at: start + minute, short: 101, weekly: 0 });
  assert.equal(invalid.windows.short.why, 'invalid reading');
  assert.equal(invalid.review, 'unknown');
  assert.equal(record(store, 'claude', { at: start + 3 * minute, now: start + 2 * minute, weekly: 99 }).windows.weekly.headroom.left_percent, 100);
});

test('out waits for its own reset and recovery crosses tiers after distinct readings', (t) => {
  const { store } = fixture(t);
  assert.equal(record(store, 'codex', { short: 99, weekly: 5 }).placement, 'out');
  const before = record(store, 'codex', { at: start + minute, short: 50, weekly: 5 });
  assert.equal(before.placement, 'out');
  assert.equal(before.review, 'ordinary');
  assert.equal(status(store, 'codex', shortReset).placement, 'unknown');

  const next = (n, used) => record(store, 'codex', { at: shortReset + n * minute, short: used, weekly: 5, reset: shortReset + 5 * 60 * minute });
  assert.equal(next(0, 96).placement, 'out');
  assert.equal(next(0, 96).placement, 'out');
  assert.equal(next(1, 96).placement, 'reserve');
  assert.equal(next(2, 89).placement, 'reserve');
  assert.equal(next(3, 89).placement, 'prefer-other');
  assert.equal(next(4, 79).placement, 'prefer-other');
  assert.equal(next(5, 80).placement, 'prefer-other');
  assert.equal(next(6, 79).placement, 'prefer-other');
  assert.equal(next(7, 79).placement, 'normal');
});

test('an explicit account refusal uses a reset to recheck and does not fabricate a window or review trigger', (t) => {
  const { store } = fixture(t);
  const refused = record(store, 'codex', { short: 12, weekly: 8, refused: true });
  assert.equal(refused.placement, 'out');
  assert.equal(refused.windows.short.headroom.left_percent, 88);
  assert.equal(refused.windows.short.placement, 'normal');
  assert.equal(refused.review, 'ordinary');
  assert.equal(refused.quota_refusal.retry_at, iso(shortReset));
  assert.equal(record(store, 'codex', { at: start + minute, weekly: 8 }).placement, 'out');
  assert.equal(record(store, 'codex', { at: shortReset, weekly: 8 }).placement, 'out');
  assert.equal(record(store, 'codex', { at: shortReset + minute }).placement, 'out');
  assert.equal(record(store, 'codex', { at: shortReset + 2 * minute, weekly: 8 }).placement, 'out');
  const recovered = record(store, 'codex', { at: shortReset + 3 * minute, weekly: 8 });
  assert.equal(recovered.quota_refusal, undefined);
  assert.equal(recovered.placement, 'unknown');
  assert.equal(providerHold(store, 'codex', shortReset), undefined);
});

test('refusal recovery observes each strict threshold and persists across subsequent reads', async (t) => {
  const cases = [
    [79.999, 'normal'],
    [80, 'prefer-other'],
    [84, 'prefer-other'],
    [89.999, 'prefer-other'],
    [90, 'reserve'],
    [94, 'reserve'],
    [96.999, 'reserve'],
    [97, 'out'],
  ];
  for (const [weekly, tier] of cases) await t.test(String(weekly), (sub) => {
    const { store } = fixture(sub);
    record(store, 'codex', { short: 0, weekly, refused: true });
    const follow = (n, used) => record(store, 'codex', {
      at: shortReset + n * minute, short: 0, weekly: used, reset: shortReset + 5 * 60 * minute,
    });
    assert.equal(follow(0, weekly).placement, 'out');
    assert.equal(follow(1, weekly).placement, tier);
    assert.equal(follow(2, weekly).placement, tier);
    assert.equal(follow(3, 0).placement, tier);
    assert.equal(follow(4, 0).placement, 'normal');
  });
});

test('a stale held weekly window stays out until its reset and a missing sample breaks recovery', (t) => {
  const { store } = fixture(t);
  record(store, 'claude', { weekly: 100 });
  const stale = status(store, 'claude', start + 16 * minute);
  assert.equal(stale.placement, 'out');
  assert.equal(stale.windows.weekly.why, 'stale reading');
  assert.equal(stale.windows.weekly.held_until, iso(weekReset));
  assert.equal(stale.review, 'unknown');
  assert.equal(status(store, 'claude', weekReset).placement, 'unknown');

  // Use two readings after the next window begins, with a missing window between them.
  const fresh = (at, weekly) => {
    const reading = { provider: 'claude', window: 'weekly', used_percent: 8, resets_at: (weekReset + 60 * minute) / 1000, read_at: iso(at), source: 'fixture' };
    keepUsageSample(store, { provider: 'claude', at, windows: weekly ? { weekly: reading } : {} }, at);
    return status(store, 'claude', at).windows.weekly.placement;
  };
  assert.equal(fresh(weekReset, true), 'out');
  assert.equal(fresh(weekReset + minute, false), 'unknown');
  assert.equal(fresh(weekReset + 2 * minute, true), 'out');
  assert.equal(fresh(weekReset + 3 * minute, true), 'normal');
});

test('pace advice mails HA once and is shown only in the orchestrator context', (t) => {
  const { store } = fixture(t);
  setRole(store, 'hassist', { kind: 'agent' });
  setWorkspaceSettings(store, { orchestrator: 'lead' });
  const now = Date.now() - 2 * minute, hour = 60 * minute;
  const reset = Math.floor((now + 48 * hour) / 1000);
  const logs = [];
  const read = (at, used_percent) => usageRound(store, at, entry => logs.push(entry),
    () => ({ sample: { provider: 'claude', at, windows: { weekly: {
      provider: 'claude', window: 'seven_day', used_percent, resets_at: reset,
      read_at: iso(at), source: 'fixture',
    } } } }), 'lead');
  read(now - 2 * hour, 64);
  read(now, 68);
  read(now, 68);
  read(now + minute, 68.1);
  assert.equal(logs.filter(l => l.event === 'usage-pace-warned').length, 1);
  const mail = store.get("SELECT m.body FROM messages m JOIN receipts r ON m.id=r.message_id AND m.workspace_id=r.workspace_id WHERE r.recipient='hassist'");
  assert.match(mail.body, /32% left at 2 percentage points per hour/);
  assert.ok(mail.body.includes(iso(now + 16 * hour)));
  assert.equal(providerHold(store, 'claude', now), undefined);
  store.actor = 'lead';
  for (const options of [{}, { brief: true }, { brief: true, since: 0 }]) {
    assert.equal(context(store, options).sections.usage_pace[0].text, mail.body);
  }
  store.actor = 'a';
  assert.equal(context(store).sections.usage_pace, undefined);
});

test('a provider that is also a role is warned about, and a warning that cannot be sent costs only itself (T6740)', (t) => {
  const { store } = fixture(t), hour = 60 * minute, logs = [];
  for (const role of ['hassist', 'codex', 'claude']) setRole(store, role, { kind: 'agent' });
  const reset = (start + 48 * hour) / 1000;
  const sample = (provider, at, used_percent) => () => {
    const reading = { provider, window: 'seven_day', used_percent, resets_at: reset, read_at: iso(at), source: 'fixture' };
    return { legacy: { ...reading, out: false }, sample: { provider, at, windows: { weekly: reading } } };
  };
  const round = (at, used, to = 'lead') => usageRound(store, at, entry => logs.push(entry), ['codex', 'claude'].map(p => sample(p, at, used)), to);
  const mails = (role) => store.all("SELECT m.body FROM messages m JOIN receipts r ON m.id=r.message_id AND m.workspace_id=r.workspace_id WHERE r.recipient=? ORDER BY m.id", role).map(row => row.body);
  round(start, 60);
  round(start + 2 * hour, 90, 'nobody');
  assert.equal(logs.filter(l => l.event === 'error' && /usage warning: .*nobody/.test(l.error)).length, 2, 'no such recipient, for each provider');
  for (const provider of ['codex', 'claude']) assert.equal(status(store, provider, start + 2 * hour).windows.weekly.headroom.left_percent, 10, 'the reading is kept');
  assert.deepEqual(mails('hassist').map(body => body.split(':')[0]), ['Usage of codex, weekly', 'Usage of claude, weekly']);
  assert.deepEqual(mails('lead'), []);
  round(start + 2 * hour + minute, 90); round(start + 2 * hour + 2 * minute, 90);
  assert.deepEqual(mails('lead').map(body => body.split(' of its')[0]), ['Usage of codex: 90%', 'Usage of claude: 90%'], 'tried again, and told once');
  assert.equal(mails('hassist').length, 2);
});

test('the warning of a used window goes to HA, and to Fable where there is no HA (T6740)', (t) => {
  for (const roles of [['fable', 'hassist'], ['fable']]) {
    const { store } = fixture(t);
    for (const role of roles) setRole(store, role, { kind: 'agent' });
    usageRound(store, start, () => {}, () => ({ provider: 'codex', window: '10080m', used_percent: 90, resets_at: weekReset / 1000, read_at: iso(start), out: false, source: 'fixture' }));
    assert.deepEqual(store.all('SELECT recipient FROM receipts').map(row => row.recipient), [roles.at(-1)]);
  }
});

test('without HA the pace warning goes to Fable, and with neither it is shown in the context alone (T6745)', (t) => {
  for (const roles of [['fable'], []]) {
    const { store } = fixture(t), now = Date.now() - minute, hour = 60 * minute;
    for (const role of roles) setRole(store, role, { kind: 'agent' });
    const read = (at, used_percent) => usageRound(store, at, () => {}, () => ({ sample: { provider: 'claude', at, windows: { weekly: {
      provider: 'claude', window: 'weekly', used_percent, resets_at: Math.floor((now + 48 * hour) / 1000), read_at: iso(at), source: 'fixture' } } } }));
    read(now - 2 * hour, 64); read(now, 68); read(now, 68);
    assert.deepEqual(store.all('SELECT recipient FROM receipts').map(row => row.recipient), roles);
    assert.equal(usagePaceContext(store, now).length, 1);
  }
});

test('a pace warning that could not be sent is tried again on the same reading, and told once (T6740)', (t) => {
  const { store } = fixture(t), hour = 60 * minute, logs = [];
  setRole(store, 'hassist', { kind: 'agent' });
  const round = (now, at, used_percent) => usageRound(store, now, entry => logs.push(entry), () => ({ sample: { provider: 'codex', at, windows: { weekly: {
    provider: 'codex', window: 'weekly', used_percent, resets_at: (start + 48 * hour) / 1000, read_at: iso(at), source: 'fixture' } } } }), 'lead');
  const count = (sql) => store.get(`SELECT count(*) AS n FROM ${sql}`).n;
  round(start, start, 60);
  const run = store.run;
  store.run = function (sql, ...params) { if (/INSERT INTO messages/.test(sql)) throw Error('disk is full'); return run.call(this, sql, ...params); };
  round(start + 2 * hour, start + 2 * hour, 80);
  store.run = run;
  assert.equal(logs.filter(l => /usage warning: disk is full/.test(l.error)).length, 1);
  assert.equal(count("events WHERE entity='usage-pace'"), 0);
  for (let i = 1; i < 4; i++) round(start + 2 * hour + i * minute, start + 2 * hour, 80);
  assert.equal(count("messages WHERE body LIKE 'Usage of codex, weekly: 20%'||'%'"), 1);
  assert.equal(count("events WHERE entity='usage-pace'"), 1);
  assert.equal(count("events WHERE entity='usage-advisory'"), 2, 'the reading is kept once');
});

test('pace that lasts or lacks a known reset gives no advice, and a reset clears an alert', (t) => {
  const { store } = fixture(t);
  setRole(store, 'hassist', { kind: 'agent' });
  const hour = 60 * minute;
  const read = (at, used_percent, resets_at) => usageRound(store, at, () => {},
    () => ({ sample: { provider: 'codex', at, windows: { weekly: {
      provider: 'codex', window: 'weekly', used_percent, resets_at,
      read_at: iso(at), source: 'fixture',
    } } } }), 'lead');
  const changes = () => store.all("SELECT action FROM events WHERE entity='usage-pace' ORDER BY id").map(row => row.action);
  const reset = (start + 8 * hour) / 1000;
  read(start, 35, reset);
  read(start + hour, 36, reset);
  assert.deepEqual(changes(), []);
  read(start + 2 * hour, 71, 0);
  assert.deepEqual(changes(), []);
  read(start + 3 * hour, 71, reset);
  assert.deepEqual(changes(), ['warned']);
  read(start + 8 * hour, 1, (start + 56 * hour) / 1000);
  assert.deepEqual(changes(), ['warned', 'cleared']);
});

for (const [first, second, observations] of [
  ['weekly', 'short', [[20, 60], [21, 62], [90, 64]]],
  ['short', 'weekly', [[60, 20], [82, 21], [86, 98]]],
]) test(`pace advice follows the earliest exhaustion when ${first} hands off to ${second}`, (t) => {
  const { store } = fixture(t);
  setRole(store, 'hassist', { kind: 'agent' });
  const hour = 60 * minute;
  const reading = (window, at, used_percent, reset) => ({
    provider: 'claude', window, used_percent, resets_at: reset / 1000, read_at: iso(at), source: 'fixture',
  });
  const read = (at, short, weekly, shortEnd = start + 5 * hour, weeklyEnd = start + 48 * hour) => {
    usageRound(store, at, () => {}, () => ({ sample: { provider: 'claude', at, windows: {
      short: reading('short', at, short, shortEnd),
      weekly: reading('weekly', at, weekly, weeklyEnd),
    } } }), 'lead');
  };
  const mailed = () => store.all("SELECT body FROM messages").map(row => row.body);
  read(start, ...observations[0]);
  read(start + hour, ...observations[1]);
  assert.match(mailed().at(-1), new RegExp(`^Usage of claude, ${first}:`));
  read(start + 2 * hour, ...observations[2]);
  assert.match(mailed().at(-1), new RegExp(`^Usage of claude, ${second}:`));
  assert.equal(usagePaceContext(store, start + 2 * hour)[0].text, mailed().at(-1));
  read(start + 2 * hour + minute, ...observations[2]);
  assert.equal(mailed().length, 2);
  const reset = start + 48 * hour;
  read(reset, 1, 1, reset + 5 * hour, reset + 48 * hour);
  assert.deepEqual(usagePaceContext(store, reset), []);
  assert.equal(mailed().length, 2);
});
