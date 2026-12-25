import { fixtureConfig, stripStandingGrantsSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, answerQuestion, updateTask } from '../dist/tasks.js';
import { setRole } from '../dist/coordination.js';
import { proposeRule } from '../dist/rules.js';
import { placementCheck, isBuild, isCritical } from '../dist/placement.js';
import { barredRoles, pick } from '../dist/pick.js';
import { noRoomNow } from '../dist/supervisor-placement.js';
import { recordReviewMode, recordReviewShortage } from '../dist/deferred-review.js';
import { clearHold, setHold } from '../dist/install-hold.js';
import { checkInstallOperator } from '../dist/supervisor-install.js';
import { installReplayConfiguration } from '../dist/standing-install.js';
import { categoriesOf, coordinators, isAssistant, parseCategories, setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { readEvidence } from '../dist/release-evidence.js';
import { named, parseHealth } from '../web/release-evidence.mjs';

const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
function fixture(t, roles = []) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-names-')), db = join(dir, 'state.db'), meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal: ${20_000 * 1024} kB\nMemAvailable: ${16_000 * 1024} kB\n`);
  process.env.SASSATO_JOB_MEMINFO = meminfo; process.env.SASSATO_JOB_CORES = '8';
  const config = JSON.parse(readFileSync(fixtureConfig, 'utf8'));
  config.roles.push(...roles.map((name) => ({ name, provider: 'claude', model: 'claude-opus-5-5' })));
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', config); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const run = (role, ...args) => spawnSync(process.execPath, [cli, ...args, '--db', db, '--workspace', 'team', '--as', role],
    { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', NODE_NO_WARNINGS: '1' } });
  return { s, db, dir, as, run };
}
const code = (n) => (error) => error.code === n;

test('the assistant is the role a human names, and nobody until then', (t) => {
  const { s, as } = fixture(t, ['other', 'keeper']), soon = new Date(Date.now() + 3_600_000).toISOString();
  recordReviewMode(s, { beta: true, fast_mode: true, expires_at: soon, evidence: 'Recorded beta and fast mode' });
  const shortage = () => recordReviewShortage(s, { provider: 'claude', expires_at: soon, evidence: 'Verified provider usage shortage' });
  for (const role of ['other', 'keeper']) assert.throws(() => as(role, () => setHold(s, 'install', 'one')), /Only a human or the assistant role \(workspace set --assistant ROLE\)/);
  assert.throws(() => as('keeper', shortage), code(3));
  assert.throws(() => checkInstallOperator(s, 'keeper', undefined, false), code(3));
  // With nobody named, a human without a relay is not taken for the assistant either.
  s.relay = null;
  assert.equal(isAssistant(s, s.relay), false); assert.equal(isAssistant(s, undefined), false);
  assert.deepEqual(coordinators(workspaceSettings(s)), []);
  const before = installReplayConfiguration(s).configurationFingerprint;

  assert.throws(() => as('keeper', () => setWorkspaceSettings(s, { assistant: 'keeper' })), code(3));
  assert.throws(() => setWorkspaceSettings(s, { assistant: 'human' }), /must be an agent role/);
  assert.throws(() => setWorkspaceSettings(s, { assistant: 'nobody' }));
  setWorkspaceSettings(s, { assistant: 'keeper', orchestrator: 'a' });
  assert.notEqual(installReplayConfiguration(s).configurationFingerprint, before, 'an installation grant is bound to who may use it');
  assert.deepEqual(coordinators(workspaceSettings(s)), ['a', 'keeper']);
  assert.ok(barredRoles(s).includes('keeper') && !barredRoles(s).includes('other'));
  assert.equal(as('keeper', () => setHold(s, 'install', 'two')).set_by, 'keeper'); as('keeper', () => clearHold(s, 'install'));
  assert.throws(() => as('other', () => setHold(s, 'install', 'two')), /Only a human or keeper/);
  assert.throws(() => as('other', shortage), /Only keeper records/);
  assert.ok(as('keeper', shortage).notice);
  assert.doesNotThrow(() => checkInstallOperator(s, 'keeper', undefined, false));
  assert.throws(() => checkInstallOperator(s, 'other', undefined, false), code(3));

  setWorkspaceSettings(s, { assistant: undefined });
  assert.throws(() => as('keeper', shortage), code(3));
});

test('a workspace has its own categories, and each kind means what the default ones did', (t) => {
  const { s, as } = fixture(t);
  const old = addTask(s, { title: 'Old', category: 'sassato' }), engine = addTask(s, { title: 'Built', category: 'engine', type: 'feature' });
  assert.ok(isCritical(s, old) && isBuild(s, engine));
  const p = as('a', () => proposeRule(s, 'placement.api', JSON.stringify({ act: 'route', level: 'warn', match: { category: ['engine'] }, deny: [{ role: 'b' }] })));
  answerQuestion(s, p.question_id, 'approve');

  setWorkspaceSettings(s, { categories: parseCategories('api=build, billing=critical,notes=light,ops,review=light') });
  assert.deepEqual(workspaceSettings(s).categories, { api: 'build', billing: 'critical', notes: 'light', ops: 'plain', review: 'light' });
  const add = (category, o = {}) => addTask(s, { title: category, category, needs: 'standard', ...o });
  const api = add('api', { type: 'bug' }), billing = add('billing'), notes = add('notes'), ops = add('ops');
  assert.equal(s.task(api.id).category, 'api');
  assert.deepEqual([api, billing, notes, ops].map((task) => [isBuild(s, task), isCritical(s, task)]), [[true, false], [false, true], [false, false], [false, false]]);
  assert.equal(isBuild(s, add('api')), null, 'a build category without a type does not say');
  assert.throws(() => add('engine'), /Unknown category engine; use one of: api, billing, notes, ops, review/);
  assert.throws(() => updateTask(s, ops.id, { version: ops.version, category: 'docs' }), /Unknown category docs/);

  // Only the light ones are given to a loaded machine, and a review always is.
  const busy = { load: 99, mem: 16_000 }, given = pick(s, busy);
  assert.deepEqual(given.picked.map((row) => row.title), ['notes']);
  assert.match(given.reason, /only a task that is review or notes and not heavy/);
  assert.deepEqual(['api', 'notes', 'review', 'docs'].map((category) => Boolean(noRoomNow(s, { category, heavy: 0 }, busy))), [true, false, false, true]);

  // What was set before stays, and so does a rule about it.
  assert.equal(s.task(engine.id).category, 'engine');
  assert.equal(isCritical(s, s.task(old.id)), false);
  assert.ok(placementCheck(s, { act: 'route', role: 'b', task: s.task(engine.id) }).some((f) => f.rule === 'placement.api'));
  assert.throws(() => as('a', () => proposeRule(s, 'placement.other', JSON.stringify({ act: 'route', level: 'warn', match: { category: ['engine'] }, deny: [{ role: 'b' }] }))), /engine is not one of api/);

  setWorkspaceSettings(s, { categories: undefined });
  assert.equal(Object.keys(categoriesOf(workspaceSettings(s))).length, 10);
  assert.throws(() => add('api'), /Unknown category api/);
});

test('a list of categories that cannot be read is refused', (t) => {
  const { s, as } = fixture(t);
  for (const wrong of ['', 'api=build=x', 'api,api', 'Api', "a'b", 'none', 'api=heavy', 'review=build', '__proto__', Array.from({ length: 33 }, (_, i) => `c${i}`).join()])
    assert.throws(() => setWorkspaceSettings(s, { categories: parseCategories(wrong) }), undefined, wrong);
  assert.throws(() => as('a', () => setWorkspaceSettings(s, { categories: { api: 'build' } })), code(3));
  assert.equal(workspaceSettings(s).categories, undefined);
});

test('an older database keeps its categories and takes new ones', (t) => {
  const { s, db } = fixture(t), task = addTask(s, { title: 'Sized', category: 'engine', size: 'small', humanFeedback: true }), plain = addTask(s, { title: 'Unset' });
  s.db.exec(`${stripStandingGrantsSql}
    ALTER TABLE tasks RENAME COLUMN category TO c; ALTER TABLE tasks ADD COLUMN category TEXT CHECK(category IN ('engine','docs')); UPDATE tasks SET category=c; ALTER TABLE tasks DROP COLUMN c;
    PRAGMA user_version=53`);
  s.close();
  const again = new Store(db, 'human'); again.use('team'); t.after(() => again.close());
  assert.equal(again.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.deepEqual([task, plain].map(({ id }) => { const row = again.task(id); return [row.category, row.size, row.human_feedback, row.version]; }), [['engine', 'small', 1, 1], [null, null, 0, 1]]);
  setWorkspaceSettings(again, { categories: { api: 'build' } });
  assert.equal(addTask(again, { title: 'New', category: 'api' }).category, 'api');
  assert.deepEqual(again.all('PRAGMA integrity_check').map((row) => row.integrity_check), ['ok']);
});

test('the release is made of the repositories the workspace names', (t) => {
  const { s, dir } = fixture(t), path = join(dir, 'release.json'), sha = 'a'.repeat(40), now = Date.now();
  const proof = (...names) => writeFileSync(path, JSON.stringify({ version: 1, checked_at: new Date(now).toISOString(), proven: true, history_from: new Date(now - 86_400_000).toISOString(),
    repositories: Object.fromEntries(names.map((name) => [name, [sha]])) }), { mode: 0o600 });
  setWorkspaceSettings(s, { release_repositories: ['example/app'] });
  const state = () => readEvidence(path, now, workspaceSettings(s).release_repositories).state;
  proof('example/app'); assert.equal(state(), 'current');
  proof('example/app', 'example/more'); assert.equal(state(), 'failed');
  proof('example/more'); assert.equal(state(), 'failed');
  proof('example/app'); setWorkspaceSettings(s, { release_repositories: undefined }); assert.equal(state(), 'missing');
  for (const wrong of [[], ['app'], ['example/app', 'example/app'], ['Example/App'], 'example/app'])
    assert.throws(() => setWorkspaceSettings(s, { release_repositories: wrong }), /release_repositories lists/);
});

test('the release timer reads any service and its clones from the environment', () => {
  const path = '/tmp/release.json';
  const own = named({ RELEASE_EVIDENCE: path, RELEASE_HEALTH: 'https://example.com/health', RELEASE_CLONES: 'Example/App=/a, example/web=/b,example/api=/c' });
  assert.deepEqual([own.address, Object.keys(own.clones), own.clones['example/app']], ['https://example.com/health', ['example/app', 'example/web', 'example/api'], '/a']);
  assert.deepEqual(parseHealth('ok 20260102110000 abc1234 def5678 aaa1111\n', Object.keys(own.clones)), { 'example/app': 'abc1234', 'example/web': 'def5678', 'example/api': 'aaa1111' });
  assert.throws(() => parseHealth('ok 20260102110000 abc1234 def5678\n', Object.keys(own.clones)), /did not name a release/);
  const list = { RELEASE_CLONES: 'example/app=/a' }, health = { RELEASE_HEALTH: 'https://example.com/health' };
  for (const wrong of [{}, list, health, { ...list, RELEASE_HEALTH: 'http://example.com' }, { ...health, RELEASE_CLONES: 'app=/a' }, { ...health, RELEASE_CLONES: 'example/app=/a,example/app=/b' }])
    assert.throws(() => named({ RELEASE_EVIDENCE: path, ...wrong }), /RELEASE_/, JSON.stringify(wrong));
});

test('the names are set and taken back on the command line, by a human only', (t) => {
  const { run } = fixture(t, ['keeper']), set = (...args) => run('human', 'workspace', 'set', ...args, '--json');
  const done = set('--assistant', 'keeper', '--categories', 'api=build,ops', '--release-repositories', 'Example/App,example/web', '--remote-repository', 'example/queue'); assert.equal(done.status, 0, done.stderr);
  const settings = JSON.parse(done.stdout);
  assert.deepEqual([settings.assistant, settings.categories, settings.release_repositories, settings.remote_repository], ['keeper', { api: 'build', ops: 'plain' }, ['example/app', 'example/web'], 'example/queue']);
  assert.notEqual(run('a', 'workspace', 'set', '--assistant', 'a').status, 0);
  assert.equal(run('a', 'add', 'Mine', '--category', 'api').status, 0);
  const back = JSON.parse(set('--assistant', 'none', '--categories', 'default', '--release-repositories', 'none', '--remote-repository', 'none').stdout);
  assert.deepEqual([back.assistant, back.categories, back.release_repositories, back.remote_repository], [undefined, undefined, undefined, undefined]);
  assert.match(run('a', 'add', 'Mine', '--category', 'api').stderr, /Unknown category api; use one of: engine/);
});
