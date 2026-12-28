import test from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { observeWake, supervisorStatus } from '../dist/supervisor-monitor.js';
import { initWorkspace, status, renderStatus } from '../dist/admin.js';
import { send, inbox } from '../dist/coordination.js';
import { addTask, answerQuestion, askHuman, handoffTask, noteTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { getNotificationProgress, saveNotificationProgress } from '../dist/notification-progress.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { wake, wakeText } from '../dist/wake.js';
import { updateQuestionNextSteps } from '../dist/humans.js';
import { beatFile } from '../dist/waiter-beat.js';
import { fixtureConfig } from './fixtures/team.mjs';

// T977: sas wake, one call per wake.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-wake-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const b = new Store(path, 'b'); b.use('team');
  t.after(() => { b.close(); s.close(); rmSync(dir, { recursive: true, force: true }); });
  const latest = () => Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n);
  saveNotificationProgress(b, { cursor: latest(), expected_version: 0 });
  return { s, b, dir, stopFile: join(dir, 'stop'), latest };
}
const as = (s, actor, fn) => { const old = s.actor; s.actor = actor; try { return fn(); } finally { s.actor = old; } };
// As the CLI does: print the text, then save the cursor (commit) and print its line.
const quick = async (f, more = {}) => {
  const out = await wake(f.b, { stopFile: f.stopFile, timeout: 3, settle: 1, settleMax: 2, ...more });
  const saved = out.commit?.();
  return { ...out, saved: saved?.saved ?? false, text: out.text + (saved ? `\n${saved.line}` : '') };
};

test('a wake prints each entry in full, saves the cursor and ends with the re-arm command', async t => {
  const f = fixture(t);
  const long = 'Please merge PR 42.\nSecond line with detail.';
  const m = as(f.s, 'a', () => send(f.s, ['b'], long, { urgent: true }));
  const out = await quick(f);
  assert.equal(out.saved, true);
  assert.match(out.text, new RegExp(`${m.id} · from a · urgent`));
  assert.match(out.text, /Please merge PR 42\.\n {4}Second line with detail\./);
  assert.match(out.text, new RegExp(`sassato wake --since ${out.result.cursor} --as b --workspace team --stop-file \\S+ --ack ${m.id}`));
  assert.equal(getNotificationProgress(f.b).cursor, out.result.cursor);
  // The save names the mail the printed wake listed (T1241), so stats can tell it from mail never listed.
  const saved = f.b.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' ORDER BY id DESC LIMIT 1", f.b.ws);
  assert.deepEqual(JSON.parse(saved.detail).delivered, [m.id]);
});

test('--ack acknowledges before waiting, and a quiet wake is one line', async t => {
  const f = fixture(t);
  const m = as(f.s, 'a', () => send(f.s, ['b'], 'Urgent once', { urgent: true }));
  const first = await quick(f);
  const second = await quick(f, { ack: [m.id], timeout: 1 });
  assert.deepEqual(second.acknowledged, [m.id]);
  assert.equal(second.text.split('\n').length, 3);
  assert.match(second.text, /^Acknowledged M\d+\.\nNothing new for b · cursor \d+ · re-arm: sassato wake --since \d+ --as b --workspace team --stop-file \S+\nCursor \d+ saved\.$/);
  assert.ok(second.result.cursor >= first.result.cursor);
});

test('a task entry carries its state, brief and latest note, and long text is cut with a marked tail', async t => {
  const f = fixture(t);
  const task = as(f.s, 'a', () => addTask(f.s, { title: 'Fix the gate', forRole: 'b', body: 'Brief: the gate fails on X.' }));
  as(f.s, 'a', () => noteTask(f.s, task.id, 'Started on it, then handed over.'));
  const out = await quick(f);
  assert.match(out.text, new RegExp(`${task.id} "Fix the gate" · open · owner - · for b · version \\d+`));
  assert.match(out.text, /Brief: the gate fails on X\./);
  assert.match(out.text, /Note \(a\): Started on it, then handed over\./);
  assert.equal(out.text.split(`  ${task.id} · from`).length, 2, 'a task woken twice prints once');
  assert.match(wakeText('x'.repeat(20), 'M9', 10), /^x{10}… \[cut at 10 characters; read it all: sassato show M9\]$/);
});

test('the cursor is not saved when progress moved during the wait', async t => {
  const f = fixture(t);
  const other = new Store(join(f.dir, 'state.db'), 'b'); other.use('team'); t.after(() => other.close());
  const timer = setTimeout(() => { as(f.s, 'a', () => send(f.s, ['human'], 'bump')); const p = getNotificationProgress(other); saveNotificationProgress(other, { cursor: f.latest(), expected_version: p.version }); }, 200);
  t.after(() => clearTimeout(timer));
  const before = getNotificationProgress(f.b).version;
  const out = await quick(f, { timeout: 1 });
  assert.equal(out.saved, false);
  assert.match(out.text, /NOT saved/);
  assert.ok(getNotificationProgress(f.b).version > before);
});

test('a stop is reported, nothing is saved, and no re-arm is offered', async t => {
  const f = fixture(t);
  const before = getNotificationProgress(f.b);
  writeFileSync(f.stopFile, '');
  const out = await quick(f);
  assert.equal(out.saved, false);
  assert.match(out.text, /^STOP: the stop file .* exists\..*do not re-arm\./);
  assert.doesNotMatch(out.text, /sassato wake --since/);
  assert.equal(getNotificationProgress(f.b).version, before.version);
  rmSync(f.stopFile);
  as(f.s, 'human', () => requestStop(f.s, ['b'], {}));
  const stopped = await quick(f);
  assert.match(stopped.text, /STOP R\d+ for b\..*sassato stopped R\d+ --as b --workspace team/);
});

test('digest_skip leaves out the kinds a role never acts on', async t => {
  const f = fixture(t);
  as(f.s, 'human', () => setWorkspaceSettings(f.s, { digest_skip: { b: ['mail'] } }));
  assert.throws(() => as(f.s, 'human', () => setWorkspaceSettings(f.s, { digest_skip: { b: ['urgent'] } })), /must list kinds among/);
  as(f.s, 'a', () => send(f.s, ['b'], 'Ordinary mail only'));
  const quiet = await quick(f, { timeout: 1 });
  assert.match(quiet.text, /^Nothing new for b/);
  as(f.s, 'a', () => send(f.s, ['b'], 'Urgent still wakes', { urgent: true }));
  const woken = await quick(f);
  assert.match(woken.text, /Urgent still wakes/);
});

test('inbox lists newest first', t => {
  const f = fixture(t);
  const first = as(f.s, 'a', () => send(f.s, ['b'], 'older'));
  const second = as(f.s, 'a', () => send(f.s, ['b'], 'newer'));
  const rows = inbox(f.b, { peek: true, state: 'unread' });
  assert.deepEqual(rows.map(r => r.id), [second.id, first.id]);
});

test('a --since past the saved cursor is refused, and wake needs saved progress', async t => {
  const f = fixture(t);
  const saved = getNotificationProgress(f.b).cursor;
  as(f.s, 'a', () => send(f.s, ['human'], 'events after the cursor'));
  await assert.rejects(quick(f, { since: saved + 1 }), /past the saved cursor/);
  const fresh = new Store(join(f.dir, 'state.db'), 'a'); fresh.use('team'); t.after(() => fresh.close());
  await assert.rejects(wake(fresh, { stopFile: f.stopFile, timeout: 1 }), /No saved notification progress/);
  const m = as(f.s, 'a', () => send(f.s, ['b'], 'Not to be acknowledged by a refused wake', { urgent: true }));
  await assert.rejects(quick(f, { since: saved + 5, ack: [m.id] }), /past the saved cursor/);
  assert.equal(inbox(f.b, { peek: true, state: 'unread' }).some((r) => r.id === m.id), true, 'a refused wake acknowledges nothing');
});

test('kinds that can concern a role\'s own work cannot be skipped', t => {
  const f = fixture(t);
  for (const kind of ['task-ready', 'dependency-dropped', 'urgent', 'review-submitted'])
    assert.throws(() => as(f.s, 'human', () => setWorkspaceSettings(f.s, { digest_skip: { b: [kind] } })), /must list kinds among/);
});

test('nothing is saved until the caller commits, after printing', async t => {
  const f = fixture(t);
  as(f.s, 'a', () => send(f.s, ['b'], 'Deliver me first', { urgent: true }));
  const before = getNotificationProgress(f.b);
  const out = await wake(f.b, { stopFile: f.stopFile, timeout: 3, settle: 1, settleMax: 2 });
  assert.equal(getNotificationProgress(f.b).version, before.version, 'not saved before commit');
  assert.equal(out.commit().saved, true);
  assert.equal(getNotificationProgress(f.b).cursor, out.result.cursor);
});

test('the re-arm keeps the idle wake it was given', async t => {
  const f = fixture(t);
  const out = await quick(f, { timeout: 1, idleMinutes: 50 });
  assert.match(out.text, /re-arm: sassato wake --since \d+ --idle-minutes 50 --as b --workspace team/);
});

import { enrollPendingWake, closePendingWake, stagePendingWake } from '../dist/pending-wake.js';
import { registerSession } from '../dist/coordination.js';
import { waitForWork } from '../dist/mail-wait.js';
import { resumeWork } from '../dist/control.js';
import { spawnSync } from 'node:child_process';

async function staged(t) {
  const f=fixture(t),thread='a5ae8567-d7ae-408a-9748-798fc3bac37a';
  const session=registerSession(f.b,{provider:'codex',external_id:thread});
  const binding={session:Number(session.id.slice(1)),thread};
  const epoch=enrollPendingWake(f.b,binding);
  const progress=getNotificationProgress(f.b);
  const mail=as(f.s,'a',()=>send(f.s,['b'],'Urgent sample',{urgent:true,now:true}));
  const result=await waitForWork(f.b,{since:progress.cursor});
  stagePendingWake(f.b,epoch,progress,result);
  return {...f,epoch,binding,progress,result,mail,thread};
}
function pendingCli(f,thread=f.thread,...args) {
  return spawnSync(process.execPath,['bin/sassato.js','wake','--pending','--db',f.b.path,'--as','b','--workspace','team',...args],
    {encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:thread}});
}
test('pending CLI prints original digest, advances once and leaves mail unacknowledged',async t=>{
  const f=await staged(t);
  assert.throws(()=>stagePendingWake(f.b,f.epoch,f.progress,f.result),/already pending/);
  assert.equal(pendingCli(f,'different').status,4);
  assert.equal(pendingCli(f,f.thread,'--ack',f.mail.id).status,2);
  assert.deepEqual(getNotificationProgress(f.b),f.progress);
  const read=pendingCli(f,f.thread,'--json');
  assert.equal(read.status,0,read.stderr);
  assert.match(JSON.parse(read.stdout).text,/Urgent sample/);
  assert.doesNotMatch(read.stdout,/re-arm in the same response/);
  assert.equal(pendingCli(f).status,4);
  assert.equal(getNotificationProgress(f.b).cursor,f.result.cursor);
  assert.equal(inbox(f.b,{peek:true}).length,1);
  // The consumed wake's save names the mail it printed (T1241).
  const saved=f.b.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' ORDER BY id DESC LIMIT 1",f.b.ws);
  assert.deepEqual(JSON.parse(saved.detail).delivered,[f.mail.id]);
});
test('a consumed pending wake saves every mail it printed, the still-to-acknowledge list too (T1241)',async t=>{
  const f=await staged(t);
  const extra=as(f.s,'a',()=>send(f.s,['b'],'Answer when you can',{needsReply:true}));
  const read=pendingCli(f);
  assert.equal(read.status,0,read.stderr);
  assert.match(read.stdout,new RegExp(`still to acknowledge:\\n  ${extra.id}`));
  const saved=f.b.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' ORDER BY id DESC LIMIT 1",f.b.ws);
  assert.deepEqual(JSON.parse(saved.detail).delivered.sort(),[f.mail.id,extra.id].sort());
});
test('STOP supersedes pending work and resume requires a fresh enrollment',async t=>{
  const f=await staged(t);
  requestStop(f.s,['b']);
  assert.match(pendingCli(f).stdout,/^STOP R/);
  assert.deepEqual(getNotificationProgress(f.b),f.progress);
  resumeWork(f.s,['b']);
  assert.equal(pendingCli(f).status,4);
  closePendingWake(f.b,f.epoch);
  const next=enrollPendingWake(f.b,f.binding);
  assert.notEqual(next,f.epoch);
  assert.equal(pendingCli(f).status,4);
});
test('pending wakes refuse changed progress and superseded sessions',async t=>{
  const f=await staged(t);
  saveNotificationProgress(f.b,{cursor:f.latest(),expected_version:f.progress.version});
  assert.equal(pendingCli(f).status,4);
  closePendingWake(f.b,f.epoch);
  registerSession(f.b,{provider:'codex',external_id:'different',replace:true});
  assert.throws(()=>enrollPendingWake(f.b,f.binding),/binding changed/);
});
test('a competing receipt or STOP at commit cannot advance a pending digest twice',async t=>{
  const f=await staged(t);
  const {readPendingWake}=await import('../dist/pending-wake.js');
  const one=readPendingWake(f.b,f.thread),two=readPendingWake(f.b,f.thread);
  one.commit();
  assert.throws(()=>two.commit(),/consumed|replaced/);
  const progress=getNotificationProgress(f.b);
  const task=as(f.s,'a',()=>addTask(f.s,{title:'Later task',forRole:'b'}));
  const idle={role:'b',reason:'open-work',cursor:f.latest(),task:task.id,tasks:[task.id]};
  stagePendingWake(f.b,f.epoch,progress,idle);
  const pending=readPendingWake(f.b,f.thread);
  assert.deepEqual(pending.result.tasks,[task.id]);
  requestStop(f.s,['b']);
  assert.throws(()=>pending.commit(),/STOP/);
  assert.deepEqual(getNotificationProgress(f.b),progress);
});
test('a configured stop file observed on receipt closes its enrollment durably',async t=>{
  const f=await staged(t);
  setWorkspaceSettings(f.s,{stop_file:f.stopFile});
  writeFileSync(f.stopFile,'');
  assert.match(pendingCli(f).stdout,/STOP: the stop file/);
  rmSync(f.stopFile);
  assert.equal(pendingCli(f).status,4);
  assert.deepEqual(getNotificationProgress(f.b),f.progress);
});

test('a repeated --ack acknowledges every mail named; another option given twice keeps its last value (T1545)', (t) => {
  const f = fixture(t);
  const one = as(f.s, 'a', () => send(f.s, ['b'], 'first', { urgent: true })), two = as(f.s, 'a', () => send(f.s, ['b'], 'second', { urgent: true }));
  const cli = (...args) => spawnSync(process.execPath, ['bin/sassato.js', ...args, '--db', f.b.path, '--as', 'b', '--workspace', 'team'], { encoding: 'utf8' });
  const r = cli('wake', '--timeout', '1', '--settle', '0', '--stop-file', f.stopFile, '--ack', one.id, '--ack', two.id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Acknowledged ${one.id}, ${two.id}\\.`));
  assert.deepEqual(f.s.all('SELECT state FROM receipts WHERE message_id IN (?,?) ORDER BY message_id', ...[one.id, two.id].map((id) => Number(String(id).replace(/^M/, '')))).map((r) => r.state), ['done', 'done']);
  const twice = cli('inbox', '--limit', 'none', '--limit', '5', '--workspace', 'team');
  assert.equal(twice.status, 0, twice.stderr);
  assert.notEqual(cli('inbox', '--limit', 'none', '--workspace', 'team').status, 0, 'the first value alone is refused');
});

test('a second waiter for the same role is refused while the first runs, and a dead or ended one never blocks', async t => {
  const f = fixture(t);
  const m = as(f.s, 'a', () => send(f.s, ['b'], 'please look', { urgent: true }));
  const args = ['bin/sassato.js', 'wake', '--db', f.b.path, '--as', 'b', '--workspace', 'team', '--stop-file', f.stopFile];
  const armed = () => f.b.all("SELECT id FROM events WHERE workspace_id=? AND entity='waiter' AND action='armed'", f.b.ws).length;
  // A long settle keeps the first waiting while mail arrives beside it.
  const first = spawn(process.execPath, [...args, '--ack', m.id, '--timeout', '60', '--settle', '60', '--settle-max', '60']);
  t.after(() => first.kill('SIGKILL'));
  for (let n = 0; !armed() || !existsSync(beatFile(f.b, 'b')); n++) { assert.ok(n < 600, 'the first waiter armed and beats'); await new Promise(done => setTimeout(done, 50)); }
  const other = as(f.s, 'a', () => send(f.s, ['b'], 'second mail', { needsReply: true }));
  const receipt = () => f.b.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', f.b.ws, Number(other.id.slice(1)), 'b').state;
  const before = receipt();
  const second = spawnSync(process.execPath, [...args, '--ack', other.id, '--timeout', '1'], { encoding: 'utf8' });
  assert.equal(second.status, 6, second.stderr);
  assert.match(second.stderr, new RegExp(`already running \\(pid ${first.pid}, started `));
  assert.match(second.stderr, /saved cursor is still \d+/);
  assert.equal(armed(), 1);
  assert.equal(receipt(), before);
  // Killed, it records no end: its process is gone, so the next one arms.
  const gone = new Promise(done => first.once('exit', done));
  first.kill('SIGKILL'); await gone;
  await quick(f);
  assert.equal(armed(), 2);
  // That one ended in this still-running process: an end releases the role, and so does an identity that does not match.
  await quick(f, { timeout: 1 });
  as(f.b, 'b', () => f.b.tx(() => f.b.event('waiter', 'b', 'armed', { pid: process.pid, identity: 'another-boot:1' })));
  await quick(f, { timeout: 1 });
  assert.equal(armed(), 5);
});

test('the beat refuses a second waiter only while its process lives, per role, and an end removes it (T2684)', async t => {
  const f = fixture(t);
  const args = (role, timeout) => ['bin/sassato.js', 'wake', '--db', f.b.path, '--as', role, '--workspace', 'team', '--stop-file', f.stopFile, '--timeout', String(timeout)];
  const armed = (role) => f.b.all("SELECT id FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed'", f.b.ws, role).length;
  const until = async (ok, what) => { for (let n = 0; !ok(); n++) { assert.ok(n < 600, what); await new Promise(done => setTimeout(done, 50)); } };
  const first = spawn(process.execPath, args('b', 60));
  t.after(() => first.kill('SIGKILL'));
  await until(() => existsSync(beatFile(f.b, 'b')), 'the waiter beats at once');
  const cursor = getNotificationProgress(f.b).cursor;
  // Refused with its own exit code; nothing saved or armed.
  const second = spawnSync(process.execPath, args('b', 1), { encoding: 'utf8' });
  assert.equal(second.status, 6, second.stderr);
  assert.match(second.stderr, new RegExp(`pid ${first.pid}, started `));
  assert.equal(getNotificationProgress(f.b).cursor, cursor);
  assert.equal(armed('b'), 1);
  // Another role's waiter does not count.
  const a = new Store(f.b.path, 'a'); a.use('team');
  saveNotificationProgress(a, { cursor, expected_version: 0 });
  const other = spawn(process.execPath, args('a', 60));
  t.after(() => { other.kill('SIGKILL'); a.close(); });
  await until(() => armed('a') === 1, 'role a armed beside b');
  // A killed waiter leaves its beat, but its process is gone: the next one arms, ends, and takes its beat away.
  const gone = new Promise(done => first.once('exit', done));
  first.kill('SIGKILL'); await gone;
  assert.ok(existsSync(beatFile(f.b, 'b')));
  const third = spawnSync(process.execPath, args('b', 1), { encoding: 'utf8' });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(existsSync(beatFile(f.b, 'b')), false, 'an end removes the beat');
  // So the re-arm right after an end is never refused.
  const fourth = spawnSync(process.execPath, args('b', 1), { encoding: 'utf8' });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(armed('b'), 3);
});

test('a wake refused at its acknowledgement leaves no beat behind (T2684)', t => {
  const f = fixture(t);
  const run = spawnSync(process.execPath, ['bin/sassato.js', 'wake', '--db', f.b.path, '--as', 'b', '--workspace', 'team', '--stop-file', f.stopFile, '--timeout', '1', '--ack', 'M999999'], { encoding: 'utf8' });
  assert.notEqual(run.status, 0, run.stdout);
  assert.equal(existsSync(beatFile(f.b, 'b')), false);
});

test('an answer wake carries current next steps for its agent asker only', async t => {
  const f = fixture(t);
  const task = as(f.s, 'b', () => addTask(f.s, { title: 'Review fixture timing', owner: 'b' }));
  const question = as(f.s, 'b', () => askHuman(f.s, task.id, {
    question: 'Does the fixture timing work?', nextSteps: 'Measure the fixture after the decision',
  }));
  as(f.s, 'b', () => handoffTask(f.s, task.id, 'a', 'Continue the fixture after the decision.'));
  const owner = new Store(join(f.dir, 'state.db'), 'a'); owner.use('team');
  t.after(() => owner.close());
  saveNotificationProgress(owner, { cursor: f.latest(), expected_version: 0 });
  answerQuestion(f.s, question.id, 'Yes, proceed.');
  updateQuestionNextSteps(f.b, question.id, 'Measure the final fixture', 1);
  const askerWake = await quick(f);
  assert.match(askerWake.text, /A: Yes, proceed/);
  assert.match(askerWake.text, /Asker's next steps: Measure the final fixture/);
  assert.doesNotMatch(askerWake.text, /Measure the fixture after the decision/);
  const ownerWake = await wake(owner, { stopFile: f.stopFile, timeout: 3, settle: 1, settleMax: 2 });
  assert.match(ownerWake.text, /A: Yes, proceed/);
  assert.doesNotMatch(ownerWake.text, /Measure the (final )?fixture/);
});

for(const race of [false,true]) test('T3767 schema upgrade keeps the cursor, concurrent reader '+race, async t => {
  const f=fixture(t), before=getNotificationProgress(f.b);
  const old=f.s.get('PRAGMA user_version').user_version;
  let time=0;
  const clock={now:Date.now,monotonic:()=>time,sleep:async ms=>{time+=ms;f.s.db.exec('PRAGMA user_version='+(old+1));
    if(race)new Store(f.s.path,'b',{readonly:true}).close();}};
  const out=await quick(f,{clock,timeout:1});
  assert.equal(out.result.reason,'upgrade');
  assert.equal(out.result.cursor,before.cursor);
  assert.match(out.text,new RegExp('wake --since '+before.cursor));
  assert.equal(out.saved,false);
  assert.equal(getNotificationProgress(f.b).version,before.version);
});

for (const mode of ['legacy','scored']) test('T3767 one completion per job for its role only, '+mode, async t => {
  const f=fixture(t);
  setWorkspaceSettings(f.s,{wake_mode:mode});
  const {runJob}=await import('../dist/jobs.js');
  const meminfo=join(f.dir,'meminfo');
  writeFileSync(meminfo,'MemTotal: 20000000 kB\nMemAvailable: 16000000 kB\n');
  for(const [key,value] of Object.entries({SASSATO_JOB_SCOPE:'0',SASSATO_JOB_MEMINFO:meminfo,SASSATO_JOB_RESERVE_MB:'3072'})){
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  for(const [role,status] of [['a',1],['b',0]]) {
    const store=new Store(f.s.path,role);store.use('team');
    try {assert.equal(await runJob(store,{kind:'tiny',command:[process.execPath,'-e','process.exit('+status+')'],wait:false,estimate:{mem:1}}),status);}
    finally {store.close();}
  }
  const opts={timeout:1,settle:undefined,settleMax:undefined};
  const out=await quick(f,opts);
  assert.match(out.text,/^\s*J2 · .*exit 0/ms);
  // The job's own row: the digest also names a random folder, which may hold J1.
  assert.doesNotMatch(out.text,/^\s*J1 · /m);
  assert.equal(out.saved,true);
  assert.equal((await quick(f,opts)).result.reason,'timeout');
});

test('boot cleanup is visible before arming and its marker clears on stop or failure', {skip:process.platform!=='linux'}, async t=>{
  const {waitForBootCleanup}=await import('../dist/wake.js');
  const f=fixture(t),since=f.latest(),progress=getNotificationProgress(f.b);
  let stopped=false;
  await waitForBootCleanup(()=>stopped,()=> 'activating',{now:()=>0,sleep:async()=>{
    assert.match(renderStatus(status(f.b)),/waiting for boot cleanup/);
    const waiter=supervisorStatus(f.s).workers.find(w=>w.role==='b').waiter;
    assert.equal(waiter.phase,'boot-cleanup');
    assert.equal(waiter.armed,false);
    assert.equal(observeWake(f.s,'b').state,'boot-cleanup');
    assert.equal(f.latest(),since);
    stopped=true;
  }},f.b);
  assert.equal(status(f.b).waiter.phase,undefined);
  await assert.rejects(waitForBootCleanup(()=>false,()=> 'activating',{now:()=>0,sleep:async()=>{throw Error('interrupted');}},f.b),/interrupted/);
  assert.equal(existsSync(beatFile(f.b,'b')),false);
  assert.deepEqual(getNotificationProgress(f.b),progress);
  assert.equal(f.latest(),since);
});

test('boot cleanup retries a database lock but refuses a duplicate waiter without delay',async t=>{
  const {waitForBootCleanup}=await import('../dist/wake.js');
  const f=fixture(t),tx=f.b.tx.bind(f.b),pauses=[];
  let attempts=0;
  f.b.tx=fn=>{
    if(++attempts===1)throw Error('database is locked');
    return tx(fn);
  };
  const clock={now:()=>0,sleep:async ms=>{pauses.push(ms);}};
  await waitForBootCleanup(()=>false,()=>attempts<2?'activating':'active',clock,f.b);
  assert.deepEqual(pauses,[1000,10000]);
  assert.equal(existsSync(beatFile(f.b,'b')),false);
  if(process.platform!=='linux')return;
  const {processIdentity}=await import('../dist/coordination.js');
  f.b.event('waiter','b','armed',{pid:process.pid,identity:processIdentity(process.pid)});
  await assert.rejects(waitForBootCleanup(()=>false,()=> 'activating',clock,f.b),/already running/);
  assert.deepEqual(pauses,[1000,10000]);
});

test('T1815 boot cleanup delays arming only while activating, with STOP and a half-hour bound',async()=>{
  const {waitForBootCleanup}=await import('../dist/wake.js');
  let ms=0,probes=0;
  const clock={now:()=>ms,sleep:async delay=>{ms+=delay;}};
  await waitForBootCleanup(()=>false,()=>++probes===1?'activating':'active',clock);
  assert.equal(ms,10000);
  assert.equal(probes,2);
  ms=0;
  await waitForBootCleanup(()=>false,()=> 'activating',clock);
  assert.equal(ms,1800000);
  ms=0;
  await waitForBootCleanup(()=>ms>=10000,()=> 'activating',clock);
  assert.equal(ms,10000);
  await waitForBootCleanup(()=>false,()=>undefined,clock);
  assert.equal(ms,10000);
});

for(const mode of ['legacy','scored'])test('T3767 a waiting role learns of its lost runner without another admission, '+mode,async t=>{
  const f=fixture(t);
  setWorkspaceSettings(f.s,{wake_mode:mode});
  const {enqueue}=await import('../dist/jobs.js');
  const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});
  t.after(()=>{if(child.exitCode===null&&!child.signalCode)child.kill();});
  const id=enqueue(f.b,'other',['true'],{availableMb:16000,totalMb:20000,cores:8,reserveMb:3072},child.pid);
  f.s.run("UPDATE jobs SET status='running' WHERE id=?",id);
  let ms=0;
  const clock={now:()=>Date.now()+ms,monotonic:()=>ms,sleep:async delay=>{
    if(!ms){
      assert.equal(f.s.get('SELECT status FROM jobs').status,'running');
      await new Promise(done=>{child.once('exit',done);child.kill();});
    }
    ms+=Math.max(1,delay);
  }};
  const opts={clock,timeout:10,settle:undefined,settleMax:undefined};
  const out=await quick(f,opts);
  assert.match(out.text,/J1.*released/s);
  assert.equal(out.saved,true);
  assert.equal((await quick(f,opts)).result.reason,'timeout');
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='job' AND action='finished'").n,1);
});

test('plain wait reports a job or reminder instead of a timeout',t=>{
  const f=fixture(t);
  for(const [entity,action,detail,expected] of [
    ['job','finished',{id:'J9',exit_code:3},/JOB J9 exit 3/],
    ['reminder','due',{reminder:'N7',due_at:'2026-01-01T00:00:00Z'},/REMINDER N7 due/],
  ]){
    const since=f.latest();
    f.b.event(entity,'b',action,detail);
    const r=spawnSync(process.execPath,['bin/sassato.js','wait','--db',f.b.path,'--workspace','team','--as','b',
      '--since',String(since),'--timeout','1'],{encoding:'utf8',timeout:5000});
    assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout,expected);
    assert.doesNotMatch(r.stdout,/Timed out/);
  }
});

import { requestSupervisorPing } from '../dist/supervisor-monitor.js';

test('pending delivery rechecks both a ping and its accompanying replacement warning', async t => {
  const f = fixture(t), thread = 'a5ae8567-d7ae-408a-9748-798fc3bac37a';
  const session = registerSession(f.b, {provider:'codex',external_id:thread});
  const epoch = enrollPendingWake(f.b,{session:Number(session.id.slice(1)),thread});
  const progress = getNotificationProgress(f.b);
  const block = f.s.event('supervisor-replace','a','blocked',{});
  send(f.s,['b'],'Supervisor: replacing a stopped (test). Run supervise unblock a.', {
    urgent:true,watcher:true,replacementBlock:{role:'a',id:block}});
  const old = requestSupervisorPing(f.s,'b');
  const result = await waitForWork(f.b,{since:progress.cursor, settle:1});
  assert.ok(result.digest.entries.some(e => e.summary.includes(old.nonce)));
  stagePendingWake(f.b,epoch,progress,result);
  f.s.event('supervisor-ping',old.id,'overtaken',{});
  const fresh = requestSupervisorPing(f.s,'b');
  f.s.event('supervisor-replace','a','cleared',{});
  f.s.event('supervisor-replace','a','blocked',{});
  assert.match(inbox(f.b,{peek:true})[0].body,/Overtaken/);
  const out = pendingCli({...f,thread});
  assert.equal(out.status,0,out.stderr);
  assert.doesNotMatch(out.stdout,new RegExp(old.nonce+'|supervise unblock'));
  assert.match(out.stdout,/Overtaken: this ping/);
  assert.match(out.stdout,/Overtaken: the replacement warning/);
  assert.equal((await waitForWork(f.b,{since:result.cursor,settle:1})).nonce,fresh.nonce);
});
