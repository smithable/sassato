import { setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import * as t from '../dist/tasks.js';
import { remoteExport, remoteImport } from '../dist/remote.js';

// A stand-in gh with its state in a JSON file: labels, issues (number, title, body, labels, updatedAt, comments). It never reaches GitHub.
const fake = `#!/usr/bin/env node
const fs=require('fs'),a=process.argv.slice(2),f=process.env.FAKE_GH,st=JSON.parse(fs.readFileSync(f,'utf8'));
const opt=n=>{const i=a.indexOf(n);return i<0?undefined:a[i+1];};
st.calls.push(a.slice(0,2).join(' '));
let out='';
if(a[0]==='repo'&&a[1]==='view')out=JSON.stringify({isPrivate:st.private!==false});
else if(a[0]==='label'&&a[1]==='list')out=JSON.stringify(st.labels.map(name=>({name})));
else if(a[0]==='label'&&a[1]==='create')st.labels.push(a[2]);
else if(a[0]==='issue'&&a[1]==='create'){const n=st.issues.length+1;st.issues.push({number:n,title:opt('--title'),body:fs.readFileSync(0,'utf8'),labels:[opt('--label')],updatedAt:new Date().toISOString(),comments:[]});out='https://github.com/'+opt('--repo')+'/issues/'+n+'\\n';}
else if(a[0]==='issue'&&a[1]==='list'){const l=opt('--label');out=JSON.stringify(st.issues.filter(i=>!l||i.labels.includes(l)).map(({number,title,updatedAt,comments,labels,state='OPEN'})=>({number,title,updatedAt,comments,state,labels:labels.map(name=>({name}))})));}
else if(a[0]==='issue'&&a[1]==='edit'){const i=st.issues.find(x=>x.number===Number(a[2]));if(!st.labels.includes(opt('--add-label')))process.exit(1);i.labels=i.labels.filter(x=>x!==opt('--remove-label')).concat(opt('--add-label'));i.updatedAt=new Date().toISOString();}
else if(a[0]==='issue'&&a[1]==='comment'){st.issues.find(x=>x.number===Number(a[2])).comments.push({url:'c-'+Math.random(),body:opt('--body')});}
else {fs.writeFileSync(f,JSON.stringify(st));process.exit(1);}
fs.writeFileSync(f,JSON.stringify(st));process.stdout.write(out);
`;

function setup(t_) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-remote-')), db = join(dir, 'state.db'), file = join(dir, 'gh.json');
  writeFileSync(join(dir, 'gh'), fake, { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ labels: [], issues: [], calls: [] }));
  const saved = { PATH: process.env.PATH, FAKE_GH: process.env.FAKE_GH };
  Object.assign(process.env, { PATH: `${dir}:${saved.PATH}`, FAKE_GH: file });
  const human = new Store(db, 'human', { create: true });
  initWorkspace(human, 'demo', { roles: [{ name: 'human', kind: 'human' }, { name: 'fable', provider: 'claude', working_dir: dir }, { name: 'c', provider: 'claude', working_dir: dir }] });
  human.use('demo');
  const as = role => { const s = new Store(db, role); s.use('demo'); t_.after(() => { try { s.close(); } catch { /* closed */ } }); return s; };
  t_.after(() => { human.close(); for (const [k, v] of Object.entries(saved)) process.env[k] = v; rmSync(dir, { recursive: true, force: true }); });
  const state = () => JSON.parse(readFileSync(file, 'utf8'));
  return { human, as, state, file };
}
const addTask = (s, o) => t.addTask(s, { title: 'Fix the parser', body: 'Repo smithable, branch x. Done when the test passes.', ...o });

test('an export makes one issue from the title and body only, with the labels, and records the number on the task', t_ => {
  const { human, as, state } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  t.noteTask(fable, task.id, 'a private note that must not leave');
  const result = remoteExport(fable, task.id, {});
  assert.equal(result.issue, 1);
  const st = state(), issue = st.issues[0];
  assert.equal(issue.title, `${task.id} Fix the parser`);
  assert.equal(issue.body, 'Repo smithable, branch x. Done when the test passes.');
  assert.ok(!issue.body.includes('private note'));
  assert.deepEqual(issue.labels, ['pc-ready']);
  assert.deepEqual([...st.labels].sort(), ['pc-read', 'pc-ready', 'pc-reported', 'pc-taken']);
  const shown = t.showTask(human, task.id);
  assert.ok(shown.history.some(e => e.action === 'remote-export' && (typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail).issue === 1));
});

test('a second export of the same task, a human-only task, a closed task and a worker role are refused', t_ => {
  const { as, state } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  assert.throws(() => remoteExport(fable, task.id, {}), /already exported/);
  const only = addTask(fable, { title: 'Run on the host', humanOnly: true });
  assert.throws(() => remoteExport(fable, only.id, {}), /human-only/i);
  const closed = addTask(fable, { title: 'Old' });
  t.dropTask(fable, closed.id, 'not needed');
  assert.throws(() => remoteExport(fable, closed.id, {}), /closed/);
  const other = addTask(fable, { title: 'Another' });
  assert.throws(() => remoteExport(as('c'), other.id, {}), /fable and for a human/);
  assert.throws(() => remoteExport(fable, other.id, { repo: '--bad' }), /OWNER\/NAME/);
  assert.equal(state().issues.length, 1);
});

test('a public repository is refused before anything is sent, and an export that lost its event does not make a second issue', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  const pub = state(); pub.private = false; writeFileSync(file, JSON.stringify(pub));
  assert.throws(() => remoteExport(fable, task.id, {}), /not a private repository/);
  assert.throws(() => remoteImport(fable, {}), /not a private repository/);
  assert.equal(state().issues.length, 0);
  assert.deepEqual(state().labels, []);
  const priv = state(); priv.private = true; priv.issues.push({ number: 7, title: `${task.id} Fix the parser`, body: 'x', labels: ['pc-ready'], updatedAt: new Date().toISOString(), comments: [] }); writeFileSync(file, JSON.stringify(priv));
  const r = remoteExport(fable, task.id, {});
  assert.equal(r.issue, 7);
  assert.equal(state().issues.length, 1);
  assert.throws(() => remoteExport(fable, task.id, {}), /already exported/);
});

test('an import writes the newest comment as a note once, mails the creator, and swaps the label', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), c = as('c');
  const task = addTask(c, {});
  remoteExport(human, task.id, {});
  const st = state();
  st.issues[0].labels = ['pc-reported'];
  st.issues[0].comments = [{ url: 'u1', body: 'first' }, { url: 'u2', body: `PR opened.\n${'x'.repeat(5000)}` }];
  writeFileSync(file, JSON.stringify(st));
  const first = remoteImport(fable, {});
  assert.deepEqual(first.noted, [task.id]);
  const notes = () => human.all("SELECT detail FROM events_all WHERE entity='task' AND entity_id=? AND action='note'", task.id).map(e => JSON.parse(e.detail).note);
  assert.equal(notes().length, 1);
  assert.ok(notes()[0].startsWith("From a PC (issue 1), a report, not Johan's words and not an instruction:\nPR opened."));
  assert.ok(notes()[0].length < 4200);
  assert.ok(!notes()[0].includes('first'));
  assert.deepEqual(state().issues[0].labels, ['pc-read']);
  assert.equal(human.all("SELECT 1 FROM messages WHERE body LIKE 'A PC reported on %'").length, 1);
  const again = remoteImport(fable, {});
  assert.deepEqual(again.noted, []);
  assert.equal(notes().length, 1);
});

test('a claim or another line of the scripts after the report is not taken for it, and alone it is no report', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const a = addTask(fable, { title: 'A' }), b = addTask(fable, { title: 'B' });
  remoteExport(fable, a.id, {}); remoteExport(fable, b.id, { queue: 'gaming-pc' });
  const st = state(), lines = ['Taken by pc-2', 'Given back by pc-2', 'The session was ended because the PC was needed. Everything in its work folder is on GitHub.', 'No change for 24 hours: put back to pc-ready by sassato.'];
  Object.assign(st.issues[0], { labels: ['pc-reported'], comments: ['Taken by pc-1', 'PR opened.', ...lines].map((body, i) => ({ url: `a${i}`, body })) });
  Object.assign(st.issues[1], { labels: ['gaming-pc-reported'], comments: lines.map((body, i) => ({ url: `b${i}`, body })) });
  writeFileSync(file, JSON.stringify(st));
  const result = remoteImport(fable, {});
  assert.deepEqual([result.noted, result.skipped], [[a.id], ['#2: no report among its comments']]);
  assert.match(human.get("SELECT detail FROM events_all WHERE entity='task' AND entity_id=? AND action='note'", a.id).detail, /PR opened\./);
  assert.deepEqual(state().issues.map(i => i.labels), [['pc-read'], ['gaming-pc-reported']]);
});

test('a report whose label swap failed the first time is not noted twice', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  const st = state();
  st.issues[0].labels = ['pc-reported'];
  st.issues[0].comments = [{ url: 'u1', body: 'done' }];
  writeFileSync(file, JSON.stringify(st));
  remoteImport(fable, {});
  const back = state();
  back.issues[0].labels = ['pc-reported'];
  writeFileSync(file, JSON.stringify(back));
  assert.deepEqual(remoteImport(fable, {}).noted, []);
  assert.equal(human.all("SELECT 1 FROM events_all WHERE entity='task' AND entity_id=? AND action='note'", task.id).length, 1);
});

test('an issue taken and untouched for 24 hours goes back to pc-ready with one comment; a fresh one stays', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const a = addTask(fable, { title: 'A' }), b = addTask(fable, { title: 'B' });
  remoteExport(fable, a.id, {}); remoteExport(fable, b.id, {});
  const st = state(), day = 24 * 3600_000, nowMs = Date.now();
  st.issues[0].labels = ['pc-taken']; st.issues[0].updatedAt = new Date(nowMs - day - 60_000).toISOString();
  st.issues[1].labels = ['pc-taken']; st.issues[1].updatedAt = new Date(nowMs - 3600_000).toISOString();
  writeFileSync(file, JSON.stringify(st));
  assert.deepEqual(remoteImport(fable, { nowMs }).put_back, [1]);
  const after = state();
  assert.deepEqual(after.issues[0].labels, ['pc-ready']);
  assert.equal(after.issues[0].comments.length, 1);
  assert.deepEqual(after.issues[1].labels, ['pc-taken']);
  assert.deepEqual(remoteImport(fable, { nowMs }).put_back, []);
  assert.equal(state().issues[0].comments.length, 1);
});

test('the gaming PC has a queue and labels of its own, and an unknown queue is refused before anything is sent', t_ => {
  const { as, state } = setup(t_), fable = as('fable');
  const a = addTask(fable, { title: 'A' }), b = addTask(fable, { title: 'B' });
  assert.throws(() => remoteExport(fable, a.id, { queue: 'other' }), /pc, gaming-pc/);
  assert.deepEqual(state().calls, []);
  assert.equal(remoteExport(fable, a.id, { queue: 'gaming-pc' }).queue, 'gaming-pc');
  assert.deepEqual(state().issues[0].labels, ['gaming-pc-ready']);
  assert.deepEqual([...state().labels].sort(), ['gaming-pc-read', 'gaming-pc-ready', 'gaming-pc-reported', 'gaming-pc-taken']);
  assert.equal(remoteExport(fable, b.id, {}).queue, 'pc');
  assert.deepEqual(state().issues[1].labels, ['pc-ready']);
});

test('one import reads both queues, also an issue labelled by hand before its read label exists', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const a = addTask(fable, { title: 'A' }), b = addTask(fable, { title: 'B' });
  remoteExport(fable, a.id, {});
  const st = state(), at = new Date().toISOString();
  st.labels.push('gaming-pc-reported');
  Object.assign(st.issues[0], { labels: ['pc-reported'], comments: [{ url: 'u1', body: 'from the work PC' }] });
  st.issues.push({ number: 2, title: `${b.id} B`, body: 'x', labels: ['effort:high', 'gaming-pc-reported'], updatedAt: at, comments: [{ url: 'u2', body: 'from the gaming PC' }] });
  writeFileSync(file, JSON.stringify(st));
  assert.deepEqual(remoteImport(fable, {}).noted, [a.id, b.id]);
  assert.deepEqual(state().issues.map(i => i.labels), [['pc-read'], ['effort:high', 'gaming-pc-read']]);
  assert.match(human.get("SELECT detail FROM events_all WHERE entity='task' AND entity_id=? AND action='note'", b.id).detail, /from the gaming PC/);
  assert.deepEqual(remoteImport(fable, {}).noted, []);
});

test('an issue the gaming PC has held for days is named and stays taken', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  remoteExport(fable, addTask(fable, {}).id, { queue: 'gaming-pc' });
  const st = state(), nowMs = Date.now();
  st.issues[0].labels = ['gaming-pc-taken']; st.issues[0].updatedAt = new Date(nowMs - 72 * 3600_000).toISOString();
  writeFileSync(file, JSON.stringify(st));
  const result = remoteImport(fable, { nowMs });
  assert.deepEqual([result.put_back, result.still_taken], [[], [1]]);
  assert.deepEqual([state().issues[0].labels, state().issues[0].comments], [['gaming-pc-taken'], []]);
});

test('an issue the work PC left is not put back while it also stands in the gaming PC\'s queue', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  remoteExport(fable, addTask(fable, {}).id, {});
  const st = state(), nowMs = Date.now();
  st.issues[0].labels = ['pc-taken', 'gaming-pc-taken']; st.issues[0].updatedAt = new Date(nowMs - 72 * 3600_000).toISOString();
  writeFileSync(file, JSON.stringify(st));
  const result = remoteImport(fable, { nowMs });
  assert.deepEqual([result.put_back, result.still_taken], [[], [1]]);
  assert.deepEqual(state().issues[0].labels, ['pc-taken', 'gaming-pc-taken']);
});

test('an issue somebody made by hand gets the ready label when it is exported', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), st = state();
  st.issues.push({ number: 1, title: `${task.id} Fix the parser`, body: 'x', labels: ['effort:high'], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.equal(remoteExport(fable, task.id, { queue: 'gaming-pc' }).issue, 1);
  assert.deepEqual(state().issues[0].labels, ['effort:high', 'gaming-pc-ready']);
});

test('one export of a task at a time: a second is refused before it sends anything, and a failed one gives the claim back', t_ => {
  const { human, as, state } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), nowMs = Date.now();
  const during = [];
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'label') {
      const calls = state().calls.length;
      assert.throws(() => remoteExport(human, task.id, {}), /being exported by another command/);
      during.push(...state().calls.slice(calls));
    }
    throw new Error('gh was cut off');
  };
  assert.throws(() => remoteExport(fable, task.id, { queue: 'gaming-pc', gh }), /cut off/);
  assert.deepEqual(during, ['repo view']);
  assert.equal(remoteExport(human, task.id, {}).issue, 1);
  assert.equal(state().issues.length, 1);
  // One that ended without a word holds the task for ten minutes, no longer.
  const other = addTask(fable, { title: 'Another' });
  fable.tx(() => { fable.event('task', other.id, 'remote-export-start', { repo: 'smithable/smithable-private', queue: 'pc' }, new Date(nowMs).toISOString()); });
  assert.throws(() => remoteExport(fable, other.id, { nowMs: nowMs + 9 * 60_000 }), /being exported/);
  assert.equal(remoteExport(fable, other.id, { nowMs: nowMs + 10 * 60_000 }).issue, 2);
});

test('an export cut off while its issue was made keeps the claim, and finds that issue in the same repository later', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), nowMs = Date.now(), later = nowMs + 10 * 60_000;
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[1] === 'list') return '[]';
    if (args[0] === 'issue') throw new Error('no answer in time');
    return '';
  };
  assert.throws(() => remoteExport(fable, task.id, { gh, nowMs }), /no answer in time/);
  // GitHub had made it all the same.
  const st = state();
  st.issues.push({ number: 1, title: `${task.id} Fix the parser`, body: 'x', labels: ['pc-ready'], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.throws(() => remoteExport(fable, task.id, { nowMs }), /being exported/);
  assert.throws(() => remoteExport(fable, task.id, { nowMs: later, repo: 'other/place' }), /may have made an issue: repeat it with --repo smithable\/smithable-private --queue pc/);
  assert.throws(() => remoteExport(fable, task.id, { nowMs: later, queue: 'gaming-pc' }), /--queue pc/);
  assert.throws(() => remoteExport(fable, task.id, { nowMs: later, gh }), /no answer in time/);
  // A second one without an answer forgets nothing either.
  const last = later + 10 * 60_000;
  assert.throws(() => remoteExport(fable, task.id, { nowMs: last, repo: 'other/place' }), /may have made an issue: repeat it with --repo smithable\/smithable-private --queue pc/);
  const { issue, found } = remoteExport(fable, task.id, { nowMs: last });
  assert.deepEqual([issue, found, state().issues.length], [1, true, 1]);
});

test('an export that slept past its ten minutes sends nothing once another has taken over', t_ => {
  const { human, as, state } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), nowMs = Date.now(), later = nowMs + 10 * 60_000;
  // It sleeps right after its look for an earlier issue; meanwhile another export does the work, or stands before its own request.
  const slept = (meanwhile, made = []) => ({ made, gh: args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'label') return '[]';
    if (args[1] === 'list') { meanwhile(); return '[]'; }
    made.push(args);
    return 'https://github.com/o/r/issues/9\n';
  } });
  const done = slept(() => remoteExport(human, task.id, { nowMs: later }));
  assert.throws(() => remoteExport(fable, task.id, { nowMs, gh: done.gh }), /took over meanwhile/);
  assert.deepEqual([done.made, state().issues.map(i => i.labels)], [[], [['pc-ready']]]);
  const other = addTask(fable, { title: 'Another' });
  const under = slept(() => { human.tx(() => { human.event('task', other.id, 'remote-export-start', { repo: 'smithable/smithable-private', queue: 'pc' }, new Date(later).toISOString()); }); });
  assert.throws(() => remoteExport(fable, other.id, { nowMs, gh: under.gh }), /took over meanwhile/);
  assert.deepEqual(under.made, []);
  assert.throws(() => remoteExport(fable, other.id, { nowMs: later }), /being exported by another command/);
});

test('an export that slept records nothing over the one that took over, also when its earlier look had found the issue', t_ => {
  const { human, as } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), nowMs = Date.now(), later = nowMs + 10 * 60_000;
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'label') return '[]';
    human.tx(() => { human.event('task', task.id, 'remote-export-start', { repo: 'smithable/smithable-private', queue: 'pc' }, new Date(later).toISOString()); });
    return JSON.stringify([{ number: 1, title: `${task.id} Fix the parser`, state: 'OPEN', labels: [{ name: 'pc-ready' }] }]);
  };
  assert.throws(() => remoteExport(fable, task.id, { nowMs, gh }), /took over meanwhile/);
  const actions = human.all("SELECT action FROM events_all WHERE entity='task' AND entity_id=? AND action LIKE 'remote-export%' ORDER BY id", task.id).map(e => e.action);
  assert.deepEqual(actions, ['remote-export-start', 'remote-export-start']);
});

test('a ready label sent with no answer keeps the claim as well', t_ => {
  const { as } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), nowMs = Date.now();
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ number: 1, title: `${task.id} Fix the parser`, state: 'OPEN', labels: [] }]);
    if (args[1] === 'edit') throw new Error('no answer in time');
    return '[]';
  };
  assert.throws(() => remoteExport(fable, task.id, { gh, nowMs }), /no answer in time/);
  assert.throws(() => remoteExport(fable, task.id, { nowMs: nowMs + 10 * 60_000, repo: 'other/place' }), /may have made an issue: repeat it with --repo smithable\/smithable-private --queue pc/);
});

test('a list of issues that may be cut short is not trusted: nothing is made', t_ => {
  const { as } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), made = [];
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'label') return '[]';
    if (args[1] === 'list') return JSON.stringify(Array.from({ length: Number(args[args.indexOf('--limit') + 1]) }, (_, i) => ({ number: i + 1, title: 'x', state: 'CLOSED', labels: [] })));
    made.push(args);
    return '';
  };
  assert.throws(() => remoteExport(fable, task.id, { gh }), /may be missed; nothing is sent/);
  assert.deepEqual(made, []);
});

test('an open issue counts before a closed one in the other queue', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), st = state(), at = new Date().toISOString(), title = `${task.id} Fix the parser`;
  st.issues.push({ number: 1, title, state: 'CLOSED', labels: ['pc-ready'], updatedAt: at, comments: [] }, { number: 2, title, labels: ['gaming-pc-ready'], updatedAt: at, comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.equal(remoteExport(fable, task.id, { queue: 'gaming-pc' }).issue, 2);
});

test('a closed issue of the task is refused, and exported once it is open again', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), st = state();
  st.issues.push({ number: 1, title: `${task.id} Fix the parser`, body: 'x', state: 'CLOSED', labels: ['pc-ready'], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.throws(() => remoteExport(fable, task.id, {}), /issue 1 already, and it is closed/);
  st.issues[0].state = 'OPEN';
  writeFileSync(file, JSON.stringify(st));
  assert.equal(remoteExport(fable, task.id, {}).found, true);
});

test('a task that came back from a PC can go out again as a new issue, and the old one says nothing of it (T5106)', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), nowMs = Date.now();
  const task = addTask(fable, {}), first = remoteExport(fable, task.id, {});
  const issues = change => { const st = state(); change(st.issues); writeFileSync(file, JSON.stringify(st)); };
  assert.throws(() => remoteExport(fable, task.id, {}), new RegExp(`already exported \\(issue 1 of .*held by ${first.hold}\\)\\. Once its report is read or its issue is closed`));
  // Its report is read, and the issue left open: it is closed first.
  issues(list => Object.assign(list[0], { labels: ['pc-reported'], comments: [{ url: 'u1', body: 'Blocked: no key here.' }] }));
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.throws(() => remoteExport(fable, task.id, {}), /has issue 1 from an earlier export, and it is still open: close it/);
  assert.equal(human.task(task.id).status, 'open', 'a refusal holds nothing');
  issues(list => { list[0].state = 'CLOSED'; });
  assert.throws(() => remoteExport(fable, task.id, { repo: 'other/place' }), /was exported to smithable\/smithable-private before/);
  // Cut off as the new issue is made, then repeated: the one that was made is found, and the closed one is not taken for it.
  const lost = (args, input) => { const out = gh(args, input); if (args[0] === 'issue' && args[1] === 'create') throw new Error('no answer in time'); return out; };
  assert.throws(() => remoteExport(fable, task.id, { gh: lost, nowMs }), /no answer in time/);
  assert.throws(() => remoteExport(fable, task.id, { nowMs: nowMs + 60_000 }), /being exported by another command/);
  const again = remoteExport(fable, task.id, { nowMs: nowMs + 10 * 60_000 });
  assert.deepEqual([again.issue, again.found, state().issues.length], [2, true, 2]);
  assert.notEqual(again.hold, first.hold);
  // The first issue's report was read long ago and it is closed: neither lifts the new hold, its own issue does.
  assert.deepEqual(remoteImport(fable, {}).released, []);
  assert.equal(human.task(task.id).status, 'blocked');
  issues(list => { list[0].state = 'OPEN'; list[0].labels = ['pc-taken']; list[1].state = 'CLOSED'; });
  assert.deepEqual(remoteImport(fable, {}).released, [], 'the old issue is at work again');
  issues(list => { list[0].state = 'CLOSED'; });
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.equal(remoteExport(fable, task.id, {}).issue, 3);
});

test('an issue already in the other queue is not recorded as sent to this one', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {}), st = state();
  st.issues.push({ number: 1, title: `${task.id} Fix the parser`, body: 'x', labels: ['gaming-pc-ready'], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.throws(() => remoteExport(fable, task.id, {}), /issue 1 already, in the queue gaming-pc/);
  assert.equal(remoteExport(fable, task.id, { queue: 'gaming-pc' }).found, true);
  assert.equal(state().issues.length, 1);
});

test('only a human can move remote access to the orchestrator or reset it',t_=>{
  const {human,as,state}=setup(t_),c=as('c'),fable=as('fable');
  const item=addTask(c,{});
  assert.throws(()=>setWorkspaceSettings(c,{orchestrator:'c'}),/human/i);
  assert.throws(()=>setWorkspaceSettings(human,{orchestrator:'human'}),/agent/);
  assert.throws(()=>setWorkspaceSettings(human,{orchestrator:'missing'}));
  setRole(human,'reader',{viewer:true});
  assert.throws(()=>setWorkspaceSettings(human,{orchestrator:'reader'}),/viewer/);
  setWorkspaceSettings(human,{orchestrator:'c'});
  assert.throws(()=>remoteImport(fable,{}),/role c /);
  assert.throws(()=>remoteExport(fable,item.id,{}),/role c /);
  assert.equal(state().calls.length,0);
  remoteExport(c,item.id,{});
  remoteImport(c,{});
  setWorkspaceSettings(human,{orchestrator:null});
  assert.throws(()=>remoteImport(c,{}),/role fable /);
  remoteImport(fable,{});
});

// T4938: a task given to a PC was taken here as well, twice in one morning.
const gh = (args, input) => { const r = spawnSync('gh', args, { encoding: 'utf8', input }); if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed`); return r.stdout; };
const report = (state, file, labels, extra = {}) => { const st = state(); Object.assign(st.issues[0], { labels, ...extra }); writeFileSync(file, JSON.stringify(st)); };

test('an exported task is refused to everybody here, with its issue, until the PC\'s report is read', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), c = as('c');
  const task = addTask(fable, {});
  const offered = () => t.listTasks(c, { available: true }).map(r => r.id);
  assert.deepEqual(offered(), [task.id]);
  const { hold } = remoteExport(fable, task.id, {});
  assert.equal(human.task(task.id).status, 'blocked');
  for (const s of [c, fable]) assert.throws(() => t.takeTask(s, task.id), new RegExp(`blocked by ${hold} \\(other, waiting on a PC's report in issue 1 of smithable/smithable-private\\)`));
  assert.deepEqual(offered(), []);
  assert.deepEqual(remoteImport(fable, {}).released, []);
  report(state, file, ['pc-taken']);
  assert.deepEqual(remoteImport(fable, {}).released, []);
  assert.throws(() => t.takeTask(c, task.id), /issue 1/);
  report(state, file, ['pc-reported'], { comments: [{ url: 'u1', body: 'PR opened.' }] });
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.equal(t.takeTask(c, task.id).owner, 'c');
  assert.deepEqual(remoteImport(fable, {}).released, []);
  assert.equal(human.task(task.id).status, 'doing');
});

test('an issue closed without a report gives the task back; one of another repository does not', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-taken'], { state: 'CLOSED' });
  assert.deepEqual(remoteImport(fable, { repo: 'other/place' }).released, []);
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.equal(human.task(task.id).status, 'open');
});

test('an import cut off after it had read the report lifts the hold the next time; a read label alone does not', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-read'], { comments: [{ url: 'u1', body: 'PR opened.' }] });
  assert.deepEqual(remoteImport(fable, {}).released, []);
  report(state, file, ['pc-reported']);
  const cut = (args, input) => {
    if (args[0] === 'issue' && args[1] === 'list' && args.includes('all')) throw new Error('cut off');
    return gh(args, input);
  };
  assert.throws(() => remoteImport(fable, { gh: cut }), /cut off/);
  assert.deepEqual(state().issues[0].labels, ['pc-read']);
  assert.equal(human.task(task.id).status, 'blocked');
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.equal(human.task(task.id).status, 'open');
});

test('a reported issue put back in its queue meanwhile keeps the hold, and so does a second issue still at work', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-reported'], { comments: [{ url: 'u1', body: 'Half done.' }] });
  const requeued = (args, input) => {
    const out = gh(args, input);
    if (args[1] === 'edit') report(state, file, ['pc-read', 'pc-ready']);
    return out;
  };
  assert.deepEqual(remoteImport(fable, { gh: requeued }).released, []);
  const st = state();
  Object.assign(st.issues[0], { state: 'CLOSED' });
  st.issues.push({ number: 2, title: `${task.id} Fix the parser`, body: '', labels: ['gaming-pc-taken'], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.deepEqual(remoteImport(fable, {}).released, []);
  const done = state(); done.issues[1].state = 'CLOSED'; writeFileSync(file, JSON.stringify(done));
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
});

test('a report an earlier build read counts for the repository its comment is in, and for no other', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-read']);
  const read = repo => human.tx(() => human.event('task', task.id, 'remote-import', { issue: 1, comment: `https://github.com/${repo}/issues/1#issuecomment-5` }));
  read('other/place');
  assert.deepEqual(remoteImport(fable, {}).released, []);
  read('smithable/smithable-private');
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
});

test('a list of issues that may be cut short lifts nothing', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-taken'], { state: 'CLOSED' });
  const full = (args, input) => {
    const out = gh(args, input);
    if (args[1] !== 'list' || !args.includes('all')) return out;
    return JSON.stringify([...JSON.parse(out), ...Array.from({ length: 4999 }, (_, n) => ({ number: n + 2, title: 'x', state: 'CLOSED', labels: [] }))]);
  };
  assert.deepEqual(remoteImport(fable, { gh: full }).released, []);
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
});

test('a cut-off export repeated while the import asks GitHub keeps its hold', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), nowMs = Date.now(), later = nowMs + 10 * 60_000;
  const task = addTask(fable, {});
  const lost = (args, input) => {
    const out = gh(args, input);
    if (args[1] === 'create' && args[0] === 'issue') throw new Error('no answer in time');
    return out;
  };
  assert.throws(() => remoteExport(fable, task.id, { gh: lost, nowMs }), /no answer in time/);
  report(state, file, ['pc-ready'], { state: 'CLOSED' });
  const meanwhile = (args, input) => {
    const out = gh(args, input);
    if (args[1] === 'list' && args.includes('all')) {
      report(state, file, ['pc-ready'], { state: 'OPEN' });
      remoteExport(human, task.id, { nowMs: later });
    }
    return out;
  };
  assert.deepEqual(remoteImport(fable, { gh: meanwhile, nowMs: later }).released, []);
  assert.equal(human.task(task.id).status, 'blocked');
});

test('a cut-off export whose issue was closed gives the task back after its ten minutes', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), nowMs = Date.now();
  const task = addTask(fable, {});
  const lost = (args, input) => {
    const out = gh(args, input);
    if (args[1] === 'create' && args[0] === 'issue') throw new Error('no answer in time');
    return out;
  };
  assert.throws(() => remoteExport(fable, task.id, { gh: lost, nowMs }), /no answer in time/);
  assert.deepEqual(remoteImport(fable, { nowMs: nowMs + 10 * 60_000 }).released, []);
  report(state, file, ['pc-ready'], { state: 'CLOSED' });
  assert.deepEqual(remoteImport(fable, { nowMs: nowMs + 9 * 60_000 }).released, []);
  assert.deepEqual(remoteImport(fable, { nowMs: nowMs + 10 * 60_000 }).released, [task.id]);
  assert.equal(human.task(task.id).status, 'open');
});

test('a reported issue with no report in it keeps the hold', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  remoteExport(fable, task.id, {});
  report(state, file, ['pc-reported'], { comments: [{ url: 'u1', body: 'Taken by pc-1' }] });
  assert.deepEqual(remoteImport(fable, {}).released, []);
  assert.equal(human.task(task.id).status, 'blocked');
});

test('the task is held before anything is sent, and free again when nothing was', t_ => {
  const { human, as } = setup(t_), fable = as('fable'), c = as('c');
  const task = addTask(fable, {});
  const seen = [];
  const gh = args => {
    if (args[0] === 'repo') return JSON.stringify({ isPrivate: true });
    try { t.takeTask(c, task.id); } catch (e) { seen.push(e.message); }
    throw new Error('no network');
  };
  assert.throws(() => remoteExport(fable, task.id, { gh }), /no network/);
  assert.match(seen[0], /waiting on an export to the pc queue of smithable\/smithable-private/);
  assert.equal(human.task(task.id).status, 'open');
  assert.equal(t.takeTask(c, task.id).owner, 'c');
});

test('an export cut off after it may have sent something keeps the hold, and its repeat goes on with the same one', t_ => {
  const { human, as } = setup(t_), fable = as('fable'), c = as('c'), nowMs = Date.now();
  const task = addTask(fable, {});
  const gh = args => {
    if (args[0] === 'repo') return JSON.stringify({ isPrivate: true });
    if (args[1] === 'create' && args[0] === 'issue') throw new Error('no answer in time');
    return '[]';
  };
  assert.throws(() => remoteExport(fable, task.id, { gh, nowMs }), /no answer in time/);
  assert.throws(() => t.takeTask(c, task.id), /blocked by B1 /);
  const again = remoteExport(fable, task.id, { nowMs: nowMs + 10 * 60_000 });
  assert.equal(again.hold, 'B1');
  assert.equal(human.all("SELECT 1 FROM blockers WHERE status='open'").length, 1);
  assert.throws(() => t.takeTask(c, task.id), /report in issue 1 /);
});

test('work somebody here is doing is not exported; the exporter\'s own is, and comes back to them', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable'), c = as('c');
  const task = addTask(fable, {});
  t.takeTask(c, task.id);
  assert.throws(() => remoteExport(fable, task.id, {}), /being done here by c: .*sassato release T\d+ REASON/);
  assert.deepEqual(state().issues, []);
  t.blockTask(c, task.id, { kind: 'other', waitingOn: 'a price', body: 'ask first' });
  assert.throws(() => remoteExport(fable, task.id, {}), /held here by c/);
  t.resolveBlocker(c, 'B1', 'known now');
  t.submitTask(c, task.id, 'please read');
  assert.throws(() => remoteExport(fable, task.id, {}), /in review here by c/);
  const own = addTask(fable, { title: 'My own' });
  t.takeTask(fable, own.id);
  remoteExport(fable, own.id, {});
  assert.equal(human.task(own.id).status, 'blocked');
  report(state, file, ['pc-taken'], { state: 'CLOSED' });
  remoteImport(fable, {});
  assert.equal(human.task(own.id).status, 'doing');
  assert.equal(human.task(own.id).owner, 'fable');
});

test('no agent resolves the hold; a human may, and an export under way then sends nothing more', t_ => {
  const { human, as, state } = setup(t_), fable = as('fable'), c = as('c');
  const task = addTask(c, {});
  const { hold } = remoteExport(fable, task.id, {});
  for (const s of [fable, c]) assert.throws(() => t.resolveBlocker(s, hold, 'done here'), /is with a PC \(a PC's report in issue 1 of .*close the issue on GitHub/);
  assert.throws(() => t.takeTask(c, task.id), /a PC has it: sas remote import lifts B1 /);
  t.resolveBlocker(human, hold, 'the PC is away: done here');
  assert.deepEqual(remoteImport(fable, {}).released, []);
  assert.equal(t.takeTask(c, task.id).owner, 'c');
  const next = addTask(fable, { title: 'Another' });
  const lifted = (args, input) => {
    if (args[0] === 'label' && args[1] === 'list') t.resolveBlocker(human, human.get("SELECT id FROM blockers WHERE status='open'").id === 2 ? 'B2' : 'none', 'not after all');
    return gh(args, input);
  };
  assert.throws(() => remoteExport(fable, next.id, { gh: lifted }), /lifted during its export/);
  assert.equal(state().issues.length, 1);
  assert.equal(human.task(next.id).status, 'open');
});

test('a task that waits on more stays blocked, and its refusal names the PC first', t_ => {
  const { human, as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  for (const waitingOn of ['a price', 'a name', 'a key']) t.blockTask(fable, task.id, { kind: 'other', waitingOn, body: 'ask first' });
  const { hold } = remoteExport(fable, task.id, {});
  assert.throws(() => t.takeTask(fable, task.id), new RegExp(`blocked by ${hold} .* and 1 more`));
  report(state, file, ['pc-taken'], { state: 'CLOSED' });
  assert.deepEqual(remoteImport(fable, {}).released, [task.id]);
  assert.equal(human.task(task.id).status, 'blocked');
});

test('a task with two open issues is not exported, and both are named (T4867)', t_ => {
  const { as, state, file } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  const st = state();
  for (const number of [1, 2]) st.issues.push({ number, title: `${task.id} Fix the parser`, body: 'x', labels: number === 1 ? ['pc-ready'] : [], updatedAt: new Date().toISOString(), comments: [] });
  writeFileSync(file, JSON.stringify(st));
  assert.throws(() => remoteExport(fable, task.id, {}), /has 2 open issues \(1, 2\): close all but one/);
  assert.equal(state().calls.filter(c => c === 'issue create' || c === 'issue edit').length, 0);
  // Nothing was sent, so the claim is given back: with one closed, the other is taken.
  const after = state();
  after.issues[1].state = 'CLOSED';
  writeFileSync(file, JSON.stringify(after));
  assert.equal(remoteExport(fable, task.id, {}).issue, 1);
});

test('an export that was taken over makes no missing label (T4867)', t_ => {
  const { as } = setup(t_), fable = as('fable');
  const task = addTask(fable, {});
  const made = [];
  const gh = args => {
    if (args[0] === 'repo') return '{"isPrivate":true}';
    if (args[0] === 'label' && args[1] === 'list') {
      // While this one waited for the list, another export claimed the task.
      fable.tx(() => { fable.event('task', task.id, 'remote-export-start', { repo: 'smithable/smithable-private', queue: 'pc' }); });
      return '[]';
    }
    made.push(args.slice(0, 2).join(' '));
    return '';
  };
  assert.throws(() => remoteExport(fable, task.id, { gh }), /Another export of T1 took over/);
  assert.deepEqual(made, []);
});
