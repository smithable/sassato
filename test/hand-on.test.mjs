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

const cli = resolve('bin/sassato.js');

function fixture(t, states, repositories = { app: 'example/app' }) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-hand-on-')), db = join(dir, 'state.db');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  setWorkspaceSettings(s, { pull_repositories: repositories }); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const states = ${JSON.stringify(states)}, state = states[process.argv[6] + '#' + process.argv[4]] ?? states[process.argv[4]];
if (!state) process.exit(1);
console.log(JSON.stringify({ state, mergedAt: state === 'MERGED' ? '2026-01-02T03:04:05Z' : null, closedAt: state === 'OPEN' ? null : '2026-01-02T03:04:05Z' }));
`);
  chmodSync(join(dir, 'gh'), 0o755);
  s.run('INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)', s.ws, 'sender', 'agent');   // T2819: a send about a task the sender owns or closed is not held, so the tasks' owner is not the default sender
  const run = (args, as = 'sender') => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: dir, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' }
  });
  return { s, run, sent: () => s.all('SELECT * FROM messages').length };
}

test('a mail about a closed task, or one whose pull request is merged, is held once; the repeat goes', t => {
  const f = fixture(t, { 12: 'MERGED' });
  const task = tasks.addTask(f.s, { title: 'Move the app change', owner: 'builder' });
  tasks.noteTask(f.s, task.id, 'Opened app#12 for it');
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  let out = f.run(['send', 'worker', 'Please carry on with it', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /example\/app#12: MERGED 2026-01-02/);
  assert.match(out.stderr, /last note \(builder/);
  assert.match(out.stderr, /--seen-pr 12/);
  assert.equal(f.sent(), 0);
  out = f.run(['send', 'worker', 'Please carry on with it', '--re', task.id, '--seen-pr', '12']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 1);
  tasks.takeTask(f.s, task.id); tasks.doneTask(f.s, task.id);
  out = f.run(['send', 'worker', 'And again', '--re', task.id, '--seen-pr', '12']);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /the task is closed/);
  assert.match(out.stderr, /--seen-closed/);
  out = f.run(['send', 'worker', 'And again', '--re', task.id, '--seen-pr', '12', '--seen-closed']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 2);
});

test('a handoff is held the same way; mail to the owner, to a human or about open work is not', t => {
  const f = fixture(t, { 12: 'MERGED', 13: 'OPEN' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const merged = tasks.addTask(f.s, { title: 'Move app#12', owner: 'builder' });
  const open = tasks.addTask(f.s, { title: 'Move app#13', owner: 'builder' });
  let out = f.run(['handoff', merged.id, 'worker', 'Yours now'], 'builder');
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /--seen-pr 12/);
  out = f.run(['handoff', merged.id, 'worker', 'Yours now', '--seen-pr', '12'], 'builder');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.run(['send', 'alice', 'Question about it', '--re', merged.id]).status, 0);
  assert.equal(f.run(['send', 'worker', 'Take a look', '--re', open.id]).status, 0);
  assert.equal(f.run(['send', 'builder', 'A note to myself', '--re', merged.id], 'builder').status, 0);
});

test('a human among the recipients does not excuse an agent beside it, nor does "all"; a closed task shows both flags at once', t => {
  const f = fixture(t, { 12: 'MERGED' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Move app#12', owner: 'builder' });
  let out = f.run(['send', 'alice,worker', 'Both of you', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  out = f.run(['send', 'all', 'Everyone', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.equal(f.sent(), 0);
  tasks.takeTask(f.s, task.id); tasks.doneTask(f.s, task.id);
  out = f.run(['send', 'worker', 'Late', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /--seen-closed --seen-pr 12/);
});

test('a mail names the state and last note of each task number in its text, a finished one said plainly first (T2158)', t => {
  const f = fixture(t, {});
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const base = tasks.addTask(f.s, { title: 'The task the mail is about', owner: 'builder' });
  const finished = tasks.addTask(f.s, { title: 'Already merged work', owner: 'builder' });
  tasks.noteTask(f.s, finished.id, 'Merged as a pull request on main');
  tasks.takeTask(f.s, finished.id); tasks.doneTask(f.s, finished.id);
  const open = tasks.addTask(f.s, { title: 'Still open work' });
  const text = `Please see ${finished.id} and ${open.id}, and ${base.id} too, not T9999`;
  const held = f.run(['send', 'worker', text, '--re', base.id]);
  assert.equal(held.status, 4, held.stderr);
  assert.match(held.stderr, new RegExp(`Not sent: the text names a task that is closed[^]*${finished.id} is done; last note \\(builder[^]*--seen-closed`));
  assert.doesNotMatch(held.stderr, new RegExp(`${open.id} is open`));
  assert.equal(f.sent(), 0);
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'helper', 'agent');
  const toOwner = f.run(['send', 'builder', text, '--re', base.id], 'helper');
  assert.equal(toOwner.status, 0, toOwner.stderr);
  assert.equal(f.sent(), 1, 'a mail to the closed task\'s own owner is not held');
  const out = f.run(['send', 'worker', text, '--re', base.id, '--seen-closed']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, new RegExp(`the mail names ${finished.id}, which is DONE: ${finished.id} is done; last note \\(builder`));
  assert.match(out.stderr, new RegExp(`the mail names ${open.id} is open; no notes`));
  assert.equal(out.stderr.split(base.id + ' is').length, 2, 'the --re task is shown once, by its own line');
  assert.doesNotMatch(out.stderr, /T9999/);
  const many = Array.from({ length: 7 }, (_, i) => tasks.addTask(f.s, { title: `Extra ${i}` }).id);
  const capped = f.run(['send', 'worker', `Look at ${many.join(' ')}`]);
  assert.equal(capped.status, 0, capped.stderr);
  assert.equal((capped.stderr.match(/the mail names/g) ?? []).length, 5);
  assert.equal(f.sent(), 3);
});

test('a closed task past the fifth named, or beside a closed --re task, is held with the rest (T2166)', t => {
  const f = fixture(t, {});
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const open = Array.from({ length: 5 }, (_, i) => tasks.addTask(f.s, { title: `Open ${i}`, owner: 'builder' }).id);
  const shut = id => { tasks.takeTask(f.s, id); tasks.doneTask(f.s, id); };
  const sixth = tasks.addTask(f.s, { title: 'Closed sixth', owner: 'builder' }); shut(sixth.id);
  let out = f.run(['send', 'worker', `See ${open.join(' ')} ${sixth.id}`]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, new RegExp(`${sixth.id} is done`));
  const re = tasks.addTask(f.s, { title: 'Closed re', owner: 'builder' }); shut(re.id);
  out = f.run(['send', 'worker', `See ${sixth.id}`, '--re', re.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, new RegExp(`${re.id} is done[^]*${sixth.id} is done`), 'both closures shown before the repeat');
  assert.equal(f.sent(), 0);
  out = f.run(['send', 'worker', `See ${sixth.id}`, '--re', re.id, '--seen-closed']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 1);
});

test('a merged pull request named only by the task does not hold a mail that names an open one (T2179)', t => {
  const f = fixture(t, { 12: 'MERGED', 13: 'OPEN' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Fault caused by app#12', owner: 'builder' });
  let out = f.run(['send', 'worker', 'Please look at app#13', '--re', task.id]);
  assert.equal(out.status, 0, out.stderr);
  out = f.run(['send', 'worker', 'Please look at it', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /--seen-pr 12/);
  out = f.run(['send', 'worker', 'Please look at app#12 and app#13', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /--seen-pr 12/);
  assert.equal(f.sent(), 1);
});

test('a bare number in a mail takes its repository from the task it is about, not the default (T2200)', t => {
  const f = fixture(t, { 'example/app#755': 'MERGED', 'example/cloud#755': 'OPEN' }, { '#': 'example/app', cloud: 'example/cloud' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Fix in cloud', owner: 'builder' });
  let out = f.run(['send', 'worker', 'Please read #755', '--re', task.id]);
  assert.equal(out.status, 0, out.stderr);
  const byUrl = tasks.addTask(f.s, { title: 'See https://github.com/example/cloud/pull/12', owner: 'builder' });
  out = f.run(['send', 'worker', 'Please read #755', '--re', byUrl.id]);
  assert.equal(out.status, 0, out.stderr);
  const other = tasks.addTask(f.s, { title: 'Fix elsewhere', owner: 'builder' });
  out = f.run(['send', 'worker', 'Please read #755', '--re', other.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /example\/app#755: MERGED/);
});

test('the open pull request a mail names is looked up before nine higher-numbered merged ones from the task (T2223)', t => {
  const merged = Object.fromEntries([101, 102, 103, 104, 105, 106, 107, 108, 109].map(n => [n, 'MERGED']));
  const f = fixture(t, { ...merged, 5: 'OPEN' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Background app#101 app#102 app#103 app#104 app#105 app#106 app#107 app#108 app#109', owner: 'builder' });
  const out = f.run(['send', 'worker', 'Please look at app#5', '--re', task.id]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 1);
});

test('a hold says where each pull request was named: by the mail, or by the task\'s own text (T2246)', t => {
  const f = fixture(t, { 12: 'MERGED' });
  const task = tasks.addTask(f.s, { title: 'Move the app change', owner: 'builder' });
  tasks.noteTask(f.s, task.id, 'Opened app#12 for it');
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  let out = f.run(['send', 'worker', 'A mail that names no pull request', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, new RegExp(`MERGED 2026-01-02 \\(named by ${task.id}'s text\\)`));
  out = f.run(['send', 'worker', 'See app#12', '--re', task.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /MERGED 2026-01-02 \(named by this mail\)/);
});

test("an outsider's aside note naming a merged pull request holds nothing (T2273)", t => {
  const f = fixture(t, { 12: 'MERGED' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Move the app change', owner: 'builder' });
  f.s.actor = 'worker'; tasks.noteTask(f.s, task.id, 'By the way, app#12 is related'); f.s.actor = 'builder';
  const out = f.run(['send', 'worker', 'Please carry on with it', '--re', task.id]);
  assert.equal(out.status, 0, out.stderr);
  // The note itself is read once before a question (T2296); the pull request it names asks for nothing.
  assert.equal(f.run(['ask-human', task.id, 'Go on?', '--for', 'alice', '--seen-notes'], 'builder').status, 0);
});

test('a send --re a task the sender owns or closed is delivered with a note line per closed task or merged pull request; another sender, a send without --re and a handoff are held as before (T2819)', t => {
  const f = fixture(t, { 12: 'MERGED' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const gone = tasks.addTask(f.s, { title: 'Old run', owner: 'builder' });
  tasks.takeTask(f.s, gone.id); tasks.doneTask(f.s, gone.id);
  const mine = tasks.addTask(f.s, { title: 'Move app#12', owner: 'builder' });
  const text = `Result: ${gone.id} is done, app#12 is merged`;
  // another sender: held as before, nothing sent
  let out = f.run(['send', 'worker', text, '--re', mine.id]);
  assert.equal(out.status, 4, out.stderr); assert.equal(f.sent(), 0);
  // the owner: delivered, one note line each
  out = f.run(['send', 'worker', text, '--re', mine.id], 'builder');
  assert.equal(out.status, 0, out.stderr); assert.equal(f.sent(), 1);
  assert.match(out.stderr, new RegExp(`Note: ${gone.id} is closed \\(done\\)`));
  assert.match(out.stderr, /Note: PR example\/app#12 is merged/);
  // no --re: still held
  out = f.run(['send', 'worker', text], 'builder');
  assert.equal(out.status, 4, out.stderr); assert.equal(f.sent(), 1);
  // the one who closed it, not its owner any more: delivered
  const handed = tasks.addTask(f.s, { title: 'Move app#12 again', owner: 'builder' });
  tasks.takeTask(f.s, handed.id); tasks.doneTask(f.s, handed.id);
  f.s.run('UPDATE tasks SET owner=? WHERE workspace_id=? AND id=?', 'worker', f.s.ws, Number(String(handed.id).replace(/^T/, '')));
  out = f.run(['send', 'worker', 'Merged, done', '--re', handed.id], 'builder');
  assert.equal(out.status, 0, out.stderr); assert.match(out.stderr, new RegExp(`Note: ${handed.id} is closed \\(done\\)`)); assert.equal(f.sent(), 2);
  // a handoff of the owner's task is held as before
  out = f.run(['handoff', mine.id, 'worker', 'Yours now'], 'builder');
  assert.equal(out.status, 4, out.stderr); assert.match(out.stderr, /--seen-pr 12/);
  // --seen-closed still accepted
  out = f.run(['send', 'worker', text, '--seen-closed'], 'builder');
  assert.equal(out.status, 0, out.stderr);
});
