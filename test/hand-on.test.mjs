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

test('a mail about a closed task is held once, also with --needs-reply; a merged pull request alone holds nothing and is told after sending (T3756)', t => {
  const f = fixture(t, { 12: 'MERGED' });
  const task = tasks.addTask(f.s, { title: 'Move the app change', owner: 'builder' });
  tasks.noteTask(f.s, task.id, 'Opened app#12 for it');
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  // A notice that names the merged source of the work (one that asks for a review of an open task is T3803's to stop).
  let out = f.run(['send', 'worker', 'Is the follow-up of app#12 named right?', '--re', task.id, '--needs-reply']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /Note: PR example\/app#12 is merged\n/);
  assert.equal(f.sent(), 1);
  tasks.takeTask(f.s, task.id); tasks.doneTask(f.s, task.id);
  for (const extra of [[], ['--needs-reply'], ['--seen-pr', '12']]) {
    out = f.run(['send', 'worker', 'And again', '--re', task.id, ...extra]);
    assert.equal(out.status, 4, out.stderr);
    assert.match(out.stderr, /the task is clos(ed|ing)/);
    assert.match(out.stderr, /last note \(builder/);
    assert.match(out.stderr, new RegExp(`--seen-closed ${task.id}`));
  }
  assert.equal(f.sent(), 1);
  out = f.run(['send', 'worker', 'And again', '--re', task.id, '--seen-closed']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 2);
});

test('a handoff over a merged pull request goes; mail to the owner, to a human or about open work is not held', t => {
  const f = fixture(t, { 12: 'MERGED', 13: 'OPEN' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const merged = tasks.addTask(f.s, { title: 'Main broke with app#12', owner: 'builder' });
  const open = tasks.addTask(f.s, { title: 'Move app#13', owner: 'builder' });
  const out = f.run(['handoff', merged.id, 'worker', 'Yours now'], 'builder');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.run(['send', 'alice', 'Question about it', '--re', merged.id]).status, 0);
  assert.equal(f.run(['send', 'worker', 'Take a look', '--re', open.id]).status, 0);
  assert.equal(f.run(['send', 'builder', 'A note to myself', '--re', merged.id], 'builder').status, 0);
});

test('a human among the recipients does not excuse an agent beside it, nor does "all"', t => {
  const f = fixture(t, {});
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Move it', owner: 'builder' });
  tasks.takeTask(f.s, task.id); tasks.doneTask(f.s, task.id);
  for (const to of ['alice,worker', 'all']) {
    const out = f.run(['send', to, 'Late', '--re', task.id]);
    assert.equal(out.status, 4, out.stderr);
  }
  assert.equal(f.sent(), 0);
  assert.equal(f.run(['send', 'alice', 'Late', '--re', task.id]).status, 0);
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
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'helper', 'agent');
  const toOwner = f.run(['send', 'builder', text, '--re', base.id], 'helper');
  assert.equal(toOwner.status, 0, toOwner.stderr);
  assert.equal(f.sent(), 1);
  const out = f.run(['send', 'worker', text, '--re', base.id]);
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

test('a closed task a mail only mentions holds nothing; one it calls open or not started is held (T2166, T3756)', t => {
  const f = fixture(t, {});
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const open = Array.from({ length: 5 }, (_, i) => tasks.addTask(f.s, { title: `Open ${i}`, owner: 'builder' }).id);
  const shut = title => { const { id } = tasks.addTask(f.s, { title, owner: 'builder' }); tasks.takeTask(f.s, id); tasks.doneTask(f.s, id); return id; };
  const sixth = shut('Closed sixth'), seventh = shut('Closed seventh');
  let out = f.run(['send', 'worker', `See ${open.join(' ')} ${sixth}. ${open[0]} is still open.`]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, new RegExp(`Note: ${sixth} is closed \\(done\\)`), 'told past the fifth named too');
  for (const text of [`I see ${sixth} (B) still open, unstarted. Can it be a task today?`, `${sixth} and ${seventh} are not started`]) {
    out = f.run(['send', 'worker', text]);
    assert.equal(out.status, 4, out.stderr);
    assert.match(out.stderr, new RegExp(`Not sent: the text calls (a task|tasks) open[^]*${sixth} is done[^]*--seen-closed ${sixth}`));
  }
  assert.equal(f.sent(), 1);
  // Several numbers at once, each one shown named (T3756).
  out = f.run(['send', 'worker', `${sixth} and ${seventh} are not started`, '--seen-closed', sixth]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, new RegExp(`--seen-closed ${seventh}\\n`));
  for (const flag of [['--seen-closed', `${sixth},${seventh}`], [`--seen-closed=${sixth},${seventh}`], ['--seen-closed', sixth, '--seen-closed', seventh]]) {
    out = f.run(['send', 'worker', ...flag, `${sixth} and ${seventh} are not started`]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(f.s.get('SELECT body FROM messages ORDER BY id DESC LIMIT 1').body, `${sixth} and ${seventh} are not started`, 'the numbers are no words of the mail');
  }
});

test('only a plain claim that a task is open counts, for the tasks it is about (T3756)', () => {
  const said = { 'T1 is still open': [1], 'T1 is open.': [1], 'I see T1 (B) still open, unstarted.': [1], 'T1, T2 and T3 are not started': [1, 2, 3], 'T1 remains open': [1], 'Still open: T1, T2': [1, 2], 'T1 not yet started': [1],
    // Mixed tasks in one sentence.
    'T1 is done, T2 is still open': [2], 'T1 is merged and T2 and T3 are unstarted': [2, 3], 'T1 is still open after T2 closed': [1], 'After T1, T2 is open': [],
    // Denied, asked, conditional, in the past, or no claim.
    'T1 is not open': [], 'T1 is no longer open': [], 'T1 is not still open': [], 'Is T1 still open?': [], 'Check whether T1 is still open': [], 'If T1 is open, take it': [],
    'T1 was still open yesterday': [], 'When T1 was not started, we waited': [], 'T1 opened the door for T2': [], 'T1 is openly discussed': [], 'See T1. Still open questions remain': [] };
  for (const [text, ids] of Object.entries(said)) assert.deepEqual(tasks.calledOpen(text), ids, text);
});

test('a closing task is called closing, in a hold, a note and the line about a task (T3425, T3756)', t => {
  const f = fixture(t, {});
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const { id } = tasks.addTask(f.s, { title: 'Waits for its second session', owner: 'builder' });
  tasks.takeTask(f.s, id); tasks.doneTask(f.s, id);
  f.s.run("UPDATE tasks SET closing_since='2026-01-02T03:04:05.000Z' WHERE workspace_id=? AND id=?", f.s.ws, Number(id.slice(1)));
  const held = f.run(['send', 'worker', 'Please take it', '--re', id]);
  assert.equal(held.status, 4, held.stderr);
  assert.match(held.stderr, new RegExp(`the task is closing[^]*${id} is closing`));
  const claimed = f.run(['send', 'worker', `${id} is still open`]);
  assert.equal(claimed.status, 4, claimed.stderr);
  assert.match(claimed.stderr, new RegExp(`${id} is closing`));
  const told = f.run(['send', 'worker', `After ${id} comes the next`]);
  assert.equal(told.status, 0, told.stderr);
  assert.match(told.stderr, new RegExp(`which is CLOSING: ${id} is closing`));
  assert.match(told.stderr, new RegExp(`Note: ${id} is closing \\(done, not yet confirmed\\)`));
  assert.doesNotMatch(held.stderr + told.stderr, /is closed|is done|is DONE/);
});

test('--seen-pr takes several numbers, in one list or given again (T2591)', t => {
  const f = fixture(t, { 12: 'MERGED', 13: 'MERGED' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'After app#12 and app#13', owner: 'builder' });
  for (const flags of [['--seen-pr', '12,13'], ['--seen-pr', '12', '--seen-pr', '13']]) {
    const out = f.run(['send', 'worker', 'Carry on', '--re', task.id, ...flags]);
    assert.equal(out.status, 0, out.stderr);
    const asked = f.run(['ask-human', task.id, `Which way, ${flags.length}?`, '--for', 'alice', ...flags], 'builder');
    assert.equal(asked.status, 0, asked.stderr);
  }
  assert.equal(f.run(['send', 'worker', 'Carry on', '--re', task.id, '--seen-pr', '12,x']).status, 2);
});

test('a merged pull request named only by the task is not told beside an open one the mail names (T2179)', t => {
  const f = fixture(t, { 12: 'MERGED', 13: 'OPEN' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const task = tasks.addTask(f.s, { title: 'Fault caused by app#12', owner: 'builder' });
  const said = text => { const out = f.run(['send', 'worker', text, '--re', task.id]); assert.equal(out.status, 0, out.stderr); return out.stderr; };
  assert.doesNotMatch(said('Please look at app#13'), /Note: PR/);
  assert.match(said('Please look at it'), new RegExp(`Note: PR example/app#12 is merged \\(named by ${task.id}'s text\\)`));
  assert.match(said('Please look at app#12 and app#13'), /Note: PR example\/app#12 is merged\n/);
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
  assert.doesNotMatch(out.stderr, /Note: PR/);
  out = f.run(['send', 'worker', 'Please read #755', '--re', other.id]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /Note: PR example\/app#755 is merged/);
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

test('a send --re a task the sender owns or closed is delivered with a note line per closed task or merged pull request; another sender is held (T2819)', t => {
  const f = fixture(t, { 12: 'MERGED' });
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)", f.s.ws, 'worker', 'agent');
  const handed = tasks.addTask(f.s, { title: 'Move app#12', owner: 'builder' });
  tasks.takeTask(f.s, handed.id); tasks.doneTask(f.s, handed.id);
  const told = () => { const out = f.run(['send', 'worker', 'Result: app#12 is merged', '--re', handed.id], 'builder'); assert.equal(out.status, 0, out.stderr); assert.match(out.stderr, new RegExp(`Note: ${handed.id} is closed \\(done\\)`)); assert.match(out.stderr, /Note: PR example\/app#12 is merged/); };
  told();
  // The one who closed it, not its owner any more.
  f.s.run('UPDATE tasks SET owner=? WHERE workspace_id=? AND id=?', 'alice', f.s.ws, Number(String(handed.id).replace(/^T/, '')));
  told();
  const out = f.run(['send', 'worker', 'Result: app#12 is merged', '--re', handed.id]);
  assert.equal(out.status, 4, out.stderr);
  assert.equal(f.sent(), 2);
});
