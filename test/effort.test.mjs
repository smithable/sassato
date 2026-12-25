import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, updateTask } from '../dist/tasks.js';
import { pick, renderPick } from '../dist/pick.js';
import { fixtureConfig, stripPickSql, stripStatsSql } from './fixtures/team.mjs';

// T2848: a task may name an effort level; unset means the model's default.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-effort-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db');
  const init = new Store(db, 'human', { create: true }); initWorkspace(init, 'team', fixtureConfig); init.close();
  const store = role => { const x = new Store(db, role); x.use('team'); t.after(() => { try { x.close(); } catch {} }); return x; };
  return { db, store };
}
const room = { load: 0.5, mem: 8000 };

test('effort: set on add and update, cleared with null, refused when unknown; unset reads null', t => {
  const s = fixture(t).store('human');
  const a = addTask(s, { title: 'plain' }), b = addTask(s, { title: 'deep', effort: 'xhigh' });
  assert.equal(a.effort, null); assert.equal(b.effort, 'xhigh');
  const u = updateTask(s, a.id, { version: a.version, effort: 'low' });
  assert.equal(u.effort, 'low');
  assert.equal(updateTask(s, a.id, { version: u.version, effort: null }).effort, null);
  assert.throws(() => addTask(s, { title: 'x', effort: 'huge' }), /--effort takes low, medium, high, xhigh, max/);
  assert.throws(() => updateTask(s, a.id, { version: u.version + 1, effort: 'huge' }), /--effort takes/);
});

test('pick prints the effort after the class when set and nothing when unset; --json carries effort or null', t => {
  const f = fixture(t), s = f.store('human');
  const withEffort = addTask(s, { title: 'with', priority: 60, needs: 'standard', effort: 'high' }), plain = addTask(s, { title: 'plain' });
  const r = pick(s, { ...room, slots: 2 });
  assert.deepEqual(r.picked.map(p => [p.task, p.effort]), [[withEffort.id, 'high'], [plain.id, null]]);
  const lines = renderPick(r).split('\n');
  assert.match(lines[0], /^T\d+ standard high new worker: with /);
  assert.match(lines[1], /^T\d+ standard new worker: plain /);
});

test('the command line: add and update take --effort, none clears it, show and pick print it', t => {
  const f = fixture(t);
  const env = { ...process.env, SASSATO_DB: f.db, SASSATO_WORKSPACE: 'team', SASSATO_ROLE: 'human' };
  const run = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args], { env, encoding: 'utf8' });
  const added = run('add', 'with effort', '--effort', 'medium', '--json'); assert.equal(added.status, 0, added.stderr);
  const { id, version } = JSON.parse(added.stdout);
  assert.equal(JSON.parse(run('show', id, '--json').stdout).effort, 'medium');
  const picked = run('pick', '--load', '0', '--mem', '8000'); assert.match(picked.stdout, / standard medium new worker: with effort /);
  const bad = run('update', id, '--expect', String(version), '--effort', 'huge'); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /--effort takes/);
  const cleared = run('update', id, '--expect', String(version), '--effort', 'none', '--json'); assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(run('pick', '--load', '0', '--mem', '8000', '--json').stdout).picked[0].effort, null);
});

test('migration 33: a task from a v32 database reads effort null', t => {
  const f = fixture(t), s = f.store('human');
  const old = addTask(s, { title: 'old' });
  s.db.exec(stripStatsSql + 'ALTER TABLE tasks DROP COLUMN effort; DELETE FROM schema_migrations WHERE version=33; PRAGMA user_version=32;'); s.close();
  const s2 = f.store('human');
  assert.equal(s2.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.equal(updateTask(s2, old.id, { version: old.version, title: 'old still' }).effort, null);
});
