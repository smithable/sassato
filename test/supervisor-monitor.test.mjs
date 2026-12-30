import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawnSync,spawn } from 'node:child_process';
import { once } from 'node:events';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { requestSupervisorPing,acknowledgeSupervisorPing,supervisorStatus,armManagedWaiter,disarmManagedWaiter } from '../dist/supervisor-monitor.js';
import { waitForWork } from '../dist/mail-wait.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { processIdentity } from '../dist/coordination.js';
import { lookAt, runRound } from '../dist/supervisor-service.js';

const token='fixture-monitor-worker-'.repeat(3);
function fixture(t,managed=false) {
  const dir=mkdtempSync(join(tmpdir(),'sassato-monitor-')),db=join(dir,'state.db');
  const controller=new Store(db,'reviewer',{create:true});initWorkspace(controller,'demo');
  if(managed) {
    const at=new Date().toISOString();
    controller.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)','controller',controller.ws,'reviewer',join(dir,'controller.lock'),null,null,at);
    controller.run('INSERT INTO managed_workers(id,workspace_id,role,controller_id,binding_id,generation,token_hash,state,provider,external_id,pid,process_start,configuration_digest,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)','worker',controller.ws,'builder','controller',null,1,workerTokenHash(token),'running','claude',null,null,null,'0'.repeat(64),at);
  }
  const worker=new Store(db,'builder',{managedCredentials:{generation:managed?'1':undefined,token:managed?token:undefined}});worker.use('demo');
  t.after(()=>{worker.close();controller.close();rmSync(dir,{recursive:true,force:true});});return {dir,db,controller,worker};
}
test('generation-bound nonce wakes the right waiter without consuming notification progress',async t=>{
  const {controller,worker}=fixture(t,true),cursor=controller.get('SELECT max(id) n FROM events').n;
  const progress=saveNotificationProgress(worker,{cursor,expected_version:0});
  const ping=requestSupervisorPing(controller,'builder');
  assert.equal(requestSupervisorPing(controller,'builder').id,ping.id,'60 second interval prevents ping floods');
  const result=await waitForWork(worker,{since:cursor,timeout:1});
  assert.equal(result.reason,'supervisor-ping');assert.equal(result.nonce,ping.nonce);assert.equal(result.generation,1);
  assert.equal(worker.get("SELECT detail FROM events WHERE entity='notification-progress' AND id=?",Number(progress.id.slice(1))).detail.includes('"cursor":'+cursor),true);
  assert.throws(()=>acknowledgeSupervisorPing(controller,ping.nonce,1),/does not belong/);
  assert.throws(()=>acknowledgeSupervisorPing(worker,ping.nonce,0),/superseded/);
  assert.ok(acknowledgeSupervisorPing(worker,ping.nonce,1).acknowledged_at);
  assert.equal(supervisorStatus(controller).workers.find(w=>w.role==='builder').responsiveness.state,'acknowledged');
});
test('overdue and late responses are observations and never enable management',t=>{
  const {controller,worker}=fixture(t),clock=Date.now(),ping=requestSupervisorPing(controller,'builder',clock);
  let status=supervisorStatus(controller,clock+900001);assert.equal(status.workers.find(w=>w.role==='builder').responsiveness.state,'overdue');
  assert.equal(status.management_enabled,false);
  acknowledgeSupervisorPing(worker,ping.nonce,0,clock+900002);status=supervisorStatus(controller,clock+900003);
  assert.equal(status.workers.find(w=>w.role==='builder').responsiveness.state,'late');assert.equal(status.management_enabled,false);
  assert.equal(controller.get('SELECT count(*) n FROM managed_transitions').n,0);
});
test('regular ping cadence cannot mask an unanswered deadline that still runs',t=>{
  const {controller,worker}=fixture(t,true),clock=Date.now(),first=requestSupervisorPing(controller,'builder',clock);
  for(const elapsed of [60000,120000,180000,240000])assert.equal(requestSupervisorPing(controller,'builder',clock+elapsed).nonce,first.nonce);
  assert.equal(controller.get('SELECT count(*) n FROM supervisor_pings').n,1);
  assert.equal(supervisorStatus(controller,clock+900001).workers.find(row=>row.role==='builder').responsiveness.state,'overdue');
  acknowledgeSupervisorPing(worker,first.nonce,1,clock+900002);
  assert.equal(supervisorStatus(controller,clock+900002).workers.find(row=>row.role==='builder').responsiveness.state,'late');
  const next=requestSupervisorPing(controller,'builder',clock+900003);assert.notEqual(next.nonce,first.nonce);assert.equal(Date.parse(next.deadline),clock+1800003);
  assert.equal(supervisorStatus(controller,clock+900004).workers.find(row=>row.role==='builder').responsiveness.state,'pending');
});
test('frozen lifecycle suspends ping obligations; thaw creates a fresh epoch and deadline',async t=>{
  const {controller,worker}=fixture(t,true),clock=Date.now(),before=controller.get('SELECT max(id) n FROM events').n,old=requestSupervisorPing(controller,'builder',clock);
  controller.run("UPDATE managed_workers SET state='ready' WHERE id='worker'");
  const frozen=supervisorStatus(controller,clock+120001).workers.find(row=>row.role==='builder');
  assert.equal(frozen.responsiveness.state,'suspended');assert.equal(frozen.responsiveness.prior_ping.nonce,old.nonce);
  assert.equal(requestSupervisorPing(controller,'builder',clock+120001).state,'suspended');
  assert.equal(controller.get('SELECT count(*) n FROM supervisor_pings').n,1);
  controller.run("UPDATE managed_workers SET state='running' WHERE id='worker'");
  assert.equal(supervisorStatus(controller,clock+1000).workers.find(row=>row.role==='builder').responsiveness.state,'unconfirmed');
  const fresh=requestSupervisorPing(controller,'builder',clock+1000);assert.notEqual(fresh.nonce,old.nonce);assert.equal(Date.parse(fresh.deadline),clock+901000);
  const replay=await waitForWork(worker,{since:before,timeout:1});assert.equal(replay.nonce,fresh.nonce,'A pre-freeze ping must not create a thawed obligation');
  assert.throws(()=>acknowledgeSupervisorPing(worker,old.nonce,1),/superseded/);
  assert.ok(acknowledgeSupervisorPing(worker,fresh.nonce,1,clock+2000).acknowledged_at);
});
test('managed waiter observations reserve one live PID and are distinct from checkpoints',t=>{
  const {controller,worker}=fixture(t,true),lease=armManagedWaiter(worker,0);
  assert.ok(lease);assert.throws(()=>armManagedWaiter(worker,0),/already exists/);
  let state=supervisorStatus(controller).workers.find(w=>w.role==='builder');assert.equal(state.waiter.armed,true);assert.equal(state.checkpoint,null);
  disarmManagedWaiter(worker,lease,1);state=supervisorStatus(controller).workers.find(w=>w.role==='builder');assert.equal(state.waiter.armed,false);
  assert.equal(worker.get('SELECT cursor FROM supervisor_waiters WHERE id=?',lease.id).cursor,1);
});
test('managed waiter status filters generations and positively identifies only the recorded process', {skip: process.platform!=='linux'},t=>{
  const {controller,worker}=fixture(t,true),lease=armManagedWaiter(worker,0);
  const status=()=>supervisorStatus(controller).workers.find(w=>w.role==='builder').waiter;
  assert.equal(status().armed,true);
  controller.run('UPDATE supervisor_waiters SET generation=? WHERE id=?',0,lease.id);
  assert.equal(status().armed,false);
  const [boot,ticks]=lease.process_start.split(':');
  controller.run('UPDATE supervisor_waiters SET generation=?,process_start=? WHERE id=?',1,`${boot}:${BigInt(ticks)+1n}`,lease.id);
  assert.equal(status().armed,false);
  assert.equal(status().registered,true);
});
test('a wake armed before the current managed launch does not establish a loss', {skip: process.platform!=='linux'},t=>{
  const {controller,worker}=fixture(t,true);
  const [boot,ticks]=processIdentity(process.pid).split(':');
  const arm=()=>worker.event('waiter','builder','armed',{pid:process.pid,identity:`${boot}:${BigInt(ticks)+1n}`,beat:true});
  arm();
  const at=new Date().toISOString();
  controller.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    'launch','worker',1,'initial','complete','{}',at,at);
  controller.event('managed-transition','launch','launch-intent',{generation:1});
  const seen=()=>lookAt(controller,'builder',Date.now(),[]).waiter;
  assert.equal(seen(),'unknown');
  arm();
  assert.equal(seen(),'gone');
});
test('CLI managed wait tracks timeout cursor without advancing progress; STOP remains prominent',t=>{
  const {controller,worker,db}=fixture(t,true),cli=resolve('bin/sassato.js');saveNotificationProgress(worker,{cursor:0,expected_version:0});
  const run=args=>spawnSync(process.execPath,[cli,'--db',db,'--workspace','demo','--as','builder','--json',...args],{encoding:'utf8',env:{...process.env,SASSATO_WORKER_GENERATION:'1',SASSATO_WORKER_TOKEN:token},timeout:5000});
  const timed=run(['wait','--since','0','--timeout','1']);assert.equal(timed.status,5,timed.stderr);
  assert.equal(worker.get('SELECT count(*) n FROM supervisor_waiters WHERE ended_at IS NOT NULL').n,1);
  assert.equal(JSON.parse(worker.get("SELECT detail FROM events WHERE entity='notification-progress' ORDER BY id DESC LIMIT 1").detail).cursor,0);
  controller.actor='human';requestStop(controller,['builder']);controller.actor='reviewer';
  controller.run("UPDATE managed_workers SET state='stopped' WHERE id='worker'");
  const stopped=run(['wait','--since','0','--timeout','1']);assert.equal(stopped.status,0,stopped.stderr);assert.equal(JSON.parse(stopped.stdout).reason,'stop');
});
test('a generation frozen during wait still returns its cursor and leaves a positively reclaimable observation',async t=>{
  const {controller,worker,db}=fixture(t,true);saveNotificationProgress(worker,{cursor:0,expected_version:0});
  const child=spawn(process.execPath,[resolve('bin/sassato.js'),'--db',db,'--workspace','demo','--as','builder','--json','wait','--since','0','--timeout','1'],{env:{...process.env,SASSATO_WORKER_GENERATION:'1',SASSATO_WORKER_TOKEN:token},stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',bytes=>{out+=bytes;});child.stderr.on('data',bytes=>{err+=bytes;});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}});
  const deadline=Date.now()+5000;
  while(!controller.get('SELECT id FROM supervisor_waiters WHERE ended_at IS NULL')&&Date.now()<deadline)await new Promise(done=>setTimeout(done,10));
  assert.ok(controller.get('SELECT id FROM supervisor_waiters WHERE ended_at IS NULL'));
  controller.run("UPDATE managed_workers SET state='blocked' WHERE id='worker'");
  if(child.exitCode===null)await once(child,'exit');assert.equal(child.exitCode,5,err);
  const result=JSON.parse(out);assert.equal(result.reason,'timeout');assert.match(result.managed_observation,/cleanup-fenced/);assert.ok(Number.isInteger(result.cursor));
  assert.equal(JSON.parse(worker.get("SELECT detail FROM events WHERE entity='notification-progress' ORDER BY id DESC LIMIT 1").detail).cursor,0);
  controller.run("UPDATE managed_workers SET state='running' WHERE id='worker'");
  const lease=armManagedWaiter(worker,result.cursor);assert.ok(lease);disarmManagedWaiter(worker,lease,result.cursor);
});

test('status lists a role\'s open jobs of its own workspace only (T2951)',t=>{
  const {controller,db}=fixture(t);
  const other=new Store(db,'builder',{create:true});initWorkspace(other,'elsewhere');t.after(()=>other.close());
  const job=(s,kind)=>s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",s.ws,'builder',kind,'x','running',1,1,1,process.pid,new Date().toISOString());
  job(controller,'mine');job(other,'theirs');
  const row=supervisorStatus(controller).workers.find(r=>r.role==='builder');
  assert.deepEqual(row.jobs.map(j=>j.kind),['mine']);
});

test('status names roles in all four management lists and shows the last start refusal',t=>{
  const {controller,db}=fixture(t);
  controller.actor='human';
  setWorkspaceSettings(controller,{supervised_roles:['builder','reviewer'],replace_roles:['builder','reviewer'],actuate_roles:['builder','reviewer'],real_roles:['builder']});
  controller.tx(()=>{
    const request=controller.event('supervisor-start','builder','requested',{task:'T1',checkout:'demo'});
    controller.event('supervisor-start','builder','refused',{request,reason:'A STOP is active or unknown'});
    controller.event('supervisor-start','builder','requested',{task:'T1',checkout:'demo'});
  });
  const result=spawnSync(process.execPath,[resolve('bin/sassato.js'),'--db',db,'--workspace','demo','--as','reviewer','--json','supervise','status'],{encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stderr);
  const status=JSON.parse(result.stdout);
  assert.equal(status.management_enabled,true);
  assert.deepEqual(status.management_roles,['builder']);
  assert.match(status.reason,/builder/);
  const builder=status.supervised_roles.find(row=>row.role==='builder');
  assert.equal(builder.start_asked,true);
  assert.equal(builder.last_start_outcome.action,'refused');
  assert.equal(builder.last_start_outcome.reason,'A STOP is active or unknown');
  assert.ok(builder.last_start_outcome.at);
  assert.equal(status.supervised_roles.find(row=>row.role==='reviewer').last_start_outcome,null);
});

test('a deferred sleep check leaves a later generation’s own overdue ping intact (T4097)', t => {
  const {controller:s} = fixture(t,true), now = Date.now();
  s.actor = 'human';
  setWorkspaceSettings(s,{supervised_roles:['builder']});
  const io = { clock:{previous:now,interval:300000}, locks:[], log(){} };
  requestSupervisorPing(s,'builder',now);
  requestStop(s,['builder']);
  runRound(s,now+3600000,io);
  resumeWork(s,['builder']);
  s.run("UPDATE managed_workers SET generation=2 WHERE id='worker'");
  const next = requestSupervisorPing(s,'builder',now+3600001);
  runRound(s,now+3900000,io);
  assert.equal(requestSupervisorPing(s,'builder',now+3900000).id,next.id);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='supervisor-ping' AND action='overtaken'").n,0);
});
