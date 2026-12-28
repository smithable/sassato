import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Everything here is made up.
const bin = resolve('bin/sassato.js'), MINUTE = 60_000, ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-stats-page-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '', TZ: 'UTC' } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const act = (role, ...args) => run([...args, '--as', role], { role });
  const read = (viewer = 'eye', days = '7', options) => raw(['stats-page', '--days', days, '--json', '--as', viewer], options);
  const page = (days) => { const r = read('eye', days); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const allow = (value = 'eye') => run(['workspace', 'set', '--stats-viewers', value, '--as', 'human']);
  const tokens = (...lines) => { const file = join(dir, 'tokens.txt'); writeFileSync(file, lines.map((l) => l.join(' ')).join('\n')); run(['stats', 'import-tokens', file, '--as', 'human']); };
  const sql = (text, ...values) => { const open = new DatabaseSync(db); try { open.prepare(text).run(...values); } finally { open.close(); } };
  for (const workspace of ['team', 'other']) { run(['init'], { workspace }); for (const viewer of ['eye', 'ear']) run(['role', 'set', viewer, '--viewer', '--as', 'human'], { workspace }); }
  return { raw, run, act, read, page, allow, tokens, sql };
}

test('refused by default; a human names a viewer, in one workspace, and takes it back', (t) => {
  const { raw, run, read, allow } = fixture(t);
  for (const who of ['eye', 'ear', 'a', 'human']) assert.equal(read(who).status, 3, who);
  for (const value of ['a', 'human', 'nobody', '*']) assert.notEqual(raw(['workspace', 'set', '--stats-viewers', value, '--as', 'human']).status, 0, value);
  for (const role of ['b', 'eye']) for (const who of ['b', 'eye', 'human']) assert.notEqual(raw(['workspace', 'set', '--stats-viewers', 'eye', '--as', who], { role }).status, 0);
  // The two page grants are apart.
  run(['workspace', 'set', '--changes-viewers', 'eye', '--as', 'human']);
  assert.equal(read().status, 3);
  allow('ear');
  assert.equal(read().status, 3);
  assert.equal(raw(['changes-page', '--since', ago(60), '--as', 'ear']).status, 3);
  allow();
  assert.equal(read().status, 0);
  assert.equal(read('ear').status, 3);
  assert.equal(read('eye', '7', { workspace: 'other' }).status, 3);
  assert.equal(read('eye', '7', { role: 'a' }).status, 3, 'a session as the viewer');
  for (const days of ['0', '2', '31', '365']) assert.equal(read('eye', days).status, 2, days);
  assert.equal(raw(['stats-page', '--as', 'eye']).status, 2);
  for (const args of [['stats'], ['stats', 'tasks'], ['stats', '--day', ago(0).slice(0, 10)], ['merge', 'show', '#1']]) assert.equal(raw([...args, '--as', 'eye']).status, 3, args.join(' '));
  allow('none');
  assert.equal(read().status, 3);
});

test('sums per session and model; what nobody measured is null and counted, never zero; no words of anyone', (t) => {
  const { act, run, page, allow, tokens, sql } = fixture(t);
  allow();
  const { id } = act('b', 'add', 'Purple title', '--body', 'Purple body');
  act('b', 'take', id);
  act('b', 'note', id, 'Evidence: purple proof\nVerify: https://example.org/purple, release 1 | none');
  act('b', 'merge', 'record', 'example/app#1', '--commit', 'a'.repeat(40), '--task', id);
  act('b', 'done', id);
  act('a', 'add', 'Purple bug', '--caused-by', 'example/app#1');
  act('b', 'idle-reason', 'purple reason');
  // A wait whose words nobody has seen before, and a model that is no model's name.
  sql("INSERT INTO events(id,workspace_id,actor,entity,entity_id,action,detail,created_at) VALUES(0,1,'human','workspace','team','old','{}',?)", ago(300));
  for (const [action, at, detail] of [['armed', 200, { waiting_for: 'purple delivery', waiting_source: 'text' }], ['ended', 140, {}]])
    sql("INSERT INTO events(workspace_id,actor,entity,entity_id,action,detail,created_at) VALUES(1,'a','waiter','a',?,?,?)", action, JSON.stringify(detail), ago(at));
  sql("UPDATE roles SET model='purple words here' WHERE workspace_id=1 AND name='a'");
  const before = page('30'), b = () => page('30').sessions.find((x) => x.session === 'b');
  assert.ok(!JSON.stringify(before).toLowerCase().includes('purple'));
  assert.ok(!JSON.stringify(before).includes('human@'));
  const own = before.sessions.find((x) => x.session === 'b'), other = before.sessions.find((x) => x.session === 'a');
  assert.deepEqual([own.finished, own.merged, own.bugs, own.tokens], [1, 1, 1, null]);
  assert.equal(own.working_minutes_without_tokens, own.working_minutes);
  assert.equal(other.model, 'unknown');
  assert.ok(Object.keys(other.waiting_minutes).every((cause) => ['merge_lock', 'ci', 'gate', 'review', 'human', 'another_role', 'not_named', 'unconfirmed', 'other'].includes(cause)));
  assert.ok(before.models.every((m) => m.tokens === null && m.sessions_with_tokens === 0));
  assert.equal(before.models.reduce((n, m) => n + m.finished, 0), 1);
  assert.deepEqual([before.coverage.time.partial, before.coverage.finished.partial, before.coverage.merged.partial, before.coverage.tokens.partial, before.coverage.tokens.imported_at], [true, true, true, true, null]);
  assert.deepEqual(Object.keys(before).sort(), ['coverage', 'days', 'from', 'models', 'sessions', 'to']);
  assert.deepEqual(Object.keys(own).sort(), ['bugs', 'finished', 'merged', 'model', 'not_running_minutes', 'session', 'tokens', 'tokens_model', 'waiting_minutes', 'working_minutes', 'working_minutes_without_tokens']);
  // Half of the first span lies before the thirty days: half of it counts.
  const from = Date.parse(before.from), iso = (time) => new Date(time).toISOString();
  tokens(['b', 's1', iso(from - 60 * MINUTE), iso(from + 60 * MINUTE), 1000, 100, 800], ['b', 's2', ago(120), ago(60), 10, 2, 4]);
  assert.deepEqual(b().tokens, { input: 510, cached_input: 404, output: 52 });
  assert.equal(b().tokens_model, 'current_role', 'the import names no model');
  const after = page('30');
  assert.deepEqual(after.models.filter((m) => m.tokens).map((m) => m.tokens_model), ['current_role']);
  assert.equal(after.sessions.find((x) => x.session === 'a')?.tokens ?? null, null);
  assert.ok(after.coverage.tokens.imported_at && after.coverage.tokens.partial, 'the other session has none');
  assert.ok(!JSON.stringify(after).includes('"s1"'), 'no session numbers');
  // Two spans of one session over each other would be counted twice: no figure rather than a wrong one.
  tokens(['b', 's2', ago(100), ago(50), 10, 2, 4]);
  assert.equal(b().tokens, null);
  assert.deepEqual(run(['workspace', 'settings', '--as', 'human']).stats_viewers ?? null, ['eye']);
});

test('the tasks per day come with --trend only, for the viewer that may read the page, and are those of stats trend', (t) => {
  const { raw, run, act, read, page, allow } = fixture(t), trend = (days, viewer = 'eye') => raw(['stats-page', '--days', '7', '--trend', days, '--json', '--as', viewer]);
  act('b', 'take', act('b', 'add', 'Purple title').id); act('b', 'add', 'Purple too');
  for (const who of ['eye', 'a', 'human']) assert.equal(trend('14', who).status, 3, who);
  allow();
  assert.equal(trend('14', 'ear').status, 3);
  assert.equal('trend' in page('7'), false);
  for (const days of ['14', '30', '90']) {
    const r = trend(days);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).trend.rows, run(['stats', 'trend', '--days', days, '--as', 'human']).rows.map((row, i, all) => i === all.length - 1 ? { ...row, until: JSON.parse(r.stdout).to } : row));
    assert.doesNotMatch(r.stdout, /purple/i);
  }
  for (const days of ['1', '15', '365']) assert.equal(trend(days).status, 2, days);
  allow('none');
  assert.deepEqual([trend('14').status, read().status], [3, 3]);
});

test('a span that ends as the range begins measures nothing in it; a span covers its minutes half open, a sample its own minute', (t) => {
  const { page, allow, tokens, sql } = fixture(t);
  allow();
  // A quarter hour of b's work from midnight thirty days ago, after the first event that is kept.
  const from = Date.parse(page('30').from), iso = (time) => new Date(time).toISOString(), b = () => page('30').sessions.find((x) => x.session === 'b');
  for (const [id, at, entity] of [[-1, from - 60 * MINUTE, 'workspace'], [0, from, 'task']])
    sql("INSERT INTO events(id,workspace_id,actor,entity,entity_id,action,detail,created_at) VALUES(?,1,'b',?,'T1','note','{}',?)", id, entity, iso(at));
  assert.equal(b().working_minutes, 15);
  tokens(['b', 's1', iso(from - 60 * MINUTE), iso(from), 1000, 100, 800]);
  assert.deepEqual([b().tokens, b().tokens_model, b().working_minutes_without_tokens, page('30').coverage.tokens.imported_at], [null, null, 15, null]);
  // Ends exactly as the third minute begins: two minutes are covered, not three.
  tokens(['b', 's1', iso(from), iso(from + 2 * MINUTE), 10, 1, 8]);
  assert.deepEqual([b().tokens, b().working_minutes_without_tokens], [{ input: 10, cached_input: 8, output: 1 }, 13]);
  // Two samples: one on the first moment of a minute, one within another.
  tokens(['b', 's2', iso(from + 5 * MINUTE), iso(from + 5 * MINUTE), 1, 1, 0], ['b', 's3', iso(from + 7 * MINUTE + 30_000), iso(from + 7 * MINUTE + 30_000), 1, 1, 0]);
  assert.deepEqual([b().tokens.input, b().working_minutes_without_tokens], [12, 11]);
});

test('a sample on the first moment of the range counts', (t) => {
  const { page, allow, tokens } = fixture(t);
  allow();
  const from = page('30').from;
  tokens(['b', 's1', from, from, 5, 1, 0]);
  assert.equal(page('30').sessions.find((x) => x.session === 'b').tokens.input, 5);
});
