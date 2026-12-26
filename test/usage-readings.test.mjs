import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, openSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { judge, usageRound, providerHold, usageStatus } from '../dist/usage-readings.js';
import { readAnswer, runUsage, usagePrograms } from '../dist/usage-programs.js';
import { mergeProviders, parseProviders, PROVIDERS } from '../dist/providers.js';

const NOW = Date.parse('2026-12-07T08:00:00Z');
const line = (used, at, extra = {}) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: 10080, resets_at: NOW / 1000 + 86400 }, secondary: null, plan_type: 'secret-plan', rate_limit_reached_type: null, ...extra } } });
function sessions(lines) {
  const root = mkdtempSync(join(tmpdir(), 'codex-')), dir = join(root, '.codex', 'sessions', '2026', '12', '07');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rollout-x.jsonl'), lines.join('\n') + '\n');
  return root;
}

/** What the shipped program says, run as the supervisor runs it but for the folders it looks in. */
const codexUsage = (home) => readAnswer('codex', spawnSync(process.execPath, PROVIDERS.codex.usage.slice(1), { encoding: 'utf8', env: { HOME: home } }).stdout, NOW).legacy;
const claudeUsage = (dir) => readAnswer('claude', spawnSync(process.execPath, PROVIDERS.claude.usage.slice(1), { encoding: 'utf8', env: { SASSATO_USAGE_DIR: dir } }).stdout, Date.now()).legacy;

test('the last rate_limits object of the newest record is read; no plan name, no message text', () => {
  const root = sessions([JSON.stringify({ timestamp: '2026-12-07T06:00:00Z', type: 'message', payload: { text: 'private words' } }), line(40, '2026-12-07T07:00:00Z'), line(62, '2026-12-07T07:30:00Z'), '{"cut']);
  const r = codexUsage(root);
  assert.equal(r.used_percent, 62); assert.equal(r.read_at, '2026-12-07T07:30:00.000Z'); assert.equal(r.out, false);
  assert.ok(!JSON.stringify(r).includes('secret-plan') && !JSON.stringify(r).includes('private'));
  assert.equal(codexUsage(join(root, 'nothing')), undefined);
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

test('a provider that says it is out, or no longer is, is held or let go at once, whatever its percentage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const logs = [], round = (minute, extra) => usageRound(s, NOW + minute * 60000, (e) => logs.push(e.event),
    () => ({ provider: 'codex', window: '10080m', used_percent: 50, resets_at: NOW / 1000 + 90000, read_at: new Date(NOW + minute * 60000).toISOString(), source: 's', ...extra }), 'lead');
  const held = (minute) => providerHold(s, 'codex', NOW + minute * 60000), kept = () => s.get("SELECT count(*) AS n FROM events WHERE entity='usage-reading'").n;
  round(0, { out: false }); assert.equal(held(0), undefined);
  round(1, { out: true }); assert.match(held(1) ?? '', /codex is out of its limit until/);
  round(2, { out: false }); assert.equal(held(2), undefined);
  // Not said is not out: nothing changed, so nothing is kept again.
  round(3, {}); assert.equal(kept(), 3);
  assert.deepEqual(logs.filter((e) => e.startsWith('usage-hold')), ['usage-hold', 'usage-hold-ended']);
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
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-')), script = new URL('../scripts/claude-usage-statusline.mjs', import.meta.url).pathname;
  const input = JSON.stringify({ session_id: 'x', transcript_path: '/private/t.jsonl', rate_limits: { five_hour: { used_percentage: 23.5, resets_at: NOW / 1000 + 3600 }, seven_day: { used_percentage: 41.2, resets_at: NOW / 1000 + 86400 } } });
  const run = spawnSync('node', [script], { input, env: { ...process.env, SASSATO_USAGE_DIR: dir } });
  assert.equal(run.status, 0); assert.equal(run.stdout.length, 0);
  const file = readFileSync(join(dir, 'claude.json'), 'utf8');
  assert.ok(!file.includes('private') && !file.includes('session_id'));
  const r = claudeUsage(dir);
  assert.equal(r.window, 'seven_day'); assert.equal(r.used_percent, 41.2);
  assert.equal(spawnSync('node', [script], { input: 'not json', env: { ...process.env, SASSATO_USAGE_DIR: dir } }).status, 0);
  assert.equal(claudeUsage(join(dir, 'none')), undefined);
  assert.equal(judge({ ...r, read_at: new Date(Date.now() - 3 * 3600000).toISOString(), resets_at: Date.now() / 1000 + 3600 }, Date.now()).state, 'unknown');
  rmSync(dir, { recursive: true });
});

function program(t, body, mode = 0o755) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-program-')), path = join(dir, 'usage');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, `#!${process.execPath}\n${body}\n`); chmodSync(path, mode);
  return path;
}
const answers = (value) => `console.log(${JSON.stringify(JSON.stringify(value))})`;
const window = (fields = {}) => ({ name: 'day', minutes: 300, used_percent: 40, resets_at: Math.round(Date.now() / 1000) + 3600, ...fields });
const usage = (fields = {}) => ({ version: 1, read_at: new Date(Date.now() - 60_000).toISOString(), windows: [window()], ...fields });

test("any provider's program gives readings, holds and warnings, by the setting of a human", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const path = program(t, answers(usage({ windows: [window({ used_percent: 99.5 }), window({ name: 'month', minutes: 43_200, used_percent: 10 })] })));
  const cli = (...args) => spawnSync(process.execPath, [new URL('../bin/sassato.js', import.meta.url).pathname, ...args, '--workspace', 'team', '--db', db, '--json'], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: args.includes('human') ? 'human' : '' } });
  const setting = JSON.stringify({ forest: { name: 'Forest', usage: [path, '--quiet'] }, codex: { usage: null }, maple: {} });
  assert.notEqual(cli('workspace', 'set', '--providers', setting, '--as', 'a').status, 0);
  const set = cli('workspace', 'set', '--providers', setting, '--as', 'human'); assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(JSON.parse(cli('provider', 'list').stdout).map((row) => [row.provider, Boolean(row.usage)]), [['codex', false], ['claude', true], ['forest', true], ['maple', false]]);
  const checked = cli('provider', 'check', 'forest'); assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual([JSON.parse(checked.stdout).usage.state, JSON.parse(checked.stdout).windows.weekly.window], ['out', 'month']);
  assert.match(cli('provider', 'check', 'maple').stderr, /maple has no program/);
  const logs = [], log = (entry) => logs.push(entry), read = usagePrograms(log);
  const round = async (now) => usageRound(s, now, log, (await read(mergeProviders({ forest: { usage: [path] }, codex: { usage: null }, claude: { usage: null } }), now)).map((each) => () => each), 'lead');
  await round(Date.now());
  assert.match(providerHold(s, 'forest'), /forest is out of its limit until/);
  assert.deepEqual(usageStatus(s).map((row) => [row.provider, row.state]), [['claude', 'unknown'], ['forest', 'out']]);
  assert.deepEqual(logs.map((entry) => entry.event), ['usage-hold', 'usage-warned']);
  assert.equal(cli('workspace', 'set', '--providers', 'default', '--as', 'human').status, 0);
});

test('a program gets no credential and no session of the caller, and nobody else may be able to change it', async (t) => {
  process.env.SASSATO_WORKER_TOKEN = 'fixture'; process.env.EXAMPLE_API_KEY = 'fixture';
  t.after(() => { delete process.env.SASSATO_WORKER_TOKEN; delete process.env.EXAMPLE_API_KEY; });
  const seen = program(t, `const names = Object.keys(process.env).filter((name) => /TOKEN|KEY|SASSATO_WORKER/.test(name));
    console.log(JSON.stringify({ version: 1, read_at: '2026-01-01T00:00:00Z', source: [process.argv[2], ...names].join(' '), windows: [{ used_percent: 1, resets_at: 1 }] }))`);
  assert.equal((await runUsage('forest', [seen])).legacy.source, 'usage');
  await assert.rejects(runUsage('forest', [program(t, answers(usage()), 0o777)]), /can be changed by others/);
  await assert.rejects(runUsage('forest', [program(t, answers(usage()), 0o644)]), /not a program that can be run/);
});

test('a program that fails, hangs or answers nonsense is unknown, said once, and left alone for a while', async (t) => {
  const logs = [], read = usagePrograms((entry) => logs.push(entry)), at = Date.now(), forest = (path) => ({ forest: { name: 'Forest', usage: [path] } });
  const broken = program(t, 'process.exit(3)'), good = program(t, answers(usage()));
  assert.deepEqual(await read(forest(broken), at), [{}]);
  assert.match(logs[0].error, /it ended with 3/);
  assert.deepEqual(await read(forest(good), at + 60_000), [], 'not asked again at once');
  await read(forest(broken), at + 11 * 60_000); assert.equal(logs.length, 1, 'said once');
  assert.equal((await read(forest(good), at + 22 * 60_000))[0].legacy.used_percent, 40);
  assert.equal(logs.at(-1).event, 'usage-program-answers');
  assert.deepEqual(await read(forest(good), at + 22 * 60_000 + 30_000), [], 'at most once a minute');
  // A child that outlives it keeps the output open.
  const hangs = program(t, "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' })"), began = Date.now();
  await assert.rejects(runUsage('forest', [hangs]), /no answer in 5 seconds/); assert.ok(Date.now() - began < 7000);
  const now = Date.now();
  assert.deepEqual(readAnswer('forest', '{"version":1,"windows":[]}', now), {});
  for (const wrong of ['words', '{}', '{"version":2,"windows":[]}', JSON.stringify(usage({ read_at: undefined })), JSON.stringify(usage({ read_at: new Date(now + 3_600_000).toISOString() })), ...[{ used_percent: '40' }, { used_percent: -1 }, { resets_at: now + 3_600_000 }, { minutes: 0 }, { fresh_minutes: 100_000 }, { name: 'a\nb' }].map((fields) => JSON.stringify(usage({ windows: [window(fields)] })))])
    assert.throws(() => readAnswer('forest', wrong, now), undefined, wrong);
});

test('a setting of providers is refused whole when a part of it is wrong', () => {
  assert.ok(parseProviders('{"forest":{"usage":["/opt/forest/usage","--quiet"]}}'));
  for (const wrong of ['{', '[]', '{"Forest":{}}', '{"forest":null}', '{"forest":{"usage":"/opt/usage"}}', '{"forest":{"usage":[]}}', '{"forest":{"usage":["usage"]}}', '{"forest":{"usage":["/opt/usage",1]}}', '{"forest":{"supervised":true}}'])
    assert.throws(() => parseProviders(wrong), (error) => error.code === 2, wrong);
});

test('a program that cannot be spawned fails like any other and leaves no timer behind', async (t) => {
  const path = program(t, answers(usage())), file = openSync(path, 'r+');
  t.after(() => closeSync(file));
  const thrown = []; const caught = (error) => thrown.push(error); process.on('uncaughtException', caught); t.after(() => process.off('uncaughtException', caught));
  await assert.rejects(runUsage('forest', [path]), /ETXTBSY/);
  await new Promise((done) => setTimeout(done, 5200));
  assert.deepEqual(thrown, []);
});

test('a limit that is reached decides before a fuller one, and a hold ends when its provider is not read any more', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const now = Date.now(), read = readAnswer('forest', JSON.stringify(usage({ windows: [window({ used_percent: 60, out: true }), window({ name: 'week', minutes: 10_080, used_percent: 80 })] })), now);
  assert.deepEqual([read.legacy.window, read.legacy.out, read.legacy.used_percent, read.sample.windows.short.used_percent], ['day', true, 60, 99]);
  const path = program(t, ''), logs = [], round = (reads = []) => usageRound(s, now, (entry) => logs.push(entry), reads, 'lead');
  setWorkspaceSettings(s, { providers: { forest: { usage: [path] } } });
  round([() => read]); round([() => ({})]); assert.match(providerHold(s, 'forest', now), /out of its limit/, 'no answer ends no hold');
  setWorkspaceSettings(s, { providers: { forest: { usage: null } } }); round();
  assert.equal(providerHold(s, 'forest', now), undefined); assert.equal(logs.at(-1).event, 'usage-hold-ended');
  setWorkspaceSettings(s, { providers: undefined }); assert.equal(providerHold(s, 'forest', now), undefined);
});

test("another model's limits in a Codex record say nothing about Codex's own", () => {
  const root = sessions([line(40, '2026-12-07T07:00:00Z', {}).replace('"limit_id":"codex"', '"limit_id":"other-model"')]);
  const read = readAnswer('codex', spawnSync(process.execPath, PROVIDERS.codex.usage.slice(1), { encoding: 'utf8', env: { HOME: root } }).stdout, NOW);
  rmSync(root, { recursive: true });
  assert.equal(read.legacy.used_percent, 40); assert.equal(read.sample, undefined);
});
