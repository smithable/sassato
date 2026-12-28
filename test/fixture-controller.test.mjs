import { providerConfigurationNow } from '../dist/provider-configuration.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,copyFileSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { execFileSync,spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask,takeTask,noteTask } from '../dist/tasks.js';
import { registerCheckout,bindCheckout } from '../dist/checkouts.js';
import { saveNotificationProgress,getNotificationProgress } from '../dist/notification-progress.js';
import { setWorkspaceSettings,workspaceSettings } from '../dist/workspace-settings.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { captureFixtureConfiguration,supervisorDigest,captureSupervisorSnapshot,assertSupervisorReservation,configurationDifference } from '../dist/supervisor-snapshot.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { FixtureController } from '../dist/fixture-controller.js';
import { requestStop } from '../dist/control.js';
import { processIdentity,setRole,registerSession } from '../dist/coordination.js';

import { fixture,until } from './fixtures/controller.mjs';

test('durable launch intent gates real fixture child; atomic readiness freezes the old worker',async t=>{
  const f=fixture(t),secret=await f.launch();
  assert.equal(f.s.get('SELECT state FROM managed_transitions WHERE id=?',secret.transition_id).state,'starting');
  await assert.rejects(()=>f.controller.releaseBootstrap(secret.transition_id,f.maintenance),/self-registration/);
  const child=f.start(secret);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  assert.equal((await child.request({type:'tool',path:join(f.root,'file.txt'),content:'too early'})).blocked,true);
  const replay=await f.launch();assert.equal(replay.new_intent,false);assert.equal(replay.transition_id,secret.transition_id);assert.equal(replay.worker_token,undefined);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal),'reconciliation');assert.equal(child.messages.find(row=>row.fatal),undefined,JSON.stringify(child.messages));
  assert.equal(f.s.task(f.task.id).owner,'builder');assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'preserved dirty file');
  assert.equal(getNotificationProgress(f.s,'builder').cursor,f.progress.cursor);
  assert.throws(()=>f.controller.requestDrain(secret.worker_id,1,'initial'),/different operation/);
  const drain=f.controller.requestDrain(secret.worker_id,1,'handoff');assert.equal(f.controller.requestDrain(secret.worker_id,1,'handoff').id,drain.id);
  const report={version:1,objective:'Preserve worker objective',acceptance:['Dirty files and owner survive'],decisions:[{decision:'Same role',source:'Fixture test'}],open_issues:['Real providers remain unproven'],validation:[{command:'fixture bootstrap',result:'passed'}],artifacts:[],next_action:'Continue with the saved files',configuration:{digest:supervisorDigest(f.configuration),provenance:['Observed fixture executable and role settings']},jobs:[{id:'fixture-tool',state:'completed',evidence:'No active fixture jobs'}]};
  const ready=await child.request({type:'drain',transition:drain.id,nonce:JSON.parse(drain.payload).drain_nonce,report});
  assert.equal(ready.error,undefined,JSON.stringify(ready));assert.equal(ready.ready.state,'ready');
  assert.equal(f.s.get('SELECT state FROM managed_workers WHERE id=?',secret.worker_id).state,'ready');
  assert.equal(f.s.get('SELECT count(*) n FROM task_briefs').n,1);
  assert.equal((await child.request({type:'tool',path:join(f.root,'file.txt'),content:'after barrier'})).blocked,true);
  assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'preserved dirty file');
  const stale=new Store(f.db,'builder',{managedCredentials:{generation:'1',token:secret.worker_token}});stale.use('demo');try{assert.throws(()=>stale.event('fixture','write','attempt',{}),/frozen/);}finally{stale.close();}
  await assert.rejects(()=>f.controller.startReplacement(drain.id,f.maintenance),/Verified fixture exit/);
  await f.controller.prepareFixtureRetirement(drain.id,f.maintenance);
  const old=f.s.get('SELECT * FROM managed_workers WHERE id=?',secret.worker_id),scope={kind:'fixture-only',worker_id:old.id,generation:old.generation,pid:old.pid,process_start:old.process_start,descendants:'empty'};
  await assert.rejects(()=>f.controller.recordFixtureExit(drain.id,scope,f.maintenance),/not conclusively exited/);
  const exit=once(child,'exit');child.send({type:'exit'});await exit;
  await assert.rejects(()=>f.controller.recordFixtureExit(drain.id,{...scope,descendants:'unknown'},f.maintenance),/unknown descendants/);
  await f.controller.recordFixtureExit(drain.id,scope,f.maintenance);
  f.s.actor='human';const policy=JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1").detail).policy;
  assert.throws(()=>setSupervisorPolicy(f.s,{...policy,controller_id:randomUUID()}),/do not orphan/);f.s.actor='reviewer';
  const replacement=await f.controller.startReplacement(drain.id,f.maintenance);assert.equal(replacement.generation,2);
  const replacementReplay=await f.controller.startReplacement(drain.id,f.maintenance);assert.equal(replacementReplay.new_intent,false);assert.equal(replacementReplay.launch_token,undefined);
  const newChild=f.start(replacement);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',drain.id).bootstrap_pid);
  await f.controller.releaseBootstrap(drain.id,f.maintenance);
  await until(()=>newChild.messages.find(row=>row.acting||row.fatal),'successor acknowledgment');assert.equal(newChild.messages.find(row=>row.fatal),undefined,JSON.stringify(newChild.messages));
  assert.notEqual(newChild.messages.find(row=>row.acting).acting.external_id,child.messages.find(row=>row.acting).acting.external_id);
  assert.equal((await f.controller.startReplacement(drain.id,f.maintenance)).new_intent,false,'Lost acknowledgment must not create a new launch');
  assert.throws(()=>f.controller.requestDrain(secret.worker_id,2,'handoff'),/different operation or generation/);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n,1);
  assert.equal(f.s.task(f.task.id).owner,'builder');assert.equal(getNotificationProgress(f.s,'builder').cursor,f.progress.cursor);
  assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'preserved dirty file');
  const oldStore=new Store(f.db,'builder',{managedCredentials:{generation:'1',token:secret.worker_token}});oldStore.use('demo');try{assert.throws(()=>oldStore.event('fixture','write','old-generation',{}),/stale/);}finally{oldStore.close();}
});
test('STOP after self-registration cancels the child before it can act',async t=>{
  const f=fixture(t),secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  f.s.actor='human';requestStop(f.s,['builder']);f.s.actor='reviewer';
  await assert.rejects(()=>f.controller.releaseBootstrap(secret.transition_id,f.maintenance),/STOP/);
  await until(()=>child.exitCode!==null);assert.equal(child.exitCode,0);assert.equal(child.messages.some(row=>row.acting),false);
  assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'preserved dirty file');
});
test('changed dirty files block bootstrap release without restoring or spawning another worker',async t=>{
  const f=fixture(t),secret=await f.launch();f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  writeFileSync(join(f.root,'file.txt'),'human change after intent');
  await assert.rejects(()=>f.controller.releaseBootstrap(secret.transition_id,f.maintenance),/changed/);
  assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'human change after intent');
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,1);
});
test('startup retry requires proven pre-release exit, rotates tokens and permits only one retry',async t=>{
  const f=fixture(t),secret=await f.launch();
  await assert.rejects(()=>f.controller.retryUnreleasedStartup(secret.transition_id,f.maintenance),/uncertain or post-release/);
  const child=f.start(secret);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await assert.rejects(()=>f.controller.retryUnreleasedStartup(secret.transition_id,f.maintenance),/uncertain or post-release/);
  const exit=once(child,'exit');child.send({type:'exit'});await exit;
  const retry=await f.controller.retryUnreleasedStartup(secret.transition_id,f.maintenance);assert.equal(retry.generation,2);assert.notEqual(retry.worker_token,secret.worker_token);assert.notEqual(retry.launch_token,secret.launch_token);
  const next=f.start(retry);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  const secondExit=once(next,'exit');next.send({type:'exit'});await secondExit;
  await assert.rejects(()=>f.controller.retryUnreleasedStartup(secret.transition_id,f.maintenance),/Only one/);
});
test('duplicate bootstrap cannot act and an expired unreleased intent exits',async t=>{
  const f=fixture(t),secret=await f.launch(),first=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  const duplicate=f.start(secret);await until(()=>duplicate.exitCode!==null);assert.equal(duplicate.exitCode,1);assert.match(duplicate.messages.find(row=>row.fatal).fatal,/Another bootstrap/);
  const row=f.s.get('SELECT payload FROM managed_transitions WHERE id=?',secret.transition_id),payload=JSON.parse(row.payload);
  f.s.run('UPDATE managed_transitions SET payload=? WHERE id=?',JSON.stringify({...payload,bootstrap_deadline:new Date(Date.now()-1).toISOString()}),secret.transition_id);
  // The running bootstrap retains its bounded monotonic deadline; release still
  // rejects the durable expired deadline. Cancel explicitly rather than waiting 120s.
  await assert.rejects(()=>f.controller.releaseBootstrap(secret.transition_id,f.maintenance),/deadline/);
  f.s.run("UPDATE managed_transitions SET state='blocked' WHERE id=?",secret.transition_id);
  await until(()=>first.exitCode!==null);assert.equal(first.messages.some(row=>row.acting),false);
});
test('job run holds shared maintenance exclusion and prevents policy changes until exit',async t=>{
  const f=fixture(t),marker=join(f.dir,'job-started'),release=join(f.dir,'job-release'),meminfo=join(f.dir,'meminfo');
  writeFileSync(meminfo,'MemTotal: 20480000 kB\nMemAvailable: 16384000 kB\n');f.maintenance.close();
  const child=spawn(process.execPath,[resolve('bin/sassato.js'),'--db',f.db,'--workspace','demo','--as','reviewer','job','run','--kind','other','--',process.execPath,'-e',"const fs=require('node:fs');fs.writeFileSync(process.argv[1],'ready');const t=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(t);process.exit(0)}},20)",marker,release],{env:{...process.env,SASSATO_JOB_MEMINFO:meminfo,SASSATO_JOB_CORES:'8',SASSATO_JOB_SCOPE:'0'},stdio:'ignore'});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}});
  await until(()=>f.s.get("SELECT id FROM jobs WHERE status='running'"),'protected job starts');
  assert.throws(()=>acquireSupervisorLock(join(f.dir,'maintenance.lock'),'exclusive'),/busy/);
  f.s.actor='human';const policy=JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1").detail).policy;
  assert.throws(()=>setSupervisorPolicy(f.s,policy),/Settle machine-wide jobs/);f.s.actor='reviewer';
  const exited=once(child,'exit');writeFileSync(release,'done');await exited;assert.equal(child.exitCode,0);
  const lease=acquireSupervisorLock(join(f.dir,'maintenance.lock'),'exclusive');lease.close();
});
test('blocked startup releases maintenance and every resume reacquires and rechecks it',async t=>{
  const f=fixture(t),secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  const blocked=f.controller.blockTransition(secret.transition_id,'Fixture guard needs reconciliation',f.maintenance);assert.equal(blocked.state,'blocked');
  assert.throws(()=>f.maintenance.assertHeld(),/no longer held/);
  await assert.rejects(()=>f.controller.resumeFixtureTransition(secret.transition_id,f.maintenance),/current supervisor lock lease/);
  await until(()=>child.exitCode!==null);
  const shared=acquireSupervisorLock(f.maintenancePath,'shared');assert.throws(()=>acquireSupervisorLock(f.maintenancePath,'exclusive'),/busy/);shared.close();
  const resumed=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>resumed.close());
  assert.equal((await f.controller.resumeFixtureTransition(secret.transition_id,resumed)).state,'starting');
  const retry=await f.controller.retryUnreleasedStartup(secret.transition_id,resumed);assert.equal(retry.generation,2);
});
test('controller recovery clears proven job leftovers across roles and names an unresolved blocker',{skip:process.platform!=='linux'},async t=>{
  const f=fixture(t,true);
  const addFinishedJob=orphans=>f.s.run(
    "INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,orphans,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    f.s.ws,'other-worker','gate','fixture','done',1,1,1,1,orphans,new Date().toISOString()
  ).lastInsertRowid;
  const gone=addFinishedJob(JSON.stringify([{pid:1,start:'00000000-0000-0000-0000-000000000000:1'}]));
  const unresolved=JSON.stringify([{pid:1}]),unknown=addFinishedJob(unresolved);
  const leftovers=id=>f.s.get('SELECT orphans FROM jobs WHERE id=?',id).orphans;
  await assert.rejects(()=>f.controller.reconcileController(f.maintenance),new RegExp(`Running or unknown jobs block controller recovery \\(J${unknown}\\)`));
  assert.equal(leftovers(gone),'[]');
  assert.equal(leftovers(unknown),unresolved);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='managed-controller' AND action='fixture-reconciled'").n,0);
  f.s.run("UPDATE jobs SET orphans='[]' WHERE id=?",unknown);
  assert.deepEqual(await f.controller.reconcileController(f.maintenance),[]);
});
test('controller recovery reconciles the registered child and refuses uncertain spawn or released failure',async t=>{
  const f=fixture(t),secret=await f.launch();
  // Write an actual exited controller fingerprint into the disposable database to
  // represent a crash after intent. The worker bootstrap is a separate real child.
  const former=spawn(process.execPath,['-e',"process.send('ready');process.on('message',()=>process.exit(0));"],{stdio:['ignore','ignore','ignore','ipc']});
  await once(former,'message');const formerStart=processIdentity(former.pid),exited=once(former,'exit');former.send('exit');await exited;
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',former.pid,formerStart);
  f.lock.close();const nextLock=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>nextLock.close());const recovered=new FixtureController(f.s,nextLock);
  await assert.rejects(()=>recovered.releaseBootstrap(secret.transition_id,f.maintenance),/reconcile existing/);
  await assert.rejects(()=>recovered.reconcileController(f.maintenance),/Uncertain spawn/);
  const child=f.start(secret);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  const observations=await recovered.reconcileController(f.maintenance);assert.equal(observations[0].live,true);
  await recovered.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  await child.request({type:'tool',path:join(f.root,'file.txt'),content:'normal work after launch'});
  const connection=new Store(f.db,'builder',{managedCredentials:{generation:'1',token:secret.worker_token}});connection.use('demo');
  noteTask(connection,f.task.id,'Normal work changes task versions');saveNotificationProgress(connection,{cursor:connection.get('SELECT max(id) n FROM events').n,expected_version:f.progress.version});connection.close();
  assert.equal((await recovered.reconcileController(f.maintenance))[0].live,true,'Active work is refreshed instead of compared to its launch-time snapshot');
  const drain=recovered.requestDrain(secret.worker_id,1,'active-recovery');recovered.blockTransition(drain.id,'Reconcile active drain',f.maintenance);
  writeFileSync(join(f.root,'file.txt'),'human edit while drain blocked');
  const freshMaintenance=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>freshMaintenance.close());
  assert.equal((await recovered.resumeFixtureTransition(drain.id,freshMaintenance)).state,'draining');
  const exit=once(child,'exit');child.send({type:'exit'});await exit;
  await assert.rejects(()=>recovered.retryUnreleasedStartup(drain.id,freshMaintenance),/Only one/);
  await assert.rejects(()=>recovered.reconcileController(freshMaintenance),/Post-release process failure/);
});
test('recovery leaves a live generation whose task moved on for a human, and its own steps name what a human runs (T3151)',async t=>{
  const f=fixture(t,true),secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  // The worker's task closes while it runs, and the controller restarts.
  f.s.run("UPDATE tasks SET status='done',version=version+1 WHERE workspace_id=? AND owner='builder'",f.s.ws);
  const former=spawn(process.execPath,['-e',"process.send('ready');process.on('message',()=>process.exit(0));"],{stdio:['ignore','ignore','ignore','ipc']});
  await once(former,'message');const formerStart=processIdentity(former.pid),exited=once(former,'exit');former.send('exit');await exited;
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',former.pid,formerStart);
  f.lock.close();const nextLock=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>nextLock.close());const recovered=new FixtureController(f.s,nextLock);
  const before=f.s.get('SELECT context,state FROM managed_workers');
  const [seen]=await recovered.reconcileController(f.maintenance);
  assert.equal(seen.live,true);assert.equal(seen.refresh,false);assert.match(seen.assignment_moved,new RegExp(`builder's task ${f.task.id} is done`));
  assert.deepEqual(f.s.get('SELECT context,state FROM managed_workers'),before,'the record is left as it was');
  assert.match(f.s.get("SELECT detail FROM events WHERE action='fixture-reconciled' ORDER BY id DESC LIMIT 1").detail,/assignment_moved/);
  // Recovery is over: lifecycle work is no longer held up, and the moved generation's own step refuses with the next step named.
  // The role takes its next task while the old generation still runs.
  const own=new Store(f.db,'builder',{managedCredentials:{generation:'1',token:secret.worker_token}});own.use('demo');
  const next=addTask(own,{title:'The next task'});takeTask(own,next.id);own.close();const actor=f.s.actor;
  const drain=recovered.requestDrain(secret.worker_id,1,'moved');recovered.blockTransition(drain.id,'Looked at by a human',f.maintenance);
  const fresh=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>fresh.close());
  await assert.rejects(()=>recovered.resumeFixtureTransition(drain.id,fresh),new RegExp(`Active assignment changed \\(builder's task ${f.task.id} is done\\).*supervise retire builder --reason`));
  // It keeps its role and its checkout: no launch takes either, while another role on a checkout of its own starts.
  const other=captureFixtureConfiguration(f.s,'other-worker',f.program),launch=(role,task,checkout,directory,key,configuration)=>recovered.beginLaunch({role,task,checkout,directory,configuration,idempotency_key:key},fresh);
  await assert.rejects(()=>launch('builder',next.id,f.checkout.checkout_id,f.root,'builder-again',f.configuration),/Role already has a durable generation/);
  await assert.rejects(()=>launch('other-worker',f.extraTask.id,f.checkout.checkout_id,f.root,'other-same',other),/Existing checkout\/worker reservation blocks launch/);
  const second=join(f.dir,'second');execFileSync('git',['-C',f.root,'worktree','add','-q','-b','second',second],{stdio:'pipe'});
  f.s.actor='other-worker';const registered=registerCheckout(f.s,second);f.s.actor=actor;
  const started=await launch('other-worker',f.extraTask.id,registered.checkout_id,second,'other-second',other),worker=f.start(started,{SASSATO_FIXTURE_ROLE:'other-worker'},second);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',started.transition_id).bootstrap_pid,'the other role registered');
  await recovered.releaseBootstrap(started.transition_id,fresh);
  await until(()=>worker.messages.find(row=>row.acting||row.fatal),'the other role acting');assert.equal(worker.messages.find(row=>row.fatal),undefined,JSON.stringify(worker.messages));
});
test('recovery leaves a live generation recorded under another provider version for a human, named, and recovers the other role (T3196)',async t=>{
  const f=fixture(t,true),secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  // A second managed record: another role on a checkout of its own.
  const second=join(f.dir,'second');execFileSync('git',['-C',f.root,'worktree','add','-q','-b','second',second],{stdio:'pipe'});
  const actor=f.s.actor;f.s.actor='other-worker';const registered=registerCheckout(f.s,second);f.s.actor=actor;
  const other=captureFixtureConfiguration(f.s,'other-worker',f.program);
  const started=await f.controller.beginLaunch({role:'other-worker',task:f.extraTask.id,checkout:registered.checkout_id,directory:second,configuration:other,idempotency_key:'other'},f.maintenance);
  const worker=f.start(started,{SASSATO_FIXTURE_ROLE:'other-worker'},second);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',started.transition_id).bootstrap_pid,'the other role registered');
  await f.controller.releaseBootstrap(started.transition_id,f.maintenance);
  await until(()=>worker.messages.find(row=>row.acting||row.fatal),'the other role acting');assert.equal(worker.messages.find(row=>row.fatal),undefined);
  // builder's record was made under an older provider version; the controller restarts.
  f.s.run("UPDATE managed_workers SET context=json_set(context,'$.configuration.version','v0.0.1') WHERE role='builder'");
  const former=spawn(process.execPath,['-e',"process.send('ready');process.on('message',()=>process.exit(0));"],{stdio:['ignore','ignore','ignore','ipc']});
  await once(former,'message');const formerStart=processIdentity(former.pid),exited=once(former,'exit');former.send('exit');await exited;
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',former.pid,formerStart);
  f.lock.close();const nextLock=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>nextLock.close());const recovered=new FixtureController(f.s,nextLock);
  const before=f.s.get("SELECT context,state FROM managed_workers WHERE role='builder'");
  const seen=await recovered.reconcileController(f.maintenance),mine=seen.find(o=>o.role==='builder'),theirs=seen.find(o=>o.role==='other-worker');
  assert.equal(seen.length,2);
  assert.equal(mine.live,true);assert.equal(mine.refresh,false);
  assert.match(mine.configuration_changed,new RegExp(`^Effective configuration changed for builder \\(version 0\\.0\\.1 -> ${process.version.slice(1).replace(/\./g,'\\.')}\\); human reconciliation is required: once builder's session has ended, a human runs 'sassato supervise retire builder --reason TEXT'$`));
  assert.equal(theirs.refresh,true);assert.equal(theirs.configuration_changed,undefined);
  assert.deepEqual(f.s.get("SELECT context,state FROM managed_workers WHERE role='builder'"),before,'the record is left as it was');
  assert.match(f.s.get("SELECT detail FROM events WHERE action='fixture-reconciled' ORDER BY id DESC LIMIT 1").detail,/configuration_changed/);
  // The role takes its next task while the generation still runs.
  const own=new Store(f.db,'builder',{managedCredentials:{generation:'1',token:secret.worker_token}});own.use('demo');
  const next=addTask(own,{title:'Another task for builder'});takeTask(own,next.id);own.close();
  // Its own steps still refuse, naming the role, what changed and what a human runs.
  const drain=recovered.requestDrain(secret.worker_id,1,'changed');recovered.blockTransition(drain.id,'Looked at by a human',f.maintenance);
  const fresh=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>fresh.close());
  await assert.rejects(()=>recovered.resumeFixtureTransition(drain.id,fresh),/Effective configuration changed for builder \(version 0\.0\.1 -> .*supervise retire builder --reason/);
  // Nothing signalled it, and its role and checkout stay its own.
  assert.equal(processIdentity(child.pid),f.s.get("SELECT process_start FROM managed_workers WHERE role='builder'").process_start,'builder still runs');
  assert.equal(child.exitCode,null);assert.equal(child.signalCode,null);
  await assert.rejects(()=>recovered.beginLaunch({role:'builder',task:next.id,checkout:f.checkout.checkout_id,directory:f.root,configuration:f.configuration,idempotency_key:'builder-again'},fresh),/Role already has a durable generation/);
  // The other role's own next step is not held up: its drain is asked and blocked like any.
  const theirDrain=recovered.requestDrain(started.worker_id,1,'its own');assert.ok(theirDrain.id,'the other role\'s drain was asked');
});

test('recovery leaves a ready record with no process, recorded under another version, for a human, and another role then starts (T3196)',async t=>{
  const f=fixture(t,true),secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  // builder declares ready, then its process ends: a ready record with no process, as sol-1's on 2026-12-13.
  const drain=f.controller.requestDrain(secret.worker_id,1,'handoff');
  const report={version:1,objective:'Preserve worker objective',acceptance:['Dirty files and owner survive'],decisions:[{decision:'Same role',source:'Fixture test'}],open_issues:['Real providers remain unproven'],validation:[{command:'fixture bootstrap',result:'passed'}],artifacts:[],next_action:'Continue with the saved files',configuration:{digest:supervisorDigest(f.configuration),provenance:['Observed fixture executable and role settings']},jobs:[{id:'fixture-tool',state:'completed',evidence:'No active fixture jobs'}]};
  const ready=await child.request({type:'drain',transition:drain.id,nonce:JSON.parse(drain.payload).drain_nonce,report});
  assert.equal(ready.error,undefined,JSON.stringify(ready));assert.equal(f.s.get("SELECT state FROM managed_workers WHERE role='builder'").state,'ready');
  const ended=once(child,'exit');child.kill('SIGKILL');await ended;
  // Its ready record was made under an older provider version; the controller restarts.
  f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.ready_context.configuration.version','v0.0.1') WHERE id=?",drain.id);
  const former=spawn(process.execPath,['-e',"process.send('ready');process.on('message',()=>process.exit(0));"],{stdio:['ignore','ignore','ignore','ipc']});
  await once(former,'message');const formerStart=processIdentity(former.pid),exited=once(former,'exit');former.send('exit');await exited;
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',former.pid,formerStart);
  f.lock.close();const nextLock=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>nextLock.close());const recovered=new FixtureController(f.s,nextLock);
  const before=f.s.get("SELECT context,state FROM managed_workers WHERE role='builder'");
  // Recovery is not held up by it: the record is named and left as it was.
  const [mine]=await recovered.reconcileController(f.maintenance);
  assert.equal(mine.live,false);assert.equal(mine.exited,true);assert.equal(mine.refresh,false);
  assert.match(mine.configuration_changed,/^Effective configuration changed for builder \(version 0\.0\.1 -> [0-9.]+\); human reconciliation is required: once builder's session has ended, a human runs 'sassato supervise retire builder --reason TEXT'$/);
  assert.deepEqual(f.s.get("SELECT context,state FROM managed_workers WHERE role='builder'"),before,'the record is left as it was');
  // Its own next step refuses with the named message; no launch takes its role or its checkout.
  await assert.rejects(()=>recovered.prepareFixtureRetirement(drain.id,f.maintenance),/Effective configuration changed for builder \(version 0\.0\.1 -> /);
  const other=captureFixtureConfiguration(f.s,'other-worker',f.program),launch=(role,task,checkout,directory,key,configuration)=>recovered.beginLaunch({role,task,checkout,directory,configuration,idempotency_key:key},f.maintenance);
  await assert.rejects(()=>launch('builder',f.task.id,f.checkout.checkout_id,f.root,'builder-again',f.configuration),/Role already has a durable generation/);
  await assert.rejects(()=>launch('other-worker',f.extraTask.id,f.checkout.checkout_id,f.root,'other-same',other),/Existing checkout\/worker reservation blocks launch/);
  // Another role on a checkout of its own starts and acts, as astra-1's start was to.
  const second=join(f.dir,'second');execFileSync('git',['-C',f.root,'worktree','add','-q','-b','second',second],{stdio:'pipe'});
  const actor=f.s.actor;f.s.actor='other-worker';const registered=registerCheckout(f.s,second);f.s.actor=actor;
  const started=await launch('other-worker',f.extraTask.id,registered.checkout_id,second,'other-second',other),worker=f.start(started,{SASSATO_FIXTURE_ROLE:'other-worker'},second);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',started.transition_id).bootstrap_pid,'the other role registered');
  await recovered.releaseBootstrap(started.transition_id,f.maintenance);
  await until(()=>worker.messages.find(row=>row.acting||row.fatal),'the other role acting');assert.equal(worker.messages.find(row=>row.fatal),undefined,JSON.stringify(worker.messages));
});

test('the named difference shows the version number alone and names every other key, compared by full path (T3196)',()=>{
  const v='codex-cli 0.171.0',w='codex-cli 0.177.3',at=(before,after)=>configurationDifference({version:v,role_settings:{model:'a'},...before},{version:w,role_settings:{model:'a'},...after});
  assert.deepEqual(at({},{}),['version 0.171.0 -> 0.177.3']);
  // A token where a model, a provider or a version should be: named, never shown; a version shows its number alone.
  assert.deepEqual(at({model:'sk-abcdef0123456789',provider:'sk-1'},{model:'sk-zyxw9876543210',provider:'sk-2'}),['model','provider','version 0.171.0 -> 0.177.3']);
  assert.deepEqual(configurationDifference({version:'1.2 sk-abcdef0123456789'},{version:'1.3 sk-zyxw9876543210'}),['version 1.2 -> 1.3']);
  assert.deepEqual(configurationDifference({version:'sk-abcdef'},{version:'sk-zyxw'}),['version']);
  // The same number with another suffix, and a long run of digits: named alone, and read in bounded time.
  assert.deepEqual(configurationDifference({version:'1.2.3-beta'},{version:'1.2.3'}),['version']);
  const long='9'.repeat(100_000),began=Date.now();assert.deepEqual(configurationDifference({version:long},{version:long+'1'}),['version']);assert.ok(Date.now()-began<1000);
  // Environment and argv, a key named like an inherited property, and an odd key name: named alone, and nothing throws.
  assert.deepEqual(at({environment_provenance:[{name:'TOKEN',value:'s3cret'}],argv:['/bin/x','--key=1'],constructor:'a'},{environment_provenance:[{name:'TOKEN',value:'0ther'}],argv:['/bin/x','--key=2'],constructor:'b'}),['argv','constructor','environment_provenance','version 0.171.0 -> 0.177.3']);
  assert.deepEqual(configurationDifference({'Weird Key!':1},{'Weird Key!':2}),['a key']);
  // A literal top-level key spelt like a nested one is a key of its own, not role_settings.model.
  assert.deepEqual(configurationDifference({'role_settings.model':'x',role_settings:{model:'a'}},{'role_settings.model':'x',role_settings:{model:'b'}}),['role_settings.model']);
  assert.deepEqual(configurationDifference({'role_settings.model':'x',role_settings:{model:'a'}},{'role_settings.model':'y',role_settings:{model:'a'}}),['a key']);
  // role_settings key by key; absent and null told apart; arrays compared whole.
  assert.deepEqual(configurationDifference({role_settings:{model:null}},{role_settings:{}}),['role_settings.model']);
  assert.deepEqual(configurationDifference({files:[{path:'a'},{path:'b'}]},{files:[{path:'b'},{path:'a'}]}),['files']);
  assert.deepEqual(configurationDifference({version:'1.0'},{version:'1.0'}),[]);
});
test('a live or uncertain prior controller cannot be superseded even if its lock was dropped',async t=>{
  const f=fixture(t),other=spawn(process.execPath,['-e',"process.send('ready');setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc']});
  await once(other,'message');t.after(async()=>{if(other.exitCode===null&&other.signalCode===null){const exited=once(other,'exit');other.kill();await exited;}});
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',other.pid,processIdentity(other.pid));f.lock.close();
  const replacement=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>replacement.close());
  assert.throws(()=>new FixtureController(f.s,replacement),/live or uncertain/);
});
test('STOP before intent and after release prevent launch or reconciliation',async t=>{
  await t.test('before intent',async t=>{
    const f=fixture(t);f.s.actor='human';requestStop(f.s,['builder']);f.s.actor='reviewer';
    await assert.rejects(()=>f.launch(),/STOP/);assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,0);
  });
  await t.test('after bootstrap release',async t=>{
    const f=fixture(t),secret=await f.launch(),child=f.start(secret,{FIXTURE_PAUSE_RECONCILE:'1'});
    await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
    await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);await until(()=>child.messages.some(row=>row.released));
    f.s.actor='human';requestStop(f.s,['builder']);f.s.actor='reviewer';await child.request({type:'allow-reconcile'});
    await until(()=>child.exitCode!==null);assert.equal(child.exitCode,1);assert.equal(child.messages.some(row=>row.acting),false);
    assert.match(child.messages.find(row=>row.fatal).fatal,/STOP/);assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings').n,0);
    assert.equal(getNotificationProgress(f.s,'builder').cursor,f.progress.cursor);
  });
});
test('bootstrap rejects wrong generation, worker token and launch token without taking the intent',async t=>{
  const f=fixture(t),secret=await f.launch();
  for(const overrides of [{SASSATO_WORKER_GENERATION:'2'},{SASSATO_WORKER_TOKEN:'invalid-worker-token-'.repeat(4)},{SASSATO_SUCCESSOR_LAUNCH_TOKEN:'invalid-launch-token-'.repeat(4)}]){
    const child=f.start(secret,overrides);await until(()=>child.exitCode!==null);assert.equal(child.exitCode,1);assert.equal(child.messages.some(row=>row.acting),false);
    assert.equal(f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid,null);
  }
});
test('cancelled uncertain launch revokes both gates and remains human-blocked without deleting its reservation',async t=>{
  const f=fixture(t),secret=await f.launch(),row=f.controller.cancelUnreleasedIntent(secret.transition_id,'Uncertain spawn; human scope reconciliation required',f.maintenance);
  assert.equal(row.state,'blocked');assert.equal(row.launch_token_hash,null);
  const replayChild=f.start(secret);await until(()=>replayChild.exitCode!==null);assert.equal(replayChild.messages.some(row=>row.acting),false);
  const fresh=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>fresh.close());
  await assert.rejects(()=>f.controller.resumeFixtureTransition(secret.transition_id,fresh),/human scope reconciliation/);
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,1);
});
test('job maintenance contention preserves wait and no-wait admission behavior',async t=>{
  const f=fixture(t),meminfo=join(f.dir,'meminfo');writeFileSync(meminfo,'MemTotal: 20480000 kB\nMemAvailable: 16384000 kB\n');
  const env={...process.env,SASSATO_JOB_MEMINFO:meminfo,SASSATO_JOB_CORES:'8',SASSATO_JOB_SCOPE:'0'},args=[resolve('bin/sassato.js'),'--db',f.db,'--workspace','demo','--as','reviewer','job','run','--kind','other'];
  const denied=spawnSync(process.execPath,[...args,'--no-wait','--','true'],{env,encoding:'utf8',timeout:5000});assert.equal(denied.status,75,denied.stderr);assert.equal(f.s.get('SELECT count(*) n FROM jobs').n,0);
  const child=spawn(process.execPath,[...args,'--','true'],{env,stdio:['ignore','ignore','pipe']});let output='';child.stderr.on('data',bytes=>{output+=bytes;});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}});
  await until(()=>output.includes('maintenance lock is busy'));assert.equal(child.exitCode,null);
  const exit=once(child,'exit');f.maintenance.close();await exit;assert.equal(child.exitCode,0,output);
  assert.equal(f.s.get('SELECT status FROM jobs').status,'done');
});
test('launch intent reserves its physical checkout before spawn and retains it through uncertain cancellation',async t=>{
  const f=fixture(t,true),secret=await f.launch(),configuration=captureFixtureConfiguration(f.s,'other-worker',f.program);
  assert.equal(f.s.get('SELECT checkout_id FROM managed_workers WHERE id=?',secret.worker_id).checkout_id,f.checkout.checkout_id);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings').n,0);
  const competing=()=>f.controller.beginLaunch({role:'other-worker',task:f.extraTask.id,checkout:f.checkout.checkout_id,directory:f.root,configuration,idempotency_key:'other-initial'},f.maintenance);
  await assert.rejects(competing,/already reserved by a durable managed launch/);
  const ordinaryDir=join(f.dir,'ordinary');mkdirSync(ordinaryDir);const script=join(ordinaryDir,'claude.mjs');writeFileSync(script,"process.send('ready');process.on('message',()=>process.exit(0));");
  const ordinary=spawn(process.execPath,[script],{stdio:['ignore','ignore','ignore','ipc']});await once(ordinary,'message');
  t.after(async()=>{if(ordinary.exitCode===null&&ordinary.signalCode===null){const exit=once(ordinary,'exit');ordinary.kill();await exit;}});
  f.s.actor='other-worker';registerSession(f.s,{provider:'claude',external_id:'ordinary-fixture',pid:ordinary.pid});
  const bind=()=>bindCheckout(f.s,{checkout:f.checkout.checkout_id,directory:f.root,task:f.extraTask.id,provider:'claude',session:'ordinary-fixture'});
  assert.throws(bind,/reserved by a durable managed launch/);f.s.actor='reviewer';
  f.controller.cancelUnreleasedIntent(secret.transition_id,'Unregistered spawn remains uncertain',f.maintenance);
  const lease=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>lease.close());
  await assert.rejects(()=>f.controller.beginLaunch({role:'other-worker',task:f.extraTask.id,checkout:f.checkout.checkout_id,directory:f.root,configuration,idempotency_key:'other-after-cancel'},lease),/already reserved by a durable managed launch/);
  f.s.actor='other-worker';assert.throws(bind,/reserved by a durable managed launch/);f.s.actor='reviewer';
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,1);
  const exit=once(ordinary,'exit');ordinary.send('exit');await exit;
});

/** Writes the kind into every place a lifecycle step reads it from; `inner` differs only to forge a mixed record. */
function relabel(f,kind,inner=kind){
  for(const [table,column,paths] of [['managed_workers','context',['$']],['managed_transitions','payload',['$.context','$.ready_context']]])for(const path of paths){
    f.s.run(`UPDATE ${table} SET ${column}=json_set(${column},'${path}.evidence_kind',?,'${path}.configuration.evidence_kind',?) WHERE json_type(${column},'${path}.configuration')='object'`,kind,inner);
  }
  f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.exit_observation.kind',?) WHERE json_type(payload,'$.exit_observation')='object'",kind);
}
const rows=f=>JSON.stringify([f.s.all('SELECT * FROM managed_workers'),f.s.all('SELECT * FROM managed_transitions')]);
function switchOn(f){
  const actor=f.s.actor;f.s.actor='human';
  setWorkspaceSettings(f.s,{...workspaceSettings(f.s),supervised_roles:['builder'],replace_roles:['builder'],actuate_roles:['builder'],real_roles:['builder']});f.s.actor=actor;
}
/** The step refuses a supervised record while real_roles is empty, and a mixed one even with it set, writing nothing. */
async function refuses(f,label,step,message){
  // Settings are merged: an empty list is what takes the role out again.
  const before={real_roles:[],...workspaceSettings(f.s)};
  for(const [kind,inner,on] of [['supervised','supervised',false],['supervised','fixture-only',true],['fixture-only','supervised',true]]){
    if(on)switchOn(f);assert.equal(!!workspaceSettings(f.s).real_roles?.length,on,label);relabel(f,kind,inner);const kept=rows(f);
    await assert.rejects(async()=>step(),message,`${label}: ${kind}/${inner}`);
    assert.equal(rows(f),kept,label);relabel(f,'fixture-only');
    const actor=f.s.actor;f.s.actor='human';setWorkspaceSettings(f.s,before);f.s.actor=actor;
  }
}

test('with real_roles empty every lifecycle step refuses a supervised record, and a mixed record always',async t=>{
  const f=fixture(t),supervised={...f.configuration,evidence_kind:'supervised'};
  const first=start=>f.controller.beginLaunch({role:'builder',task:f.task.id,checkout:f.checkout.checkout_id,directory:f.root,configuration:supervised,idempotency_key:'real'},f.maintenance,start);
  await assert.rejects(()=>first(false),/no enabled management adapter/);await assert.rejects(()=>first(true),/no enabled management adapter/);
  switchOn(f);await assert.rejects(()=>first(false),/no enabled management adapter/,'the switch alone starts nothing');
  f.s.actor='human';setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:[]});f.s.actor='reviewer';
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,0);

  const secret=await f.launch(),child=f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await refuses(f,'release',()=>f.controller.releaseBootstrap(secret.transition_id,f.maintenance),/Only explicit fixture|Real provider/);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal),'reconciliation');
  await refuses(f,'drain',()=>f.controller.requestDrain(secret.worker_id,1,'handoff'),/Only explicit fixture|Real provider/);
  const drain=f.controller.requestDrain(secret.worker_id,1,'handoff');
  const report={version:1,objective:'Preserve worker objective',acceptance:['Dirty files and owner survive'],decisions:[{decision:'Same role',source:'Fixture test'}],open_issues:['Real providers remain unproven'],validation:[{command:'fixture bootstrap',result:'passed'}],artifacts:[],next_action:'Continue with the saved files',configuration:{digest:supervisorDigest(f.configuration),provenance:['Observed fixture executable and role settings']},jobs:[{id:'fixture-tool',state:'completed',evidence:'No active fixture jobs'}]};
  const ready=await child.request({type:'drain',transition:drain.id,nonce:JSON.parse(drain.payload).drain_nonce,report});
  assert.equal(ready.error,undefined,JSON.stringify(ready));
  await refuses(f,'retirement',()=>f.controller.prepareFixtureRetirement(drain.id,f.maintenance),/Real provider retirement is disabled/);
  await f.controller.prepareFixtureRetirement(drain.id,f.maintenance);
  const old=f.s.get('SELECT * FROM managed_workers WHERE id=?',secret.worker_id),scope={kind:'fixture-only',worker_id:old.id,generation:old.generation,pid:old.pid,process_start:old.process_start,descendants:'empty'};
  const exit=once(child,'exit');child.send({type:'exit'});await exit;
  await refuses(f,'exit',()=>f.controller.recordFixtureExit(drain.id,{...scope,kind:'supervised'},f.maintenance),/Only a ready, retiring fixture/);
  await f.controller.recordFixtureExit(drain.id,scope,f.maintenance);
  await refuses(f,'replacement',()=>f.controller.startReplacement(drain.id,f.maintenance),/Real providers remain observe-only/);
  assert.equal((await f.controller.startReplacement(drain.id,f.maintenance)).generation,2);
});
test('with real_roles empty a supervised record is neither reattached nor resumed',async t=>{
  const f=fixture(t),secret=await f.launch();f.start(secret);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await refuses(f,'reattach',()=>f.controller.reconcileController(f.maintenance),/Real provider reattachment is disabled/);
  assert.equal((await f.controller.reconcileController(f.maintenance))[0].live,true);
  f.controller.blockTransition(secret.transition_id,'Looked at',f.maintenance);
  const fresh=acquireSupervisorLock(f.maintenancePath,'exclusive');t.after(()=>fresh.close());
  await refuses(f,'resume',()=>f.controller.resumeFixtureTransition(secret.transition_id,fresh),/Real provider management is disabled/);
  // The worker's own record naming another kind than the transition's is refused too.
  const own=f.s.get('SELECT context FROM managed_workers WHERE id=?',secret.worker_id).context;
  f.s.run("UPDATE managed_workers SET context=json_set(context,'$.evidence_kind','supervised','$.configuration.evidence_kind','supervised') WHERE id=?",secret.worker_id);
  await assert.rejects(f.controller.resumeFixtureTransition(secret.transition_id,fresh),/Real provider management is disabled/);
  f.s.run('UPDATE managed_workers SET context=? WHERE id=?',own,secret.worker_id);
  assert.equal((await f.controller.resumeFixtureTransition(secret.transition_id,fresh)).state,'starting');
});
test('a supervised snapshot asks the provider for its version only for a role in real_roles, and sees a change',t=>{
  const f=fixture(t),bin=mkdtempSync(join(tmpdir(),'sassato-provider-')),asked=join(bin,'asked'),path=process.env.PATH;
  const install=version=>writeFileSync(join(bin,'claude'),`#!/bin/sh\necho x >> '${asked}'\necho ${version}\n`,{mode:0o755});
  process.env.PATH=`${bin}:${path}`;t.after(()=>{process.env.PATH=path;rmSync(bin,{recursive:true,force:true});});
  install('1.0');f.s.actor='human';setRole(f.s,'builder',{kind:'agent',provider:'claude',working_dir:f.root});
  const configuration={...providerConfigurationNow(f.s,'builder',{evidence_kind:'supervised',argv_template:[]}),role_settings:f.s.role('builder')};
  assert.equal(configuration.version,'1.0');rmSync(asked);
  const snapshot=()=>captureSupervisorSnapshot(f.s,'builder',f.checkout.checkout_id,f.root,configuration);
  assert.throws(snapshot,/Real provider management is disabled/);assert.equal(existsSync(asked),false,'The provider was run for a role not switched on');
  switchOn(f);
  const taken=snapshot();assert.equal(taken.configuration.version,'1.0');assertSupervisorReservation(f.s,'builder',taken);
  install('2.0');assert.throws(snapshot,/Effective configuration changed for builder \(version 1\.0 -> 2\.0\); human reconciliation is required: once builder's session has ended, a human runs 'sassato supervise retire builder --reason TEXT'/);
});
test('a takeover counts workers only: the orchestrator beside a full house is recovered, and its record is checked like any other (T4728)',async t=>{
  const f=fixture(t,true),second=join(f.dir,'second');execFileSync('git',['-C',f.root,'worktree','add','-q','-b','second',second],{stdio:'pipe'});
  const actor=f.s.actor;f.s.actor='other-worker';const registered=registerCheckout(f.s,second);f.s.actor=actor;
  const other=captureFixtureConfiguration(f.s,'other-worker',f.program);
  for(const [secret,extra,cwd] of [[await f.launch(),{},f.root],[await f.controller.beginLaunch({role:'other-worker',task:f.extraTask.id,checkout:registered.checkout_id,directory:second,configuration:other,idempotency_key:'other'},f.maintenance),{SASSATO_FIXTURE_ROLE:'other-worker'},second]]){
    const child=f.start(secret,extra,cwd);await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
    await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  }
  const policy=(change)=>{const row=f.s.get("SELECT entity_id,detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1");f.s.event('supervisor-policy',row.entity_id,'configured',{policy:{...JSON.parse(row.detail).policy,...change}});};
  policy({maximum_workers:1});f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',2**22+1,'00000000-0000-0000-0000-000000000000:1');f.lock.close();
  const lock=acquireSupervisorLock(f.controllerPath,'exclusive');t.after(()=>lock.close());
  const takeover=()=>new FixtureController(f.s,lock).reconcileController(f.maintenance);
  await assert.rejects(takeover,/exceeds human policy/);
  f.s.actor='human';setWorkspaceSettings(f.s,{orchestrator:'other-worker'});f.s.actor=actor;
  policy({worker_roles:['builder']});await assert.rejects(takeover,/outside human policy/,'its record is checked');policy({worker_roles:['builder','other-worker']});
  assert.deepEqual((await takeover()).map(o=>[o.role,o.live]),[['builder',true],['other-worker',true]]);
});
