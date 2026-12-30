import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync,symlinkSync,realpathSync,chmodSync,lstatSync,statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Store } from '../dist/storage.js';
import { initWorkspace,status,renderStatus } from '../dist/admin.js';
import { acknowledge,registerSession,send,setRole } from '../dist/coordination.js';
import { readPendingWake } from '../dist/pending-wake.js';
import { acknowledgeSupervisorPing, supervisorStatus } from '../dist/supervisor-monitor.js';
import { lookAt, runRound } from '../dist/supervisor-service.js';
import { requestStop } from '../dist/control.js';
import { saveNotificationProgress,getNotificationProgress } from '../dist/notification-progress.js';
import { launchWatch,reconcileWatch,handedOver } from '../dist/launch-watch.js';
import { windowArgs } from '../dist/launch-watched.js';
import { launchLockPath,grantManagedWatch } from '../dist/launch-admission.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { sidecar,walWriter } from '../dist/supervised-watch.js';
import { acceptCodexVersion,workspaceSettings,setWorkspaceSettings,checkCodexVersion } from '../dist/workspace-settings.js';

const thread='f837a924-bc2e-472b-9bca-07b93cc531ae';
async function until(fn) {
  for(let i=0;i<150;i++){if(fn())return;await delay(40);}
  throw Error('Fixture condition timed out');
}
async function fixture(t,mode='success',link=false,version='0.167.0',args=undefined) {
  const dir=mkdtempSync(join(tmpdir(),'sas-lwatch-')), db=join(dir,'db'),log=join(dir,'calls');
  const endpoint=join(dir,'server'),server=createServer();server.listen(endpoint);await once(server,'listening');
  if(link)symlinkSync(endpoint,join(dir,'server.sock'));
  const remote='unix://'+(link?join(dir,'server.sock'):endpoint);
  const provider=join(dir,'codex');
  writeFileSync(provider,`#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli '+${JSON.stringify(version)});if(${JSON.stringify(mode)}==='notice')console.error('A newer version is available');}
else if(args.includes('--help'))console.log('--thread --remote --resume --message');
else if(args[0]==='queue'){
 fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
 if(${JSON.stringify(mode)}==='slow' && !fs.existsSync(${JSON.stringify(join(dir,'slow-once'))})){fs.writeFileSync(${JSON.stringify(join(dir,'slow-once'))},'1');setInterval(()=>{},1000);return;}
 if(${JSON.stringify(mode)}==='warning' || (${JSON.stringify(mode)}==='stop-warning' && args.join(' ').includes('Check Sassato STOP'))){console.error('resume unavailable');setTimeout(()=>{},350);}
 console.log('Queued message ${thread} for thread ${thread}.');
}else {fs.writeFileSync(${JSON.stringify(join(dir,'up'))},'1');setInterval(()=>{},1000)}
`,{mode:0o700});
  const child=spawn(provider,args?args(remote):['--remote',remote,'resume',thread],{stdio:'ignore'});
  const exited=once(child,'exit');await until(()=>existsSync(join(dir,'up')));
  const originalPath=process.env.PATH;process.env.PATH=dir+':'+originalPath;
  const operator=new Store(db,'human',{create:true});
  initWorkspace(operator,'team',{roles:[{name:'human',kind:'human'},{name:'b',provider:'codex',working_dir:dir}]});operator.use('team');
  const worker=new Store(db,'b');worker.use('team');
  registerSession(worker,{provider:'codex',external_id:thread,pid:child.pid});
  saveNotificationProgress(worker,{cursor:0,expected_version:0});
  // The fake creates the log before it writes its line: only whole lines (ending in a newline) count (T1427).
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').split('\n').slice(0,-1).map(line=>JSON.parse(line)):[];
  const cli=(...args)=>spawnSync(process.execPath,[resolve('bin/sassato.js'),...args,'--db',db,'--as','b','--workspace','team'],
    {encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:thread}});
  t.after(async()=>{process.env.PATH=originalPath;worker.close();operator.close();child.kill();await exited;if(server.listening)server.close();rmSync(dir,{recursive:true,force:true});});
  return {operator,worker,dir,remote,calls,cli,child,server};
}
test('attached thread gets one fixed prompt per pending result, STOP preempts receipt',async t=>{
  const f=await fixture(t);
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  send(f.operator,['b'],'Private first message',{now:true});
  await until(()=>f.calls().length===1);
  const read=f.cli('wake','--pending');
  assert.equal(read.status,0,read.stderr);
  assert.match(read.stdout,/Private first message/);
  send(f.operator,['b'],'Private second message',{now:true});
  await until(()=>f.calls().length===2);
  assert.ok(f.calls().every(a=>a[a.indexOf('--message')+1]==='Run sas wake --pending --as b --workspace team. Your launcher does the waiting: arm no waiter.'));
  assert.doesNotMatch(JSON.stringify(f.calls()),/Private/);
  assert.ok(f.calls().every(a=>a[a.indexOf('--thread')+1]===thread && a[a.indexOf('--remote')+1]===f.remote));
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  assert.equal(f.calls().length,3);assert.match(f.calls()[2].join(' '),/Check Sassato STOP/);
  assert.equal(existsSync(launchLockPath(f.operator,'b')),false);
  assert.equal(f.child.exitCode,null);
});
test('a stalled wake names only the task ID and asks for work in this turn, never on STOP (T3666)', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const f = await fixture(t);
  const { addTask, takeTask } = await import('../dist/tasks.js');
  const task = takeTask(f.worker, addTask(f.operator, { title: 'Private task', forRole: 'b' }).id);
  mock.timers.tick(31 * 60_000);
  f.worker.event('supervisor-ping', 'b', 'acknowledged');
  send(f.operator, ['b'], 'Private message', { now: true });
  const run = launchWatch(f.operator, 'b', f.remote, thread);
  run.catch(() => {});
  await until(() => f.calls().length === 1);
  requestStop(f.operator, ['b']);
  assert.equal((await run).reason, 'stopped');
  const [wake, stop] = f.calls().map(args => args[args.indexOf('--message') + 1]);
  assert.match(wake, new RegExp(task.id + ' and continue work in this turn'));
  assert.match(wake, /record the blocker and run sas pick/);
  assert.doesNotMatch(wake, /Private/);
  assert.match(stop, /Check Sassato STOP/);
  assert.doesNotMatch(stop, /continue work/);
});
test('a wake asks for reconciliation of a dropped dependency without offering the blocked task (T3672)', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const f = await fixture(t);
  const { addDependency, addTask, dropTask, takeTask } = await import('../dist/tasks.js');
  const held = takeTask(f.worker, addTask(f.operator, { title: 'Private work', forRole: 'b' }).id);
  const prior = addTask(f.operator, { title: 'Private prerequisite' });
  addDependency(f.worker, held.id, prior.id);
  dropTask(f.operator, prior.id, 'Cancelled');
  mock.timers.tick(31 * 60_000);
  f.worker.event('supervisor-ping', 'b', 'acknowledged');
  send(f.operator, ['b'], 'Private message', { now: true });
  const run = launchWatch(f.operator, 'b', f.remote, thread);
  run.catch(() => {});
  await until(() => f.calls().length === 1);
  requestStop(f.operator, ['b']);
  assert.equal((await run).reason, 'stopped');
  const [wake, stop] = f.calls().map(args => args[args.indexOf('--message') + 1]);
  assert.ok(wake.includes('check ' + held.id + '. Dropped prerequisite ' + prior.id));
  assert.doesNotMatch(wake, /Private|continue work/);
  assert.doesNotMatch(stop, /prerequisite|sas pick/);
});

test('a failed optional task lookup leaves the pending wake and STOP deliverable (T3672)', async t => {
  const f = await fixture(t);
  const get = Store.prototype.get;
  let attempts = 0;
  t.mock.method(Store.prototype, 'get', function (sql, ...args) {
    if (sql.startsWith('SELECT provider,started_at,ended_at FROM sessions')) {
      attempts++;
      throw Error('Private lookup failed');
    }
    return get.call(this, sql, ...args);
  });
  send(f.operator, ['b'], 'Private message', { now: true });
  const run = launchWatch(f.operator, 'b', f.remote, thread);
  run.catch(() => {});
  await until(() => f.calls().length === 1);
  assert.equal(attempts, 1);
  assert.match(f.calls()[0].join(' '), /Run sas wake --pending/);
  assert.match(f.cli('wake', '--pending').stdout, /Private message/);
  requestStop(f.operator, ['b']);
  assert.equal((await run).reason, 'stopped');
  assert.equal(attempts, 1, 'STOP bypasses the optional read');
  assert.match(f.calls()[1].join(' '), /Check Sassato STOP/);
  assert.doesNotMatch(JSON.stringify(f.calls()), /Private/);
});

test('warning despite exit zero suspends, preserves pending work, explicit close allows replay',async t=>{
  const f=await fixture(t,'warning');
  send(f.operator,['b'],'Deliver once',{now:true});
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/uncertain/);
  assert.deepEqual(status(f.worker).watcher,{state:'exited',epoch:status(f.worker).watcher.epoch,reason:'queue delivery uncertain'});
  assert.equal(getNotificationProgress(f.worker).cursor,0);
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/Close the existing/);
  assert.equal(f.calls().length,1);
  const epoch=f.worker.get("SELECT id FROM events WHERE entity='wake-enrollment' AND action='opened'").id;
  assert.ok(f.worker.get("SELECT id FROM messages WHERE sender='b' AND body LIKE '%suspended%'"));
  const urgent=f.worker.all("SELECT body FROM messages WHERE sender='b' AND urgent=1 AND body LIKE 'The Codex waiter for b stopped%'");
  assert.equal(urgent.length,1);assert.match(urgent[0].body,/stopped: queue delivery uncertain\./);assert.doesNotMatch(urgent[0].body,/Deliver once|resume unavailable/);
  f.operator.event('watch-dispatch','b','exited',{epoch:1,reason:'queue delivery uncertain'});
  const after=status(f.worker).watcher;
  assert.equal(after.state,'exited');assert.equal(after.start_refused,'an earlier enrollment is still open');
  assert.match(renderStatus(status(f.worker)),/watcher exited E\d+ \(queue delivery uncertain\), a restart refused \(an earlier enrollment is still open\)/);
  assert.equal(f.cli('wake','--pending').status,0);
  assert.equal(reconcileWatch(f.operator,'b',epoch).closed,epoch);
});
test('a turn longer than the deadline keeps the one queued wake: one alert, receipt later, watch goes on',async t=>{
  const f=await fixture(t);
  send(f.operator,['b'],'Work',{now:true});
  let n=0;const clock=()=>++n*300001;
  const run=launchWatch(f.operator,'b',f.remote,thread,clock);run.catch(()=>{});
  await until(()=>!!f.worker.get("SELECT id FROM events WHERE entity='watch-dispatch' AND action='overdue'"));
  await delay(300);
  assert.equal(f.calls().length,1);
  assert.equal(f.worker.all("SELECT id FROM events WHERE entity='watch-dispatch' AND action='overdue'").length,1);
  const alerts=f.worker.all("SELECT body FROM messages WHERE sender='b' AND body LIKE '%no receipt for five minutes%'");
  assert.equal(alerts.length,1);assert.equal(f.worker.get("SELECT id FROM messages WHERE sender='b' AND urgent=1"),undefined);
  assert.equal(f.worker.get("SELECT id FROM events WHERE entity='watch-dispatch' AND action='exited'"),undefined);
  assert.equal(f.cli('wake','--pending').status,0);
  send(f.operator,['b'],'More work',{now:true});
  await until(()=>f.calls().length===2);
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  assert.equal(f.worker.all("SELECT id FROM messages WHERE sender='b' AND body LIKE '%no receipt for five minutes%'").length,1);
});
// T3509. Replay the three observed deadline-to-ack intervals. A turn is
// still working on wake A while the launcher queues the ping as wake B.
// T5985: the session is given B five seconds before it answers, so all three are in time.
for (const [scenario, lateBy] of [
  ['T3501', 10_000], ['T3659', 109_225], ['T3711', 264_935],
  ['qualifying write', 10_000], ['silence', null],
]) {
  test('queued ping during a prior turn: ' + scenario, async t => {
    const { addTask, takeTask, noteTask } = await import('../dist/tasks.js');
    const start = Date.parse('2026-12-15T07:19:36Z');
    const pace = 15 * 60_000;
    t.mock.timers.enable({ apis: ['Date'], now: start - pace - 60_000 });
    const at = ms => t.mock.timers.tick(start + ms - Date.now());
    const f = await fixture(t);
    const { operator, worker } = f;
    setRole(operator, 'lead', { kind: 'agent', provider: 'claude' });
    setWorkspaceSettings(operator, { supervised_roles: ['b'], nudge_minutes: 15, nudge_escalate: 'lead' });
    const task = takeTask(worker, addTask(operator, { title: 'Held work', forRole: 'b' }).id);
    const round = (now = Date.now()) => runRound(operator, now, { locks: [], log() {} })[0].decision;
    const monitor = () => supervisorStatus(operator).workers.find(w => w.role === 'b').responsiveness;
    const look = () => lookAt(operator, 'b', Date.now(), []);
    const confirmed = () => worker.all(`SELECT created_at FROM events WHERE entity='watch-dispatch'
      AND action='returned' AND json_extract(detail,'$.confirmed')=1 ORDER BY id`);
    const reports = () => worker.all("SELECT body FROM messages WHERE body LIKE 'Standing still%'");

    at(-5000);
    const first = send(operator, ['b'], 'Start the previous turn', { now: true });
    let observed;
    const run = launchWatch(operator, 'b', f.remote, thread, () => (observed = Date.now()));
    run.catch(() => {});
    try {
      await until(() => confirmed().length === 1);
      at(2000);
      const wakeA = readPendingWake(worker, thread);
      assert.equal(wakeA.result.message.id, first.id);
      assert.ok(wakeA.commit([]).saved);
      acknowledge(worker, first.id);
      worker.event('session', 'b', 'busy');
      const before = getNotificationProgress(worker);

      // The service stamps the request with its earlier round time.
      at(9000);
      assert.equal(round(start).verdict, 'nudge');
      const ping = monitor().ping;
      assert.equal(Date.parse(ping.requested_at), start);
      assert.equal(Date.parse(ping.deadline), start + pace, 'nobody has seen it');
      const event = worker.get("SELECT created_at FROM events WHERE entity='supervisor-ping' AND action='requested'");
      assert.equal(Date.parse(event.created_at), start + 9000);
      at(10_000);
      await until(() => confirmed().length === 2);
      assert.equal(Date.parse(confirmed()[1].created_at), start + 10_000);
      const wrote = scenario === 'qualifying write';
      if (wrote) {
        at(102_000);
        noteTask(worker, task.id, 'Progress during the previous turn');
      }
      at(121_000);
      // Let the launcher observe the outstanding delivery while the prior
      // turn is busy. Poll scheduling uses real timers, elapsed time does not.
      await until(() => observed === Date.now());
      assert.equal(monitor().state, 'pending');
      assert.equal(look().ping, wrote ? 'none' : 'pending');
      assert.equal(round().verdict, wrote ? 'ok' : 'pending');
      assert.equal(monitor().ping.acknowledged_at, null);
      assert.deepEqual(getNotificationProgress(worker), before);
      assert.deepEqual(reports(), []);

      if (lateBy === null) {
        at(pace);
        // The task is now 31 minutes old. Its separate progress check can
        // report a stall even though the ping itself is still within grace.
        const boundary = look();
        assert.equal(boundary.stalled_task, task.id);
        assert.equal(boundary.ping, 'pending');
        at(pace + 1);
        assert.equal(round().verdict, 'unanswered');
        assert.equal(reports().length, 1);
        assert.equal(monitor().ping.acknowledged_at, null);
      } else {
        at(120_000 + lateBy - 5000);
        // The longest turn also crosses the launcher's receipt warning.
        if (scenario === 'T3711') {
          await until(() => worker.get("SELECT id FROM events WHERE entity='watch-dispatch' AND action='overdue'"));
          assert.equal(round().verdict, 'pending');
        }
        worker.event('session', 'b', 'free');
        const wake = readPendingWake(worker, thread);
        assert.equal(wake.result.nonce, ping.nonce);
        assert.ok(wake.commit([]).saved);
        assert.throws(() => wake.commit([]), /already consumed/);
        const after = getNotificationProgress(worker);
        assert.equal(after.version, before.version + 1);
        assert.equal(after.cursor, wake.result.cursor);
        assert.ok(after.cursor > before.cursor);
        assert.equal(monitor().ping.acknowledged_at, null);
        at(120_000 + lateBy);
        const ack = acknowledgeSupervisorPing(worker, wake.result.nonce, wake.result.generation);
        assert.equal(Date.parse(ack.acknowledged_at) - start, 120_000 + lateBy);
        assert.equal(Date.parse(ack.deadline), start + 120_000 + lateBy - 5000 + 120_000);
        assert.equal(wake.result.ping_deadline, ack.deadline);
        assert.equal(monitor().state, 'acknowledged');
        assert.equal(look().ping, wrote ? 'none' : 'acknowledged');
        assert.equal(round().verdict, 'ok');
        assert.deepEqual(getNotificationProgress(worker), after);
        assert.deepEqual(reports(), []);
      }
      assert.equal(f.calls().length, 2);
      assert.equal(worker.get("SELECT count(*) n FROM events WHERE entity='wake-delivery' AND action='pending'").n, 2);
      assert.equal(worker.get('SELECT count(*) n FROM supervisor_pings').n, 1);
      assert.equal(worker.get("SELECT count(*) n FROM events WHERE entity='supervisor-restart'").n, 0);
      assert.equal(f.child.exitCode, null);
    } finally {
      requestStop(operator, ['b']);
      assert.equal((await run).reason, 'stopped');
    }
  });
}

test('a wake waiting for its receipt ends the watch when the app server is gone, saying so',async t=>{
  const f=await fixture(t);
  send(f.operator,['b'],'Work',{now:true});
  const run=launchWatch(f.operator,'b',f.remote,thread,()=>performance.now()*1000);run.catch(()=>{});
  await until(()=>f.calls().length===1);
  f.server.close();
  await assert.rejects(run,/app server/);
  assert.equal(status(f.worker).watcher.reason,'the Codex app server is gone');
  assert.equal(f.calls().length,1);
  assert.equal(getNotificationProgress(f.worker).cursor,0);
});
test('a linked socket whose target is removed while a wake waits ends the watch as the app server gone',async t=>{
  const f=await fixture(t,'success',true);
  send(f.operator,['b'],'Work',{now:true});
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  await until(()=>f.calls().length===1);
  f.server.close();
  await assert.rejects(run,/app server/);
  assert.equal(status(f.worker).watcher.reason,'the Codex app server is gone');
});
test('a wake waiting for its receipt ends the watch when the window is gone, saying so',async t=>{
  const f=await fixture(t);
  send(f.operator,['b'],'Work',{now:true});
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  await until(()=>f.calls().length===1);
  f.child.kill();
  await assert.rejects(run,/live registered Codex/);
  assert.equal(status(f.worker).watcher.reason,'the Codex window is gone');
  assert.ok(f.worker.get("SELECT id FROM messages WHERE sender='b' AND urgent=1 AND body LIKE '%stopped: the Codex window is gone.%'"));
});
test('agent enrollment and a different thread or endpoint fail before dispatch',async t=>{
  const f=await fixture(t);
  await assert.rejects(launchWatch(f.worker,'b',f.remote,thread),/human/);
  await assert.rejects(launchWatch(f.operator,'b',f.remote,'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),/registered/);
  await assert.rejects(launchWatch(f.operator,'b',f.remote+'other',thread),/attached/);
  assert.deepEqual(f.calls(),[]);
});

test('crash after dispatch keeps a single pending result, recoverable without resending',async t=>{
  const f=await fixture(t);
  const args=[resolve('bin/sassato.js'),'launch-watch','b','--remote',f.remote,'--session-id',thread,
    '--db',f.worker.path,'--workspace','team','--as','human'];
  send(f.operator,['b'],'Work awaiting receipt',{now:true});
  const launcher=spawn(process.execPath,args,{stdio:'ignore'}),exit=once(launcher,'exit');
  try {
    await until(()=>f.calls().length===1);
    const locked=spawnSync(process.execPath,args,{encoding:'utf8'});
    assert.notEqual(locked.status,0);
    assert.match(locked.stderr,/Launch lock exists/);
  }finally{launcher.kill('SIGKILL');await exit;}
  assert.equal(f.calls().length,1);
  const status=f.cli('watch-status','b');
  assert.equal(status.status,0,status.stderr);
  const {epoch,pending}=JSON.parse(status.stdout);
  assert.ok(pending && epoch);
  assert.equal(f.cli('wake','--pending').status,0);
  const {unlockLaunch}=await import('../dist/launch.js');
  unlockLaunch(f.operator,['b']);
  reconcileWatch(f.operator,'b',epoch);
  assert.deepEqual(JSON.parse(f.cli('watch-status','b').stdout).epoch,null);
  assert.equal(f.calls().length,1);
});
test('quiet wait suspends when the configured policy changes without queueing a turn',async t=>{
  const f=await fixture(t);
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  await until(()=>!!f.worker.get("SELECT id FROM events WHERE entity='wake-enrollment'"));
  f.operator.run("UPDATE roles SET sandbox_mode='read-only' WHERE workspace_id=? AND name='b'",f.operator.ws);
  await assert.rejects(run,/configuration changed/);
  assert.deepEqual(f.calls(),[]);
});
test('failed STOP notification still closes the epoch and preserves the unconsumed cursor',async t=>{
  const f=await fixture(t,'stop-warning');
  send(f.operator,['b'],'Pending for next start',{now:true});
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  await until(()=>f.calls().length===1);
  requestStop(f.operator,['b']);
  await until(()=>f.calls().length===2);
  assert.equal(JSON.parse(f.cli('watch-status','b').stdout).epoch,null);
  await assert.rejects(run,/uncertain/);
  assert.equal(f.calls().length,2);
  assert.equal(getNotificationProgress(f.worker).cursor,0);
  assert.equal(JSON.parse(f.cli('watch-status','b').stdout).epoch,null);
  assert.ok(f.worker.get("SELECT id FROM messages WHERE sender='b' AND body LIKE '%STOP observed%'"));
});
test('a full page of outstanding urgent receipts does not crowd out the next wake',async t=>{
  const f=await fixture(t);
  const messages=Array.from({length:101},(_,i)=>send(f.operator,['b'],'Item '+i,{urgent:true}));
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  try{
    await until(()=>f.calls().length===1);
    const first=JSON.parse(f.cli('wake','--pending','--json').stdout);
    assert.equal(first.result.digest.total,100);
    const now=send(f.operator,['b'],'Immediate later item',{now:true});
    await until(()=>f.calls().length===2);
    const next=JSON.parse(f.cli('wake','--pending','--json').stdout);
    assert.ok(next.result.digest.entries.some(e=>e.id===now.id));
    assert.ok(!next.result.digest.entries.some(e=>e.id===messages[0].id));
  }finally{requestStop(f.operator,['b']);await run;}
});
test('the 50-minute eligible-work result survives dispatch with its original task IDs',async t=>{
  const f=await fixture(t);
  const {addTask}=await import('../dist/tasks.js');
  const task=addTask(f.operator,{title:'Eligible idle task',forRole:'b'});
  const before=getNotificationProgress(f.worker),cursor=f.worker.get('SELECT max(id) AS id FROM events').id;
  saveNotificationProgress(f.worker,{cursor,expected_version:before.version});
  const real=performance.now.bind(performance);
  let shift=0;performance.now=()=>real()+shift;
  const run=launchWatch(f.operator,'b',f.remote,thread,real);run.catch(()=>{});
  try{
    await until(()=>!!f.worker.get("SELECT id FROM events WHERE entity='wake-enrollment'"));
    shift+=50*60_000+1;
    await delay(650);
    shift+=600_001;
    await until(()=>f.calls().length===1);
    const read=JSON.parse(f.cli('wake','--pending','--json').stdout);
    assert.ok(read.result.digest.entries.some(e=>e.kind==='open-work' && e.tasks.includes(task.id)));
  }finally{performance.now=real;requestStop(f.operator,['b']);await run;}
});
test('a socket given by its symlink path (Codex 0.167) is watched',async t=>{
  const f=await fixture(t,'success',true);
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  send(f.operator,['b'],'Linked',{now:true});
  await until(()=>f.calls().length===1);
  assert.equal(f.calls()[0][f.calls()[0].indexOf('--remote')+1],'unix://'+realpathSync(join(f.dir,'server')));
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  // The socket may be a shared Codex daemon's: ending the watch leaves the link and the socket in place.
  assert.ok(lstatSync(join(f.dir,'server.sock')).isSymbolicLink());
  assert.equal(realpathSync(join(f.dir,'server.sock')),realpathSync(join(f.dir,'server')));
  assert.ok(statSync(join(f.dir,'server')).isSocket());
});
test('a symlink to something other than a socket is refused',async t=>{
  const f=await fixture(t,'success',true);
  const sock=f.remote.slice(7);rmSync(sock);writeFileSync(join(f.dir,'plain'),'x');symlinkSync(join(f.dir,'plain'),sock);
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/Unix socket/);
});
test('a link retargeted to another socket after enrollment stops the watch before dispatch',async t=>{
  const f=await fixture(t,'success',true);
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  await delay(300);
  const other=join(f.dir,'other'),server=createServer();server.listen(other);await once(server,'listening');t.after(()=>server.close());
  rmSync(f.remote.slice(7));symlinkSync(other,f.remote.slice(7));
  send(f.operator,['b'],'After the swap',{now:true});
  await assert.rejects(run);
  assert.equal(f.calls().length,0);
});
test('a socket in a folder others can write is refused',async t=>{
  const f=await fixture(t,'success',true);
  chmodSync(f.dir,0o777);
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/folder only that user/);
});
test('any Codex version from the floor up starts silently, an older one is refused; a human may still mark one tested (T1098, T664, T1193)',async t=>{
  const f=await fixture(t,'success',false,'0.168.0');
  assert.deepEqual(workspaceSettings(f.operator).codex_versions,['0.167.0']);
  assert.deepEqual(checkCodexVersion('codex-cli 0.167.0'),{version:'0.167.0'});
  assert.deepEqual(checkCodexVersion('codex-cli 0.171.0'),{version:'0.171.0'},'not on the list, starts without a warning');
  assert.deepEqual(checkCodexVersion('codex-cli 1.0.0'),{version:'1.0.0'});
  assert.deepEqual(checkCodexVersion('codex-cli 0.172.0-alpha.1'),{version:'0.172.0-alpha.1'},'a prerelease starts too');
  assert.deepEqual(checkCodexVersion('codex-cli 0.171.0+abc'),{version:'0.171.0+abc'});
  assert.throws(()=>checkCodexVersion('codex-cli 0.166.0-alpha.9'),/older than/);
  assert.throws(()=>checkCodexVersion('codex-cli 0.171.0 extra'),/Cannot read the Codex CLI version/);
  assert.throws(()=>checkCodexVersion('codex-cli 0.166.9'),/Codex CLI 0\.166\.9 is older than 0\.167\.0/);
  assert.throws(()=>checkCodexVersion('codex-cli 0.99.0'),/older than/);
  assert.throws(()=>acceptCodexVersion(f.worker,'0.168.0'),/Only a human accepts a Codex version/);
  const refused=f.cli('codex','accept','0.168.0');assert.notEqual(refused.status,0);assert.match(refused.stderr,/Only a human/);
  assert.deepEqual(acceptCodexVersion(f.operator,'0.168.0'),['0.167.0','0.168.0']);
  const listed=f.cli('codex','versions','--json');assert.equal(listed.status,0,listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).accepted,['0.167.0','0.168.0']);
  assert.deepEqual(acceptCodexVersion(f.operator,'0.168.0',true),['0.168.0']);
  for(let i=1;i<16;i++)acceptCodexVersion(f.operator,`1.0.${i}`);
  assert.equal(acceptCodexVersion(f.operator,'1.0.3').length,16);
  assert.throws(()=>acceptCodexVersion(f.operator,'2.0.0'),/1 to 16/);
  acceptCodexVersion(f.operator,'0.168.0',true);
  assert.throws(()=>acceptCodexVersion(f.operator,'latest'),/exact Codex version/);
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  send(f.operator,['b'],'First',{now:true});
  await until(()=>f.calls().length===1);
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
});
test('an older Codex version is refused at startup with one urgent mail and a status line (T663, T664)',async t=>{
  const f=await fixture(t,'success',false,'0.166.0');
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/older than 0\.167\.0/);
  assert.deepEqual(f.calls(),[]);
  const urgent=f.worker.all("SELECT body FROM messages WHERE urgent=1 AND body LIKE 'The Codex waiter for b did not start%'");
  assert.equal(urgent.length,1);
  assert.deepEqual(status(f.worker).watcher,{state:'refused',reason:'Codex CLI older than the oldest supported version'});
});
test('provider output never reaches the mail or the status line (T663)',async t=>{
  const f=await fixture(t,'success',false,'9.9.9 <script>secret</script>');
  await assert.rejects(launchWatch(f.operator,'b',f.remote,thread),/Cannot read the Codex CLI version/);
  const mail=f.worker.all("SELECT body FROM messages WHERE urgent=1 AND body LIKE 'The Codex waiter%'");
  assert.equal(mail.length,1);assert.equal(mail[0].body,'The Codex waiter for b did not start: Codex CLI version unreadable.');
  assert.doesNotMatch(renderStatus(status(f.worker)),/secret/);
  f.operator.event('watch-dispatch','b','refused',{reason:'<old provider text>'});
  assert.equal(status(f.worker).watcher.reason,'see the launcher terminal');
  await assert.rejects(launchWatch(f.operator,'b',f.remote,'not-a-thread'),/UUID/);
  assert.equal(f.worker.all("SELECT body FROM messages WHERE urgent=1 AND body LIKE 'The Codex waiter%'").length,2);
});
test('a notice on stderr beside a good version line is accepted (T664)',async t=>{
  const f=await fixture(t,'notice');
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  send(f.operator,['b'],'Work',{now:true});
  await until(()=>f.calls().length===1);
  assert.equal(status(f.worker).watcher.state,'enrolled');
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  assert.equal(f.worker.get("SELECT count(*) n FROM messages WHERE urgent=1 AND body LIKE 'The Codex waiter%'").n,0);
});
test('a queue call that times out is tried once more after a pause (T663)',async t=>{
  const f=await fixture(t,'slow');
  // The first call hangs for good; the limit leaves room for the retry's own process start on a loaded machine (T1295).
  const run=launchWatch(f.operator,'b',f.remote,thread,undefined,{queueTimeoutMs:2_000,retryPauseMs:50});run.catch(()=>{});
  send(f.operator,['b'],'Work',{now:true});
  await until(()=>f.calls().length===2);
  assert.ok(f.worker.get("SELECT id FROM events WHERE entity='watch-dispatch' AND action='retry'"));
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  assert.equal(f.worker.get("SELECT count(*) n FROM messages WHERE urgent=1 AND body LIKE 'The Codex waiter%'").n,0);
});

test('status says an enrolled watcher whose launcher left no word is not running (T663)',async t=>{
  const f=await fixture(t);
  f.operator.event('wake-enrollment','b','opened',{});
  const watcher=status(f.worker).watcher;
  assert.equal(watcher.state,'enrolled');
  assert.equal(watcher.launcher_running,false);
  assert.match(renderStatus(status(f.worker)),/watcher enrolled E\d+, launcher not running/);
});

test('the watcher accepts the exact window watched start opens (windowArgs), and nothing else in front',async t=>{
  const f=await fixture(t,'success',false,'0.167.0',remote=>windowArgs(remote,thread));
  const run=launchWatch(f.operator,'b',f.remote,thread);run.catch(()=>{});
  send(f.operator,['b'],'First',{now:true});
  await until(()=>f.calls().length===1);
  requestStop(f.operator,['b']);
  assert.equal((await run).reason,'stopped');
  const other=await fixture(t,'success',false,'0.167.0',remote=>['-c','model=other','--remote',remote,'resume',thread]);
  await assert.rejects(launchWatch(other.operator,'b',other.remote,thread),/Expected a Codex TUI attached/);
  const split=await fixture(t,'success',false,'0.167.0',remote=>['-c','','check_for_update_on_startup=false','--remote',remote,'resume',thread]);
  await assert.rejects(launchWatch(split.operator,'b',split.remote,thread),/Expected a Codex TUI attached/,'an empty argument splits the pair');
});
test('a quiet watched role gets the idle nudge through the launcher, twice, then the escalation mail', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const f = await fixture(t);
  setWorkspaceSettings(f.operator, { nudge_escalate: 'human' });
  const { addTask, takeTask } = await import('../dist/tasks.js');
  const task = takeTask(f.worker, addTask(f.operator, { title: 'Held work', forRole: 'b' }).id);
  saveNotificationProgress(f.worker, { cursor: f.worker.get('SELECT max(id) AS id FROM events').id, expected_version: getNotificationProgress(f.worker).version });
  // Quiet for hours before the watch starts: the start gives the full interval.
  mock.timers.tick(10 * 3600_000);
  const real = performance.now.bind(performance); let shift = 0; performance.now = () => real() + shift;
  const run = launchWatch(f.operator, 'b', f.remote, thread); run.catch(() => {});
  const count = action => f.worker.get("SELECT count(*) AS n FROM events WHERE entity='nudge' AND action=?", action).n;
  try {
    await until(() => !!f.worker.get("SELECT id FROM events WHERE entity='wake-enrollment'"));
    await delay(300);
    assert.equal(f.calls().length, 0, 'no nudge at once');
    for (const n of [1, 2]) {
      mock.timers.tick(16 * 60_000);
      // The nudge collects in the digest's quiet window before it is queued.
      await until(() => count('sent') === n);
      await delay(300);
      shift += 121_000;
      await until(() => f.calls().length === n);
      const read = f.cli('wake', '--pending');
      assert.equal(read.status, 0, read.stderr);
      assert.match(read.stdout, new RegExp(`nudge ${n} of 2`));
      assert.match(read.stdout, new RegExp(`Ready for you: ${task.id}\\.`), 'the whole text, not a cut summary');
      await delay(700);
    }
    mock.timers.tick(16 * 60_000);
    await until(() => count('escalated') === 1);
    assert.equal(f.calls().length, 2, 'the escalation wakes nobody');
  } finally { performance.now = real; requestStop(f.operator, ['b']); await run; }
});

// T2425: a supervised Codex generation says it is done with its own ready record; the watch then ends clean.
const credentials={generation:'1',token:'x'.repeat(40)};
function managed(f,state,generation,external=thread) {
  const db=f.operator.db,at=new Date().toISOString();
  f.operator.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,?,?,?)','c1',f.operator.ws,'human','/x',at);
  f.operator.run('INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,external_id,configuration_digest,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)','w1',f.operator.ws,'b','c1',generation,workerTokenHash(credentials.token),state,'codex',external,'d',at);
  f.operator.run("INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at) VALUES('t1','w1',?,'k','ready','{}',?,?)",generation,at,at);
  return db;
}
/** The generation's own store: its role, its credentials. */
function workerStore(f,t){const s=new Store(f.operator.path,'b',{managedCredentials:credentials});s.use(f.operator.workspace);t.after(()=>s.close());return s;}
const readyEvent=f=>f.operator.event('managed-transition','t1','supervised-ready',{generation:1});

test('a Codex watch ends clean, closing its enrollment, on its own generation\'s ready record and on nothing else (T2425)',async t=>{
  const f=await fixture(t);
  managed(f,'running',1);setWorkspaceSettings(f.operator,{default_human:'human'});
  const grant=grantManagedWatch(f.operator,'b',thread,'c1',credentials);
  const run=launchWatch(workerStore(f,t),'b',f.remote,thread,undefined,undefined,grant);
  const settled=run.then(r=>({r}),e=>({e}));
  await Promise.race([until(()=>f.operator.get("SELECT 1 x FROM events WHERE entity='wake-enrollment' AND action='opened'")),settled.then(o=>{throw Error('ended early: '+(o.e?.message??JSON.stringify(o.r)));})]);
  const epoch=f.operator.get("SELECT id FROM events WHERE entity='wake-enrollment' AND action='opened' ORDER BY id DESC").id;
  assert.equal(handedOver(f.operator,'b',thread,epoch),null,'a running generation is not ready');
  f.operator.run("UPDATE managed_workers SET state='ready'");
  assert.equal(handedOver(f.operator,'b',thread,epoch),null,'a ready state without its ready event is not enough');
  f.operator.run("UPDATE managed_workers SET external_id='other'");readyEvent(f);
  assert.equal(handedOver(f.operator,'b',thread,epoch),null,'another conversation\'s ready is not this watch\'s');
  f.operator.run("UPDATE managed_workers SET external_id=?",thread);
  f.operator.run("UPDATE managed_workers SET generation=2");
  assert.equal(handedOver(f.operator,'b',thread,epoch),null,'an older generation\'s ready event does not count for the new one');
  f.operator.run("UPDATE managed_workers SET generation=1");
  assert.equal(handedOver(f.operator,'b',thread,epoch)?.generation,1);
  const out=await Promise.race([settled,delay(20000).then(()=>({late:true}))]);
  assert.equal(out.r?.reason,'handover',out.e?.stack??JSON.stringify(out));
  const events=f.operator.all("SELECT action,detail FROM events WHERE entity='watch-dispatch' AND entity_id='b' ORDER BY id").map(r=>[r.action,JSON.parse(r.detail)]);
  assert.deepEqual(events.map(e=>e[0]).filter(a=>['handover-seen','ended'].includes(a)),['handover-seen','ended']);
  assert.equal(events.find(e=>e[0]==='ended')[1].reason,'handover');
  assert.equal(f.operator.get("SELECT action FROM events WHERE entity='wake-enrollment' ORDER BY id DESC").action,'closed');
});

test('a grant lets the worker itself start its watch, telling the default human; without a grant nothing changes (T2425)',async t=>{
  const f=await fixture(t);
  managed(f,'running',1);
  const grant=grantManagedWatch(f.operator,'b',thread,'c1',credentials);
  await assert.rejects(()=>launchWatch(f.worker,'b',f.remote,thread),/Specify|human|Only a human/i,'a role passing no grant gets today\'s refusal');
  await assert.rejects(()=>launchWatch(f.operator,'b',f.remote,thread,undefined,undefined,grant),/as the worker itself/,'a grant is used by the worker, not by a human');
  const w=workerStore(f,t);
  await assert.rejects(()=>launchWatch(w,'b',f.remote,thread,undefined,undefined,grant),/default human/,'no default human, no watch');
  assert.equal(f.operator.get("SELECT count(*) n FROM events WHERE entity='wake-enrollment'").n,0);
  setWorkspaceSettings(f.operator,{default_human:'human'});
  const other=Object.freeze({role:'b',thread,generation:1});
  await assert.rejects(()=>launchWatch(w,'b',f.remote,thread,undefined,undefined,other),/ordinary launch cannot adopt or bypass it/,'a grant nobody made is refused');
  f.operator.run("UPDATE managed_workers SET state='draining'");
  await assert.rejects(()=>launchWatch(w,'b',f.remote,thread,undefined,undefined,grant),/not running or ready/,'a grant is checked again at the line');
});

test('a watch retries the writer lock without replaying work (T3514)',async t=>{
  const f=await fixture(t),db=f.operator.path,attempts=[];
  const watch=new Store(db,f.operator.actor,{busyTimeout:5,onBusy:attempt=>{
    attempts.push(attempt);
    f.operator.db.exec('ROLLBACK');
  }});
  t.after(()=>watch.close());
  watch.use(f.operator.workspace);
  f.operator.db.exec('BEGIN IMMEDIATE');
  const writer=walWriter(db);
  if(writer!==undefined)assert.equal(writer,process.pid);
  let calls=0;
  watch.tx(()=>calls++);
  assert.deepEqual([attempts,calls],[[1],1]);
  const error=Object.assign(new Error('database is locked'),{errcode:5});
  assert.throws(()=>watch.tx(()=>{calls++;throw error;}),e=>e===error);
  assert.deepEqual([attempts,calls],[[1],2]);
});

/** The sidecar of a supervised Codex generation (T2425): its window, its conversation and the one watch it may start. */
function sidecarRun(f,t,extra={},creds=credentials){
  f.operator.run("UPDATE managed_transitions SET payload=?",JSON.stringify({context:{task_id:'T1'}}));
  const log=[];
  const run=sidecar(workerStore(f,t),{thread,endpoint:f.remote,codex:join(f.dir,'codex'),server:process.pid,window:f.child.pid,cwd:f.dir,windowIs:()=>true,...extra},entry=>log.push(entry),creds);
  return {log,run};
}
test('the sidecar queues the real prompt once with the seeded thread, and starts no watch for another conversation (T2425)',async t=>{
  const f=await fixture(t);
  managed(f,'running',1,'another-thread');
  const ended=[],{log,run}=sidecarRun(f,t,{endWindow:pid=>ended.push(pid)});
  assert.equal(await run,4);
  assert.deepEqual(ended,[f.child.pid],'the window of an unwatched worker is ended');
  const [first,...rest]=f.calls();
  assert.equal(rest.length,0,'the prompt is queued once');
  assert.deepEqual([first.slice(0,5),first.at(-1)],[['queue','--thread',thread,'--remote',f.remote],'--resume']);
  assert.ok(first[first.indexOf('--message')+1].includes(thread),'the prompt names the seeded thread');
  assert.deepEqual(log.map(e=>e.step),['prompt queued','refused: the generation registered another conversation','window ended']);
  assert.equal(log[0].thread,thread);
  assert.equal(f.operator.get("SELECT count(*) n FROM events WHERE entity='wake-enrollment'").n,0,'no grant was asked, no watch started');
});
test('the sidecar waits while the record still has the predecessor\'s conversation, and refuses another one once it has reconciled (T6615)',async t=>{
  const f=await fixture(t);
  managed(f,'starting',1,'the-predecessor');
  const {log,run}=sidecarRun(f,t,{endWindow:()=>{}});
  await until(()=>log.some(e=>e.step==='prompt queued'));await delay(1500);
  assert.deepEqual(log.map(e=>e.step),['prompt queued'],'the predecessor\'s id ends nothing');
  f.operator.run("UPDATE managed_workers SET state='running',external_id='another-thread'");
  assert.equal(await run,4);
  assert.deepEqual(log.map(e=>e.step),['prompt queued','refused: the generation registered another conversation','window ended']);
  assert.equal(log[1].registered,'another-thread');
});
test('the sidecar ends when the window never comes up, and queues nothing (T2425)',async t=>{
  const f=await fixture(t);
  managed(f,'running',1);
  const {log,run}=sidecarRun(f,t,{windowIs:()=>false,windowMs:300});
  assert.equal(await run,4);
  assert.deepEqual(log.map(e=>e.step),['window never came up']);
  assert.equal(f.calls().length,0);
});
test('the sidecar runs the watch as the worker once its generation is running on the seeded thread, and ends with its ready (T2425)',async t=>{
  const f=await fixture(t);
  managed(f,'running',1);setWorkspaceSettings(f.operator,{default_human:'human'});
  const {log,run}=sidecarRun(f,t);
  const settled=run.then(r=>({r}),e=>({e}));
  await Promise.race([until(()=>f.operator.get("SELECT 1 x FROM events WHERE entity='wake-enrollment' AND action='opened'")),settled.then(o=>{throw Error('ended early: '+(o.e?.message??JSON.stringify(o.r))+JSON.stringify(log));})]);
  f.operator.run("UPDATE managed_workers SET state='ready'");readyEvent(f);
  const out=await Promise.race([settled,delay(20000).then(()=>({late:true}))]);
  assert.equal(out.r,0,out.e?.stack??JSON.stringify(log));
  assert.deepEqual(log.map(e=>e.step),['prompt queued','watch starting','watch ended']);
  assert.equal(log.at(-1).outcome,'handover');
  assert.equal(f.calls()[0][f.calls()[0].indexOf('--message')+1].includes(thread),true,'the first queued message is the supervised prompt');
});
test('a sidecar that cannot queue the prompt, or whose watch is refused, ends the window of its generation (T2425)',async t=>{
  const f=await fixture(t);managed(f,'running',1);
  const ended=[],a=sidecarRun(f,t,{codex:join(f.dir,'no-such-codex'),endWindow:pid=>ended.push(pid)});
  assert.equal(await a.run,4);
  assert.deepEqual(ended,[f.child.pid]);assert.ok(a.log.some(e=>e.step==='prompt not queued'));assert.equal(a.log.at(-1).step,'window ended');
  const g=await fixture(t);managed(g,'running',1);setWorkspaceSettings(g.operator,{default_human:'human'});
  const again=[],b=sidecarRun(g,t,{endWindow:pid=>again.push(pid)},{generation:'1',token:'wrong'});
  await assert.rejects(b.run);
  assert.deepEqual(again,[g.child.pid]);assert.equal(b.log.at(-1).step,'window ended');
});

test('T3737 a watched Codex role with only unrelated work queues nothing until urgent mail or STOP',async t=>{
  mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-22T10:00:00Z')});
  t.after(()=>mock.timers.reset());
  const f=await fixture(t);
  const {addTask}=await import('../dist/tasks.js');
  addTask(f.operator,{title:'General Opus queue',needs:'opus'});
  saveNotificationProgress(f.worker,{cursor:f.worker.get('SELECT max(id) id FROM events').id,expected_version:getNotificationProgress(f.worker).version});
  const run=launchWatch(f.operator,'b',f.remote,thread);
  run.catch(()=>{});
  try {
    await until(()=>!!f.worker.get("SELECT id FROM events WHERE entity='wake-enrollment' AND action='opened'"));
    mock.timers.tick(16*60_000);
    await until(()=>!!f.worker.get("SELECT id FROM events WHERE entity='nudge' AND action='no-work'"));
    assert.deepEqual(f.calls(),[]);
    send(f.operator,['b'],'Immediate work',{now:true});
    await until(()=>f.calls().length===1);
    const read=f.cli('wake','--pending');
    assert.equal(read.status,0,read.stderr);
    assert.match(read.stdout,/Immediate work/);
    assert.doesNotMatch(read.stdout,/No write from you/);
  } finally {
    requestStop(f.operator,['b']);
    assert.equal((await run).reason,'stopped');
  }
  assert.match(f.calls().at(-1).join(' '),/Check Sassato STOP/);
});
