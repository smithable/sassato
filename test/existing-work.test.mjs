import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import * as tasks from '../dist/tasks.js';

// T3835: a worker redid a task whose open pull request, made on another machine, stood only in its notes.
const cli = resolve('bin/sassato.js');
const pull = (number, over = {}) => ({ number, title: 'Work', body: '', headRefName: `pc2/${number}`, isCrossRepository: false, author: { login: 'pc2' }, commits: { nodes: (over.messages ?? ['work']).map(message => ({ commit: { message } })) }, ...over });

/** A gh whose open pull requests are `open` (repository to list; null: cannot be read). It takes the database's write lock as it answers, which fails while the caller has a transaction open. */
function fixture(t, open, { repositories = { app: 'example/app' }, broken = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-existing-')), db = join(dir, 'state.db'), calls = join(dir, 'calls');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  setWorkspaceSettings(s, { pull_repositories: repositories }); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs'), query = process.argv.at(-1);
const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(db)});
let lock = 'free'; try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); } catch { lock = 'held'; }
fs.appendFileSync(${JSON.stringify(calls)}, lock + '\\n');
${broken}
const open = ${JSON.stringify(open)}, data = {}; let failed = false;
for (const [, alias, owner, name] of query.matchAll(/(r\\d+):repository\\(owner:"([^"]+)",name:"([^"]+)"\\)/g)) {
  const found = open[owner + '/' + name]; failed ||= !found;
  data[alias] = found ? { pullRequests: { pageInfo: { hasNextPage: false }, nodes: found } } : null;
}
console.log(JSON.stringify({ data })); process.exitCode = failed ? 1 : 0;
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const run = (args, path = dir) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: path, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' }
  });
  const take = (id, path) => { const done = run(['take', id, '--json'], path); assert.equal(done.status, 0, done.stderr); return { ...JSON.parse(done.stdout), stderr: done.stderr }; };
  return { s, dir, run, take, asked: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}
const room = ['--load', '0', '--mem', '99999'];

test('an unowned task under way on another PC: take and pick name its open pull request, and take its last two notes', t => {
  const open = [];
  const f = fixture(t, { 'example/app': open });
  const task = tasks.addTask(f.s, { title: 'Wide pictures' });
  for (const note of ['first', 'second: app#43 is open', 'third\nline']) tasks.noteTask(f.s, task.id, note);
  // Rewritten with the task's number in it, as the other PC's commits have it.
  const g = readFileSync(join(f.dir, 'gh'), 'utf8');
  const list = [pull(43), pull(44, { messages: ['start', `Wide\n\nTask: ${task.id}\nCo-Authored-By: x`] }), pull(45, { messages: [`Task: ${task.id}9`], body: `Not ${task.id}` })];
  writeFileSync(join(f.dir, 'gh'), g.replace('{"example/app":[]}', JSON.stringify({ 'example/app': list })));
  const picked = f.run(['pick', ...room]);
  assert.match(picked.stdout, /ALREADY OPEN: PR example\/app#44 \(carries the task\), example\/app#43 \(named in its text\)$/m);
  const taken = f.take(task.id);
  assert.equal(taken.status, 'doing');
  assert.deepEqual(taken.recent_notes.map(row => [row.actor, row.note]), [['builder', 'third line'], ['builder', 'second: app#43 is open']]);
  assert.deepEqual(taken.open_pulls.map(row => [row.pull, row.found, row.author]), [['example/app#44', 'carries the task', 'pc2'], ['example/app#43', 'named in its text', 'pc2']]);
  assert.equal(taken.pulls_unchecked, undefined);
  assert.match(taken.stderr, new RegExp(`PR example/app#44 is open and carries ${task.id} \\(branch pc2/44, by pc2\\)`));
  // One question each, and neither inside a transaction.
  assert.deepEqual(f.asked(), ['free', 'free']);
});

test('a title, a branch and a description carry a task too; a fork\'s do not', t => {
  const f = fixture(t, { 'example/app': [pull(1, { title: 'Fix (T1)' }), pull(2, { headRefName: 'pc2/t1-fix' }), pull(3, { body: 'Text\n\nTask: T7, T1' }), pull(4, { title: 'T1', isCrossRepository: true }), pull(5, { title: 'T12 and XT1' })] });
  assert.equal(tasks.addTask(f.s, { title: 'Fix' }).id, 'T1');
  assert.deepEqual(f.take('T1').open_pulls.map(row => row.pull), ['example/app#3', 'example/app#2', 'example/app#1']);
});

test('a closed or merged pull request is not named, and none is told from not checked', t => {
  const f = fixture(t, { 'example/app': [pull(50)] });
  const task = tasks.addTask(f.s, { title: 'After app#49' });
  const picked = f.run(['pick', ...room]).stdout;
  assert.doesNotMatch(picked, /ALREADY OPEN|not checked/);
  const taken = f.take(task.id);
  assert.deepEqual(taken.open_pulls, []);
  assert.equal(taken.pulls_unchecked, undefined);
  assert.equal(taken.recent_notes, undefined);
  assert.equal(taken.stderr, '');
});

test('a lookup that gives nothing never fails the take or the pick, and says so', t => {
  for (const [broken, path] of [['process.exit(4);', undefined], ["console.log('not JSON'); process.exit(0);", undefined], ['', '/nowhere']]) {
    const f = fixture(t, { 'example/app': [] }, { broken });
    const task = tasks.addTask(f.s, { title: 'See app#12' });
    assert.match(f.run(['pick', ...room], path).stdout, /\nOpen pull requests not checked in example\/app$/m);
    const taken = f.take(task.id, path);
    assert.equal(taken.status, 'doing');
    assert.deepEqual(taken.pulls_unchecked, ['example/app']);
    assert.match(taken.stderr, /open pull requests not checked in example\/app/);
  }
});

test('one repository that cannot be read leaves the others\' answers', t => {
  const f = fixture(t, { 'example/app': [pull(6, { title: 'T1' })], 'example/tools': null }, { repositories: { app: 'example/app', tools: 'example/tools' } });
  tasks.addTask(f.s, { title: 'Both' });
  const taken = f.take('T1');
  assert.deepEqual(taken.open_pulls.map(row => row.pull), ['example/app#6']);
  assert.deepEqual(taken.pulls_unchecked, ['example/tools']);
});

test('with no repository set or named, nothing is asked', t => {
  const f = fixture(t, {}, { repositories: {} });
  tasks.addTask(f.s, { title: 'Plain' });
  f.run(['pick', ...room]);
  const taken = f.take('T1');
  assert.equal('open_pulls' in taken, false);
  assert.deepEqual(f.asked(), []);
});

test('many repositories named in the notes: the lists stay short, and say how many were left out', t => {
  // One configured and 40 named over several notes: 16 are asked, the rest are not.
  const names = Array.from({ length: 40 }, (_, n) => `other/r${n}`);
  const setup = broken => {
    const f = fixture(t, Object.fromEntries(['example/app', ...names].map(name => [name, name === 'example/app' ? Array.from({ length: 8 }, (_, n) => pull(n + 1, { title: 'T1' })) : []])), { broken });
    const task = tasks.addTask(f.s, { title: 'Many' });
    for (let n = 0; n < 40; n += 10) tasks.noteTask(f.s, task.id, names.slice(n, n + 10).map(name => `${name}#1`).join(', '));
    return f;
  };
  for (const [broken, left] of [['', 25], ['process.exit(4);', 41]]) {
    const f = setup(broken), json = JSON.parse(f.run(['pick', ...room, '--json']).stdout), plain = f.run(['pick', ...room]).stdout, taken = f.take('T1');
    for (const each of [json, taken]) {
      assert.equal(each.pulls_unchecked.length, 5);
      assert.equal(each.pulls_unchecked_omitted, left - 5);
    }
    for (const said of [plain, taken.stderr]) {
      assert.match(said, new RegExp(`not checked in (?:[^,\\n]+, ){4}[^,\\n]+ and ${left - 5} more$`, 'm'));
      assert.ok(said.length < 2000);
    }
    const pulls = broken ? [0, undefined] : [5, 3];
    for (const each of [json.picked[0], taken]) assert.deepEqual([each.open_pulls.length, each.open_pulls_omitted], pulls);
    if (!broken) { assert.match(plain, /ALREADY OPEN: PR .* and 3 more$/m); assert.match(taken.stderr, /Note: and 3 more open pull requests for T1/); }
  }
});
