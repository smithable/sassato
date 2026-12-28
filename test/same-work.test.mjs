import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import * as tasks from '../dist/tasks.js';

// states: a pull request's number to its state, or to [state, branch, body].
function fixture(t, states = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-same-work-')), db = join(dir, 'state.db');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  for (const role of ['lead', 'first', 'second', 'relay', 'third']) s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,'agent')", s.ws, role);
  setWorkspaceSettings(s, { pull_repositories: { app: 'example/app' }, guard_relays: ['relay'] });
  s.actor = 'lead';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const found = ${JSON.stringify(states)}[process.argv[4]];
if (!found) process.exit(1);
const [state, headRefName, body] = [found].flat();
console.log(JSON.stringify({ state, mergedAt: null, closedAt: null, headRefName, body }));
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const run = (args, as = 'lead') => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: dir, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' }
  });
  const held = (args, pattern, as) => { const out = run(args, as); assert.equal(out.status, 4, out.stderr + out.stdout); assert.match(out.stderr, pattern); return out.stderr; };
  const goes = (args, as) => { const out = run(args, as); assert.equal(out.status, 0, out.stderr); };
  return { s, held, goes, count: (table) => s.all(`SELECT * FROM ${table}`).length };
}

test('an add naming the run another session works on is held once; --seen-tasks repeats it', t => {
  const f = fixture(t);
  const red = tasks.addTask(f.s, { title: 'Red full check', body: 'https://github.com/example/app/actions/runs/47450283845 failed', owner: 'first' });
  const args = ['add', 'Fix the walk (run 47450283845)', '--for', 'second'];
  const message = f.held(args, /Not added: another session's open task names the same thing/);
  assert.match(message, new RegExp(`${red.id} \\(first, open\\) names run 47450283845; no notes: Red full check`));
  assert.match(message, new RegExp(`--seen-tasks ${red.id}\\b`));
  assert.equal(f.count('tasks'), 1);
  f.goes([...args, '--seen-tasks', red.id]);
  assert.equal(f.count('tasks'), 2);
});

test('a file path matches in the last note; task numbers, other paths, URLs and closed tasks do not', t => {
  const f = fixture(t);
  const other = tasks.addTask(f.s, { title: 'Walk work after T900', owner: 'first' });
  tasks.noteTask(f.s, other.id, 'Editing scripts/walk.mjs now');
  f.goes(['add', 'Read T900 and docs/walk.md', '--for', 'second']);
  f.goes(['add', 'See https://example.test/scripts/walk.mjs and ~/scripts/walk.mjs', '--for', 'second']);
  const message = f.held(['add', 'Change ./scripts/walk.mjs.', '--for', 'second'], /names scripts\/walk\.mjs; last note \(lead, [0-9-]+\): Editing/);
  assert.match(message, new RegExp(`--seen-tasks ${other.id}\\b`));
  f.s.actor = 'first'; tasks.takeTask(f.s, other.id); tasks.doneTask(f.s, other.id);
  f.goes(['add', 'Change scripts/walk.mjs again', '--for', 'second']);
});

test('a pull request matches only while it is open, and not when it cannot be looked up', t => {
  const f = fixture(t, { 12: 'OPEN', 13: 'MERGED', 15: 'OPEN' });
  for (const n of [12, 13, 14]) tasks.addTask(f.s, { title: `Work on app#${n}`, owner: 'first' });
  f.goes(['add', 'Follow app#13', '--for', 'second']);
  f.goes(['add', 'Follow app#14', '--for', 'second']);
  f.held(['add', 'Follow app#12', '--for', 'second'], /names example\/app#12;/);
  const both = tasks.addTask(f.s, { title: 'Edit src/c.ts for app#15', owner: 'first' });
  f.s.run("UPDATE tasks SET status='review' WHERE id=?", Number(both.id.slice(1)));
  f.held(['add', 'src/c.ts and app#15', '--for', 'second'], new RegExp(`${both.id} \\(first, review\\) names src/c\\.ts, example/app#15;`));
});

test('not held: the sender or recipient holding it, a human or relay recipient, a human sender', t => {
  const f = fixture(t);
  tasks.addTask(f.s, { title: 'Change src/a.ts', owner: 'first' });
  tasks.addTask(f.s, { title: 'Change src/b.ts', owner: 'lead' });
  f.goes(['add', 'More of src/a.ts', '--for', 'first']);
  f.goes(['add', 'Again src/a.ts', '--for', 'second', '--owner', 'first']);
  f.goes(['add', 'Keep src/a.ts.bak', '--for', 'second']);
  f.goes(['add', 'More of src/b.ts', '--for', 'second']);
  f.goes(['add', 'Look at src/a.ts', '--for', 'alice']);
  f.goes(['add', 'Tell of src/a.ts', '--for', 'relay']);
  f.goes(['add', 'Do src/a.ts', '--for', 'second'], 'alice');
});

test('a mail about a task and a handoff are held the same way; three are shown, all are named', t => {
  const f = fixture(t);
  const theirs = [1, 2, 3, 4].map(n => tasks.addTask(f.s, { title: `Part ${n} of src/a.ts`, owner: 'first' }));
  const mine = tasks.addTask(f.s, { title: 'Something else', owner: 'lead' });
  f.goes(['send', 'second', 'What do you think of src/a.ts?']);
  f.goes(['send', 'first', 'About src/a.ts', '--re', mine.id]);
  const message = f.held(['send', 'second', 'Please take src/a.ts', '--re', mine.id], /Not sent: another session/);
  assert.equal(message.match(/\(first, open\)/g).length, 3);
  assert.match(message, /and 1 more/);
  const flag = theirs.map(task => task.id).join(',');
  assert.match(message, new RegExp(`--seen-tasks ${flag}\\b`));
  f.goes(['send', 'second', 'Please take src/a.ts', '--re', mine.id, '--seen-tasks', flag]);
  f.held(['handoff', mine.id, 'second', 'It touches src/a.ts'], /Not handed on: another session/);
  f.goes(['handoff', mine.id, 'second', 'It touches src/a.ts', '--seen-tasks', flag]);
});

test('a pull request that says which task it is for is only that task\'s work: a place in a merge line holds nothing (T6294)', t => {
  const f = fixture(t, { 21: ['OPEN', 'first/t1', ''], 22: ['OPEN', 'first/work', 'Mends it.\n\nTask: T1'], 23: ['OPEN', 'first/t2', 'Task: T1'], 24: ['OPEN', 'first/part1', 'See T2.'] });
  const own = tasks.addTask(f.s, { title: 'The work itself: app#21, app#22, app#23', owner: 'first' });
  assert.equal(own.id, 'T1');
  tasks.addTask(f.s, { title: 'Merges after app#21, app#22, app#23, app#24', owner: 'second' });
  for (const n of [21, 22, 23]) {
    const said = f.held(['add', `Look at app#${n}`, '--for', 'third'], new RegExp(`T1 \\(first, open\\) names example/app#${n};`));
    assert.doesNotMatch(said, /T2 \(/);
    f.goes(['add', `Look at app#${n}`, '--for', 'third', '--seen-tasks', 'T1']);
  }
  for (const place of ['Merges after app#11 and app#22.', 'Text only (in the queue behind app#22)']) {
    const task = tasks.addTask(f.s, { title: place, owner: 'second' });
    assert.doesNotMatch(f.held(['add', 'Look at app#22', '--for', 'third'], /T1 \(first, open\)/), /\(second,/, place);
    f.s.run("UPDATE tasks SET status='dropped' WHERE id=?", Number(task.id.slice(1)));
  }
  // Work on it is still a clash, whichever task the pull request says it is for.
  tasks.addTask(f.s, { title: 'Mend the lint error of app#21', owner: 'second' });
  assert.match(f.held(['add', 'Look at app#21', '--for', 'third'], /T1 \(first, open\)/), /T\d+ \(second, open\) names example\/app#21; no notes: Mend/);
  for (const work of ['After CI passes, fix app#22', 'Once green, app#22 gets its text mended', 'Merges after app#22. Then the docs of app#22', 'Merges after app#22, then fix app#22', 'Look after app#22', 'After app#22 fails CI, fix it', 'Merges after app#22 is mended here']) {
    const task = tasks.addTask(f.s, { title: work, owner: 'second' });
    assert.match(f.held(['add', 'Look at app#22', '--for', 'third'], /T1 \(first, open\)/), new RegExp(`${task.id} \\(second, open\\)`), work);
    f.s.run("UPDATE tasks SET status='dropped' WHERE id=?", Number(task.id.slice(1)));
  }
  // One that names no task is anybody's, as before.
  f.held(['add', 'Look at app#24', '--for', 'third'], /T2 \(second, open\) names example\/app#24;/);
});
