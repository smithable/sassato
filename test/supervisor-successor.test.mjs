import { setHold, settleHold } from '../dist/install-hold.js';
import { reportLong,startNext } from '../dist/supervisor-next.js';
import { withdrawHandover } from '../dist/supervisor-handover.js';
import { openStart,placesTaken,requestStart } from '../dist/supervisor-start.js';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addDependency,addTask,answerQuestion,askHuman,handoffTask,pendingHandoff,submitTask,takeTask,noteTask,updateTask } from '../dist/tasks.js';
import { bindCheckout,registerCheckout } from '../dist/checkouts.js';
import { acknowledgeStop,requestStop,resumeWork,stopStatus } from '../dist/control.js';
import { getNotificationProgress,saveNotificationProgress } from '../dist/notification-progress.js';
import { DIGEST_LIMIT } from '../dist/wait-digest.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { processIdentity } from '../dist/coordination.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{ chmodSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,readdirSync,readlinkSync,statSync,existsSync } from 'node:fs';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { workerEnvironment } from '../dist/supervisor-successor.js';
import { cgroupMembers,handOver,inContainer,mainOfService,systemdUnits,unitArguments,unitName } from '../dist/supervisor-unit.js';
import { tmpdir } from 'node:os';
import { join,dirname,resolve } from 'node:path';
import { fixture,until } from './fixtures/controller.mjs';
import { setWorkspaceSettings,workspaceSettings } from '../dist/workspace-settings.js';
import { reassign } from '../dist/reassign.js';
import { runRound } from '../dist/supervisor-service.js';
import { send,setRole } from '../dist/coordination.js';
import { openReads,readsToPlace } from '../dist/supervisor-reads.js';
import { placementCheck } from '../dist/placement.js';
import { proposeRule } from '../dist/rules.js';
import { blockedRole,clearReplacementBlock,scanScope,startOutcome,successorRound } from '../dist/supervisor-successor.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { cancelBoundHandoff } from '../dist/task-briefs.js';
import { assertOrdinaryLaunchAllowed,launchLockPath } from '../dist/launch-admission.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { addSupervisorRoles,getSupervisorPolicy } from '../dist/supervisor-policy.js';
import { heldLocks,lookAt } from '../dist/supervisor-service.js';
import { positivelyGone } from '../dist/supervisor-monitor.js';
import { namespaces } from '../dist/jobs.js';
import { captureFixtureConfiguration,supervisorDigest } from '../dist/supervisor-snapshot.js';
import { providerConfigurationNow } from '../dist/provider-configuration.js';
import { FixtureController } from '../dist/fixture-controller.js';
import { storeNext } from '../dist/role-next.js';
import { asHuman,fakeUnits,json,parentOf,refused,successorKit,successorRuntime } from './fixtures/successor.mjs';
// The role builder's steps, shared with the kinds round (T4241).
const {worker,readyGeneration,launched,drained,service,supervise,successor,handingOver}=successorKit('builder');
const handoverDir=join(successorRuntime,'sassato-units');
const handedOver=()=>existsSync(handoverDir)?readdirSync(handoverDir):[];


function look(f){
  const protectedLock=join(f.dir,'protected.lock');writeFileSync(protectedLock,'');
  f.s.actor='human';setWorkspaceSettings(f.s,{supervised_roles:['builder'],replace_roles:['builder']});f.s.actor='reviewer';
  const log=[];runRound(f.s,Date.now(),{log:entry=>log.push(entry),locks:[protectedLock]});
  return log.find(entry=>entry.event==='replacement');
}

test('a drained fixture generation of the real controller reads as would replace',async t=>{
  const f=fixture(t),{secret,child}=await launched(f);
  await readyGeneration(f,child,secret,'handoff');
  const read=look(f);
  assert.equal(read.verdict,'would replace',JSON.stringify(read));
  assert.equal(read.planned,true);assert.equal(read.descendants,0);
});

const mailTo=(f,role)=>f.s.all("SELECT m.* FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient=? ORDER BY m.id",role);

test('a build seen by another client leaves a drained generation intact for a fresh supervisor (T3877)', async t => {
  const {f,child}=await drained(t), {log,units,io}=service(t,f);
  const human=new Store(f.db,'human'); human.use('demo'); t.after(()=>human.close());
  const hold=setHold(human,'install','fixture upgrade');
  await successorRound(f.s,Date.now(),io);
  assert.equal(units.started.length,0);
  settleHold(human,undefined,{build:'next',built_at:new Date(Date.parse(hold.set_at)+1).toISOString()});
  log.length=0;
  await successorRound(f.s,Date.now()+1000,io);
  assert.ok(log.some(e=>e.event==='install-hold' && e.waits),JSON.stringify(log));
  assert.equal(child.signalCode,null);
  assert.equal(worker(f).generation,1);
  assert.equal(units.started.length,0);
  assert.equal(blockedRole(f.s,'builder'),false);
});

test('a drained fixture generation is replaced: TERM, a successor under the same role, released once',async t=>{
  const {f,secret,child}=await drained(t),{log,units,io}=service(t,f);
  await successorRound(f.s,Date.now(),io);
  const steps=log.filter(e=>e.event==='actuation').map(e=>e.step);
  assert.deepEqual(steps.filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
  assert.equal(child.signalCode,'SIGTERM');
  await until(()=>worker(f).state==='running','the successor reconciling');
  assert.equal(worker(f).generation,2);assert.notEqual(worker(f).pid,child.pid);
  // One unit, named by worker and generation; its command carries no environment, and the file it read is gone.
  assert.deepEqual(units.started.map(u=>u.unit),[unitName(secret.worker_id,2)]);
  assert.equal(units.started[0].command.length,3);assert.deepEqual(handedOver(),[]);
  const said=JSON.stringify(log)+JSON.stringify(f.s.all('SELECT detail FROM events'));
  for(const token of [secret.worker_token,secret.launch_token,'SASSATO_WORKER_TOKEN'])assert.equal(said.includes(token),false);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>['signal','spawned','blocked'].includes(e.step)),false,JSON.stringify(log));
});

// T3159: the guard just before TERM compares which tasks are held and in what state, not their versions.
test('a note by another role after ready no longer fails the retirement; a task that left the worker still does',async t=>{
  await t.test('a note',async t=>{
    const {f,child}=await drained(t),{log,io}=service(t,f);
    f.s.actor='reviewer';noteTask(f.s,f.task.id,'Read after ready.');
    await successorRound(f.s,Date.now(),io);
    assert.deepEqual(log.filter(e=>e.event==='actuation').map(e=>e.step).filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
    assert.equal(child.signalCode,'SIGTERM');
  });
  await t.test('a task that left',async t=>{
    const {f,child}=await drained(t),{log,io}=service(t,f);
    f.s.run("UPDATE tasks SET owner='reviewer' WHERE id=?",Number(String(f.task.id).slice(1)));
    await successorRound(f.s,Date.now(),io);
    assert.equal(log.some(e=>e.step==='signal'),false,JSON.stringify(log));assert.equal(child.exitCode===null&&child.signalCode===null,true);
  });
});

test('nothing is signalled without the switch, the locks, a stop file or a tree known to be the recorded process alone',async t=>{
  for(const [label,options,reason] of [['switch off',{actuate:false},null],['locks held',{keepLocks:true},/lock is busy/],['no stop file',{stopFile:false},/stop file/],['orphan',{},/not known to be the recorded process alone/],['supervised, switch empty',{},/Only fixture generations/],['not a fixture',{},/Only fixture generations/]]){
    await t.test(label,async t=>{
      const {f,child}=await drained(t);let orphan;
      if(label==='orphan'){orphan=(await child.request({type:'orphan'})).pid;t.after(()=>{try{process.kill(orphan,'SIGKILL');}catch{/* gone */}});}
      if(label.startsWith('supervised'))f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.ready_context.evidence_kind','supervised','$.ready_context.configuration.evidence_kind','supervised') WHERE state='ready'");
      if(label==='not a fixture')f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.ready_context.evidence_kind','provider') WHERE state='ready'");
      const {log,io}=service(t,f,options);
      await successorRound(f.s,Date.now(),io);
      if(reason)assert.match(log.map(e=>e.reason??e.because?.join()).join(),reason,JSON.stringify(log));else assert.equal(log.length,0);
      assert.equal(log.some(e=>e.step==='signal'),false);assert.equal(worker(f).state,'ready');assert.equal(child.exitCode===null&&child.signalCode===null,true);
    });
  }
});

test('a re-read that changes before the signal leaves the worker ready, and the next round replaces it (T6554)',async t=>{
  const {f,child}=await drained(t),{log,io}=service(t,f);let calls=0;
  io.look=(...args)=>{const look=lookAt(...args);return ++calls===3?{...look,jobs:1}:look;};
  await successorRound(f.s,Date.now(),io);
  assert.match(log.find(e=>e.step==='back to ready')?.reason??'',/job/,JSON.stringify(log));
  assert.equal(log.some(e=>['signal','blocked'].includes(e.step)),false);assert.equal(child.signalCode,null);
  assert.equal(worker(f).generation,1);assert.equal(worker(f).state,'ready');assert.equal(blockedRole(f.s,'builder'),false);
  io.look=undefined;await successorRound(f.s,Date.now(),io);
  assert.equal(child.signalCode,'SIGTERM');assert.equal(worker(f).generation,2,JSON.stringify(log));
});

test('a re-read that changes after the signal stops the replacement at that step, blocks the role and tells the chain',async t=>{
  // The look is read twice to find the work, then before the signal, before the spawn and before the release.
  for(const [call,phase,generation,state] of [[4,'exited',1,'exited'],[5,'starting',2,'blocked']]){
    await t.test(phase,async t=>{
      const {f,child}=await drained(t),{log,io}=service(t,f);let calls=0;
      io.look=(...args)=>{const look=lookAt(...args);return ++calls===call?{...look,jobs:1}:look;};
      await successorRound(f.s,Date.now(),io);
      assert.equal(log.find(e=>e.step==='blocked')?.phase,phase,JSON.stringify(log));
      assert.equal(log.some(e=>e.step==='released'),false);assert.equal(log.some(e=>e.step==='signal'),true);
      assert.equal(child.signalCode,'SIGTERM');
      assert.equal(worker(f).generation,generation);assert.equal(worker(f).state,state,JSON.stringify(log));
      assert.equal(mailTo(f,'first').at(-1).urgent,1);assert.equal(mailTo(f,'second').at(-1).urgent,0);
      io.look=undefined;log.length=0;await successorRound(f.s,Date.now(),io);
      assert.match(log[0].reason,/blocked until a human/);assert.equal(log.length,1);
      assert.throws(()=>clearReplacementBlock(f.s,'builder','looked'),/human/i);
      f.s.actor='human';clearReplacementBlock(f.s,'builder','looked');f.s.actor='reviewer';
      log.length=0;await successorRound(f.s,Date.now(),io);
      assert.equal(log.some(e=>['signal','spawned','released'].includes(e.step)),false,'clearing the block resumes nothing: '+JSON.stringify(log));
    });
  }
});

test('a process that stays unreadable after the exit blocks the role, and no successor is started',async t=>{
  // An ordinary process, refused only to this test's own reads: a really unreadable one would block a live role's replacement on the same machine.
  const {f}=await drained(t),{log,units,io}=service(t,f),real=fs.readFileSync;let refused;
  fs.readFileSync=(path,...rest)=>{if(refused&&path===`/proc/${refused.pid}/environ`)throw Object.assign(new Error('refused'),{code:'EACCES'});return real(path,...rest);};syncBuiltinESMExports();
  io.log=entry=>{log.push(entry);if(entry.step==='signal')refused=spawn('/usr/bin/sleep',['60'],{stdio:'ignore'});};
  t.after(()=>{fs.readFileSync=real;syncBuiltinESMExports();refused?.kill('SIGKILL');});
  await successorRound(f.s,Date.now(),io);
  assert.match(log.find(e=>e.step==='blocked')?.reason??'',new RegExp(`remain or cannot be read: .*\\b${refused.pid}\\b`),JSON.stringify(log));
  assert.equal(units.started.length,0);assert.equal(worker(f).state,'blocked');assert.equal(worker(f).generation,1);
});

/** Refuses this test's own reads of some processes' environments, as a program that protects itself refuses everybody's. */
function refuseReads(t,refused){
  const real=fs.readFileSync;
  fs.readFileSync=(path,...rest)=>{if(refused.some(pid=>path===`/proc/${pid}/environ`))throw Object.assign(new Error('refused'),{code:'EACCES'});return real(path,...rest);};syncBuiltinESMExports();
  t.after(()=>{fs.readFileSync=real;syncBuiltinESMExports();});
}
// Its child reads a pipe only the main process holds, so it ends with that one however the test ends; nothing outlives two minutes.
const SERVICE=[process.execPath,'-e',"require('node:child_process').spawn('/usr/bin/cat',{stdio:['pipe','ignore','ignore']});setTimeout(()=>process.exit(),120_000)"];
test('an unreadable main process of a service, like gpg-agent, does not stand in the way of a replacement; its child does (T3513)',async t=>{
  for(const [label,released] of [['the main process',true],['a child of the service',false]]){
    await t.test(label,async t=>{
      const {f}=await drained(t),{log,units,io}=service(t,f);
      await units.start('gpg-agent.service',f.dir,SERVICE);units.started.length=0;
      const group='/fake/gpg-agent.service',main=units.show('gpg-agent.service').mainPid;
      await until(()=>units.members(group).length===2,'the service and its child');
      const child=units.members(group).find(pid=>pid!==main),start=processIdentity(child);
      t.after(()=>until(()=>positivelyGone(child,start),'the child ended with its service'));
      refuseReads(t,units.members(group).filter(pid=>(pid===main)===released));
      await successorRound(f.s,Date.now(),io);
      assert.equal(log.some(e=>e.step==='released'),released,JSON.stringify(log));assert.equal(units.started.length,released?1:0);
    });
  }
});
test('only the running main process of a service of its own is shown to be started elsewhere (T3513)',()=>{
  const group='/user.slice/app.slice/gpg-agent.service',state={active:'active',mainPid:7,cgroup:group},same=()=>'boot:150';
  const shown=({at=group,show=()=>state,identity=same}={})=>mainOfService({cgroupOf:()=>at,show},7,'150',identity);
  assert.equal(shown(),true);
  assert.equal(shown({at:'/user.slice/app.slice/dbus-:1.2-org.x@0.service',show:()=>({...state,cgroup:'/user.slice/app.slice/dbus-:1.2-org.x@0.service'})}),true);
  for(const [label,change] of Object.entries({
    'not its main process':{show:()=>({...state,mainPid:8})},'not running':{show:()=>({...state,active:'inactive'})},
    'the unit lives elsewhere':{show:()=>({...state,cgroup:'/other/gpg-agent.service'})},'the manager cannot be asked':{show:()=>{throw new Error('no bus');}},
    'a scope':{at:'/user.slice/app.slice/run-1.scope',show:()=>({...state,cgroup:'/user.slice/app.slice/run-1.scope'})},
    'below the service':{at:group+'/inner',show:()=>({...state,cgroup:group+'/inner'})},'no group':{at:''},
    'a generation of ours':{at:'/user.slice/app.slice/sassato-gen-w-1.service',show:()=>({...state,cgroup:'/user.slice/app.slice/sassato-gen-w-1.service'})},
    'another process by now':{identity:()=>'boot:151'},'gone by now':{identity:()=>null},
  }))assert.equal(shown(change),false,label);
});

const DOCKER=`/system.slice/docker-${'0a'.repeat(32)}.scope`;
test('only a process in a control group that Docker made is shown to be in a container (T6759)',()=>{
  const shown=(at,identity=()=>'boot:150')=>inContainer({cgroupOf:()=>{if(at instanceof Error)throw at;return at;}},7,'150',identity);
  assert.equal(shown(DOCKER),true);assert.equal(shown(DOCKER+'/docker/'+'1b'.repeat(32)),true,'a container in a container');
  const user='/user.slice/user-1000.slice/user@1000.service/app.slice';
  for(const [label,at] of Object.entries({
    'a generation\'s unit':user+'/sassato-gen-w-1.service','a group of that name in the user\'s slice':user+DOCKER,'below a generation\'s unit':user+'/sassato-gen-w-1.service'+DOCKER,
    'a service of the system':'/system.slice/docker.service','no whole id':DOCKER.replace('0a',''),'a longer name':DOCKER+'x','another scope':'/system.slice/run-1.scope',
    'seen from another root':'/../..'+DOCKER,'no group':'','a group that cannot be read':new Error('EACCES'),
  }))assert.equal(shown(at),false,label);
  assert.equal(shown(DOCKER,()=>'boot:151'),false,'another process by now');assert.equal(shown(DOCKER,()=>null),false,'gone by now');
});

/** A sleeping process with a PID namespace of its own, as a provider's sandbox gives its commands: the inner one, or undefined where the machine allows none. */
async function sandboxed(t){
  const outer=spawn('unshare',['--user','--map-root-user','--pid','--fork','--kill-child','/usr/bin/sleep','120'],{stdio:'ignore'});let inner;
  t.after(()=>outer.kill('SIGKILL'));
  outer.on('error',()=>{});
  const children=()=>{try{return readFileSync(`/proc/${outer.pid}/task/${outer.pid}/children`,'utf8').trim().split(' ').filter(Boolean).map(Number);}catch{return [];}};
  for(const end=Date.now()+5000;outer.exitCode===null&&outer.pid&&Date.now()<end;await new Promise(done=>setTimeout(done,20)))
    if((inner=children()[0])&&readFileSync(`/proc/${inner}/comm`,'utf8').trim()==='sleep')return inner;
}
test('an unreadable process of a container does not stand in the way of a replacement; a sandboxed child, and one of an unknown group, do (T6759)',async t=>{
  for(const [label,make,at,released] of [
    ['in a container',()=>spawn('/usr/bin/sleep',['120'],{stdio:'ignore'}),()=>DOCKER,true],
    ['in a sandbox of the worker',sandboxed,pid=>systemdUnits.cgroupOf(pid),false],
    ['in a group that cannot be read',()=>spawn('/usr/bin/sleep',['120'],{stdio:'ignore'}),()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});},false],
  ]){
    await t.test(label,async t=>{
      const {f}=await drained(t),{log,units,io}=service(t,f),made=await make(t),pid=made?.pid??made;
      if(!pid)return t.skip('no namespaces for a user here');
      if(made.kill)t.after(()=>made.kill('SIGKILL'));
      if(label.includes('sandbox'))assert.notEqual(readlinkSync(`/proc/${pid}/ns/pid`),readlinkSync('/proc/self/ns/pid'));
      const known=units.cgroupOf;units.cgroupOf=asked=>asked===pid?at(pid):known(asked);
      refuseReads(t,[pid]);
      await successorRound(f.s,Date.now(),io);
      assert.equal(log.some(e=>e.step==='released'),released,JSON.stringify(log));assert.equal(units.started.length,released?1:0);
      if(!released)assert.equal(log.some(e=>e.step==='signal'),false,JSON.stringify(log));
    });
  }
});

test('a user manager that cannot be asked, or a process left in the unit of the old generation, means no signal',async t=>{
  for(const [label,change,reason] of [['no user manager',units=>{units.cgroup=()=>{throw new Error('Failed to connect to bus');};},/Failed to connect to bus/],['left in the group',units=>{units.members=()=>[2**22+7];},/not known to be the recorded process alone/],['read in the wrong place',(units,pid)=>{units.cgroupOf=asked=>asked===pid?'/elsewhere/'+units.old:'/init.scope';},/not the one being read/],['no group named',units=>{units.cgroupOf=()=>'';},/not the one being read: unreadable/]]){
    await t.test(label,async t=>{
      const {f,child}=await drained(t),{log,units,io}=service(t,f);units.old=unitName(worker(f).id,1);change(units,child.pid);
      await successorRound(f.s,Date.now(),io);
      assert.match(log.map(e=>e.reason??e.because?.join()).join(),reason,JSON.stringify(log));
      assert.equal(log.some(e=>e.step==='signal'),false);assert.equal(units.started.length,0);
      assert.equal(worker(f).state,'ready');assert.equal(child.exitCode===null&&child.signalCode===null,true);
    });
  }
});

test('a successor whose unit cannot be started or believed is blocked and told, never started another way',async t=>{
  for(const [label,change,reason] of [
    ['refused',units=>{units.start=async()=>{throw new Error('Unit already exists');};},/Unit already exists/],
    ['occupied',units=>{const members=units.members;units.members=group=>group.endsWith('-2.service')?[2**22+7]:members(group);},/control group is not empty/],
    ['not the main process',units=>{const show=units.show;units.show=unit=>({...show(unit),mainPid:1});},/not the main process/],
    ['not listed in the group',units=>{const members=units.members;units.members=group=>group.endsWith('-2.service')?[]:members(group);},/not the main process/],
    ['another group',units=>{units.cgroupOf=()=>'/init.scope';},/not the main process/],
    // The look is read a fifth time just before the release: the unit is gone by then, and was there at registration.
    ['ended before the release',(units,io)=>{const show=units.show;let calls=0;io.look=(...args)=>{calls++;return lookAt(...args);};units.show=unit=>calls>=5?{active:'inactive',mainPid:0,cgroup:''}:show(unit);},/unit ended \(inactive\)/],
    ['ended',units=>{units.show=()=>({active:'failed',mainPid:0,cgroup:''});},/unit ended \(failed\)/],
  ]){
    await t.test(label,async t=>{
      const {f}=await drained(t),{log,units,io}=service(t,f);change(units,io);
      await successorRound(f.s,Date.now(),io);
      assert.equal(log.find(e=>e.step==='blocked')?.phase,'starting',JSON.stringify(log));
      assert.match(log.find(e=>e.step==='blocked').reason,reason);
      assert.equal(log.some(e=>e.step==='released'),false);assert.equal(worker(f).state,'blocked');assert.deepEqual(handedOver(),[]);
      assert.equal(mailTo(f,'first').length,1);
    });
  }
});

test('a control group is read with those below it; absent is empty, unreadable is unknown',t=>{
  const root=mkdtempSync(join(tmpdir(),'sassato-cgroup-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.throws(()=>cgroupMembers('/a',root),/ENOENT/);
  writeFileSync(join(root,'cgroup.controllers'),'');mkdirSync(join(root,'a','b'),{recursive:true});
  writeFileSync(join(root,'a','cgroup.procs'),'11\n');writeFileSync(join(root,'a','b','cgroup.procs'),'12\n13\n');
  assert.deepEqual(cgroupMembers('/a',root).sort(),[11,12,13]);assert.deepEqual(cgroupMembers('/gone',root),[]);
  assert.throws(()=>cgroupMembers('/a/../..',root),/Not a control group/);
  mkdirSync(join(root,'half'));assert.throws(()=>cgroupMembers('/half',root),/ENOENT/);
  chmodSync(join(root,'a','b','cgroup.procs'),0);assert.throws(()=>cgroupMembers('/a',root),/EACCES/);
});

test('what the unit\'s first process inherited, from the user manager say, does not reach the program',async()=>{
  const out=join(mkdtempSync(join(tmpdir(),'sassato-env-')),'env.json');
  const handed=handOver({executable:process.execPath,argv:['-e',`require('node:fs').writeFileSync(${JSON.stringify(out)},JSON.stringify(process.env))`],env:{KEPT:'yes'}});
  const [code]=await once(spawn(handed.command[0],handed.command.slice(1),{env:{...process.env,PLANTED_IN_THE_MANAGER:'sentinel'},stdio:'ignore'}),'exit');
  assert.equal(code,0);assert.deepEqual(JSON.parse(readFileSync(out,'utf8')),{KEPT:'yes'});
});

test('the environment is handed over in a private file, and nothing of it is set on the unit',()=>{
  const launch={executable:process.execPath,argv:['x'],env:{SASSATO_WORKER_TOKEN:'secret-value'}},handed=handOver(launch);
  const file=handed.command.at(-1);
  assert.equal(statSync(file).mode&0o777,0o600);assert.equal(JSON.stringify(unitArguments('u.service','/tmp',handed.command)).includes('secret-value'),false);
  assert.ok(unitArguments('u.service','/tmp',handed.command).includes('--property=KillMode=process'));
  handed.discard();assert.equal(existsSync(file),false);handed.discard();
  assert.throws(()=>handOver(launch,''),/XDG_RUNTIME_DIR/);
});

test('a dead worker is not replaced: it is blocked and told',async t=>{
  const {f,child}=await drained(t),{log,io}=service(t,f);
  f.s.actor='human';setWorkspaceSettings(f.s,{...workspaceSettings(f.s),replace_tells:['second','first']});f.s.actor='reviewer';
  child.kill('SIGKILL');await until(()=>child.signalCode);
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.find(e=>e.step==='blocked')?.phase,'found dead',JSON.stringify(log));
  assert.equal(worker(f).generation,1);assert.equal(mailTo(f,'first').length,1);
  assert.equal(mailTo(f,'second')[0].urgent,1);assert.equal(mailTo(f,'first')[0].urgent,0);
  // Reported but not cleared: said every round. Cleared: what is the human's to do, once, and then quiet (T2688).
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.match(log[0].reason,/blocked until a human clears it/,JSON.stringify(log));
  f.s.actor='human';const out=clearReplacementBlock(f.s,'builder','looked');f.s.actor='reviewer';
  assert.match(out.next,/starts nothing.*supervise retire builder.*supervise start builder/s,JSON.stringify(out));
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.match(log[0].reason,/cleared by a human.*supervise retire builder.*supervise start builder/s,JSON.stringify(log));assert.equal(log.length,1);
  log.length=0;await successorRound(f.s,Date.now(),io);await successorRound(f.s,Date.now(),io);
  assert.equal(log.length,0,JSON.stringify(log));assert.equal(mailTo(f,'first').length,1);
});

test('a start or a retirement that is not the supervisor\'s own is left alone; its own, cut off, is blocked',async t=>{
  const f=fixture(t),secret=await f.launch(),{log,io}=service(t,f);
  await successorRound(f.s,Date.now(),io);
  assert.match(log[0].reason,/record is starting/,JSON.stringify(log));assert.equal(log.length,1);assert.equal(mailTo(f,'first').length,0);
  f.s.tx(()=>f.s.event('supervisor-replace','builder','started',{worker_id:secret.worker_id,generation:1,transition:secret.transition_id}));
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(log.find(e=>e.step==='blocked')?.phase,'found half way',JSON.stringify(log));assert.equal(mailTo(f,'first').length,1);
  f.s.actor='human';clearReplacementBlock(f.s,'builder','looked');f.s.actor='reviewer';
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.match(log[0].reason,/record is blocked/,JSON.stringify(log));assert.equal(mailTo(f,'first').length,1);
});

test('the marker scan: an unreadable process is unknown only when it could descend from the leader',t=>{
  const proc=mkdtempSync(join(tmpdir(),'sassato-proc-'));t.after(()=>rmSync(proc,{recursive:true,force:true}));
  const add=(pid,start,env,state='S')=>{mkdirSync(join(proc,String(pid)));writeFileSync(join(proc,String(pid),'stat'),`${pid} (x) ${[state,...Array(18).fill('0'),start].join(' ')}\n`);writeFileSync(join(proc,String(pid),'environ'),env);};
  const marked='A=1\0SASSATO_SCOPE_MARKER=w:1\0';
  add(10,100,marked);add(11,150,marked);add(12,150,'SASSATO_SCOPE_MARKER=w:11\0');add(13,150,marked,'Z');add(14,50,'');add(15,150,'');
  for(const pid of [14,15])chmodSync(join(proc,String(pid),'environ'),0);
  assert.deepEqual(scanScope('w:1',{pid:10,process_start:'boot:100'},proc),{leader:true,others:[11],unknown:[15]});
});

test('a restarted service takes the controller over through its recovery before it acts',async t=>{
  const {f,child}=await drained(t),{log,io}=service(t,f);
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',2**22+1,'00000000-0000-0000-0000-000000000000:1');
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='released'),true,JSON.stringify(log));assert.equal(child.signalCode,'SIGTERM');
  assert.equal(f.s.get('SELECT pid FROM managed_controllers').pid,process.pid);
});

test('a role taken out of the switch while its successor registers is not released',async t=>{
  const {f}=await drained(t),{log,io}=service(t,f);
  io.log=entry=>{log.push(entry);if(entry.step!=='spawned')return;f.s.actor='human';setWorkspaceSettings(f.s,{...workspaceSettings(f.s),actuate_roles:[]});f.s.actor='reviewer';};
  await successorRound(f.s,Date.now(),io);
  assert.match(log.find(e=>e.step==='blocked')?.reason,/taken out of actuate_roles/,JSON.stringify(log));
  assert.equal(log.some(e=>e.step==='released'),false);assert.equal(worker(f).state,'blocked');
});

test('a retirement of its own found cut off has its record suspended; a block nobody was told of is told once',async t=>{
  const {f,child}=await drained(t),drain=f.s.get("SELECT id FROM managed_transitions WHERE state='ready'");
  await f.controller.prepareFixtureRetirement(drain.id,f.maintenance);
  f.s.tx(()=>f.s.event('supervisor-replace','builder','started',{transition:drain.id}));
  const {log,io}=service(t,f);
  // Taken out of the switch meanwhile: what the supervisor itself began is still finished off.
  f.s.actor='human';setWorkspaceSettings(f.s,{...workspaceSettings(f.s),actuate_roles:[]});f.s.actor='reviewer';
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'blocked',JSON.stringify(log));assert.equal(child.signalCode,null);
  assert.equal(mailTo(f,'first').length,1);
  f.s.tx(()=>f.s.event('supervisor-replace','builder','blocked',{phase:'retiring',reason:'cut off before the mail'}));
  for(let round=0;round<2;round++)await successorRound(f.s,Date.now(),io);
  assert.equal(mailTo(f,'first').length,2);assert.equal(mailTo(f,'second').length,2);
});

test('a cut-off replacement suspends only the transition it named; a block cut off before the suspension finishes it',async t=>{
  const {f}=await drained(t),drain=f.s.get("SELECT id FROM managed_transitions WHERE state='ready'");
  f.s.tx(()=>f.s.event('supervisor-replace','builder','started',{transition:'another'}));
  const {io}=service(t,f);await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'ready');assert.equal(mailTo(f,'first').length,1);
  f.s.tx(()=>f.s.event('supervisor-replace','builder','blocked',{phase:'retiring',reason:'cut off before the suspension',transition:drain.id}));
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'blocked');
  // Suspended once: a transition a human has since put back is left to them.
  f.s.run("UPDATE managed_transitions SET state='ready' WHERE id=?",drain.id);f.s.run("UPDATE managed_workers SET state='ready'");
  await successorRound(f.s,Date.now(),io);assert.equal(worker(f).state,'ready');
});

test('a cut-off replacement is blocked and told even when the controller cannot be taken over',async t=>{
  const {f}=await drained(t),drain=f.s.get("SELECT id FROM managed_transitions WHERE state='ready'");
  f.s.tx(()=>f.s.event('supervisor-replace','builder','started',{transition:drain.id}));
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',process.ppid,processIdentity(process.ppid));
  const {log,io}=service(t,f);await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='blocked'),true,JSON.stringify(log));assert.match(log.find(e=>e.step==='suspend')?.outcome,/live or uncertain/,JSON.stringify(log));
  assert.equal(mailTo(f,'first').length,1);assert.equal(worker(f).state,'ready');
});

test('the marker scan: a refusal that passes in a moment is read again; one that lasts is unknown',t=>{
  const proc=mkdtempSync(join(tmpdir(),'sassato-proc-'));t.after(()=>rmSync(proc,{recursive:true,force:true}));
  for(const pid of [20,21]){mkdirSync(join(proc,String(pid)));writeFileSync(join(proc,String(pid),'stat'),`${pid} (x) ${['S',...Array(18).fill('0'),150].join(' ')}\n`);writeFileSync(join(proc,String(pid),'environ'),'');}
  const tries={20:0,21:0},read=path=>{
    const [,pid,file]=/(\d+)\/(\w+)$/.exec(path);
    if(file==='environ'&&(++tries[pid]===1||pid==='21'))throw Object.assign(new Error('refused'),{code:'EACCES'});
    return readFileSync(path,'utf8');
  };
  assert.deepEqual(scanScope('w:1',{pid:10,process_start:'boot:100'},proc,read),{leader:false,others:[],unknown:[21]});
  assert.ok(tries[20]>2&&tries[21]>2,JSON.stringify(tries));
  // On a loaded machine pass after pass can meet a process on its way in: half a second of refusals is still a moment (T3161).
  let first;const slow=path=>{if(path.endsWith('/environ')&&performance.now()<(first??=performance.now())+500)throw Object.assign(new Error('refused'),{code:'EACCES'});return readFileSync(path,'utf8');};
  assert.deepEqual(scanScope('w:1',{pid:10,process_start:'boot:100'},proc,slow),{leader:false,others:[],unknown:[]});
  // The refused one ends and leaves a child: the next pass over the whole table finds it.
  const fork=path=>{if(path.endsWith('20/environ')&&!existsSync(join(proc,'22'))){mkdirSync(join(proc,'22'));writeFileSync(join(proc,'22','stat'),readFileSync(join(proc,'20','stat'),'utf8').replace('20','22'));writeFileSync(join(proc,'22','environ'),'SASSATO_SCOPE_MARKER=w:1\0');rmSync(join(proc,'20'),{recursive:true});rmSync(join(proc,'21'),{recursive:true});throw Object.assign(new Error('refused'),{code:'EACCES'});}return readFileSync(path,'utf8');};
  assert.deepEqual(scanScope('w:1',{pid:10,process_start:'boot:100'},proc,fork),{leader:false,others:[22],unknown:[]});
});

test('only a plain worker id names a unit',()=>{
  assert.equal(unitName('a-B_9',2),'sassato-gen-a-B_9-2.service');
  for(const id of ['','../x','a/b','a.b','a b','a\n'])assert.throws(()=>unitName(id,1),/cannot name a unit/,JSON.stringify(id));
});

test('a successor takes only the listed part of the service environment',()=>{
  const secret={new_intent:true,launch_token:'l',worker_token:'w',worker_id:'id',generation:2,transition_id:'t'};
  const env=workerEnvironment('/db',secret,{HOME:'/h',PATH:'/bin',LC_ALL:'C',LC_API_TOKEN:'planted',XDG_RUNTIME_DIR:'/run/x',ANTHROPIC_API_KEY:'planted',NODE_OPTIONS:'--require=x',SASSATO_ROLE:'controller',SASSATO_DB:'/other',DBUS_SESSION_BUS_ADDRESS:'unix:x',HOMEMADE:'y'});
  assert.deepEqual(Object.keys(env).filter(name=>!name.startsWith('SASSATO_SUCCESSOR_')&&!name.startsWith('SASSATO_WORKER_')).sort(),['HOME','LC_ALL','PATH','SASSATO_SCOPE_MARKER','XDG_RUNTIME_DIR']);
  assert.equal(env.SASSATO_ROLE,undefined);assert.equal(env.SASSATO_WORKER_TOKEN,'w');
});

test('a released successor that does not finish reconciling is blocked and told once, and not stopped',async t=>{
  const {f}=await drained(t),{log,units,io}=service(t,f);
  writeFileSync(join(f.dir,'pause-reconcile'),'');
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'reconciling');const successor=worker(f).pid;
  log.length=0;await successorRound(f.s,Date.now()+9*60_000,io);
  assert.equal(log.some(e=>e.step==='blocked'),false,JSON.stringify(log));
  await successorRound(f.s,Date.now()+11*60_000,io);
  assert.equal(log.find(e=>e.step==='blocked')?.phase,'found hung',JSON.stringify(log));
  assert.equal(mailTo(f,'first').length,1);assert.equal(log.some(e=>e.step==='signal'),false);
  assert.equal(units.show(units.started[0].unit).mainPid,successor);assert.equal(worker(f).state,'reconciling');
  f.s.actor='human';clearReplacementBlock(f.s,'builder','looked');f.s.actor='reviewer';log.length=0;await successorRound(f.s,Date.now()+12*60_000,io);
  assert.equal(log.some(e=>e.step==='blocked'&&e.phase),false,JSON.stringify(log));assert.equal(mailTo(f,'first').length,1);
});

/**
 * The drained fixture generation's record turned into a supervised one of a provider that only writes down what it was
 * started with. Nothing here is a real provider: 'claude' is a script on a PATH of the test's own.
 */

test('a supervised successor is the child of its terminal holder, and the provider gets no launch token or successor variable',async t=>{
  const {f,secret,child}=await drained(t),fake=supervise(t,f),{log,units,io}=service(t,f);fake.real();
  await successorRound(f.s,Date.now(),io);
  const steps=log.filter(e=>e.event==='actuation').map(e=>e.step);
  assert.deepEqual(steps.filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
  assert.equal(child.signalCode,'SIGTERM');
  await until(()=>existsSync(fake.seen)&&readFileSync(fake.seen,'utf8').endsWith('}'),'the provider started').catch(error=>{
    const dir=join(f.dir,readdirSync(f.dir).find(name=>name.startsWith('.sup-'))??'.');throw new Error(error.message+' | '+(existsSync(join(dir,'terminal.log'))?readFileSync(join(dir,'terminal.log'),'utf8').slice(-2000):readdirSync(dir).join()));
  });
  const seen=JSON.parse(readFileSync(fake.seen,'utf8')),next=worker(f),holder=JSON.parse(f.s.get('SELECT payload FROM managed_transitions WHERE worker_id=? AND generation=2',secret.worker_id).payload);
  const main=units.show(unitName(secret.worker_id,2)).mainPid;
  assert.equal(next.generation,2);assert.equal(holder.holder_pid,main);assert.notEqual(next.pid,main);assert.equal(parentOf(next.pid),main);
  assert.equal(seen.tty,true);assert.equal(seen.argv[0],'--fake');assert.equal(seen.argv.length,2);
  assert.deepEqual(Object.keys(seen.env).filter(key=>/^SASSATO_(SUCCESSOR|ATTENDED)/.test(key)),[]);
  assert.ok(seen.env.SASSATO_WORKER_TOKEN);assert.ok(seen.env.SASSATO_SCOPE_MARKER);assert.equal(seen.env.SASSATO_WORKER_GENERATION,'2');
  assert.equal(seen.env.SASSATO_ROLE,'builder');assert.equal(seen.env.SASSATO_DB,f.s.path);
  assert.deepEqual(handedOver(),[]);
  process.kill(next.pid,'SIGKILL');await until(()=>units.show(unitName(secret.worker_id,2)).active==='inactive','the holder ends with its child');
});


const idleRequests=f=>f.s.get("SELECT count(*) n FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id='builder' AND action='requested'",f.s.ws).n;

async function idleHandover(t,{finish=true,model,before,dropped=false}={}) {
  const run=await successor(t,model),{f,io,fake}=run;
  const {endWaiter,ready}=await handingOver(run,2);
  await endWaiter();
  f.s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='builder'",f.s.ws);
  f.s.run("UPDATE tasks SET status=? WHERE workspace_id=? AND id=?",dropped?'dropped':'done',f.s.ws,f.s.task(f.task.id).id);
  await successorRound(f.s,Date.now(),io);
  assert.equal(idleRequests(f),0,'an enrolled persistent role stays up by default');
  if(!finish)return run;
  asHuman(f,()=>setWorkspaceSettings(f.s,{finish_roles:['builder']}));
  before?.(run);
  await successorRound(f.s,Date.now(),io);
  const request=f.s.get("SELECT id FROM messages WHERE workspace_id=? AND handover=1 ORDER BY id DESC LIMIT 1",f.s.ws);
  assert.ok(request);
  json(await fake.ask(2,'ack','M'+request.id));
  return {...run,ready};
}

test('only a human may opt a persistent role into idle shutdown, independently of restart',async t=>{
  const {f,io}=await idleHandover(t,{finish:false});
  assert.throws(()=>setWorkspaceSettings(f.s,{finish_roles:['builder']}),/human/i);
  asHuman(f,()=>{
    assert.throws(()=>setWorkspaceSettings(f.s,{finish_roles:['first']}),/real_roles/);
    setWorkspaceSettings(f.s,{restart_roles:['builder']});
  });
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'running');
  assert.equal(idleRequests(f),0);
});

test('removing idle permission after the request prevents readiness',async t=>{
  const {f,ready}=await idleHandover(t);
  asHuman(f,()=>setWorkspaceSettings(f.s,{finish_roles:[]}));
  refused(await ready(),/prevent idle shutdown/);
  assert.equal(worker(f).state,'running');
});

test('removing idle permission at the last signal guard leaves the worker alive',async t=>{
  const {f,io,ready}=await idleHandover(t);
  json(await ready());
  const pid=worker(f).pid,log=io.log;
  let changed=false;
  io.log=entry=>{
    log(entry);
    if(entry.step!=='signal')return;
    asHuman(f,()=>setWorkspaceSettings(f.s,{finish_roles:[]}));
    changed=true;
  };
  await successorRound(f.s,Date.now(),io);
  assert.equal(changed,true);
  assert.equal(worker(f).pid,pid);
  assert.doesNotThrow(()=>process.kill(pid,0));
});

test('a finished worker receives one idle request and retires only after declaring ready',async t=>{
  const {f,io,units,ready,log}=await idleHandover(t);
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).state,'running');
  assert.equal(idleRequests(f),1);
  const starts=units.started.length;
  assert.equal(json(await ready()).state,'ready');
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));
  assert.equal(units.started.length,starts);
});

test('work arriving after a dropped launch task prevents idle readiness',async t=>{
  const {f,ready}=await idleHandover(t,{dropped:true});
  assert.equal(idleRequests(f),1);
  addTask(f.s,{title:'Another assignment before readiness',forRole:'builder'});
  refused(await ready(),/New work, mail or jobs prevent idle shutdown/);
  assert.equal(worker(f).state,'running');
});

for (const arrival of ['work','mail']) test(`new ${arrival} after an idle request keeps the worker running`,async t=>{
  const {f,io,ready}=await idleHandover(t);
  if (arrival==='mail') send(f.s,['builder'],'Please check this update');
  else addTask(f.s,{title:'Check the next assignment',forRole:'builder'});
  refused(await ready(),/New work, mail or jobs prevent idle shutdown/);
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).generation,2);
  assert.equal(worker(f).state,'running');
});

// T6609: a generation that wrote ready can acknowledge nothing more.
const receipt=(f,mail)=>f.s.get("SELECT state FROM receipts WHERE recipient='builder' AND message_id=?",Number(mail.id.slice(1))).state;
const toAll=f=>[send(f.s,['builder','first'],'A new build is being installed'),send(f.s,['builder','first'],'Please read this soon',{urgent:true})];
const atSignal=(io,act)=>{const log=io.log;io.log=entry=>{log(entry);if(entry.step==='signal')act();};};
const job=f=>f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",f.s.ws,'builder','gate','[]','waiting',1,1,1,process.pid,new Date().toISOString());

for(const when of ['after ready','just before the signal'])test(`mail to all ${when} waits unread for the next generation and the end goes through (T6609)`,async t=>{
  const {f,io,log,ready}=await idleHandover(t,opus),next=newTask(f,'Next work');let mail;
  json(await ready());
  if(when==='after ready')mail=toAll(f);else atSignal(io,()=>{mail=toAll(f);});
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));
  assert.deepEqual(mail.map(m=>receipt(f,m)),['unread','unread']);
  // The role is started afresh on the next task, and the mail is still there for it.
  await successorRound(f.s,Date.now(),io);
  assert.equal(JSON.parse(worker(f).context).task_id,next);
  assert.deepEqual(mail.map(m=>receipt(f,m)),['unread','unread']);
});

test('a task or a job that comes after ready still stops the end (T6609)',async t=>{
  for(const [name,arrive] of [
    ['a task for the role',f=>newTask(f,'For builder',{forRole:'builder'})],
    ['a task handed to the role',f=>{const id=newTask(f,'Handed over');asHuman(f,()=>handoffTask(f.s,id,'builder','Please take this'));}],
    ['a job',job],
  ])for(const when of ['after ready','just before the signal'])await t.test(`${name} ${when}`,async t=>{
    const {f,io,log,ready}=await idleHandover(t);json(await ready());
    const pid=worker(f).pid;log.length=0;
    if(when==='after ready')arrive(f);else atSignal(io,()=>arrive(f));
    toAll(f);
    await successorRound(f.s,Date.now(),io);
    assert.equal(log.some(e=>e.step==='signal'),when!=='after ready',JSON.stringify(log));
    if(when!=='after ready')assert.match(log.find(e=>e.step==='back to ready').reason,/before (signal|idle shutdown)/);
    assert.equal(worker(f).state,'ready');assert.equal(blockedRole(f.s,'builder'),false);
    assert.equal(worker(f).pid,pid);assert.doesNotThrow(()=>process.kill(pid,0));
  });
});

// T6554: the record of a detached job of another role, in a checkout of its own. Only its runner is a real process; the
// scope is a name, so these tests show what a supervisor round does with such a record, not that a scope holds the
// payload: that is in scoped-job-lifecycle.test.mjs, and the scope systemd refuses in jobs.test.mjs.
function separateJob(t,f,over={}) {
  const directory=join(f.dir,'first-checkout'),actor=f.s.actor;
  execFileSync('git',['-C',f.root,'worktree','add','--detach',directory],{stdio:'pipe'});
  asHuman(f,()=>setRole(f.s,'first',{working_dir:directory}));
  f.s.actor='first';const checkout=registerCheckout(f.s,directory).checkout_id;f.s.actor=actor;
  const runner=spawn('/usr/bin/sleep',['120'],{stdio:'ignore'});t.after(()=>runner.kill('SIGKILL'));
  const id=Number(f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,process_start,runner_ns,scoped_worker_id,scoped_generation,scoped_checkout_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    f.s.ws,'first','gate','[]','running',1,1,1,runner.pid,processIdentity(runner.pid),namespaces(),'worker-of-first',1,checkout,new Date().toISOString()).lastInsertRowid);
  const set=values=>{for(const [key,value] of Object.entries(values))f.s.run(`UPDATE jobs SET ${key}=? WHERE id=?`,value,id);};
  set({cgroup:`/sys/fs/cgroup/sassato-job-${id}-${runner.pid}.scope`,...over});
  return {runner,set,row:()=>f.s.get('SELECT * FROM jobs WHERE id=?',id)};
}

test("a worker ends and its next one starts beside another role's scoped job (T6554)",async t=>{
  const {f,io,log,ready}=await idleHandover(t,opus),next=newTask(f,'Next work'),running=separateJob(t,f);
  json(await ready());
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));
  await successorRound(f.s,Date.now(),io);
  assert.equal(JSON.parse(worker(f).context).task_id,next,JSON.stringify(log));
  assert.equal(log.filter(e=>e.step==='released').length,2,JSON.stringify(log));
  assert.equal(running.row().status,'running');assert.equal(running.runner.exitCode,null);
});

test("a worker is replaced beside another role's scoped job (T6554)",async t=>{
  const {f}=await drained(t),fake=supervise(t,f),{log,io}=service(t,f);fake.real();
  const running=separateJob(t,f);
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).generation,2,JSON.stringify(log));
  assert.ok(log.some(e=>e.step==='released'),JSON.stringify(log));
  assert.equal(running.row().status,'running');assert.equal(running.runner.exitCode,null);
});

test('only a separate job as it was judged lets the signal through (T6554)',async t=>{
  for(const [name,over,change,ends,signal=true] of [
    ['in the checkout of the role itself',f=>({scoped_checkout_id:JSON.parse(worker(f).context).checkout_id}),null,false,false],
    ['without a scope of its own',()=>({scoped_worker_id:null}),null,false,false],
    ['that ends just before the signal',()=>({}),({set})=>set({status:'done',ended_at:new Date().toISOString()}),true],
    ['that leaves processes just before the signal',()=>({}),({set})=>set({status:'done',orphans:'[{"pid":1}]'}),false],
    ['whose runner dies just before the signal',()=>({}),({runner})=>{process.kill(runner.pid,'SIGKILL');execFileSync('sleep',['0.3']);},false],
    ['whose record changes just before the signal',()=>({}),({set})=>set({scoped_generation:2}),false],
    ['joined by another just before the signal',()=>({}),(_,f)=>job(f),false],
  ])await t.test('a job '+name,async t=>{
    const {f,io,log,ready,fake}=await idleHandover(t,opus);json(await ready());
    const pid=worker(f).pid,running=separateJob(t,f,over(f));log.length=0;
    if(change)atSignal(io,()=>change(running,f));
    await successorRound(f.s,Date.now(),io);
    assert.equal(log.some(e=>e.step==='signal'),signal,JSON.stringify(log));
    if(ends)return assert.equal(worker(f),undefined,JSON.stringify(log));
    assert.equal(worker(f).pid,pid);assert.doesNotThrow(()=>process.kill(pid,0));
    if(signal){
      // Nothing was signalled: ready again, nobody told, and the end goes through once the job is out of the way.
      assert.match(log.find(e=>e.step==='back to ready').reason,/job arrived before signal/);
      assert.equal(worker(f).state,'ready');assert.equal(blockedRole(f.s,'builder'),false);
      assert.equal(fake.termed(2),false,'the worker says when it gets a TERM');
      f.s.run("UPDATE jobs SET status='done',orphans=NULL");io.log=entry=>log.push(entry);
      await successorRound(f.s,Date.now(),io);
      assert.equal(worker(f),undefined,JSON.stringify(log));assert.equal(fake.termed(2),true);
    }else assert.match(log.find(e=>e.step==='stand-down').reason,/job inventory/);
  });
});

test('a process that comes between the looks at the tree leaves the worker ready, and is said once when it stays (T6554)',async t=>{
  for(const stays of [false,true])await t.test(stays?'one that stays':'one that is gone in the next round',async t=>{
    const {f,io,log,units,ready,fake}=await idleHandover(t);json(await ready());
    const helper=spawn('/usr/bin/sleep',['120'],{stdio:'ignore'});t.after(()=>helper.kill('SIGKILL'));
    const members=units.members,{pid}=worker(f);let seen=false;
    units.members=group=>{const own=members(group);if(own.length&&(worker(f)?.state==='retiring'||stays&&seen)){seen=true;return [...own,helper.pid];}return own;};
    t.after(()=>{units.members=members;});
    log.length=0;await successorRound(f.s,Date.now(),io);
    assert.match(log.find(e=>e.step==='back to ready')?.reason??'',/marked process tree changed/,JSON.stringify(log));
    assert.equal(log.some(e=>e.step==='signal'),false);assert.equal(worker(f).state,'ready');assert.equal(worker(f).pid,pid);
    if(!stays){
      units.members=members;await successorRound(f.s,Date.now(),io);
      assert.equal(worker(f),undefined,JSON.stringify(log));return assert.equal(fake.termed(2),true);
    }
    const told=()=>f.s.all("SELECT body FROM messages WHERE body LIKE '%declared ready%could not be ended%'");
    await successorRound(f.s,Date.now(),io);assert.equal(told().length,0,'not before half an hour');
    for(let i=0;i<3;i++)await successorRound(f.s,Date.now()+31*60_000,io);
    assert.equal(told().length,1,JSON.stringify(log));
    assert.equal(blockedRole(f.s,'builder'),false);assert.equal(worker(f).state,'ready');assert.equal(fake.termed(2),false);
  });
});

test('a failure after the signal blocks the role, whatever its words (T6554)',async t=>{
  const {f,io,log,ready}=await idleHandover(t);json(await ready());
  const {pid}=worker(f);
  // The process is ended by the real helper; what follows then fails with the words of a refusal before the signal.
  const controller=FixtureController.prototype.recordFixtureExit;t.after(()=>{FixtureController.prototype.recordFixtureExit=controller;});
  FixtureController.prototype.recordFixtureExit=async()=>{throw new Error('A running/unknown protected job arrived before signal');};
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='back to ready'),false,JSON.stringify(log));
  assert.equal(blockedRole(f.s,'builder'),true,JSON.stringify(log));assert.throws(()=>process.kill(pid,0));
});

test('a review asked of the role by name after ready does not hold up its end, and waits for its next session (T6719)',async t=>{
  const moved=run=>asHuman(run.f,()=>setWorkspaceSettings(run.f.s,{...workspaceSettings(run.f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
  const review=(f,reviewers)=>{const id=newTask(f,'To be read'),actor=f.s.actor;f.s.run("UPDATE roles SET model='claude-sonnet-5-5' WHERE name='first'");f.s.actor='first';takeTask(f.s,id);submitTask(f.s,id,'Ready to read',reviewers);f.s.actor=actor;return Number(id.slice(1));};
  for(const [name,when,arrive] of [
    ['by name, after ready','round',f=>review(f,['builder'])],
    ['by name, just before the signal','signal',f=>review(f,['builder'])],
  ])await t.test(name,async t=>{
    const {f,io,log,ready}=await idleHandover(t,{model:'claude-opus-5-5',before:moved});json(await ready());
    const pid=worker(f).pid;log.length=0;
    let came=false;
    if(when==='round')arrive(f);else atSignal(io,()=>{if(!came){came=true;arrive(f);}});
    await successorRound(f.s,Date.now(),io);
    if(when==='signal'){
      // One that comes under the last guard costs a round, no more: it is judged in the next.
      assert.match(JSON.stringify(log),/Work arrived before idle shutdown/);assert.equal(worker(f).pid,pid);
      await successorRound(f.s,Date.now(),io);
    }
    assert.equal(worker(f),undefined,JSON.stringify(log));assert.throws(()=>process.kill(pid,0));
    // 'builder' is a slot of no kind: the read stays its own, for a start by that name.
    assert.deepEqual(openReads(f.s).map(read=>[read.named,read.kinds]),[[['builder'],[]]]);
  });
});

test('a reviewer that wrote ready ends whoever the reread is asked of, its own kind or itself too (T6690, T6719)',async t=>{
  const role='opus-1',kit=successorKit(role);
  for(const [name,when,kind,ends,archived] of [
    ['another kind, after ready','round','astra-*',true],
    ['another kind, just before the signal','signal','astra-*',true],
    ['its own kind, after ready','round','opus-*',true],
    ['itself, after ready','round','opus-1',true],
    ['its own kind, just before the signal','signal','opus-*',false],
    ['its own kind, just before the signal, its verdict archived','signal','opus-*',false,true],
  ])await t.test(name,async t=>{
    const as=(f,actor,act)=>{const was=f.s.actor;f.s.actor=actor;try{return act();}finally{f.s.actor=was;}};
    // A real slot under the workers setting that gave a real verdict; its author asks again once it wrote ready.
    const {f,io,log,fake,made,retire}=await kit.finished(t,{model:'claude-opus-5-6',arrange:async({f,fake})=>{
      asHuman(f,()=>{
        setRole(f.s,'first',{model:'claude-sonnet-5-5'});setRole(f.s,'astra-1',{kind:'agent',provider:'codex',model:'gpt-6.3-astra'});
        addSupervisorRoles(f.s,['astra-1']);
        setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:[role],workers:[{model:'claude-opus-5-6',advisor:null,number:1}]});
      });
      const id=newTask(f,'To be read');
      as(f,'first',()=>{takeTask(f.s,id);submitTask(f.s,id,'Ready to read',['opus-*']);});
      json(await fake.ask(2,'review',id,'--reject','--expect',String(f.s.task(id).version),'--note','Please mend it'));
      f.s.run("UPDATE receipts SET state='done' WHERE recipient=?",role);
      return id;
    }});
    const {pid}=kit.worker(f),arrive=()=>as(f,'first',()=>submitTask(f.s,made,'Mended',[kind]));
    if(archived){
      const columns=f.s.all("SELECT name FROM pragma_table_info('events')").map(c=>c.name).join(),which="FROM events WHERE entity='task' AND entity_id=? AND action='review-rejected'";
      f.s.run(`INSERT INTO archive_events(${columns}) SELECT ${columns} ${which}`,made);f.s.run('DELETE '+which,made);
    }
    let came=false;
    if(when==='round')arrive();else atSignal(io,()=>{if(!came){came=true;arrive();}});
    await retire();
    if(!ends){
      assert.match(JSON.stringify(log),/Work arrived before idle shutdown/);
      assert.equal(kit.worker(f).state,'ready');assert.equal(blockedRole(f.s,role),false);
      assert.equal(kit.worker(f).pid,pid);assert.equal(fake.termed(2),false);
      await retire();
    }
    assert.equal(kit.worker(f),undefined,JSON.stringify(log));assert.equal(fake.termed(2),true);
    // Nobody has it yet: the next start for the kind takes it up.
    if(kind!=='astra-*')assert.deepEqual(readsToPlace(f.s).map(read=>[read.task,read.role,read.kind]),[[made,undefined,'opus-*']]);
  });
});

test('a reviewer that declares ready passes on a read by name it has not begun, and is kept by one it has (T6719)',async t=>{
  const role='opus-1',kit=successorKit(role),as=(f,actor,act)=>{const was=f.s.actor;f.s.actor=actor;try{return act();}finally{f.s.actor=was;}};
  for(const begun of [false,true])await t.test(begun?'begun':'not begun',async t=>{
    const run=await kit.successor(t,'claude-opus-5-6'),{f,io,log,fake}=run,{endWaiter,ready}=await kit.handingOver(run,2);
    await endWaiter();
    asHuman(f,()=>{
      setRole(f.s,'first',{model:'claude-sonnet-5-5'});
      setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:[role],workers:[{model:'claude-opus-5-6',advisor:null,number:1}]});
    });
    f.s.run("UPDATE receipts SET state='done' WHERE recipient=?",role);
    f.s.run("UPDATE tasks SET status='done' WHERE id=?",f.s.task(f.task.id).id);
    await successorRound(f.s,Date.now(),io);
    json(await fake.ask(2,'ack','M'+f.s.get("SELECT max(id) id FROM messages WHERE handover=1").id));
    const id=newTask(f,'To be read');as(f,'first',()=>{takeTask(f.s,id);submitTask(f.s,id,'Ready to read',[role]);});
    const submission=openReads(f.s)[0].submission,w=kit.worker(f);
    if(begun)f.s.event('supervisor-read',role,'given',{task:id,submission,kind:'opus-*',worker_id:w.id,generation:w.generation});
    const said=await ready();
    if(begun){
      assert.notEqual(said.code,0);assert.match(said.err,new RegExp(`prevent idle shutdown; continue working: has the read of ${id} to give`));
      return assert.equal(kit.worker(f).state,'running');
    }
    assert.deepEqual(json(said).reads_passed_on,[{task:id,kind:'opus-*'}]);
    assert.deepEqual(openReads(f.s).map(read=>[read.submission,read.named,read.kinds]),[[submission,[],['opus-*']]]);
    await successorRound(f.s,Date.now(),io);
    assert.equal(kit.worker(f),undefined,JSON.stringify(log));
  });
});

test('a read of its kind that comes before the signal and is another slot\'s costs one round, no more (T6690)',async t=>{
  const role='opus-1',kit=successorKit(role),as=(f,actor,act)=>{const was=f.s.actor;f.s.actor=actor;try{return act();}finally{f.s.actor=was;}};
  const {f,io,log,fake,made,retire}=await kit.finished(t,{model:'claude-opus-5-6',arrange:({f})=>{
    asHuman(f,()=>{setRole(f.s,'first',{model:'claude-sonnet-5-5'});setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:[role],workers:[{model:'claude-opus-5-6',advisor:null,number:1}]});});
    const id=newTask(f,'Read by nobody yet');as(f,'first',()=>takeTask(f.s,id));return id;
  }});
  let once=false;atSignal(io,()=>{if(!once){once=true;as(f,'first',()=>submitTask(f.s,made,'Ready to read',['opus-*']));}});
  await retire();
  assert.match(log.find(e=>e.step==='back to ready')?.reason??'',/Work arrived before idle shutdown/,JSON.stringify(log));
  assert.equal(kit.worker(f).state,'ready');assert.equal(fake.termed(2),false);
  await retire();
  assert.equal(kit.worker(f),undefined,JSON.stringify(log));assert.equal(fake.termed(2),true);
});

test('a role moved from the workers setting to finish_roles just before the signal is judged again (T6690)',async t=>{
  const under=({f})=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
  const {f,io,log,ready,fake}=await idleHandover(t,{model:'claude-opus-5-5',before:under});json(await ready());
  atSignal(io,()=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),workers_names:[],finish_roles:['builder']})));
  await successorRound(f.s,Date.now(),io);
  assert.match(log.find(e=>e.step==='back to ready')?.reason??'',/settings or the role changed before signal/,JSON.stringify(log));
  assert.equal(worker(f).state,'ready');assert.equal(fake.termed(2),false);
});

test('a worker is made ready again only while it lives, and also when the guard could not be put together (T6554)',async t=>{
  await t.test('it ends while the write waits for its turn',async t=>{
    const {f,io,log,ready}=await idleHandover(t);json(await ready());
    const {pid,process_start}=worker(f),tx=f.s.tx;let armed=false;
    atSignal(io,()=>{job(f);armed=true;});t.after(()=>{f.s.tx=tx;});
    f.s.tx=function(...args){
      if(armed&&worker(f)?.state==='retiring'){armed=false;process.kill(pid,'SIGKILL');const until=Date.now()+10_000;while(processIdentity(pid)===process_start&&Date.now()<until);}
      return tx.apply(this,args);
    };
    await successorRound(f.s,Date.now(),io);
    assert.equal(armed,false);assert.equal(log.some(e=>e.step==='back to ready'),false,JSON.stringify(log));
    assert.notEqual(worker(f).state,'ready');assert.equal(blockedRole(f.s,'builder'),true);
  });
  for(const [code,certain] of [['ENOENT',true],['EACCES',false]])await t.test('the helper cannot be started: '+code,async t=>{
    const {f,io,log,ready,fake}=await idleHandover(t);json(await ready());
    const {pid}=worker(f),path=process.env.PATH,bin=join(f.dir,'no-python');t.after(()=>{process.env.PATH=path;});
    mkdirSync(bin);if(!certain)writeFileSync(join(bin,'python3'),'',{mode:0o600});
    atSignal(io,()=>{process.env.PATH=bin;});
    await successorRound(f.s,Date.now(),io);process.env.PATH=path;
    // Only a program that was certainly not run is a refusal before the signal.
    assert.equal(log.some(e=>e.step==='back to ready'&&/did not start \(ENOENT\)/.test(e.reason)),certain,JSON.stringify(log));
    assert.equal(blockedRole(f.s,'builder'),!certain,JSON.stringify(log));if(certain)assert.equal(worker(f).state,'ready');
    assert.equal(worker(f).pid,pid);assert.equal(fake.termed(2),false);
  });
  await t.test('the store fails while the guard is put together',async t=>{
    const {f,io,log,ready,fake}=await idleHandover(t);json(await ready());
    const {pid}=worker(f),get=f.s.get;let failed=false;t.after(()=>{f.s.get=get;});
    f.s.get=function(sql,...args){
      if(!failed&&sql.includes("'supervised-ready'")&&get.call(this,'SELECT state FROM managed_workers WHERE role=?','builder')?.state==='retiring'){failed=true;throw new Error('disk I/O error');}
      return get.call(this,sql,...args);
    };
    await successorRound(f.s,Date.now(),io);
    assert.equal(failed,true);assert.match(log.find(e=>e.step==='back to ready')?.reason??'',/disk I\/O error/,JSON.stringify(log));
    assert.equal(worker(f).state,'ready');assert.equal(worker(f).pid,pid);assert.equal(fake.termed(2),false);assert.equal(blockedRole(f.s,'builder'),false);
  });
});

test('mail from before ready that is not done still stops the end (T6609)',async t=>{
  for(const when of ['after ready','just before the signal'])await t.test(when,async t=>{
    const {f,io,log,ready}=await idleHandover(t),before=send(f.s,['builder'],'Before ready');
    const set=state=>f.s.run("UPDATE receipts SET state=? WHERE recipient='builder' AND message_id=?",state,Number(before.id.slice(1)));
    set('done');json(await ready());const pid=worker(f).pid;log.length=0;
    if(when==='after ready')set('read');else atSignal(io,()=>set('read'));
    await successorRound(f.s,Date.now(),io);
    assert.match(JSON.stringify(log),/Work arrived (after the idle handover request|before idle shutdown)/);
    assert.equal(worker(f).pid,pid);assert.doesNotThrow(()=>process.kill(pid,0));
  });
});

// T5980: the request is a person's, not the supervisor's: the worker is asked before a round finds it idle.
const askedByHand=async(t,arrange)=>{
  const run=await successor(t),{f,fake}=run,{endWaiter,ready}=await handingOver(run,2);await endWaiter();
  asHuman(f,()=>{arrange(f);const mail=send(f.s,['builder'],'You hold nothing. Write your brief and end',{handover:true});run.mail=mail.id;});
  f.s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='builder' AND message_id!=?",f.s.ws,Number(run.mail.slice(1)));
  return {...run,ready,acknowledge:async()=>json(await fake.ask(2,'ack',run.mail))};
};
const taskDone=f=>f.s.run("UPDATE tasks SET status='done' WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(f.task.id).id);
const underSetting=f=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:1}]});

for(const [name,listed] of [['in finish_roles',f=>setWorkspaceSettings(f.s,{finish_roles:['builder']})],['under the workers setting',underSetting]])
  test(`a worker ${name} with no task left ends when a person asks it to hand over, and nothing starts on its finished task (T5980)`,async t=>{
    const {f,io,units,log,ready,acknowledge}=await askedByHand(t,f=>{taskDone(f);listed(f);});
    // The request itself is mail: it is handled before ready, as for the supervisor's own.
    refused(await ready(),/has mail not done/);
    assert.equal(idleRequests(f),0,'a refused ready leaves no request behind');
    await acknowledge();
    const starts=units.started.length;
    assert.equal(json(await ready()).state,'ready');
    await successorRound(f.s,Date.now(),io);
    assert.equal(worker(f),undefined,JSON.stringify(log));
    await successorRound(f.s,Date.now(),io);
    assert.equal(units.started.length,starts,'no successor');
  });

test('a hand-over asked for by a person still replaces a worker that holds a task, and one no human lets finish (T5980)',async t=>{
  for(const [name,arrange] of [['holds its task',underSetting],['is on no list',taskDone]])await t.test(name,async t=>{
    const {f,ready,acknowledge}=await askedByHand(t,arrange);
    await acknowledge();
    assert.equal(json(await ready()).state,'ready');
    assert.equal(idleRequests(f),0);
  });
});

test('withdrawing the idle request keeps the worker running without another request',async t=>{
  const {f,io,fake,ready}=await idleHandover(t);
  const withdrawn=withdrawHandover(f.s,'builder','Keep this worker available');
  json(await fake.ask(2,'ack',withdrawn.mail));
  refused(await ready(),/was withdrawn/);
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f).generation,2);
  assert.equal(worker(f).state,'running');
  assert.equal(idleRequests(f),1);
});

// T3577: what follows a finished worker.
const ROOM={load:0,mem:9000};
const newTask=(f,title,more={})=>{let id;asHuman(f,()=>{id=addTask(f.s,{title,...more}).id;});return id;};
const pickStart=({f,io})=>{io.room=ROOM;asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:['builder'],pick_start_roles:['builder']}));};
const starts=f=>f.s.all("SELECT action,detail FROM events WHERE entity='supervisor-start' AND entity_id='builder' ORDER BY id").map(e=>({action:e.action,...JSON.parse(e.detail)}));
const opus={model:'claude-opus-5-5',before:pickStart};
/** Finished, ready, and retired by the next round. */
async function finished(t,arrange,model=opus.model){
  const run=await idleHandover(t,{...opus,model}),{f,io,ready,log}=run;
  const made=arrange?.(run);json(await ready());log.length=0;
  return {...run,made,retire:()=>successorRound(f.s,Date.now(),io)};
}

test('a finished worker is retired and its role started afresh, once, on the next picked task its model does (T3577)',async t=>{
  const {f,io,log,units,made,retire}=await finished(t,({f})=>({sonnet:newTask(f,'For another model',{needs:'sonnet',priority:9}),next:newTask(f,'Next work',{priority:5}),later:newTask(f,'Later work')}));
  await retire();
  assert.equal(worker(f),undefined,JSON.stringify(log));
  const given=f.s.task(made.next);assert.equal(given.owner,'builder');assert.equal(given.status,'open');
  assert.deepEqual(starts(f).map(e=>[e.action,e.task,e.by,e.picked]),[['requested',made.next,'finish',true]]);
  assert.equal(log.find(e=>e.step==='next-start-asked').task,made.next);
  const before=units.started.length;await successorRound(f.s,Date.now(),io);
  assert.equal(starts(f).at(-1).action,'started',JSON.stringify(log));assert.equal(units.started.length,before+1);
  assert.equal(worker(f).generation,1);assert.equal(JSON.parse(worker(f).context).task_id,made.next);
  for(const id of [made.sonnet,made.later])assert.equal(f.s.task(id).owner,null);
});

test('a start after a finish goes to ready tier-one work before an explicit high tier-two task (T6615)',async t=>{
  const {f,made,retire}=await finished(t,({f})=>({middle:newTask(f,'High tier-two work',{needs:'tier-2',effort:'high',priority:9,heavy:true}),
    // Heavy tier-one work of another role comes first, and takes the one heavy place from nobody here.
    others:newTask(f,'Of another role',{needs:'tier-1',priority:5,heavy:true,forRole:'second'}),top:newTask(f,'Tier-one work',{needs:'tier-1',priority:1,heavy:true})}),'claude-opus-5-6');
  await retire();
  assert.deepEqual(starts(f).map(e=>[e.action,e.task]),[['requested',made.top]]);assert.equal(f.s.task(made.middle).owner,null);
  // The rule itself for a role about to start, which has no session yet.
  const refused=can=>f.s.tx(()=>placementCheck(f.s,{act:'take',role:'builder',task:f.s.task(made.middle),starting:true,canStart:()=>can})).filter(x=>x.level==='refuse').map(x=>x.rule);
  assert.deepEqual(refused(true),['opus-priority']);assert.deepEqual(refused(false),[],'a tier-one task that cannot be started now holds nothing back');
  f.s.run("UPDATE tasks SET status='done' WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(made.top).id);assert.deepEqual(refused(true),[]);
});

test('a start after a finish passes over untiered UI work that its model may not do (T6615)',async t=>{
  const {f,made,retire}=await finished(t,({f})=>({look:newTask(f,'A draft',{needs:'opus',ui:'draft',priority:9}),plain:newTask(f,'Other work',{needs:'opus',priority:1})}),'claude-opus-5-5');
  await retire();
  assert.deepEqual(starts(f).map(e=>[e.action,e.task]),[['requested',made.plain]]);assert.equal(f.s.task(made.look).owner,null);
});

test('a finished worker is retired with nothing started when the list, the pick or a STOP says so (T3577)',async t=>{
  for(const [name,arrange,step] of [
    ['not in pick_start_roles',({f})=>{newTask(f,'Next work');asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),pick_start_roles:[]}));},undefined],
    ['nothing fits',({f})=>{newTask(f,'For another model',{needs:'sonnet'});},/no open task fits/],
    ['too little memory',({f,io})=>{newTask(f,'Next work');io.room={load:0,mem:100};},/100 MB available/],
  ])await t.test(name,async t=>{
    const {f,log,retire}=await finished(t,arrange);await retire();
    assert.equal(worker(f),undefined,JSON.stringify(log));assert.deepEqual(starts(f),[]);
    assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE owner='builder' AND status!='done'").n,0);
    const said=log.find(e=>e.step==='no-next-start');if(step)assert.match(said.reason,step);else assert.equal(said,undefined);
  });
});

test('startNext gives nothing under a STOP, and work that came for the role goes before the pick (T3577)',async t=>{
  const {f,retire}=await finished(t),checkout=worker(f).checkout_id;await retire();
  assert.deepEqual(starts(f),[]);
  const mine=newTask(f,'Came for the role',{forRole:'builder'}),other=newTask(f,'Next work',{priority:9}),stop=workspaceSettings(f.s).stop_file;
  writeFileSync(stop,'');assert.match(f.s.tx(()=>startNext(f.s,'builder',checkout,ROOM)).reason,/STOP/);rmSync(stop);
  assert.deepEqual(starts(f),[]);assert.equal(f.s.task(mine).owner,null);
  assert.equal(f.s.tx(()=>startNext(f.s,'builder',checkout,ROOM)).task,mine);
  assert.equal(starts(f).at(-1).picked,false);assert.equal(f.s.task(other).owner,null);
});

test('a start after a finish waits for a protected lock, and a refused one frees the picked task (T3577)',async t=>{
  const {f,io,log,units,made,retire}=await finished(t,({f})=>newTask(f,'Next work'));await retire();
  const before=units.started.length,look=io.look;
  io.look=(...args)=>({...lookAt(...args),jobs:1});log.length=0;await successorRound(f.s,Date.now(),io);io.look=look;
  assert.match(log.find(e=>e.step==='waiting').reason,/1 sassato job/);assert.equal(starts(f).at(-1).action,'requested');
  await t.test('too old',async()=>{
    await successorRound(f.s,Date.now()+16*60_000,io);
    assert.equal(starts(f).at(-1).action,'refused');assert.equal(units.started.length,before);
    const task=f.s.task(made);assert.equal(task.owner,null);assert.equal(task.for_role,null);assert.equal(task.status,'open');
  });
});

test('a start after a finish is refused, and its task freed, once the role left pick_start_roles (T3577)',async t=>{
  const {f,io,made,retire}=await finished(t,({f})=>newTask(f,'Next work'));await retire();
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),pick_start_roles:[]}));
  await successorRound(f.s,Date.now(),io);
  assert.match(starts(f).at(-1).reason,/no longer in pick_start_roles/);assert.equal(f.s.task(made).owner,null);assert.equal(worker(f),undefined);
});

const taskSet=(f,id,column,value)=>f.s.run(`UPDATE tasks SET ${column}=?,version=version+1 WHERE id=?`,value,Number(id.slice(1)));
const off=f=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),pick_start_roles:[]}));
const sonnet=f=>f.s.run("UPDATE roles SET model='claude-sonnet-5-5' WHERE name='builder'");

test('a picked start is refused, and its task freed, when the role or the task changed while it waited (T3577)',async t=>{
  for(const [name,alter,reason] of [
    ['the model',sonnet,/was picked for claude claude-opus-5-5, and builder is now claude claude-sonnet-5-5/],
    ['the class',(f,id)=>taskSet(f,id,'needs','sonnet'),/now needs sonnet/],
  ])await t.test(name,async t=>{
    const {f,io,units,made,retire}=await finished(t,({f})=>newTask(f,'Next work'));await retire();
    const before=units.started.length;alter(f,made);await successorRound(f.s,Date.now(),io);
    assert.equal(starts(f).at(-1).action,'refused');assert.match(starts(f).at(-1).reason,reason);
    assert.equal(f.s.task(made).owner,null);assert.equal(worker(f),undefined);assert.equal(units.started.length,before);
  });
});

test('a change during the last idle checks stops the launch intent itself (T3577)',async t=>{
  const real=FixtureController.prototype.assertIdle;t.after(()=>{FixtureController.prototype.assertIdle=real;});
  for(const [name,alter,reason] of [
    ['the list',off,/no longer in pick_start_roles/],
    ['the model',sonnet,/was picked for claude claude-opus-5-5/],
    ['the class',(f,id)=>taskSet(f,id,'needs','sonnet'),/now needs sonnet/],
    ['a STOP',f=>writeFileSync(workspaceSettings(f.s).stop_file,''),/STOP/],
  ])await t.test(name,async t=>{
    const {f,io,units,made,retire}=await finished(t,({f})=>newTask(f,'Next work'));await retire();
    const before=units.started.length;let altered=0;
    FixtureController.prototype.assertIdle=async function(...args){await real.apply(this,args);if(!altered++)alter(f,made);};
    await successorRound(f.s,Date.now(),io);FixtureController.prototype.assertIdle=real;
    assert.equal(altered,1);assert.equal(starts(f).at(-1).action,'refused');assert.match(starts(f).at(-1).reason,reason);
    assert.equal(starts(f).at(-1).transition,undefined);assert.equal(worker(f),undefined);assert.equal(units.started.length,before);
    assert.equal(f.s.task(made).owner,null);
  });
});

test('a refused start leaves a task that was handed to the role since, and frees one only edited (T3577)',async t=>{
  for(const [name,act,owner] of [
    ['handed away and back',(f,id)=>{handoffTask(f.s,id,'first','Look at this first');handoffTask(f.s,id,'builder','Keep this one for builder');},'builder'],
    ['edited',(f,id)=>updateTask(f.s,id,{title:'A better title',version:f.s.task(id).version}),null],
  ])await t.test(name,async t=>{
    const {f,io,made,retire}=await finished(t,({f})=>newTask(f,'Next work'));await retire();
    asHuman(f,()=>act(f,made));off(f);await successorRound(f.s,Date.now(),io);
    assert.equal(starts(f).at(-1).action,'refused');assert.equal(f.s.task(made).owner,owner);
  });
});

test('a name under the workers setting is finished by it, in none of the lists of today, with parked work left to the name (T4727)',async t=>{
  let parked;
  const arrange=({f})=>{
    asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
    parked=newTask(f,'Parked',{owner:'builder'});f.s.run("UPDATE tasks SET status='blocked' WHERE id=?",Number(parked.slice(1)));
    return newTask(f,'Next work');
  };
  const {f,made,log,retire}=await finished(t,arrange);
  await retire();
  assert.equal(worker(f),undefined,JSON.stringify(log));
  assert.deepEqual(starts(f),[],'the retirement asks for no start by the pick');
  assert.deepEqual([f.s.task(parked).owner,f.s.task(parked).status,f.s.task(made).owner],['builder','blocked',null]);
});

test('a name under the workers setting is ended with tasks that cannot be started yet, its own and named for it, and not once one is ready (T6822)',async t=>{
  for(const [name,meanwhile,ended] of [
    ['they wait',()=>{},true],
    ['the first is done after ready',(f,made)=>f.s.run("UPDATE tasks SET status='done' WHERE id=?",Number(made.first.slice(1))),false],
  ])await t.test(name,async t=>{
    const arrange=({f})=>{
      asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
      const first=newTask(f,'Comes first',{owner:'second'}),own=newTask(f,'Its own',{owner:'builder'}),named=newTask(f,'Named for it',{forRole:'builder'}),later=newTask(f,'Later',{owner:'builder',notBefore:new Date(Date.now()+3_600_000).toISOString()});
      asHuman(f,()=>{addDependency(f.s,own,first);addDependency(f.s,named,first);});
      return {first,own,named,later};
    };
    const {f,made,log,retire}=await finished(t,arrange);meanwhile(f,made);await retire();
    assert.equal(worker(f)===undefined,ended,JSON.stringify(log));
    if(!ended)assert.deepEqual([worker(f).state,log.some(e=>e.step==='signal')],['ready',false],JSON.stringify(log));
    assert.deepEqual([made.own,made.named,made.later].map(id=>[f.s.task(id).owner,f.s.task(id).status]),[['builder','open'],[null,'open'],['builder','open']],'they stay the name’s');
    assert.deepEqual(starts(f),[]);
  });
});

test('a hand-over under the workers setting still refuses a task that waits, whose next generation would take it over (T6822)',async t=>{
  const run=await successor(t,'claude-opus-5-5'),{f}=run,{ready,endWaiter}=await handingOver(run,2);await endWaiter();
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
  const later=newTask(f,'Later',{owner:'builder',notBefore:new Date(Date.now()+3_600_000).toISOString()});
  refused(await ready(),new RegExp(`Not ready: ${later} is open`));
});

test('a hand-over under the workers setting still refuses a parked task, and a parked launch task lets the finish go (T4727)',async t=>{
  const moved=f=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers_names:['builder'],workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
  const run=await successor(t,'claude-opus-5-5'),{f,fake,io,log}=run,{ready,endWaiter}=await handingOver(run,2);await endWaiter();moved(f);
  const held=newTask(f,'Parked',{owner:'builder'});f.s.run("UPDATE tasks SET status='blocked' WHERE id=?",Number(held.slice(1)));
  // Its launch task is in progress: this is a replacement, whose next generation would take the parked task over.
  refused(await ready(),new RegExp(`Not ready: ${held} is blocked`));
  f.s.run("UPDATE tasks SET status='blocked' WHERE id=?",Number(f.task.id.slice(1)));f.s.run("UPDATE receipts SET state='done' WHERE recipient='builder'");
  await successorRound(f.s,Date.now(),io);
  json(await fake.ask(2,'ack','M'+f.s.get('SELECT max(id) id FROM messages WHERE handover=1').id));json(await ready());
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));
  assert.deepEqual([f.s.task(f.task.id).owner,f.s.task(f.task.id).status],['builder','blocked']);
});

test('a parked task keeps the generation of a name outside the workers setting, as today (T4727)',async t=>{
  const started=await successor(t,'claude-opus-5-5'),{f,io}=started;await (await handingOver(started,2)).endWaiter();
  f.s.run("UPDATE receipts SET state='done' WHERE recipient='builder'");f.s.run("UPDATE tasks SET status='done' WHERE id=?",Number(f.task.id.slice(1)));
  pickStart(started);const parked=newTask(f,'Parked',{owner:'builder'});f.s.run("UPDATE tasks SET status='blocked' WHERE id=?",Number(parked.slice(1)));
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),workers:[{model:'claude-opus-5-5',advisor:null,number:0}]}));
  const asked=()=>f.s.get("SELECT count(*) n FROM messages WHERE handover=1 AND body LIKE '%assigned work is complete%'").n;
  await successorRound(f.s,Date.now(),io);assert.equal(asked(),0);
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),workers_names:['builder']}));
  await successorRound(f.s,Date.now(),io);assert.equal(asked(),1,'moved under the setting, it is let go');
});

test('a finished worker under eight hours is offered a task on the same files once, an older one is asked to finish (T3577)',async t=>{
  const offers=f=>f.s.all("SELECT detail FROM events WHERE entity='supervisor-idle' AND action='offered'").map(e=>JSON.parse(e.detail).task);
  const asked=f=>f.s.get("SELECT count(*) n FROM messages WHERE handover=1 AND body LIKE '%assigned work is complete%'").n;
  for(const [name,hours] of [['young',1],['old',9]])await t.test(name,async t=>{
    let same,run;
    const arrange=r=>{pickStart(r);run=r;f=r.f;f.s.run("UPDATE tasks SET area='studio' WHERE id=?",Number(f.task.id.slice(1)));newTask(f,'Elsewhere',{area:'docs',priority:9});same=newTask(f,'Same files',{area:'studio'});};
    let f;
    const started=await successor(t,'claude-opus-5-5');await (await handingOver(started,2)).endWaiter();f=started.f;
    f.s.run("UPDATE receipts SET state='done' WHERE recipient='builder'");f.s.run("UPDATE tasks SET status='done' WHERE id=?",Number(f.task.id.slice(1)));arrange(started);
    await successorRound(f.s,Date.now()+hours*3_600_000,run.io);
    assert.deepEqual(offers(f),hours<8?[same]:[],JSON.stringify(run.log));assert.equal(asked(f),hours<8?0:1);
    if(hours>8)return;
    await successorRound(f.s,Date.now(),run.io);assert.equal(asked(f),0); // the mail is not handled yet
    f.s.run("UPDATE receipts SET state='done' WHERE recipient='builder'");
    await successorRound(f.s,Date.now(),run.io);assert.deepEqual(offers(f),[same]);assert.equal(asked(f),1);
    assert.equal(f.s.task(same).owner,null);
  });
});

test('a generation that holds work a day after its release is reported once, and only in finish_roles (T3577)',async t=>{
  const run=await successor(t,'claude-opus-5-5'),{f,io}=run;await handingOver(run,2);const day=Date.now()+25*3_600_000;
  const told=()=>f.s.all("SELECT m.body FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='first' AND m.body LIKE '%more than 24 hours%'").length;
  assert.equal(reportLong(f.s,'builder',day),undefined);pickStart(run);
  assert.equal(reportLong(f.s,'builder',Date.now()+23*3_600_000),undefined);assert.equal(told(),0);
  assert.equal(reportLong(f.s,'builder',day),'first');assert.equal(reportLong(f.s,'builder',day),undefined);assert.equal(told(),1);
  assert.equal(worker(f).state,'running');
});

test('pick_start_roles lists only roles in finish_roles (T3577)',t=>{
  const f=fixture(t);service(t,f);
  asHuman(f,()=>{
    assert.throws(()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:['builder'],pick_start_roles:['builder']}),/pick_start_roles lists only roles in finish_roles/);
    setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:['builder'],finish_roles:['builder'],pick_start_roles:['builder']});
    assert.deepEqual(workspaceSettings(f.s).pick_start_roles,['builder']);
  });
});

test('ready names a held task that would stop the replacement, and the replacement read stands down on it (T3664)',async t=>{
  const run=await successor(t),{f,log,io}=run,{ready,endWaiter}=await handingOver(run,2);await endWaiter();
  const actor=f.s.actor;f.s.actor='human';const held=addTask(f.s,{title:'Waits on a person',owner:'builder'});f.s.actor=actor;
  const set=(status,human=0)=>f.s.run('UPDATE tasks SET status=?,human_only=? WHERE id=?',status,human,Number(held.id.slice(1)));
  for(const [status,human,said] of [['blocked',0,'is blocked'],['open',0,'is open'],['doing',1,'is doing, human-only']]){
    set(status,human);refused(await ready(),new RegExp(`Not ready: ${held.id} ${said}\\. `));assert.equal(worker(f).state,'running');
  }
  set('review');json(await ready());assert.equal(worker(f).state,'ready');
  // Changed after ready: no signal, no block, and the log names it.
  set('review',1);log.length=0;await successorRound(f.s,Date.now(),io);
  assert.match(JSON.stringify(log),new RegExp(`a held task would stop the replacement: ${held.id} is review, human-only`));
  assert.equal(log.some(e=>['signal','blocked'].includes(e.step)),false,JSON.stringify(log));assert.equal(worker(f).state,'ready');
  set('review');log.length=0;await successorRound(f.s,Date.now(),io);
  assert.deepEqual(log.filter(e=>e.event==='actuation').map(e=>e.step).filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
});

test('a supervised generation takes over, declares itself ready once its waiter has ended, and is replaced in turn',async t=>{
  const run=await successor(t),{f,secret,fake,log,units,io}=run;
  refused(await fake.ask(2,'progress','save','--cursor','1','--expect','1'),/frozen; no new writes/);
  const {ready,endWaiter}=await handingOver(run,2);
  // No waiter of this generation yet; the drained predecessor's end is not taken for it.
  refused(await ready(),/waiter has not been armed and ended/);
  refused(await fake.ask(2,'supervise','reconcile','--session-id','conversation-again'),/not released for reconciliation/);
  await endWaiter();
  const declared=json(await ready());
  assert.equal(declared.state,'ready');assert.equal(worker(f).state,'ready');
  const payload=JSON.parse(f.s.get("SELECT payload FROM managed_transitions WHERE brief_id=?",declared.brief_id).payload);
  assert.equal(payload.ready_declaration.worker_declared,true);assert.equal(payload.ready_barrier,undefined);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.deepEqual(log.filter(e=>e.event==='actuation').map(e=>e.step).filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
  assert.equal(worker(f).generation,3);
  json(await fake.ask(3,'supervise','reconcile','--session-id','conversation-3'));
  assert.equal(worker(f).state,'running');assert.equal(units.started.at(-1).unit,unitName(secret.worker_id,3));
  // The snapshot's digest takes the role record whole: nothing in it may change by itself (a time, a counter), or every
  // snapshot would be refused. Two generations, their waiter, mail and hand-over have left it as it was first captured.
  assert.deepEqual({...f.s.role('builder')},{...fake.configuration.role_settings});
});

test('only the recorded terminal holder is excused from the tree, and it must end after its generation',async t=>{
  // 'stays on' records this test process, the recorded process's real parent; an orphan is nobody's parent.
  for(const [label,start,reason] of [['another start',()=>'1',/not known to be the recorded process alone/],['not the parent',processIdentity,/not known to be the recorded process alone/],['stays on',processIdentity,/the terminal holder to end/]]){
    await t.test(label,async t=>{
      const {f,child}=await drained(t),parent=label==='stays on';
      const orphan=parent?process.pid:(await child.request({type:'orphan'})).pid;if(!parent)t.after(()=>{try{process.kill(orphan,'SIGKILL');}catch{/* gone */}});
      const fake=supervise(t,f),{log,io}=service(t,f);fake.real();
      f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.holder_pid',?,'$.holder_start',?) WHERE bootstrap_released_at IS NOT NULL",orphan,start(orphan));
      f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.context.evidence_kind','supervised') WHERE bootstrap_released_at IS NOT NULL");
      await successorRound(f.s,Date.now(),io);
      assert.match(JSON.stringify(log),reason,JSON.stringify(log));
      assert.equal(log.some(e=>e.step==='signal'),label==='stays on');assert.equal(log.some(e=>e.step==='spawned'),false);assert.equal(worker(f).generation,1);
    });
  }
});

test('a dead supervised generation is left alone with real_roles empty, and reported with it set',async t=>{
  const {f,child}=await drained(t),fake=supervise(t,f),{log,io}=service(t,f);
  child.kill('SIGKILL');await until(()=>child.signalCode);
  const blocks=()=>f.s.get("SELECT COUNT(*) n FROM events WHERE entity='supervisor-replace' AND action='blocked'").n;
  await successorRound(f.s,Date.now(),io);
  assert.match(JSON.stringify(log),/Only fixture generations/,JSON.stringify(log));assert.equal(blocks(),0);
  fake.real();await successorRound(f.s,Date.now(),io);
  assert.equal(blocks(),1,JSON.stringify(log));
});

test('a release is refused when the recorded holder is no longer the one at the moment of release',async t=>{
  const {f}=await drained(t),fake=supervise(t,f),{log,io}=service(t,f);fake.real();
  // The last thing before the release is the idle check: it changes the recorded holder's start time there.
  const change=`const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(${JSON.stringify(f.s.path)},{timeout:2000});db.exec("UPDATE managed_transitions SET payload=json_set(payload,'$.holder_start','1') WHERE bootstrap_pid IS NOT NULL AND bootstrap_released_at IS NULL AND generation=2");db.close();process.exit(1);`;
  const actor=f.s.actor;f.s.actor='human';setWorkspaceSettings(f.s,{busy_checks:[{name:'changes-holder',type:'command',argv:[process.execPath,'--no-warnings','-e',change],cwd:f.dir,timeout_ms:5000}]});f.s.actor=actor;
  await successorRound(f.s,Date.now(),io);
  assert.match(JSON.stringify(log),/terminal holder is gone or is not the parent/,JSON.stringify(log));
  assert.equal(log.some(e=>e.step==='released'),false);assert.equal(existsSync(fake.seen),false);
});

test('a runtime directory that is there already is refused before anything is signalled',async t=>{
  const {f,secret,child}=await drained(t),fake=supervise(t,f),{log,io}=service(t,f);fake.real();
  mkdirSync(join(dirname(f.s.path),`.sup-${secret.worker_id.slice(0,12)}-2`));
  await successorRound(f.s,Date.now(),io);
  assert.match(JSON.stringify(log),/runtime directory is there already/,JSON.stringify(log));
  assert.equal(log.some(e=>e.step==='signal'),false);assert.equal(child.signalCode,null);
});
test('a bootstrap that finds its release old starts no provider',async t=>{
  const {f,secret}=await drained(t),fake=supervise(t,f),{log,units,io}=service(t,f);fake.real();
  f.s.run("CREATE TRIGGER old_release AFTER UPDATE OF bootstrap_released_at ON managed_transitions WHEN NEW.generation=2 AND NEW.bootstrap_released_at>'2001' BEGIN UPDATE managed_transitions SET bootstrap_released_at='2000-01-01T00:00:00.000Z' WHERE id=NEW.id; END");
  await successorRound(f.s,Date.now(),io);
  assert.ok(log.some(e=>e.step==='released'),JSON.stringify(log));
  await until(()=>units.show(unitName(secret.worker_id,2)).active==='inactive','the stale bootstrap ends');
  assert.equal(existsSync(fake.seen),false);
});

// What the worker's word does not cover is read by the supervisor itself when it would act (H332: never during a gate,
// merge, release or heavy job; stands down on a stop or anything unknown): each is a named reason in the log and no signal.
// (A child the worker still runs, a merge or a release in its tree, is the 'orphan' case above and the descendants read.)
const check=(code,timeout_ms=5000)=>(t,f)=>asHuman(f,()=>setWorkspaceSettings(f.s,{busy_checks:[{name:'release',type:'command',argv:[process.execPath,'-e',code],cwd:f.dir,timeout_ms}]}));
for(const [label,arrange,reason] of [
  ['a held gate lock',async(t,f,io)=>{const holder=spawn('flock',['--exclusive',io.locks[0],process.execPath,'-e','process.stdout.write("held");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore'],detached:true});t.after(()=>{try{process.kill(-holder.pid,'SIGKILL');}catch{/* gone */}});await once(holder.stdout,'data');},/protected lock\(s\) held/],
  ['a heavy job on record',(t,f)=>{f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",f.s.ws,'builder','gate','[]','running',1,1,1,process.pid,new Date().toISOString());},/sassato job\(s\) waiting or running/],
  ['a release the check sees',check('process.exit(0)'),/release busy: Command exited 0/],
  ['a check that cannot say',check('process.exit(2)'),/release unknown: Command exited 2/],
  ['a check that does not answer',check('setInterval(()=>{},1000)',200),/release unknown: Check timed out/],
  ['a STOP file',(t,f)=>writeFileSync(workspaceSettings(f.s).stop_file,''),/STOP is active/],
])test(`the supervisor signals nothing during ${label}`,async t=>{
  const {f,child}=await drained(t),{log,io}=service(t,f);
  await arrange(t,f,io);
  await successorRound(f.s,Date.now(),io);
  assert.match(JSON.stringify(log),reason);
  assert.equal(log.some(e=>e.step==='signal'),false,JSON.stringify(log));
  assert.equal(child.exitCode===null&&child.signalCode===null,true);
  assert.equal(worker(f).state,'ready');assert.equal(mailTo(f,'first').length,0);
});

/** No generation yet: a supervised claude role that holds its task, switched on, with the test's own leases given up. */
function unstarted(t,f=fixture(t)){
  const fake=supervise(t,f),{log,units,io}=service(t,f);fake.real();
  const ask=(extra=[])=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),'supervise','start','builder','--task',f.task.id,'--checkout',f.checkout.checkout_id,'--as','human','--workspace','demo','--json',...extra],{env:{...process.env,SASSATO_DB:f.db},encoding:'utf8'});return {code:r.status,out:r.stdout,err:r.stderr};};
  const outcome=()=>f.s.all("SELECT action,detail FROM events WHERE entity='supervisor-start' ORDER BY id").map(row=>({action:row.action,...JSON.parse(row.detail)}));
  return {f,fake,log,units,io,ask,outcome};
}

function codexAsk(f,path){return spawnSync(process.execPath,[resolve('bin/sassato.js'),'supervise','start','builder','--task',f.task.id,'--checkout',f.checkout.checkout_id,'--as','human','--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db,PATH:path},encoding:'utf8'});}
test('a start for a Codex role is refused before any intent when Codex is missing or too old (T2425)',t=>{
  const {f}=unstarted(t);f.s.run("UPDATE roles SET provider='codex' WHERE name='builder'");
  const empty=mkdtempSync(join(tmpdir(),'sas-nocodex-')),old=mkdtempSync(join(tmpdir(),'sas-oldcodex-'));
  t.after(()=>{rmSync(empty,{recursive:true,force:true});rmSync(old,{recursive:true,force:true});});
  writeFileSync(join(old,'codex'),'#!/bin/sh\necho "codex-cli 0.1.0"\n',{mode:0o755});
  refused({code:codexAsk(f,empty).status,out:'',err:codexAsk(f,empty).stderr},/Cannot find executable codex/);
  refused({code:codexAsk(f,old).status,out:'',err:codexAsk(f,old).stderr},/older than/);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-start'").n,0,'no intent is recorded');
});

test('a start for a Codex role is refused, with nothing started, when no default human is set (T2425)',async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);f.s.run("UPDATE roles SET provider='codex',model='gpt-6',sandbox_mode='workspace-write',approval_policy='never' WHERE name='builder'");
  const actor=f.s.actor;f.s.actor='human';setWorkspaceSettings(f.s,{...workspaceSettings(f.s),default_human:null});f.s.actor=actor;
  const bin=mkdtempSync(join(tmpdir(),'sas-newcodex-')),path=process.env.PATH;
  writeFileSync(join(bin,'codex'),'#!/bin/sh\necho "codex-cli 99.0.0"\n',{mode:0o755});
  process.env.PATH=`${bin}:${path}`;t.after(()=>{process.env.PATH=path;rmSync(bin,{recursive:true,force:true});});
  json(ask());await successorRound(f.s,Date.now(),io);
  assert.equal(units.started.length,0,JSON.stringify(log));
  assert.match(JSON.stringify(outcome()),/default human/);
});
test('a human\'s start brings up a first supervised generation, once, which takes over and is later replaced',async t=>{
  const run=unstarted(t),{f,fake,log,units,io,ask,outcome}=run;
  await successorRound(f.s,Date.now(),io);assert.equal(units.started.length,0,'nothing starts a role nobody asked for');
  json(ask());refused(ask(),/asked for already/);
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started'],JSON.stringify(log));
  assert.equal(worker(f).generation,1);assert.equal(units.started.length,1);
  // T3133: the start logs the effort it passes and where it came from.
  const efforts=log.filter(e=>e.event==='effort'&&e.role==='builder');assert.ok(efforts.length>=1,'the effort is logged');assert.deepEqual([efforts[0].task,typeof efforts[0].source],[f.task.id,'string']);
  assert.ok(f.s.get("SELECT 1 FROM events WHERE entity='supervisor-replace' AND entity_id='builder' AND action='effort'"),'the effort is kept for the generation');
  const chosen=log.filter(e=>e.event==='start-mode');assert.equal(chosen.length,1,'the choice is logged once');assert.deepEqual([chosen[0].role,chosen[0].mode,chosen[0].conditions.task],['builder','clean',f.task.id]);assert.match(chosen[0].reason,/no earlier session/);
  await until(()=>existsSync(fake.seen),'the provider started');
  // T4733: told in its environment exactly what its own arguments ask for.
  const born=JSON.parse(readFileSync(fake.seen,'utf8')),given=name=>born.argv.includes(name)?born.argv[born.argv.indexOf(name)+1]:'';
  assert.equal(given('--model'),'claude-opus-5-6');
  assert.deepEqual([born.env.SASSATO_ASKED_MODEL,born.env.SASSATO_ASKED_EFFORT],[given('--model'),given('--effort')]);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(units.started.length,1,JSON.stringify(log));
  refused(ask(),/managed generation already/);
  const {ready,endWaiter}=await handingOver(run,1);await endWaiter();json(await ready());
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.deepEqual(log.filter(e=>e.event==='actuation').map(e=>e.step).filter(s=>s!=='re-read'),['signal','spawned','released'],JSON.stringify(log));
  assert.equal(worker(f).generation,2);
});

for (const [tier, configured, explicit, expected] of [
  ['tier-1', 'medium', 'medium', 'high'],
  ['tier-2', 'high', undefined, 'medium'],
]) test(`an Opus ${tier} start records and passes ${expected} effort`, async t => {
  const { f, fake, io, ask, outcome } = unstarted(t);
  asHuman(f, () => {
    setRole(f.s, 'builder', { reasoning_effort: configured });
    updateTask(f.s, f.task.id, { version: f.s.task(f.task.id).version, needs: tier, effort: explicit });
  });
  json(ask());
  assert.equal(outcome()[0].effort, expected);
  await successorRound(f.s, Date.now(), io);
  assert.deepEqual(outcome().map(row => row.action), ['requested', 'started']);
  await until(() => existsSync(fake.seen), 'the inert provider received its arguments');
  const { argv, env } = JSON.parse(readFileSync(fake.seen, 'utf8'));
  assert.equal(argv[argv.indexOf('--effort') + 1], expected);
  assert.equal(env.SASSATO_ASKED_EFFORT, expected);
  const event = f.s.get("SELECT detail FROM events WHERE entity='supervisor-replace' AND entity_id='builder' AND action='effort'");
  assert.equal(JSON.parse(event.detail).effort, expected);
});

test('a fresh Opus critical reader keeps recorded effort through admission and a handover', async t => {
  const role = 'opus-1', kit = successorKit(role), f = fixture(t, false, { role, openTask: true });
  const fake = kit.supervise(t, f), { io, log } = kit.service(t, f);
  fake.real();
  asHuman(f, () => {
    setRole(f.s, role, { reasoning_effort: 'medium' });
    setRole(f.s, 'reviewer', { model: 'gpt-6.3-astra' });
    setWorkspaceSettings(f.s, { workers: [{ model: 'claude-opus-5-6', advisor: null, number: 1 }], workers_names: [role] });
  });
  f.s.run("UPDATE tasks SET status='done' WHERE workspace_id=? AND id=?", f.s.ws, f.s.task(f.task.id).id);
  f.s.event('supervisor-replace', role, 'retired', { checkout_id: f.checkout.checkout_id });
  const authored = addTask(f.s, { title: 'Review a critical change', category: 'sassato' });
  takeTask(f.s, authored.id);
  submitTask(f.s, authored.id, 'Ready for review', [role]);
  await successorRound(f.s, Date.now(), io);
  if (openStart(f.s, role)) await successorRound(f.s, Date.now(), io);
  const requests = f.s.all("SELECT action,detail FROM events WHERE entity='supervisor-start' AND entity_id=? ORDER BY id", role);
  assert.deepEqual(requests.map(row => row.action), ['requested', 'started'], JSON.stringify(log));
  assert.equal(JSON.parse(requests[0].detail).effort, 'high');
  await until(() => existsSync(fake.seen), 'the inert reviewer received its arguments');
  const { argv } = JSON.parse(readFileSync(fake.seen, 'utf8'));
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
  assert.equal(f.s.task(authored.id).owner, 'reviewer');
  f.task = authored;
  const { endWaiter, ready } = await kit.handingOver({ f, fake }, 1);
  await endWaiter();
  json(await ready());
  await successorRound(f.s, Date.now(), io);
  assert.equal(kit.worker(f).generation, 2, JSON.stringify(log));
  await until(() => JSON.parse(readFileSync(fake.seen, 'utf8')).env.SASSATO_WORKER_GENERATION === '2', 'the replacement received its arguments');
  const replacement = JSON.parse(readFileSync(fake.seen, 'utf8')).argv;
  assert.equal(replacement[replacement.indexOf('--effort') + 1], 'high');
  json(await fake.ask(2, 'supervise', 'reconcile', '--session-id', 'replacement-critical-read'));
  const approved = json(await fake.ask(2, 'review', authored.id, '--approve', '--expect',
    String(f.s.task(authored.id).version), '--note', 'Independent fixture verdict'));
  assert.equal(approved.reviewed_by, role);
});

test('an inert Codex critical read starts and hands over at recorded Astra high effort', async t => {
  const role = 'astra-1', kit = successorKit(role), f = fixture(t, false, { role, openTask: true });
  const fake = kit.supervise(t, f, { provider: 'codex' }), { io, log } = kit.service(t, f);
  fake.real();
  asHuman(f, () => {
    setRole(f.s, 'reviewer', { model: 'claude-opus-5-6' });
    setWorkspaceSettings(f.s, { default_human: 'human', workers: [{ model: 'gpt-6.3-astra', advisor: null, number: 1 }], workers_names: [role] });
  });
  f.s.run("UPDATE tasks SET status='done' WHERE workspace_id=? AND id=?", f.s.ws, f.s.task(f.task.id).id);
  f.s.event('supervisor-replace', role, 'retired', { checkout_id: f.checkout.checkout_id });
  const authored = addTask(f.s, { title: 'Review a critical change', category: 'sassato', effort: 'medium' });
  takeTask(f.s, authored.id);
  submitTask(f.s, authored.id, 'Ready for review', [role]);
  await successorRound(f.s, Date.now(), io);
  if (openStart(f.s, role)) await successorRound(f.s, Date.now(), io);
  assert.equal(kit.worker(f)?.generation, 1, JSON.stringify(log));
  f.task = authored;
  const { ready } = await kit.handingOver({ f, fake }, 1, fake.codexThread(1));
  const lock = launchLockPath(f.s, role);
  await until(() => existsSync(lock), 'the Codex watch started');
  const mail = send(f.s, [role], 'Fixture worker handover', { handover: true, urgent: true });
  json(await fake.ask(1, 'ack', mail.id));
  json(await ready());
  const watchLog = join(f.dir, 'state', 'sassato', 'supervisor.log');
  await until(() => !existsSync(lock) && readFileSync(watchLog, 'utf8').includes('"step":"watch ended"'), 'the Codex watch ended');
  await successorRound(f.s, Date.now(), io);
  assert.equal(kit.worker(f).generation, 2, JSON.stringify(log));
  json(await fake.ask(2, 'supervise', 'reconcile', '--session-id', fake.codexThread(2)));
  await until(() => existsSync(lock), 'the Codex watch of the second generation started');
  const attempts = fake.codexCalls();
  for (const generation of ['1', '2']) {
    const calls = attempts.filter(record => record.generation === generation);
    assert.deepEqual(calls.map(record => record.args[0]), ['exec', 'app-server']);
    for (const { args } of calls) assert.deepEqual(args.filter(arg => arg.startsWith('model_reasoning_effort=')), ['model_reasoning_effort="high"']);
  }
  const approved = json(await fake.ask(2, 'review', authored.id, '--approve', '--expect',
    String(f.s.task(authored.id).version), '--note', 'Independent fixture verdict'));
  assert.equal(approved.reviewed_by, role);
});

test('a worker whose recorded effort no longer fits its task is replaced by one that fits', async t => {
  const { f, fake, io, log } = unstarted(t, fixture(t, false, { openTask: true }));
  asHuman(f, () => {
    setRole(f.s, 'builder', { model: 'claude-opus-5-6' });
    updateTask(f.s, f.task.id, { version: f.s.task(f.task.id).version, needs: 'tier-2' });
  });
  asHuman(f, () => requestStart(f.s, 'builder', f.task.id, f.checkout.checkout_id));
  await successorRound(f.s, Date.now(), io);
  const effort = () => JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='supervisor-replace' AND entity_id='builder' AND action='effort' ORDER BY id DESC LIMIT 1").detail).effort;
  assert.equal(effort(), 'medium');
  const { endWaiter, ready } = await handingOver({ f, fake }, 1);
  json(await fake.ask(1, 'take', f.task.id));
  // The task was found to be harder while the medium generation held it.
  f.s.run("UPDATE tasks SET needs='tier-1' WHERE workspace_id=? AND id=?", f.s.ws, f.s.task(f.task.id).id);
  await endWaiter();
  json(await ready());
  log.length = 0;
  await successorRound(f.s, Date.now(), io);
  assert.equal(worker(f).generation, 2, JSON.stringify(log));
  assert.equal(effort(), 'high');
});

for (const [work, needs] of [['tier-one work', 'tier-1'], ['ordinary work', null]]) for (const when of ['before ready', 'before the last look', 'after the last look', 'after the exit'])
  test(`a Fable advisor stored ${when} starts no successor on held ${work} (T6615)`, async t => {
    const { f, fake, io, log } = unstarted(t, fixture(t, false, { openTask: true }));
    asHuman(f, () => {
      setRole(f.s, 'builder', { model: 'claude-opus-5-6' });
      if (needs) updateTask(f.s, f.task.id, { version: f.s.task(f.task.id).version, needs });
    });
    asHuman(f, () => requestStart(f.s, 'builder', f.task.id, f.checkout.checkout_id));
    await successorRound(f.s, Date.now(), io);
    const { endWaiter, ready } = await handingOver({ f, fake }, 1), before = worker(f);
    json(await fake.ask(1, 'take', f.task.id));
    const store = () => asHuman(f, () => storeNext(f.s, 'builder', { advisor: 'claude-fable-5-2' }));
    if (when === 'before ready') store();
    await endWaiter();
    json(await ready());
    log.length = 0;
    // The effort is logged between the first look at the plan and the last one; the signal just before the guard that sends it.
    const step = { 'before the last look': entry => entry.event === 'effort', 'after the last look': entry => entry.step === 'signal' }[when], write = io.log;
    let stored = when === 'before ready';
    const once = () => { if (!stored) { stored = true; store(); } };
    if (step) io.log = entry => { write(entry); if (step(entry)) once(); };
    if (when === 'after the exit') io.look = (...args) => { if (log.some(entry => entry.step === 'signal')) once(); return lookAt(...args); };
    await successorRound(f.s, Date.now(), io);
    assert.ok(stored);
    if (when === 'after the last look') {
      // The guard refused with the predecessor untouched; the next round reads the new plan and refuses that.
      assert.match(log.find(entry => entry.step === 'back to ready')?.reason ?? '', /What the successor would start with changed before signal/, JSON.stringify(log));
      assert.equal(worker(f).pid, before.pid);
      log.length = 0;
      await successorRound(f.s, Date.now(), io);
    }
    assert.ok(log.some(entry => /Fable does not advise/.test(entry.reason)), JSON.stringify(log));
    assert.equal(worker(f).generation, before.generation);
    assert.ok(!log.some(entry => ['spawned', 'released'].includes(entry.step)), JSON.stringify(log));
    const signalled = when === 'after the exit';
    assert.equal(log.some(entry => entry.step === 'signal'), signalled);
    // Refused at admission the predecessor is gone already: the role is blocked and says so, and nothing is started.
    assert.equal(blockedRole(f.s, 'builder'), signalled, JSON.stringify(log));
    if (!signalled) { assert.equal(worker(f).pid, before.pid); assert.equal(worker(f).state, 'ready'); }
  });

const inForce = (f, key, clause) => {
  const actor = f.s.actor;
  f.s.actor = 'reviewer';
  const { question_id } = proposeRule(f.s, key, JSON.stringify(clause));
  f.s.actor = actor;
  asHuman(f, () => answerQuestion(f.s, question_id, 'approve'));
};

test('a stored model that a rule bars from the held task starts no successor on an untiered one either (T6615)', async t => {
  const { f, fake, io, log } = unstarted(t, fixture(t, false, { openTask: true }));
  asHuman(f, () => {
    setRole(f.s, 'builder', { model: 'claude-opus-5-6' });
    updateTask(f.s, f.task.id, { version: f.s.task(f.task.id).version, needs: 'opus' });
    requestStart(f.s, 'builder', f.task.id, f.checkout.checkout_id);
  });
  await successorRound(f.s, Date.now(), io);
  const { endWaiter, ready } = await handingOver({ f, fake }, 1), before = worker(f);
  json(await fake.ask(1, 'take', f.task.id));
  asHuman(f, () => storeNext(f.s, 'builder', { model: 'claude-sonnet-5-6' }));
  await endWaiter();
  json(await ready());
  inForce(f, 'placement.held-opus', { act: 'take', level: 'refuse', match: { needs: ['opus'] }, allow: ['opus'] });
  log.length = 0;
  await successorRound(f.s, Date.now(), io);
  assert.ok(log.some(entry => /placement.held-opus/.test(entry.reason)), JSON.stringify(log));
  assert.ok(!log.some(entry => entry.step === 'signal'));
  assert.deepEqual([worker(f).pid, worker(f).generation, worker(f).state], [before.pid, before.generation, 'ready']);
});

for (const how of ['is approved', 'begins by the clock']) test(`a placement rule that ${how} after the last look costs the worker nothing (T6615)`, async t => {
  const { f, fake, io, log } = unstarted(t, fixture(t, false, { openTask: true }));
  asHuman(f, () => {
    setRole(f.s, 'builder', { model: 'claude-opus-5-6' });
    updateTask(f.s, f.task.id, { version: f.s.task(f.task.id).version, needs: 'tier-1' });
    requestStart(f.s, 'builder', f.task.id, f.checkout.checkout_id);
  });
  await successorRound(f.s, Date.now(), io);
  const { endWaiter, ready } = await handingOver({ f, fake }, 1), before = worker(f);
  json(await fake.ask(1, 'take', f.task.id));
  await endWaiter();
  json(await ready());
  log.length = 0;
  const approve = more => inForce(f, 'placement.only-astra', { act: 'take', level: 'refuse', match: { needs: ['tier-1'] }, allow: ['astra'], ...more });
  const clock = how !== 'is approved', write = io.log;
  let from;
  // The clock's rule is there before the last look and begins only while the signal step waits for it.
  io.log = entry => {
    write(entry);
    if (clock && entry.event === 'effort') { from = Date.now() + 20_000; approve({ from: new Date(from).toISOString() }); }
    if (entry.step === 'signal') { if (!clock) approve({}); else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, from - Date.now()) + 5); }
  };
  await successorRound(f.s, Date.now(), io);
  assert.match(log.find(entry => entry.step === 'back to ready')?.reason ?? '', clock ? /A placement rule began or ended before signal/ : /would start with changed before signal/, JSON.stringify(log));
  assert.deepEqual([worker(f).pid, worker(f).generation, worker(f).state], [before.pid, before.generation, 'ready']);
  log.length = 0;
  await successorRound(f.s, Date.now(), io);
  assert.ok(log.some(entry => /placement.only-astra/.test(entry.reason)), JSON.stringify(log));
  assert.ok(!log.some(entry => entry.step === 'signal'));
});

test('a start is refused to anyone but a human, and for a role that is not fully switched on or does not hold the task',async t=>{
  const {f,ask,outcome}=unstarted(t);
  refused(ask(['--as','reviewer']),/human/i);
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:[]}));
  refused(ask(),/--real-roles/);
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:['builder']}));
  f.s.run("UPDATE tasks SET owner='reviewer' WHERE workspace_id=?",f.s.ws);
  refused(ask(),/assigned to the role/);
  assert.deepEqual(outcome(),[]);
});

test('a first start brings up the role on an open task it owns',async t=>{
  const {f,fake,log,units,io,ask,outcome}=unstarted(t,fixture(t,false,{openTask:true}));
  json(ask());
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started'],JSON.stringify(log));
  assert.equal(units.started.length,1);
  assert.equal(f.s.task(f.task.id).status,'open');
  await until(()=>existsSync(fake.seen),'the provider started');
  json(await fake.ask(1,'supervise','assignment'));
  // T5302: the id Claude Code set for the conversation is the one that counts, and another is refused with nothing written.
  const own='CLAUDE_CODE_SESSION_ID=open-task-conversation',events=()=>f.s.get('SELECT count(*) n FROM events').n,before=events();
  const other=await fake.ask(1,own,'supervise','reconcile','--session-id','016jGKclaudeLink');
  assert.equal(other.code,2,JSON.stringify(other));
  assert.match(other.err,/--session-id is not this conversation\. Give the id Claude Code set for it/);
  // An empty one, as the first words give it where the variable is not set, is refused too.
  const empty=await fake.ask(1,'supervise','reconcile','--session-id','');
  assert.notEqual(empty.code,0,JSON.stringify(empty));
  assert.deepEqual([worker(f).state,worker(f).external_id,events()],['reconciling',null,before]);
  const reconciled=json(await fake.ask(1,own,'supervise','reconcile','--session-id','open-task-conversation'));
  assert.equal(reconciled.state,'running');
  assert.equal(reconciled.task,f.task.id);
  assert.equal(f.s.task(f.task.id).status,'open');
  assert.deepEqual(getNotificationProgress(f.s,'builder'),f.progress);
  json(await fake.ask(1,'take',f.task.id));
  assert.equal(f.s.task(f.task.id).status,'doing');
});

for(const reads of [false,true])test(`one command of a human brings a name that has never run from no list at all to a running generation, for ${reads?'a read':'a task'} (T6717)`,async t=>{
  // opus-1 is the only name the policy knows; opus-2 is made, and nothing else is done for it.
  const role='opus-2',kit=successorKit(role),f=fixture(t,false,{role:'opus-1'});
  asHuman(f,()=>setRole(f.s,role,{kind:'agent',provider:'claude',model:'claude-opus-5-5',permission_mode:'auto'}));
  f.s.run("UPDATE tasks SET status='done'");
  const fake=kit.supervise(t,f),{log,units,io}=kit.service(t,f);io.room={load:0,mem:9000};
  asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),supervised_roles:[],replace_roles:[],actuate_roles:[],real_roles:[],workers:[{model:'claude-opus-5-6',advisor:null,number:1}]}));
  const id=newTask(f,'Ready for any Opus'),as=(actor,act)=>{const was=f.s.actor;f.s.actor=actor;try{return act();}finally{f.s.actor=was;}};
  if(reads){asHuman(f,()=>setRole(f.s,'first',{model:'claude-sonnet-5-5'}));as('first',()=>{takeTask(f.s,id);submitTask(f.s,id,'Ready to read',['opus-*']);});}
  await successorRound(f.s,Date.now(),io);assert.equal(units.started.length,0);
  json((()=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),'workers','move',role,'--as','human','--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db},encoding:'utf8'});return {code:r.status,out:r.stdout,err:r.stderr};})());
  assert.deepEqual([getSupervisorPolicy(f.s).worker_roles,getSupervisorPolicy(f.s).maximum_workers],[['opus-1',role],1]);
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(f.s.all("SELECT action FROM events WHERE entity='supervisor-start' AND entity_id=? ORDER BY id",role).map(e=>e.action),['requested','started'],JSON.stringify(log));
  await until(()=>existsSync(fake.seen),'the provider started');
  json(await fake.ask(1,'supervise','assignment'));
  assert.equal(json(await fake.ask(1,'supervise','reconcile','--session-id','fresh-name-conversation')).task,id);
  json(await fake.ask(1,...(reads?['review',id,'--approve','--expect',String(f.s.task(id).version),'--note','Read it']:['take',id])));
  const row=f.s.task(id);assert.deepEqual([kit.worker(f).state,row.status,row.owner,row.reviewed_by,f.s.role(role).model],['running',...(reads?['review','first',role]:['doing',role,null]),'claude-opus-5-6']);
});

test('a human first start seeds the cursor just before its request: the first wake brings what came after, not all history (T6294)',async t=>{
  const {f,fake,io,ask,outcome}=unstarted(t,fixture(t,false,{withProgress:false}));
  f.s.actor='human';
  setWorkspaceSettings(f.s,{wake_mode:'scored'});
  const unrelated=addTask(f.s,{title:'Unrelated work',owner:'reviewer'});
  handoffTask(f.s,f.task.id,'reviewer','Prepare the inherited task');
  f.s.actor='reviewer';const question=askHuman(f.s,f.task.id,{question:'May this work proceed?'});
  f.s.actor='human';answerQuestion(f.s,question.id,'Proceed');
  handoffTask(f.s,f.task.id,'builder','Continue the inherited task');
  f.s.tx(()=>{
    for(let i=0;i<500;i++)f.s.event('task',unrelated.id,'updated',{});
    for(let i=0;i<DIGEST_LIMIT+5;i++)send(f.s,['builder'],`Old mail ${i}`);
  });
  f.s.actor='reviewer';
  assert.equal(getNotificationProgress(f.s,'builder'),null);
  assert.equal(f.s.get('SELECT 1 FROM sessions WHERE role=?','builder'),undefined);
  json(ask());await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started']);
  const [seed]=f.s.all("SELECT actor,detail FROM events WHERE entity='notification-progress' AND entity_id='builder'");
  assert.equal(seed.actor,'reviewer');
  const from=JSON.parse(seed.detail).cursor;
  assert.equal(from,f.s.get("SELECT id FROM events WHERE entity='supervisor-start' AND entity_id='builder' AND action='requested'").id-1);
  assert.match(JSON.parse(seed.detail).reason,/first supervised launch/);
  assert.deepEqual(JSON.parse(worker(f).context).notification_progress,getNotificationProgress(f.s,'builder'));
  await until(()=>existsSync(fake.seen),'the provider started');
  assert.equal(json(await fake.ask(1,'supervise','assignment')).handled_cursor,from);
  assert.equal(json(await fake.ask(1,'supervise','reconcile','--session-id','seeded-conversation')).handled_cursor,from);
  assert.equal(f.s.task(f.task.id).status,'open');
  // What came before is there to read, as the start prompt says: the unread mail and the answered task.
  assert.equal(f.s.all("SELECT 1 FROM receipts WHERE recipient='builder' AND state='unread'").length>=DIGEST_LIMIT+5,true);
  assert.match(JSON.stringify(json(await fake.ask(1,'show',f.task.id))),/Proceed/);
  f.s.actor='reviewer';const later=send(f.s,['builder'],'After the start',{now:true});
  const first=json(await fake.ask(1,'wait','--timeout','2'));
  assert.notEqual(first.reason,'timeout');
  // The new mail, and nothing of what was sent before the start.
  assert.deepEqual([...new Set(JSON.stringify(first).match(/\bM\d+\b/g))],[later.id]);
  assert.ok(!JSON.stringify(first).includes('Old mail'));
});

test('a failed first launch intent rolls back its notification seed',async t=>{
  const {f,units,io,ask,outcome}=unstarted(t,fixture(t,false,{withProgress:false}));
  f.s.run("CREATE TRIGGER reject_intent BEFORE INSERT ON managed_transitions BEGIN SELECT RAISE(ABORT,'fixture intent rejected'); END");
  json(ask());await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
  assert.match(outcome()[1].reason,/fixture intent rejected/);
  assert.equal(getNotificationProgress(f.s,'builder'),null);
  assert.equal(worker(f),undefined);
  assert.equal(units.started.length,0);
});

test('other start paths and replacements do not seed missing notification progress',async t=>{
  await t.test('automatic start',async t=>{
    const {f,units,io,outcome}=unstarted(t,fixture(t,false,{withProgress:false}));
    f.s.event('supervisor-start','builder','requested',{task:f.task.id,checkout:f.checkout.checkout_id,by:'service-start'});
    await successorRound(f.s,Date.now(),io);
    assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
    assert.match(outcome()[1].reason,/retain its handled notification cursor/);
    assert.equal(getNotificationProgress(f.s,'builder'),null);
    assert.equal(units.started.length,0);
  });
  await t.test('human start with a previous session',async t=>{
    const {f,units,io,ask,outcome}=unstarted(t,fixture(t,false,{withProgress:false}));
    f.s.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at,ended_at) VALUES(?,'builder','claude',?,?,?)",
      f.s.ws,'2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z');
    json(ask());await successorRound(f.s,Date.now(),io);
    assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
    assert.match(outcome()[1].reason,/retain its handled notification cursor/);
    assert.equal(getNotificationProgress(f.s,'builder'),null);
    assert.equal(units.started.length,0);
  });
  await t.test('replacement',async t=>{
    const {f,child}=await drained(t),{log,units,io}=service(t,f);
    f.s.run('DROP TRIGGER immutable_events_delete');
    f.s.run("DELETE FROM events WHERE entity='notification-progress' AND entity_id='builder'");
    await successorRound(f.s,Date.now(),io);
    assert.equal(getNotificationProgress(f.s,'builder'),null);
    assert.equal(worker(f).generation,1);
    assert.equal(worker(f).state,'ready');
    assert.equal(units.started.length,0);
    assert.equal(child.signalCode,null);
    assert.ok(log.some(row=>row.role==='builder' && row.because?.some(reason=>/cursor/.test(reason))),JSON.stringify(log));
  });
});

test('controller recovery skips an acknowledged STOP for another worker before a first start',async t=>{
  const f=fixture(t,true),second=join(f.dir,'second');
  execFileSync('git',['-C',f.root,'worktree','add','-q','-b','second',second],{stdio:'pipe'});
  f.s.actor='other-worker';const checkout=registerCheckout(f.s,second);f.s.actor='reviewer';
  const configuration=captureFixtureConfiguration(f.s,'other-worker',f.program);
  const secret=await f.controller.beginLaunch({role:'other-worker',task:f.extraTask.id,checkout:checkout.checkout_id,directory:second,configuration,idempotency_key:'other-first'},f.maintenance);
  const child=f.start(secret,{SASSATO_FIXTURE_ROLE:'other-worker'},second);
  await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
  await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
  await until(()=>child.messages.find(row=>row.acting||row.fatal));assert.equal(child.messages.find(row=>row.fatal),undefined);
  f.s.actor='human';const [stop]=requestStop(f.s,['other-worker']);f.s.actor='reviewer';
  const stopped=new Store(f.db,'other-worker',{managedCredentials:{generation:'1',token:secret.worker_token},managedWriteMode:'stop-ack'});
  try {stopped.use('demo');assert.equal(acknowledgeStop(stopped,stop.id).state,'acknowledged');}finally{stopped.close();}
  const before=f.s.get('SELECT * FROM managed_workers WHERE id=?',secret.worker_id);
  const transition=f.s.get('SELECT * FROM managed_transitions WHERE id=?',secret.transition_id);
  f.s.run("UPDATE tasks SET status='open',lease_until=NULL WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(f.task.id).id);
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',2**22+1,'00000000-0000-0000-0000-000000000000:1');
  const {log,units,io,ask,outcome}=unstarted(t,f);json(ask());
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started'],JSON.stringify(log));
  assert.deepEqual(units.started.map(row=>row.unit),[unitName(worker(f).id,1)]);
  assert.ok(log.some(row=>row.role==='other-worker' && row.step==='recovery-skipped' && /STOP/.test(row.reason)),JSON.stringify(log));
  assert.deepEqual(f.s.get('SELECT * FROM managed_workers WHERE id=?',secret.worker_id),before);
  assert.deepEqual(f.s.get('SELECT * FROM managed_transitions WHERE id=?',secret.transition_id),transition);
  assert.equal(stopStatus(f.s,['other-worker'])[0].state,'acknowledged');
  assert.equal(child.signalCode,null);
  const controllerPid=f.s.get('SELECT pid FROM managed_controllers').pid;
  const resumed=()=>log.filter(row=>row.step==='recovery-resumed');
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(resumed(),[]);
  asHuman(f,()=>{resumeWork(f.s,['other-worker']);requestStop(f.s,['reviewer']);});
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(resumed(),[]);
  asHuman(f,()=>resumeWork(f.s,['reviewer']));
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(resumed().map(row=>row.role),['other-worker']);
  const audit=f.s.get("SELECT detail FROM events WHERE entity='managed-controller' AND action='resumed-reconciled'");
  assert.deepEqual(JSON.parse(audit.detail).workers.map(row=>[row.role,row.generation,row.refresh]),[['other-worker',1,true]]);
  assert.equal(f.s.get('SELECT pid FROM managed_controllers').pid,controllerPid);
  assert.equal(child.signalCode,null);
  await successorRound(f.s,Date.now(),io);
  assert.equal(resumed().length,1);
  assert.equal(units.started.length,1);
});

test('a STOP naming the starting worker or the controller still prevents a first start',async t=>{
  for(const role of ['builder','reviewer'])await t.test(role,async t=>{
    const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
    asHuman(f,()=>requestStop(f.s,[role]));
    await successorRound(f.s,Date.now(),io);
    assert.deepEqual(outcome().map(row=>row.action),['requested']);
    assert.equal(units.started.length,0);
    assert.equal(worker(f),undefined);
    assert.ok(log.some(row=>row.role==='builder' && row.reason==='a STOP is active'),JSON.stringify(log));
  });
});

test('ordinary checkout binding refuses an open task owned by the caller',t=>{
  const {f}=unstarted(t);
  f.s.run("UPDATE tasks SET status='open',lease_until=NULL WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(f.task.id).id);
  f.s.actor='builder';
  assert.throws(()=>bindCheckout(f.s,{checkout:f.checkout.checkout_id,directory:f.root,task:f.task.id,provider:'claude',session:'ordinary-conversation'}),/Only the current active task owner can bind its checkout/);
});

test('a first start refuses an open task owned by another role',t=>{
  const {f,ask,outcome}=unstarted(t);
  f.s.run("UPDATE tasks SET status='open',owner='reviewer',lease_until=NULL WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(f.task.id).id);
  refused(ask(),/assigned to the role/);
  assert.deepEqual(outcome(),[]);
});

for(const [label,arrange,later,reason] of [
  ['it has waited too long',()=>{},16*60_000,/older than 15 minutes/],
  ['a protected lock is held',async(t,f,io)=>{const holder=spawn('flock',['--exclusive',io.locks[0],process.execPath,'-e','process.stdout.write("held");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore'],detached:true});t.after(()=>{try{process.kill(-holder.pid,'SIGKILL');}catch{/* gone */}});await once(holder.stdout,'data');},0,/Protected lock\(s\) held/],
  ['the role was taken out of the switch',(t,f)=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:[]})),0,/--real-roles/],
  ['a protected job is running',check('process.exit(0)'),0,/release busy/],
  ['the user manager cannot be asked',(t,f,io)=>{io.units.cgroup=()=>{throw new Error('Failed to connect to bus');};},0,/Failed to connect to bus/],
])test(`a start is refused, once and with its reason, when ${label}`,async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
  await arrange(t,f,io);
  await successorRound(f.s,Date.now()+later,io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));
  assert.match(outcome()[1].reason,reason);
  assert.equal(units.started.length,0);assert.equal(worker(f),undefined);assert.equal(mailTo(f,'first').length,0);
});

test('a request on a role the round will not act on still ends when it is old',async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
  f.s.event('supervisor-replace','builder','blocked',{phase:'test',reason:'test'});
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested']);
  await successorRound(f.s,Date.now()+16*60_000,io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));
  assert.equal(units.started.length,0);assert.equal(worker(f),undefined);
  // The refusal closed that request only: a newer one is open and untouched.
  f.s.event('supervisor-replace','builder','cleared',{reason:'test'});json(ask());
  await successorRound(f.s,Date.now(),{...io,locks:[]});
  assert.notEqual(outcome().at(-1).reason,'The request is older than 15 minutes; ask again');
});

test('an install after launch intent refuses before spawn and requires human recovery (T3884)',async t=>{
  const run=unstarted(t),{f,units,io,ask,outcome}=run;
  json(ask());
  const human=new Store(f.db,'human');human.use('demo');t.after(()=>human.close());
  const members=units.members;
  units.members=group=>{
    if(worker(f)){
      units.members=members;
      const hold=setHold(human,'install','fixture upgrade');
      settleHold(human,undefined,{build:'next',built_at:new Date(Date.parse(hold.set_at)+1).toISOString()});
    }
    return members(group);
  };
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(e=>e.action),['requested','refused']);
  assert.match(outcome()[1].reason,/An install interrupted the launch/);
  assert.equal(units.started.length,0);
  assert.equal(blockedRole(f.s,'builder'),true);
  assert.throws(()=>clearReplacementBlock(f.s,'builder','checked'),/human/i);
  assert.equal(clearReplacementBlock(human,'builder','verified no process').cleared,true);
  assert.equal(blockedRole(f.s,'builder'),false);
  assert.equal(worker(f).state,'blocked');
  assert.equal(openStart(f.s,'builder'),undefined);
  retire(run);
  assert.equal(worker(f),undefined);
  assert.equal(units.started.length,0);
});

test('a first start that fails after its launch intent blocks the role and tells the chain, and is not tried again',async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
  units.start=async()=>{throw new Error('no user manager');};
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));
  assert.match(outcome()[1].reason,/no user manager/);
  assert.equal(mailTo(f,'first').length,1);assert.equal(worker(f).state,'blocked');
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>['spawned','released'].includes(e.step)),false,JSON.stringify(log));
});

test('a first start cut off after its block was written still closes its request',async t=>{
  const {f,units,io,ask,outcome}=unstarted(t);json(ask());
  const event=f.s.event.bind(f.s);
  // The block is written, then the service stops before the refusal is.
  f.s.event=(entity,id,action,detail)=>{if(entity==='supervisor-start'&&action==='refused')throw new Error('stopped');return event(entity,id,action,detail);};
  units.start=async()=>{throw new Error('no user manager');};
  await successorRound(f.s,Date.now(),io).catch(()=>{});
  f.s.event=event;
  assert.deepEqual(outcome().map(row=>row.action),['requested']);assert.equal(worker(f).state,'blocked');
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
  assert.match(outcome()[1].reason,/cut off/);
});

test('a first start cut off before its outcome was written is closed from what was recorded',async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
  f.s.run("CREATE TRIGGER no_outcome BEFORE INSERT ON events WHEN NEW.entity='supervisor-start' AND NEW.action!='requested' BEGIN SELECT RAISE(ABORT,'cut off'); END");
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested'],JSON.stringify(log));
  assert.deepEqual([...placesTaken(f.s)],['builder'],'its record and its open request are one place (T4726)');
  f.s.run('DROP TRIGGER no_outcome');
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started'],JSON.stringify(log));
  assert.equal(units.started.length,1);assert.equal(mailTo(f,'first').length,0);
});

test('a start is refused, and its place given back, when what it runs on changed since it was asked for (T4726)',async t=>{
  const real=FixtureController.prototype.assertIdle;t.after(()=>{FixtureController.prototype.assertIdle=real;});
  const effort=f=>f.s.run("UPDATE roles SET reasoning_effort='max' WHERE name='builder'");
  const advisor=f=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),advisor:{builder:'claude-opus-5-6'}}));
  for(const [name,alter,late,reason] of [
    ['the effort',effort,false,/asked for with effort .*, and builder would now run with max/],
    ['the advisor',advisor,false,/asked for with advisor not set, and builder would now run with claude-opus-5-6/],
    ['the advisor, during the last idle checks',advisor,true,/asked for with advisor not set/],
  ])await t.test(name,async t=>{
    const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());let altered=0;
    if(late)FixtureController.prototype.assertIdle=async function(...args){await real.apply(this,args);if(!altered++)alter(f);};else alter(f);
    await successorRound(f.s,Date.now(),io);FixtureController.prototype.assertIdle=real;
    assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));assert.match(outcome()[1].reason,reason);
    assert.equal(worker(f),undefined);assert.equal(units.started.length,0);assert.equal(placesTaken(f.s).size,0);
  });
});

test('a start is refused when what it captured is not what was asked for, though the records say so again (T4726)',async t=>{
  const settings=(f,advisor)=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),advisor}));
  for(const [name,set,reason] of [
    ['the task\'s effort',(f,away)=>f.s.run('UPDATE tasks SET effort=? WHERE id=?',away?'medium':'high',f.s.task(f.task.id).id),/asked for with effort high, and builder would now run with medium/],
    ['the advisor',(f,away)=>settings(f,away?{builder:'claude-opus-5-6'}:{}),/asked for with advisor not set, and builder would now run with claude-opus-5-6/],
    ['the model',(f,away)=>f.s.run("UPDATE roles SET model=? WHERE name='builder'",away?'claude-opus-5-5':'claude-opus-5-6'),/asked for with model claude-opus-5-6, and builder would now run with claude-opus-5-5/],
  ])await t.test(name,async t=>{
    const {f,log,units,io,ask,outcome}=unstarted(t);set(f,false);json(ask());
    // Changed after the first check, and back before the launch intent's.
    const plain=io.log;let seen=0;
    io.log=e=>{plain(e);if(e.event==='start-mode'){seen++;set(f,true);}if(e.event==='effort'){seen++;set(f,false);}};
    await successorRound(f.s,Date.now(),io);
    assert.equal(seen,2);assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));assert.match(outcome()[1].reason,reason);
    assert.equal(worker(f),undefined);assert.equal(units.started.length,0);assert.equal(placesTaken(f.s).size,0);
  });
});

test('a request is as old as the clock says, also where the round began long before',async t=>{
  const {f,units,io,ask,outcome}=unstarted(t);json(ask());
  f.s.run('DROP TRIGGER immutable_events_update');
  f.s.run("UPDATE events SET created_at=? WHERE entity='supervisor-start'",new Date(Date.now()-20*60_000).toISOString());
  await successorRound(f.s,Date.now()-19*60_000,io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
  assert.match(outcome()[1].reason,/older than 15 minutes/);assert.equal(units.started.length,0);
});

test('a first start cut off where the controller cannot be recovered ends once it is old, with the role blocked',async t=>{
  const {f,log,units,io,ask,outcome}=unstarted(t);json(ask());
  const event=f.s.event.bind(f.s);
  // The service stops after the intent, before anything of the supervisor's own is recorded.
  f.s.event=(entity,id,action,detail)=>{if(entity==='supervisor-replace'||action==='refused')throw new Error('stopped');return event(entity,id,action,detail);};
  await successorRound(f.s,Date.now(),io);
  f.s.event=event;
  assert.deepEqual(outcome().map(row=>row.action),['requested'],JSON.stringify(log));
  const reconcile=FixtureController.prototype.reconcileController;
  t.after(()=>{FixtureController.prototype.reconcileController=reconcile;});
  FixtureController.prototype.reconcileController=async()=>{throw new Error('uncertain');};
  f.s.run('UPDATE managed_controllers SET pid=pid+1');
  await successorRound(f.s,Date.now(),io);
  assert.equal(blocks(f),0,JSON.stringify(log));
  await successorRound(f.s,Date.now()+20*60_000,io);
  assert.equal(blocks(f),1,JSON.stringify(log));
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused'],JSON.stringify(log));
  assert.equal(units.started.length,0);
});

const blocks=f=>f.s.all("SELECT 1 FROM events WHERE entity='supervisor-replace' AND action='blocked'").length;

/** The host's own processes that this user cannot read are not the test's: a runner booted minutes ago has young ones. */
const ownOnly=path=>{try{return readFileSync(path,'utf8');}catch(error){if(path.endsWith('/environ')&&['EACCES','EPERM'].includes(error.code))return '';throw error;}};
/** The human retires builder's record, with the test's units. */
function retire({f,units},extra={}){
  const lines=[],actor=f.s.actor;f.s.actor='human';
  try{return {result:retireGeneration(f.s,'builder','looked: nothing is left',{log:line=>lines.push(line),units,read:ownOnly,...extra}),lines};}finally{f.s.actor=actor;}
}
const retired=f=>f.s.all("SELECT detail FROM events WHERE entity='supervisor-replace' AND action='retired'");
async function failedFirstStart(t){
  const run=unstarted(t),{f,log,units,io,ask}=run,start=units.start;json(ask());
  units.start=async()=>{throw new Error('no user manager');};
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f)?.state,'blocked',JSON.stringify(log));
  units.start=start;
  return run;
}

test('retiring a record is refused while a process of the generation is live, and done once it is gone',async t=>{
  const run=unstarted(t),{f,log,units,io,ask}=run;json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(run.fake.seen),'the provider started');
  // Reconciled, so that the record holds a checkout binding and the role a session.
  json(await run.fake.ask(1,'supervise','assignment'));json(await run.fake.ask(1,'supervise','reconcile','--session-id','conversation-1'));
  assert.ok(worker(f).binding_id);
  const {id}=worker(f),group=units.cgroup(unitName(id,1)),unit=units.members(group);
  assert.notEqual(unit.length,0,JSON.stringify(log));
  assert.throws(()=>retire(run),/is running|are left/);
  // Gone from the unit and every record of it, but one process still carries the generation's marker.
  const stray=spawn(process.execPath,['-e','process.stdout.write("up");setInterval(()=>{},1000)'],{env:{SASSATO_SCOPE_MARKER:`${id}:1`},stdio:['ignore','pipe','ignore']});
  t.after(()=>stray.kill('SIGKILL'));await once(stray.stdout,'data');
  for(const pid of unit.reverse())try{process.kill(pid,'SIGKILL');}catch{/* gone */}
  await until(()=>!units.members(group).length&&units.show(unitName(id,1)).active==='inactive','the unit ended');
  assert.throws(()=>retire(run),new RegExp(`still running: .*\\b${stray.pid}\\b`));
  assert.equal(worker(f).id,id);assert.equal(retired(f).length,0);
  // A young process whose environment cannot be read could be one of the generation's.
  const hidden=path=>{if(path===`/proc/${stray.pid}/environ`)throw Object.assign(new Error('denied'),{code:'EACCES'});return ownOnly(path);};
  assert.throws(()=>retire(run,{read:hidden}),new RegExp(`cannot be read: .*\\b${stray.pid}\\b`));
  // The same refusal from a service's main process is no obstacle (T3513): only the marked one is named.
  await units.start('gpg-agent.service',f.dir,['/usr/bin/sleep','120']);const agent=units.show('gpg-agent.service').mainPid;
  const protects=path=>{if(path===`/proc/${agent}/environ`)throw Object.assign(new Error('denied'),{code:'EACCES'});return hidden(path);};
  assert.throws(()=>retire(run,{read:protects}),error=>error.message.includes(String(stray.pid))&&!error.message.includes(String(agent)));
  // Nor is it one from a process in a container (T6759), while the marked one has no such group.
  const known=units.cgroupOf;units.cgroupOf=pid=>pid===agent?DOCKER:known(pid);const show=units.show;units.show=unit=>unit==='gpg-agent.service'?{active:'inactive',mainPid:0,cgroup:''}:show(unit);
  assert.throws(()=>retire(run,{read:protects}),error=>error.message.includes(String(stray.pid))&&!error.message.includes(String(agent)));
  units.cgroupOf=()=>{throw new Error('denied');};
  assert.throws(()=>retire(run,{read:protects}),error=>error.message.includes(String(stray.pid))&&error.message.includes(String(agent)));
  units.cgroupOf=known;units.show=show;
  // Records that say all of it predates this boot do not hide a process that carries the marker.
  const kept=f.s.all('SELECT id,bootstrap_pid,bootstrap_start,created_at,updated_at FROM managed_transitions');
  f.s.run("UPDATE managed_transitions SET bootstrap_pid=NULL,bootstrap_start=NULL,created_at='2000-01-01T00:00:00.000Z',updated_at='2000-01-01T00:00:00.000Z'");
  assert.throws(()=>retire(run),new RegExp(`still running: .*\\b${stray.pid}\\b`));
  for(const row of kept)f.s.run('UPDATE managed_transitions SET bootstrap_pid=?,bootstrap_start=?,created_at=?,updated_at=? WHERE id=?',row.bootstrap_pid,row.bootstrap_start,row.created_at,row.updated_at,row.id);
  const exited=once(stray,'exit');stray.kill('SIGKILL');await exited;
  f.s.run("INSERT INTO supervisor_pings(id,workspace_id,role,generation,nonce,requested_at,deadline,ping_epoch) VALUES('old',?,'builder',1,'old',?,?,0)",f.s.ws,new Date().toISOString(),new Date().toISOString());
  const {result,lines}=retire(run);
  assert.equal(result.generation,1);assert.equal(lines.length,1);assert.equal(worker(f),undefined);
  assert.equal(f.s.all('SELECT * FROM managed_transitions WHERE worker_id=?',id).length,0);
  assert.equal(f.s.all("SELECT * FROM supervisor_pings WHERE role='builder' AND generation>0").length,0);
  assert.equal(f.s.all('SELECT * FROM checkout_bindings WHERE released_at IS NULL AND role=?','builder').length,0);
  assert.doesNotThrow(()=>assertOrdinaryLaunchAllowed(f.s,'builder'));
  const [said]=retired(f);assert.match(said.detail,new RegExp(id));assert.doesNotMatch(said.detail,/token|payload/i);
  assert.equal(f.s.task(f.task.id).owner,'builder');
});

test('a ready generation, retired by a human after the service restarted, is followed by a new start on the same task (T3151)',async t=>{
  const run=unstarted(t),{f,log,units,io,ask,outcome}=run;json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(run.fake.seen),'the provider started');
  const {ready,endWaiter}=await handingOver(run,1);await endWaiter();json(await ready());
  assert.equal(worker(f).state,'ready');
  const {id}=worker(f),group=units.cgroup(unitName(id,1));
  for(const pid of units.members(group).reverse())try{process.kill(pid,'SIGKILL');}catch{/* gone */}
  await until(()=>!units.members(group).length&&units.show(unitName(id,1)).active==='inactive','the unit ended');
  retire(run);assert.equal(worker(f),undefined);
  // The service restarts: its first action takes the controller over through recovery.
  f.s.run('UPDATE managed_controllers SET pid=?,process_start=?',2**22+1,'00000000-0000-0000-0000-000000000000:1');
  assert.equal(f.s.task(f.task.id).owner,'builder');assert.equal(f.s.task(f.task.id).status,'doing');
  json(ask());log.length=0;
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started','requested','started'],JSON.stringify(log));
  assert.equal(worker(f).generation,1);assert.notEqual(worker(f).id,id);assert.equal(units.started.length,2);
});

test('the retire command is wired: a human only, and only for a role with a record',t=>{
  const f=fixture(t),state=mkdtempSync(join(tmpdir(),'sassato-retire-')),log=join(state,'sassato','supervisor.log');service(t,f);t.after(()=>rmSync(state,{recursive:true,force:true}));
  const run=actor=>spawnSync(process.execPath,[resolve('bin/sassato.js'),'supervise','retire','builder','--reason','looked','--log',log,'--as',actor,'--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db,XDG_STATE_HOME:state},encoding:'utf8'});
  const other=run('reviewer');assert.notEqual(other.status,0);assert.match(other.stdout+other.stderr,/human/i);
  const asked=run('human');assert.notEqual(asked.status,0);assert.match(asked.stdout+asked.stderr,/no managed record|supervisor policy/);
  // The refusal made nothing in the state folder, and a destination outside it is refused (T2951).
  assert.equal(existsSync(join(state,'sassato')),false);
  const elsewhere=spawnSync(process.execPath,[resolve('bin/sassato.js'),'supervise','retire','builder','--reason','looked','--log',join(state,'elsewhere.log'),'--as','human','--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db,XDG_STATE_HOME:state},encoding:'utf8'});
  assert.equal(elsewhere.status,3);assert.match(elsewhere.stdout+elsewhere.stderr,/--log names a file inside/);
});

test('retiring a record is refused when anything about the generation cannot be read, or by anyone but a human',async t=>{
  const run=await failedFirstStart(t),{f,units}=run,real={...units};
  assert.throws(()=>retireGeneration(f.s,'builder','looked',{log:()=>{},units}),/human/i);
  for(const [change,reason] of [
    [{cgroup:()=>{throw new Error('Failed to connect to bus');}},/Failed to connect to bus/],
    [{members:()=>{throw new Error('cgroup unreadable');}},/cgroup unreadable/],
    [{show:()=>({active:'',mainPid:0,cgroup:''})},/is unknown/],
    [{show:()=>({active:'activating',mainPid:0,cgroup:''})},/is activating/],
  ]){Object.assign(units,real,change);assert.throws(()=>retire(run),reason);}
  Object.assign(units,real);
  // A recorded process of which only the number is known.
  f.s.run('UPDATE managed_transitions SET bootstrap_pid=?',process.pid);
  assert.throws(()=>retire(run),/its end cannot be read/);
  f.s.run('UPDATE managed_transitions SET bootstrap_pid=NULL');
  const held=acquireSupervisorLock(getSupervisorPolicy(f.s).controller_lock,'shared');
  try{assert.throws(()=>retire(run,{lockWaitSeconds:0}),/lock/i);}finally{held.close();}
  assert.equal(worker(f).state,'blocked');assert.equal(retired(f).length,0);
});

test('retire waits for a lock a round holds briefly, and a lock held longer is refused with who has it open (T4192)',async t=>{
  const run=await failedFirstStart(t),{f}=run,lock=getSupervisorPolicy(f.s).controller_lock;
  const hold=seconds=>{
    // --no-fork: the holder is the node process itself, so its end releases the lock.
    const child=spawn('flock',['--exclusive','--no-fork',lock,process.execPath,'-e',`process.stdout.write("held");setTimeout(()=>{},${seconds*1000})`],{stdio:['ignore','pipe','ignore']});
    t.after(()=>child.kill('SIGKILL'));return once(child.stdout,'data').then(()=>child);
  };
  const long=await hold(30);
  assert.throws(()=>retire(run,{lockWaitSeconds:1}),new RegExp(`lock is busy after 1 s; open in pid ${long.pid} \\(`));
  const exited=once(long,'exit');long.kill('SIGKILL');await exited;
  assert.equal(retired(f).length,0);
  // A round's moment: the lock is held for a second and a half, and retire waits it out.
  await hold(1.5);
  const started=Date.now(),{result}=retire(run,{lockWaitSeconds:10});
  assert.equal(result.event,'retired');assert.equal(worker(f),undefined);assert.equal(retired(f).length,1);
  const waited=Date.now()-started;
  assert.ok(waited>=500&&waited<10_000,`waited ${waited} ms for a hold of 1.5 s`);
});

test('retiring a record never judges a generation by a later one\'s bootstrap',async t=>{
  const run=await failedFirstStart(t),{f}=run;
  // Older than what stands for the later generation's bootstrap: this test's own process.
  const older=spawn(process.execPath,['-e','process.stdout.write("up");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']});
  t.after(()=>older.kill('SIGKILL'));await once(older.stdout,'data');
  const younger=spawn(process.execPath,['-e','process.stdout.write("up");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']});
  await once(younger.stdout,'data');
  const start=processIdentity(younger.pid),exited=once(younger,'exit');younger.kill('SIGKILL');await exited;
  // As a retry leaves it: the only row is generation 2's, with generation 2's bootstrap.
  f.s.run('UPDATE managed_workers SET generation=2');
  f.s.run('UPDATE managed_transitions SET generation=2,bootstrap_pid=?,bootstrap_start=?',younger.pid,start);
  const hidden=path=>{if(path===`/proc/${older.pid}/environ`)throw Object.assign(new Error('denied'),{code:'EACCES'});return ownOnly(path);};
  assert.throws(()=>retire(run,{read:hidden}),new RegExp(`generation 1 .*cannot be read: .*\\b${older.pid}\\b`));
});

test('a failed first start is retired, its request closed and its block lifted, and the role can be started again',async t=>{
  const run=unstarted(t),{f,units,io,ask,outcome}=run,start=units.start;json(ask());
  const event=f.s.event.bind(f.s);
  f.s.event=(entity,id,action,detail)=>{if(entity==='supervisor-start'&&action==='refused')throw new Error('stopped');return event(entity,id,action,detail);};
  units.start=async()=>{throw new Error('no user manager');};
  await successorRound(f.s,Date.now(),io).catch(()=>{});
  f.s.event=event;units.start=start;
  const old=worker(f).id;
  retire(run);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused']);
  assert.equal(blockedRole(f.s,'builder'),false);
  json(ask());
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','refused','requested','started'],JSON.stringify(run.log));
  assert.notEqual(worker(f).id,old);assert.equal(worker(f).generation,1);
});

// T2426: the start-all at service start.
import { actWithStartAll,planStart,startAll } from '../dist/supervisor-startall.js';
import { roleStatus } from '../dist/supervisor-rolestatus.js';
const current={state:'current',reasons:[]};
test('start-all asks an enrolled role with a current checkpoint, one task and a matching checkout, and the round starts it (T2426)',async t=>{
  const {f,log,units,io,outcome}=unstarted(t);
  const out=startAll(f.s,io,['claude'],()=>current);
  assert.deepEqual(out.map(r=>[r.role,r.started]),[['builder',true]],JSON.stringify(out));
  assert.equal(outcome()[0].by,'service-start');
  assert.deepEqual(log.filter(e=>e.event==='start-all'&&e.role==='builder').length,1);assert.equal(log.at(-1).summary,true);
  // Asked once: a second pass sees the open request.
  assert.match(startAll(f.s,io,['claude'],()=>current)[0].reason,/asked for already/);
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(outcome().map(row=>row.action),['requested','started'],JSON.stringify(log));
  assert.equal(units.started.length,1);
  assert.match(startAll(f.s,io,['claude'],()=>current)[0].reason,/generation already/);
});
for(const [label,arrange,checkpoint,reason] of [
  ['the checkpoint is stale',()=>{},()=>({state:'stale',reasons:['Saved work changed']}),/checkpoint is stale: Saved work changed/],
  ['no checkpoint is saved',()=>{},()=>null,/no checkpoint/],
  ['two tasks are doing',f=>{f.s.run("INSERT INTO tasks(workspace_id,id,title,status,owner,creator,version,created_at,updated_at) SELECT workspace_id,id+100,'second',status,owner,creator,version,created_at,updated_at FROM tasks LIMIT 1");},()=>current,/2 tasks/],
  ['the task is not the role\'s',f=>f.s.run("UPDATE tasks SET owner='reviewer'"),()=>current,/no eligible owned task/],
  ['a STOP is active',f=>writeFileSync(workspaceSettings(f.s).stop_file,''),()=>current,/STOP/],
  ['the role is blocked',f=>f.s.event('supervisor-replace','builder','blocked',{phase:'t',reason:'t'}),()=>current,/blocked/],
])test(`start-all leaves a role alone and says why when ${label} (T2426)`,t=>{
  const {f,io,outcome}=unstarted(t);arrange(f);
  const out=startAll(f.s,io,['claude'],checkpoint);
  assert.equal(out[0].started,false,JSON.stringify(out));assert.match(out[0].reason,reason);
  assert.deepEqual(outcome(),[]);
});
test('start-all respects a provider filter and discovers an owned open Claude task by default',t=>{
  const {f,io,outcome}=unstarted(t);
  assert.deepEqual(startAll(f.s,io,['codex'],()=>current),[]);assert.deepEqual(outcome(),[]);
  f.s.run("UPDATE tasks SET status='open' WHERE workspace_id=? AND id=?",f.s.ws,Number(f.task.id.slice(1)));
  assert.equal(startAll(f.s,io,undefined,()=>current)[0].started,true);
  assert.equal(outcome()[0].task,f.task.id);
});
test('start-all resumes active work first and leaves ambiguous open assignments alone',t=>{
  const {f,io}=unstarted(t);
  f.s.run("INSERT INTO tasks(workspace_id,id,title,status,owner,creator,version,created_at,updated_at) SELECT workspace_id,id+100,'next','open',owner,creator,version,created_at,updated_at FROM tasks WHERE workspace_id=? AND id=?",f.s.ws,Number(f.task.id.slice(1)));
  assert.equal(planStart(f.s,'builder',()=>current).task,f.task.id);
  f.s.run("UPDATE tasks SET status='open' WHERE workspace_id=? AND owner='builder'",f.s.ws);
  assert.match(startAll(f.s,io,undefined,()=>current)[0].reason,/2 tasks are eligible/);
});

test('the role status shows generation, process, heartbeat, last action, blocked and the log (T2426)',async t=>{
  const {f,io}=unstarted(t);
  assert.deepEqual(roleStatus(f.s,'/x/log').map(r=>[r.role,r.generation,r.blocked,r.log,r.last_action]),[['builder',null,false,'/x/log',null]]);
  startAll(f.s,io,['claude'],()=>current);await successorRound(f.s,Date.now(),io);
  const [row]=roleStatus(f.s,'/x/log');
  assert.equal(row.generation.number,1);assert.equal(row.last_action.what.startsWith('supervisor-'),true,JSON.stringify(row));assert.equal(row.start_asked,false);
});

test('start-all waits through a STOP and asks in the first round after it is lifted; another actor asks nothing (T2426)',async t=>{
  const {f,log,io,outcome}=unstarted(t),act=actWithStartAll(['claude'],()=>current),stop=workspaceSettings(f.s).stop_file;
  writeFileSync(stop,'');await act(f.s,Date.now(),io);await act(f.s,Date.now(),io);
  assert.equal(log.filter(e=>e.waits==='STOP').length,1,JSON.stringify(log));assert.deepEqual(outcome(),[]);
  rmSync(stop);
  const startAllSpy=log.length;await act(f.s,Date.now(),io);
  assert.equal(outcome()[0]?.by,'service-start',JSON.stringify(log.slice(startAllSpy)));
  const other=unstarted(t);other.f.s.actor='builder';
  assert.deepEqual(startAll(other.f.s,other.io,['claude'],()=>current),[]);assert.deepEqual(other.outcome(),[]);
});

test('from an empty workspace, only CLI commands reach a started first generation: role, checkout, policy, settings, start, round (T2491)',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'sas-e2e-')),root=join(dir,'checkout'),db=join(dir,'state.db');mkdirSync(root);
  const git=(...a)=>execFileSync('git',['-C',root,...a],{stdio:'pipe'});git('init','-b','main');writeFileSync(join(root,'file.txt'),'x');git('add','.');git('-c','user.name=F','-c','user.email=f@example.test','commit','-m','i');
  const s=new Store(db,'builder',{create:true});initWorkspace(s,'demo');t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const task=addTask(s,{title:'Own work'});takeTask(s,task.id);saveNotificationProgress(s,{cursor:s.get('SELECT max(id) n FROM events').n,expected_version:0});
  const f={s,root,task,db,dir},fake=supervise(t,f);
  const cli=(args,as='human')=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),...args,'--as',as,'--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:db},encoding:'utf8'});return {code:r.status,out:r.stdout,err:r.stderr};};
  const registered=json(cli(['checkout','register','--dir',root]));
  json(cli(['role','set','supervisor']));
  json(cli(['role','set','builder','--model','claude-opus-5-6'])); // a Claude start needs a full model id (T4624)
  const policyFile=join(dir,'policy.json');
  writeFileSync(policyFile,JSON.stringify({version:1,controller_id:randomUUID(),controller_role:'supervisor',worker_roles:['builder'],repository_ids:[registered.repository_id],controller_lock:join(dir,'controller.lock'),maintenance_lock:join(dir,'maintenance.lock'),maximum_workers:1}));
  json(cli(['supervise','policy','--file',policyFile]));assert.equal(json(cli(['supervise','policy'])).controller_role,'supervisor');
  const protectedLock=join(dir,'protected.lock');writeFileSync(protectedLock,'');
  json(cli(['workspace','set','--supervised','builder','--replace-roles','builder','--actuate-roles','builder','--real-roles','builder','--stop-file',join(dir,'stop'),'--busy-checks',JSON.stringify([{name:'protected-jobs',type:'command',argv:[process.execPath,'-e','process.exit(1)'],cwd:dir,timeout_ms:1000}])]));
  json(cli(['supervise','start','builder','--task',task.id,'--checkout',registered.checkout_id]));
  const log=[],units=fakeUnits(t),io={log:entry=>log.push(entry),locks:[protectedLock],units};
  s.actor='supervisor';await successorRound(s,Date.now(),io);
  assert.deepEqual(s.all("SELECT action FROM events WHERE entity='supervisor-start' ORDER BY id").map(r=>r.action),['requested','started'],JSON.stringify(log));
  assert.equal(units.started.length,1);
});

// T2490: the provider's --version is probed once, outside the write transactions.
test('start-all refuses a codex role at once when the provider cannot be run, writing no request (T2490)',t=>{
  const {f,io,outcome}=unstarted(t);
  f.s.run("UPDATE roles SET provider='codex' WHERE workspace_id=? AND name='builder'",f.s.ws);
  const path=process.env.PATH;process.env.PATH='/nonexistent';
  let out;try{out=startAll(f.s,io,['codex'],()=>current);}finally{process.env.PATH=path;}
  assert.deepEqual(out.map(r=>[r.role,r.started]),[['builder',false]],JSON.stringify(out));
  assert.match(out[0].reason,/codex/i);
  assert.deepEqual(outcome(),[]);
});

// T2517: a wake enrollment left open by a hand-started watcher is named before any start, not found by the generation's sidecar.
test('a start is refused, with the closing command, while the role has an open waiter enrollment (T2517)',t=>{
  const {f,ask,outcome}=unstarted(t);
  const id=f.s.event('wake-enrollment','builder','opened',{thread:'t'});
  refused(ask(),new RegExp(`open waiter enrollment E${id}.*watch-close builder --epoch ${id}`));
  assert.deepEqual(outcome(),[]);
  f.s.event('wake-enrollment','builder','closed',{epoch:id});
  json(ask());
});

// T2425 slice 3: a dead supervised Codex generation of a role in restart_roles is retired and asked to start again, at
// most three times. The fixture's provider is not Codex, so the role reads as Codex while the dead generation is found and
// as the fixture's provider again for the new start, which the round carries out under every check of a first start.
const restartEvents=f=>f.s.all("SELECT action,detail FROM events WHERE entity='supervisor-restart' ORDER BY id").map(row=>({action:row.action,...JSON.parse(row.detail)}));
const asCodex=(f,on)=>{f.s.run('UPDATE roles SET provider=? WHERE name=?',on?'codex':'claude','builder');f.s.run('UPDATE managed_workers SET provider=? WHERE role=?',on?'codex':'claude','builder');};
async function deadGeneration(t,{restart=true,enrollment,beforeExit}={}){
  const run=unstarted(t),{f,log,units,io,ask}=run;json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(run.fake.seen),'the provider started');
  if(enrollment){
    json(await run.fake.ask(1,'supervise','reconcile','--session-id','conversation-1'));
    const w=worker(f),{session_row_id:session}=f.s.get('SELECT session_row_id FROM checkout_bindings WHERE id=?',w.binding_id);
    f.s.run("UPDATE checkout_bindings SET provider='codex' WHERE id=?",w.binding_id);
    f.s.run("UPDATE sessions SET provider='codex' WHERE id=?",session);
    run.epoch=f.s.event('wake-enrollment','builder','opened',{
      session:enrollment==='other session'?session+1:session,
      thread:enrollment==='other thread'?'unrelated':w.external_id,stopGeneration:0,
    });
  }
  await beforeExit?.(run);
  const actor=f.s.actor;f.s.actor='human';
  if(restart)setWorkspaceSettings(f.s,{...workspaceSettings(f.s),restart_roles:['builder']});
  f.s.event('checkpoint','builder','saved',{format:2});f.s.actor=actor;
  const {id}=worker(f),group=units.cgroup(unitName(id,1));
  for(const pid of units.members(group).reverse())try{process.kill(pid,'SIGKILL');}catch{/* gone */}
  await until(()=>!units.members(group).length&&units.show(unitName(id,1)).active!=='active','the unit ended');
  asCodex(f,true);log.length=0;
  return {...run,id};
}

async function pendingTransfer(run,assignment){
  const {f,fake}=run;
  const {configuration_digest:digest,handled_cursor:cursor}=assignment??json(await fake.ask(1,'supervise','assignment'));
  if(!assignment)json(await fake.ask(1,'supervise','reconcile','--session-id','conversation-1'));
  json(await fake.ask(1,'progress','save','--cursor',String(cursor),'--expect','0'));
  const brief=join(fake.bin,'task-brief.json');
  writeFileSync(brief,JSON.stringify({version:1,objective:'Finish the original task',acceptance:['The recipient owns the task'],decisions:[],open_issues:[],validation:[],artifacts:[],next_action:'Continue from the saved evidence',configuration:{digest,provenance:['Supervisor assignment']},jobs:[]}));
  const request=()=>fake.ask(1,'handoff',f.task.id,'first','Take over the original task','--brief-file',brief,'--expect',String(f.s.task(f.task.id).version));
  const pending=[json(await request()),json(await request())];
  assert.equal(f.s.task(f.task.id).owner,'builder');
  return pending;
}

test('T6477 verifies retirement and transfers the task before picking different work',async t=>{
  let pending;
  const run=await deadGeneration(t,{beforeExit:async run=>{pending=await pendingTransfer(run);}});
  const {f,io,outcome,units,log}=run;
  const binding=worker(f).binding_id;
  asCodex(f,false);
  pickStart(run);
  const next=newTask(f,'Next available work',{forRole:'builder'});
  await successorRound(f.s,Date.now(),io);
  assert.equal(f.s.task(f.task.id).owner,'first',JSON.stringify(log));
  assert.equal(pendingHandoff(f.s,f.s.task(f.task.id)),false);
  assert.ok(f.s.get('SELECT released_at FROM checkout_bindings WHERE id=?',binding).released_at);
  assert.equal(worker(f),undefined,'retirement ends the dead record');
  assert.equal(outcome().at(-1).by,'finish');
  assert.equal(outcome().at(-1).task,next);
  assert.ok(!restartEvents(f).some(event=>event.action==='asked'));
  const events=f.s.all("SELECT id,action,detail FROM events WHERE entity='task-handoff' AND action IN ('superseded','finalized') ORDER BY id");
  assert.deepEqual(events.map(event=>[event.action,JSON.parse(event.detail).pending_event]),[['finalized',pending[1].id],['superseded',pending[0].id]]);
  const start=f.s.get("SELECT max(id) id FROM events WHERE entity='supervisor-start' AND action='requested'");
  assert.ok(start.id>events.at(-1).id);
  await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).action,'started',JSON.stringify(outcome()));
  assert.equal(JSON.parse(worker(f).context).task_id,next);
  assert.equal(units.started.length,2);
});

test('T6477 applies a pending task transfer instead of doing a planned same-role replacement',async t=>{
  const run=unstarted(t),{f,fake,io,ask,outcome,units,log}=run;
  json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(fake.seen),'the provider started');
  const {assignment,endWaiter,ready}=await handingOver(run,1);
  await pendingTransfer(run,assignment);
  pickStart(run);
  const next=newTask(f,'Work after a planned handoff',{forRole:'builder'});
  await endWaiter();
  for(const {id} of f.s.all("SELECT id FROM messages WHERE handover=1 ORDER BY id"))json(await fake.ask(1,'ack','M'+id));
  json(await ready());
  log.length=0;
  await successorRound(f.s,Date.now(),io);
  assert.equal(f.s.task(f.task.id).owner,'first',JSON.stringify(log));
  assert.equal(worker(f),undefined,'the ready declaration ended the first worker');
  assert.equal(units.started.length,1);
  assert.equal(outcome().at(-1).by,'finish');
  assert.equal(outcome().at(-1).task,next);
});

/** The orchestrator (first) gives the running worker's task to somebody else. */
function reassigned(f,to,askers=['first']){
  asHuman(f,()=>setWorkspaceSettings(f.s,{orchestrator:'first',handover_askers:askers}));
  const orchestrator=new Store(f.s.path,'first');orchestrator.use(f.s.workspace);
  try{return reassign(orchestrator,f.task.id,{version:f.s.task(f.task.id).version,to,reason:'Another worker has the context for this'});}finally{orchestrator.close();}
}

test('a task given to another by the orchestrator changes hands when the ready worker is retired, never before (T6781)',async t=>{
  const run=unstarted(t),{f,fake,io,ask,outcome,units,log}=run;
  json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(fake.seen),'the provider started');
  const {endWaiter,ready}=await handingOver(run,1);
  assert.match(reassigned(f,'reviewer').reassigned,/^waits/);
  assert.equal(f.s.get("SELECT count(*) n FROM messages WHERE handover=1 AND sender='first' AND body LIKE '%changes hands%'").n,1,'asked by the ordinary hand-over request');
  pickStart(run);
  const next=newTask(f,'Work after the reassignment',{forRole:'builder'});
  await endWaiter();
  for(const {id} of f.s.all("SELECT id FROM messages WHERE handover=1 ORDER BY id"))json(await fake.ask(1,'ack','M'+id));
  json(await ready());
  assert.equal(f.s.task(f.task.id).owner,'builder','one holder until it has ended');
  log.length=0;
  await successorRound(f.s,Date.now(),io);
  const task=f.s.task(f.task.id),moved=JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='reassigned'",f.task.id).detail);
  assert.deepEqual([task.owner,task.for_role,task.status],[null,'reviewer','open'],JSON.stringify(log));
  assert.match(moved.note,/Handed over by builder in brief/);assert.equal(moved.reason,'Another worker has the context for this');
  assert.equal(worker(f),undefined);assert.equal(units.started.length,1);
  assert.equal(outcome().at(-1).task,next,'and the role goes on with its own next work');
});

test('a reassigned worker is asked to hand over by the supervisor when the orchestrator may not, and only when it holds no other work (T6781)',async t=>{
  const run=unstarted(t),{f,fake,io,ask}=run;
  json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(fake.seen),'the provider started');
  await handingOver(run,1);
  const other=newTask(f,'Beside it',{forRole:'builder'});
  f.s.run("UPDATE tasks SET owner='builder',status='doing' WHERE id=?",Number(other.slice(1)));
  assert.match(reassigned(f,'reviewer',[]).reassigned,/^waits: /);
  const asks=()=>f.s.all("SELECT sender,body FROM messages WHERE handover=1 AND body LIKE '%changes hands%'");
  assert.match(mailTo(f,'builder').at(-1).body,/Do no more on it.*go on with/s);
  await successorRound(f.s,Date.now(),io);
  assert.equal(asks().length,0,'it goes on with its other task');
  f.s.run("UPDATE tasks SET status='done' WHERE id=?",Number(other.slice(1)));
  await successorRound(f.s,Date.now(),io);await successorRound(f.s,Date.now(),io);
  assert.equal(asks().length,1,'asked once');assert.notEqual(asks()[0].sender,'first');
  assert.equal(f.s.task(f.task.id).owner,'builder');
});

test('a task given to another whose worker died is not restarted on it: it changes hands with the retirement (T6781)',async t=>{
  // A brief of this checkout that was not written with the dead session's own ready is no hand-over by it.
  const run=await deadGeneration(t,{beforeExit:async run=>{await pendingTransfer(run);reassigned(run.f,null);}}),{f,io,log,units}=run;
  asCodex(f,false);
  await successorRound(f.s,Date.now(),io);
  const task=f.s.task(f.task.id);
  assert.deepEqual([task.owner,task.for_role,task.status],[null,null,'open'],JSON.stringify(log));
  assert.match(JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='reassigned'",f.task.id).detail).note,/gone without a hand-over/);
  assert.equal(worker(f),undefined);assert.equal(units.started.length,1);
  assert.ok(!restartEvents(f).some(event=>event.action==='asked'));
  assert.deepEqual(handoffEnds(f),['superseded','superseded'],'the hand-overs asked for before are closed');
});

/** A ready worker with a pending hand-over of its task and other work waiting for the role. */
async function readyToTransfer(t,{review=false}={}){
  const run=unstarted(t),{f,fake,io,ask,log}=run;
  json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(fake.seen),'the provider started');
  const {assignment,endWaiter,ready}=await handingOver(run,1);
  if(review)json(await fake.ask(1,'submit',f.task.id,'Ready for a read','--reviewer','reviewer'));
  const pending=await pendingTransfer(run,assignment);
  pickStart(run);
  const next=newTask(f,'Other work for the role',{forRole:'builder'});
  await endWaiter();
  for(const {id} of f.s.all("SELECT id FROM messages WHERE handover=1 ORDER BY id"))json(await fake.ask(1,'ack','M'+id));
  json(await ready());
  log.length=0;
  const cancel=()=>asHuman(f,()=>{for(const {id} of pending)cancelBoundHandoff(f.s,f.task.id,id,'Not to be handed over after all');});
  return {...run,next,cancel,before:f.s.task(f.task.id),old:worker(f)};
}
const handoffEnds=f=>f.s.all("SELECT action FROM events WHERE entity='task-handoff' AND action IN ('finalized','superseded','cancelled') ORDER BY id").map(e=>e.action);

for(const status of ['doing','review'])test('a hand-over cancelled between exit and retirement gives a task in '+status+' its ordinary successor (T6682)',async t=>{
  const run=await readyToTransfer(t,{review:status==='review'}),{f,io,units,log,cancel,before,old,next}=run;
  assert.equal(before.status,status);
  // The units are asked after the exit is recorded, just before the retirement's transaction.
  const show=units.show;let cancelled=false;
  units.show=unit=>{if(!cancelled&&worker(f)?.state==='exited'){cancelled=true;cancel();}return show.call(units,unit);};
  await successorRound(f.s,Date.now(),io);
  assert.ok(cancelled,JSON.stringify(log));
  assert.ok(log.some(entry=>entry.step==='handoff-withdrawn'),JSON.stringify(log));
  const now=worker(f),task=f.s.task(f.task.id);
  assert.deepEqual([now.id,now.generation,now.binding_id],[old.id,old.generation+1,old.binding_id],JSON.stringify(log));
  assert.deepEqual([task.owner,task.status,task.version],['builder',status,before.version]);
  assert.equal(JSON.parse(now.context).task_id,f.task.id);
  assert.deepEqual(handoffEnds(f),['cancelled','cancelled'],'nothing was transferred');
  assert.equal(retired(f).length,0);assert.equal(blockedRole(f.s,'builder'),false);
  assert.equal(units.started.length,2);
  assert.equal(f.s.task(next).status,'open');
  assert.equal(f.s.get('SELECT released_at FROM checkout_bindings WHERE id=?',old.binding_id).released_at,null);
});

for(const moment of ['before the last look','as the signal is logged'])test('a hand-over cancelled '+moment+' leaves the ready worker alive for its ordinary replacement (T6682)',async t=>{
  const run=await readyToTransfer(t),{f,io,fake,units,log,cancel,old}=run;
  const look=io.look??lookAt,write=io.log;let cancelled=false;
  const once=()=>{if(!cancelled){cancelled=true;cancel();}};
  if(moment==='before the last look')io.look=(...args)=>{if(worker(f)?.state==='retiring')once();return look(...args);};
  else io.log=entry=>{write(entry);if(entry.step==='signal')once();};
  await successorRound(f.s,Date.now(),io);
  assert.ok(cancelled,JSON.stringify(log));
  assert.equal(fake.termed(1),false,'no signal');
  assert.deepEqual([worker(f).state,worker(f).generation],['ready',old.generation],JSON.stringify(log));
  assert.equal(blockedRole(f.s,'builder'),false);
  delete io.look;io.log=write;
  await successorRound(f.s,Date.now()+1000,io);
  assert.equal(worker(f).generation,old.generation+1,JSON.stringify(log));
  assert.equal(f.s.task(f.task.id).owner,'builder');
  assert.equal(units.started.length,2);
});

test('a STOP beside the cancelled hand-over starts nothing and keeps the record (T6682)',async t=>{
  const run=await readyToTransfer(t),{f,io,units,log,cancel,old}=run;
  const show=units.show;let cancelled=false;
  units.show=unit=>{if(!cancelled&&worker(f)?.state==='exited'){cancelled=true;cancel();writeFileSync(workspaceSettings(f.s).stop_file,'');}return show.call(units,unit);};
  await successorRound(f.s,Date.now(),io);
  assert.ok(cancelled,JSON.stringify(log));
  assert.deepEqual([worker(f).id,worker(f).generation],[old.id,old.generation]);
  assert.equal(units.started.length,1);
  assert.equal(blockedRole(f.s,'builder'),true,'a human is told');
  assert.equal(f.s.task(f.task.id).owner,'builder');
});

test('T6477 refuses a stale transfer and lets a human cancel exact requests',async t=>{
  let pending;
  const run=await deadGeneration(t,{beforeExit:async run=>{pending=await pendingTransfer(run);}});
  const {f,io,outcome,log}=run;
  asCodex(f,false);
  pickStart(run);
  const binding=worker(f).binding_id;
  taskSet(f,f.task.id,'priority',12);
  await successorRound(f.s,Date.now(),io);
  assert.equal(f.s.task(f.task.id).owner,'builder');
  assert.equal(worker(f).binding_id,binding);
  assert.equal(f.s.get('SELECT released_at FROM checkout_bindings WHERE id=?',binding).released_at,null);
  assert.equal(outcome().at(-1).action,'started','no second start is requested');
  assert.match(log.find(entry=>entry.event==='restart')?.reason??'',/pending handoff E\d+.*task version changed/);
  assert.equal(blockedRole(f.s,'builder'),true);
  const cancel=(actor,event)=>{
    const result=spawnSync(process.execPath,[resolve('bin/sassato.js'),'brief','cancel-handoff',f.task.id,event,'--reason','Obsolete transfer','--as',actor,'--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db},encoding:'utf8'});
    return {code:result.status,out:result.stdout,err:result.stderr};
  };
  const version=f.s.task(f.task.id).version;
  refused(cancel('reviewer',pending[0].id),/current owner who requested this handoff or a human/);
  assert.equal(json(cancel('human',pending[0].id)).pending_event,pending[0].id);
  assert.ok(pendingHandoff(f.s,f.s.task(f.task.id)),'the second request remains pending');
  refused(cancel('human',pending[0].id),/no pending bound handoff/);
  assert.equal(json(cancel('human',pending[1].id)).pending_event,pending[1].id);
  assert.equal(pendingHandoff(f.s,f.s.task(f.task.id)),false);
  assert.equal(f.s.task(f.task.id).version,version);
  assert.equal(f.s.task(f.task.id).owner,'builder');
  assert.equal(worker(f).binding_id,binding);
});

const lastWake=f=>f.s.get("SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id='builder' ORDER BY id DESC LIMIT 1",f.s.ws);

test('restart closes the dead generation’s own waiter enrollment in the retirement transaction',async t=>{
  const {f,io,epoch,outcome}=await deadGeneration(t,{enrollment:'own'});
  await successorRound(f.s,Date.now(),io);
  assert.equal(lastWake(f).action,'closed');
  assert.equal(JSON.parse(lastWake(f).detail).epoch,epoch);
  assert.equal(worker(f),undefined);
  assert.equal(outcome().at(-1).by,'restart');
});

for(const enrollment of ['other thread','other session'])test('restart preserves both worker and waiter for '+enrollment,async t=>{
  const {f,io,epoch,id,log}=await deadGeneration(t,{enrollment});
  await successorRound(f.s,Date.now(),io);
  assert.equal(lastWake(f).id,epoch);
  assert.equal(worker(f).id,id);
  assert.equal(retired(f).length,0);
  assert.equal(restartEvents(f).length,0);
  assert.match(log.find(e=>e.event==='restart').reason,/cannot be attributed/);
});

test('a dead Codex generation of a role in restart_roles is retired and started again, and each step is logged',async t=>{
  const run=await deadGeneration(t),{f,log,io,outcome,id}=run;
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));
  const said=retired(f).map(r=>JSON.parse(r.detail));assert.equal(said.length,1);assert.equal(said[0].by,'restart');assert.equal(said[0].worker_id,id);
  assert.deepEqual(restartEvents(f).map(e=>[e.action,e.try]),[['asked',1]]);
  assert.deepEqual(log.filter(e=>e.event==='restart').map(e=>e.step),['asked'],JSON.stringify(log));
  const asked=outcome().at(-1);assert.equal(asked.action,'requested');assert.equal(asked.by,'restart');assert.equal(asked.task,f.task.id);
  assert.equal(blockedRole(f.s,'builder'),false);
  // The round carries a restart out only for a role still Codex and in restart_roles: here it no longer is Codex, so the
  // request ends refused and the role is blocked and told. (A real Codex start is a trial's, not this fixture's.)
  asCodex(f,false);log.length=0;
  await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).action,'refused',JSON.stringify(log));assert.match(outcome().at(-1).reason,/no longer in restart_roles or whose provider changed/);
  assert.equal(worker(f),undefined);assert.equal(blockedRole(f.s,'builder'),true);
});

test("a worker proven gone is retired and started again beside another role's scoped job, and waits for any other job (T6554)",async t=>{
  for(const [name,over,goes] of [['a separate job',{},true],['a job without a scope of its own',{scoped_worker_id:null},false]])await t.test(name,async t=>{
    const {f,log,io,outcome}=await deadGeneration(t);asCodex(f,false);
    const running=separateJob(t,f,over);
    await successorRound(f.s,Date.now(),io);
    if(!goes){
      assert.match(log.find(e=>e.event==='restart').reason,/job inventory/);
      assert.ok(worker(f));return assert.equal(blockedRole(f.s,'builder'),false);
    }
    assert.equal(outcome().at(-1).by,'restart',JSON.stringify(log));
    await successorRound(f.s,Date.now(),io);
    assert.equal(outcome().at(-1).action,'started',JSON.stringify(outcome()));
    assert.equal(running.row().status,'running');assert.equal(running.runner.exitCode,null);
  });
  await t.test('a job whose runner dies while the generation is looked at',async t=>{
    const {f,log,io,units,outcome}=await deadGeneration(t);asCodex(f,false);
    const running=separateJob(t,f),members=units.members;let killed=false;
    units.members=group=>{if(!killed){killed=true;process.kill(running.runner.pid,'SIGKILL');execFileSync('sleep',['0.3']);}return members(group);};
    t.after(()=>{units.members=members;});
    await successorRound(f.s,Date.now(),io);
    assert.equal(killed,true);assert.match(log.find(e=>e.event==='restart').reason,/job inventory blocks/,JSON.stringify(log));
    assert.ok(worker(f));assert.equal(blockedRole(f.s,'builder'),false);
    running.set({status:'done'});
    await successorRound(f.s,Date.now(),io);
    assert.equal(outcome().at(-1).by,'restart',JSON.stringify(log));
  });
  await t.test('a separate job beside a generation resumed after a suspension',async t=>{
    const {f,log,io}=await deadGeneration(t);asCodex(f,false);separateJob(t,f);
    f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.resumed_from_suspension',json('true')) WHERE worker_id=?",worker(f).id);
    await successorRound(f.s,Date.now(),io);
    assert.match(log.find(e=>e.event==='restart').reason,/job inventory/,JSON.stringify(log));
    assert.ok(worker(f));assert.equal(blockedRole(f.s,'builder'),false);
  });
});

test('an enrolled dead Claude worker starts again with the same provider',async t=>{
  const {f,io,outcome,units}=await deadGeneration(t);
  asCodex(f,false);
  await successorRound(f.s,Date.now(),io);
  const request=outcome().at(-1);
  assert.equal(request.by,'restart');
  assert.equal(request.provider,'claude');
  assert.equal(request.task,f.task.id);
  assert.deepEqual([...placesTaken(f.s)],['builder'],'the restart has the place of the dead generation (T4726)');

  await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).action,'started',JSON.stringify(outcome()));
  assert.equal(worker(f).provider,'claude');
  assert.equal(units.started.length,2);
});

test('a STOP that comes while a dead generation is looked at stands the restart down, unblocked, and nothing is retired',async t=>{
  const {f,log,io,units,epoch}=await deadGeneration(t,{enrollment:'own'});
  // The STOP comes after the round's own check, while the retirement reads the units: only the check in its transaction sees it.
  const members=units.members;let stopped=false;
  units.members=group=>{if(!stopped){stopped=true;f.s.run("INSERT INTO stop_requests(workspace_id,role,requested_at,requested_by) VALUES(?,'builder',datetime('now'),'human')",f.s.ws);}return members(group);};
  t.after(()=>{units.members=members;});
  await successorRound(f.s,Date.now(),io);
  assert.equal(lastWake(f).id,epoch,'the enrollment close rolled back');
  assert.equal(stopped,true,JSON.stringify(log));assert.match(log.find(e=>e.event==='restart')?.reason??'',/A STOP came/,JSON.stringify(log));
  assert.equal(restartEvents(f).length,0);
  assert.equal(log.some(e=>e.event==='restart'&&e.step==='asked'),false,JSON.stringify(log));
  assert.ok(worker(f));assert.equal(retired(f).length,0);assert.equal(blockedRole(f.s,'builder'),false);
});

test('a restart waits five minutes after the last try, and after three tries the role is blocked and told',async t=>{
  const {f,log,io}=await deadGeneration(t);
  f.s.event('supervisor-restart','builder','asked',{try:1});
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.find(e=>e.event==='restart')?.step,'waiting',JSON.stringify(log));assert.ok(worker(f));assert.equal(retired(f).length,0);
  // Events are not rewritten: the round is run as if ten minutes later.
  f.s.event('supervisor-restart','builder','asked',{try:2});f.s.event('supervisor-restart','builder','asked',{try:3});
  log.length=0;await successorRound(f.s,Date.now()+10*60_000,io);
  assert.equal(log.find(e=>e.event==='restart')?.step,'gave-up',JSON.stringify(log));
  assert.equal(blockedRole(f.s,'builder'),true);assert.equal(log.find(e=>e.step==='blocked')?.phase,'restart gave up');
  assert.ok(worker(f));assert.equal(retired(f).length,0);assert.equal(mailTo(f,'first').length+mailTo(f,'second').length>0,true);
});

// T3785: after a reboot a worker goes on with the task it holds, not only with the one it was launched on.
const give=(f,title,status,priority,more={})=>{const id=newTask(f,title,{owner:'builder',priority,...more});taskSet(f,id,'status',status);return id;};
const done=f=>taskSet(f,f.task.id,'status','done');
const toldOf=f=>mailTo(f,'first').length+mailTo(f,'second').length;

test('a dead generation whose launch task is done starts again on the task its role holds, in the same checkout (T3785)',async t=>{
  const {f,log,io,outcome,units}=await deadGeneration(t);asCodex(f,false);done(f);
  const held=give(f,'Later work','review',5);
  await successorRound(f.s,Date.now(),io);
  const asked=outcome().at(-1);
  assert.deepEqual([asked.action,asked.by,asked.task,asked.checkout],['requested','restart',held,f.checkout.checkout_id],JSON.stringify(log));
  assert.match(log.find(e=>e.step==='asked').reason,new RegExp(`restart 1 of 3, on ${held}: its launch task ${f.task.id} moved on`));
  const before=units.started.length;await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).action,'started',JSON.stringify(outcome()));assert.equal(units.started.length,before+1);
  assert.equal(JSON.parse(worker(f).context).task_id,held);assert.equal(blockedRole(f.s,'builder'),false);
});

test('of several held tasks a restart takes the launch task, then doing before review, priority, and an open one last (T3785)',async t=>{
  for(const [name,arrange] of [
    ['the launch task in progress',f=>{give(f,'More urgent','doing',9);return f.task.id;}],
    ['doing before review',f=>{done(f);give(f,'In review','review',9);give(f,'Less urgent','doing',1);return give(f,'More urgent','doing',3);}],
    ['an open one last',f=>{done(f);give(f,'Waiting','blocked',9);give(f,'For a person','doing',9);taskSet(f,'T'+f.s.get("SELECT id FROM tasks WHERE title='For a person'").id,'human_only',1);return give(f,'Next assigned','open',1);}],
  ])await t.test(name,async t=>{
    const {f,log,io,outcome}=await deadGeneration(t),want=arrange(f);
    await successorRound(f.s,Date.now(),io);
    assert.equal(outcome().at(-1).action,'requested',JSON.stringify(log));assert.equal(outcome().at(-1).task,want);
  });
});

test('a dead generation of a role that holds nothing is retired with no start, block or mail, whatever its tries (T3785)',async t=>{
  const {f,log,io,outcome,id}=await deadGeneration(t);done(f);give(f,'Waiting','blocked',9);
  const mails=toldOf(f),asks=outcome().length;
  for(const n of [1,2,3])f.s.event('supervisor-restart','builder','asked',{try:n});
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f),undefined,JSON.stringify(log));assert.equal(JSON.parse(retired(f)[0].detail).worker_id,id);
  assert.equal(restartEvents(f).at(-1).action,'retired-idle');assert.equal(log.find(e=>e.event==='restart').step,'retired-idle');
  assert.equal(outcome().length,asks);assert.equal(blockedRole(f.s,'builder'),false);assert.equal(toldOf(f),mails);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='blocked'),false,JSON.stringify(log));assert.equal(toldOf(f),mails);
});

test('a restart whose checkout cannot be read is refused and told, and the record stays (T3785)',async t=>{
  const {f,log,io}=await deadGeneration(t);done(f);give(f,'Later work','doing',5);
  f.s.run("UPDATE registry_checkouts SET fingerprint='replaced' WHERE id=?",f.checkout.checkout_id);
  await successorRound(f.s,Date.now(),io);
  assert.match(log.find(e=>e.event==='restart')?.reason??'',/its checkout cannot be read: Checkout identity changed/,JSON.stringify(log));
  assert.equal(log.find(e=>e.step==='blocked')?.phase,'restart refused');assert.ok(worker(f));assert.equal(retired(f).length,0);
});

test('a task that changes while the dead generation is looked at leaves it for the next round (T3785)',async t=>{
  for(const [name,arrange,alter,next] of [
    ['work arrives',()=>{},f=>give(f,'Just arrived','doing',5),'asked'],
    ['the held task closes',f=>give(f,'Later work','doing',5),(f,held)=>taskSet(f,held,'status','done'),'retired-idle'],
  ])await t.test(name,async t=>{
    const {f,log,io,units}=await deadGeneration(t);done(f);
    const held=arrange(f),members=units.members;let altered=false;
    units.members=group=>{if(!altered){altered=true;alter(f,held);}return members(group);};
    await successorRound(f.s,Date.now(),io);units.members=members;
    assert.equal(altered,true);assert.match(log.find(e=>e.event==='restart').reason,/tasks of the role changed/,JSON.stringify(log));
    assert.ok(worker(f));assert.equal(retired(f).length,0);assert.equal(blockedRole(f.s,'builder'),false);assert.equal(restartEvents(f).length,0);
    log.length=0;await successorRound(f.s,Date.now(),io);
    assert.equal(log.find(e=>e.event==='restart').step,next,JSON.stringify(log));assert.equal(worker(f),undefined);
  });
});

test('a dead generation of a role outside restart_roles is blocked and not started again',async t=>{
  await t.test('not in restart_roles',async t=>{
    const {f,log,io}=await deadGeneration(t,{restart:false});
    await successorRound(f.s,Date.now(),io);
    assert.equal(log.find(e=>e.step==='blocked')?.phase,'found dead',JSON.stringify(log));assert.equal(restartEvents(f).length,0);assert.ok(worker(f));
  });
});

test('a restart whose new start is refused blocks the role and tells',async t=>{
  const {f,log,io,outcome}=await deadGeneration(t);
  await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).by,'restart');
  // Still Codex, with a Codex too old to start: the round refuses the start, and says so.
  const bin=mkdtempSync(join(tmpdir(),'sas-oldcodex-')),path=process.env.PATH;
  writeFileSync(join(bin,'codex'),'#!/bin/sh\necho "codex-cli 0.1.0"\n',{mode:0o755});
  process.env.PATH=`${bin}:${path}`;t.after(()=>{process.env.PATH=path;rmSync(bin,{recursive:true,force:true});});
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(outcome().at(-1).action,'refused',JSON.stringify(log));
  assert.equal(blockedRole(f.s,'builder'),true);assert.equal(log.find(e=>e.step==='blocked')?.phase,'restart refused');
});

test('restart_roles lists only roles in real_roles, and follows real_roles when it shrinks',t=>{
  const {f}=unstarted(t);f.s.actor='human';
  assert.throws(()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),restart_roles:['first']}),/restart_roles lists only roles in real_roles/);
  setWorkspaceSettings(f.s,{...workspaceSettings(f.s),restart_roles:['builder']});
  assert.deepEqual(workspaceSettings(f.s).restart_roles,['builder']);
});

test('a generation that worked an hour gives the role its tries back',async t=>{
  const {f,log,io}=await deadGeneration(t);
  for(const n of [1,2,3])f.s.event('supervisor-restart','builder','asked',{try:n});
  f.s.run('UPDATE managed_transitions SET bootstrap_released_at=? WHERE worker_id=?',new Date(Date.now()-2*3600_000).toISOString(),worker(f).id);
  // The role's own last write, as its generation made it before it died.
  f.s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'note','builder','builder','written','{}',?)",f.s.ws,new Date().toISOString());
  await successorRound(f.s,Date.now()+10*60_000,io);
  assert.deepEqual(log.filter(e=>e.event==='restart').map(e=>e.step),['tries-reset','asked'],JSON.stringify(log));
  assert.equal(restartEvents(f).at(-1).try,1);assert.equal(blockedRole(f.s,'builder'),false);
});

// T2425 slice 3 B: a live supervised Codex generation of a role in end_silent_roles, silent past an unanswered ping and half
// an hour, is ended by TERM; the next round finds it dead and the restart asks for a new start. The look is the test's.
const silentLook=(f,over={})=>(s,role,now,locks)=>({...lookAt(s,role,now,locks),session:'running',tasks:1,ready:1,unread:0,jobs:0,ping:'overdue',missed:2,nudged:true,stop:false,quiet:false,silent_enough:true,last_write:null,...over});
async function runningGeneration(t,{silentEnd=true,withWatcher=false}={}){
  const run=unstarted(t),{f,log,units,io,ask}=run;
  if(withWatcher){
    // Stand-ins started by the provider in its own session. The script lives outside this build.
    const old=join(run.fake.bin,'older','dist'),provider=join(run.fake.bin,'claude');
    const readyProgram=name=>`require('node:fs').writeFileSync(${JSON.stringify(join(run.fake.bin,name))},'ready');setTimeout(()=>{},60000);`;
    mkdirSync(old,{recursive:true});
    writeFileSync(join(old,'supervised-watch.js'),readyProgram('watcher-ready'));
    writeFileSync(provider,readFileSync(provider,'utf8')+`
const spawn=require('node:child_process').spawn;
const server=spawn(process.execPath,['-e',${JSON.stringify(readyProgram('server-ready'))}],{stdio:'ignore'});
const watcher=spawn(process.execPath,[box+'/older/dist/supervised-watch.js'],{stdio:'ignore',env:{...process.env,SASSATO_CODEX_SERVER_PID:String(server.pid)}});
fs.writeFileSync(box+'/helpers',JSON.stringify([server.pid,watcher.pid]));
`);
    f.s.event('supervisor-start','builder','requested',{task:f.task.id,checkout:f.checkout.checkout_id,by:'service-start'});
  }else json(ask());
  await successorRound(f.s,Date.now(),io);
  await until(()=>existsSync(run.fake.seen),'the provider started');
  json(await run.fake.ask(1,'supervise','assignment'));json(await run.fake.ask(1,'supervise','reconcile','--session-id','conversation-1'));
  await until(()=>worker(f).state==='running','the generation running');
  const actor=f.s.actor;f.s.actor='human';
  setWorkspaceSettings(f.s,{...workspaceSettings(f.s),restart_roles:['builder'],...(silentEnd?{end_silent_roles:['builder']}:{})});
  f.s.event('checkpoint','builder','saved',{format:2});f.s.actor=actor;
  f.s.run('UPDATE managed_transitions SET bootstrap_released_at=? WHERE worker_id=?',new Date(Date.now()-2*3600_000).toISOString(),worker(f).id);
  asCodex(f,true);log.length=0;
  return {...run,id:worker(f).id,pid:worker(f).pid,process_start:worker(f).process_start};
}

test('a silent Codex generation in end_silent_roles with a gone waiter is ended and restarted',async t=>{
  const run=await runningGeneration(t),{f,log,io,id,pid,process_start}=run;
  io.look=silentLook(f,{waiter:'gone'});
  await successorRound(f.s,Date.now(),io);
  assert.deepEqual(log.filter(e=>e.event==='restart').map(e=>e.step).filter(s=>s!=='tries-reset'),['signal','ended-silent','asked'],JSON.stringify(log));
  const { evidence } = log.find(e=>e.step==='signal');
  const leader = evidence.processes.find(p=>p.pid===pid);
  assert.match(leader.state,/^[A-Z]$/);
  assert.ok(leader.age_seconds >= 0);
  assert.ok(leader.cpu_ticks_delta >= 0);
  assert.ok(Object.hasOwn(evidence,'last_write') && Object.hasOwn(evidence,'last_beat') && Object.hasOwn(evidence,'last_ping'));
  const request = openStart(f.s,'builder');
  assert.ok(Number.isInteger(request.silent_record));
  startOutcome(f.s,'builder',io,request,'started',{worker_id:'replacement'});
  assert.equal(run.outcome().at(-1).action,'started');
  assert.equal(openStart(f.s,'builder'),undefined);
  const issue = f.s.get("SELECT id,status FROM tasks WHERE title LIKE 'Feedback (issue): builder generation%'");
  assert.equal(issue.status,'blocked');
  const note = f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='note'",'T'+issue.id);
  assert.deepEqual(JSON.parse(JSON.parse(note.detail).note).evidence,evidence);
  assert.equal(positivelyGone(pid,process_start),true);
  // It ran two hours before it fell silent: its tries are back, and this is try 1.
  assert.deepEqual(restartEvents(f).map(e=>e.action),['ending-silent','ended-silent','tries-reset','asked']);
  assert.equal(worker(f),undefined);assert.equal(retired(f).map(r=>JSON.parse(r.detail))[0].worker_id,id);
});

test('a silent generation that holds a parked task is ended, and one whose task changes at the signal is not (T5985)',async t=>{
  for(const [label,change,step] of [['a parked task',false,'ended-silent'],['a changed one',true,'back to running']])await t.test(label,async t=>{
    const {f,log,io}=await runningGeneration(t);io.look=silentLook(f);
    const n=f.s.run("INSERT INTO tasks(workspace_id,title,body,owner,status,priority,creator,created_at,updated_at) VALUES(?,'Parked','','builder','blocked',0,'human',?,?)",f.s.ws,new Date().toISOString(),new Date().toISOString()).lastInsertRowid;
    if(change)atSignal(io,()=>f.s.run("UPDATE tasks SET status='open' WHERE id=?",n));
    await successorRound(f.s,Date.now(),io);
    assert.ok(log.some(e=>e.step===step),JSON.stringify(log));
    assert.equal(f.s.get('SELECT status,owner FROM tasks WHERE id=?',n).status,change?'open':'blocked');
  });
});

test('a silent generation whose role leaves end_silent_roles at the signal is not ended (T7082)',async t=>{
  const {f,log,io,pid,process_start}=await runningGeneration(t);io.look=silentLook(f);
  atSignal(io,()=>asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),end_silent_roles:[]})));
  await successorRound(f.s,Date.now(),io);
  assert.ok(log.some(e=>e.step==='back to running'&&/Permission to end a silent worker removed/.test(e.reason)),JSON.stringify(log));
  assert.equal(worker(f).state,'running');assert.equal(positivelyGone(pid,process_start),false);
});

test('a silent generation with a watcher from an older install retires and requests its replacement',async t=>{
  const {fake,f,io,log,pid,process_start,outcome}=await runningGeneration(t,{withWatcher:true});
  await until(()=>['server-ready','watcher-ready'].every(name=>existsSync(join(fake.bin,name))),'the server and older watcher finished starting');
  const [server,watcher]=JSON.parse(readFileSync(join(fake.bin,'helpers'),'utf8'));
  const recorded={pid:server,start:processIdentity(server)},watchStart=processIdentity(watcher);
  assert.ok(recorded.start&&watchStart);
  f.s.run("UPDATE managed_transitions SET payload=json_set(payload,'$.codex_app_server',json(?)) WHERE worker_id=? AND generation=1 AND bootstrap_pid IS NOT NULL",JSON.stringify(recorded),worker(f).id);
  io.look=silentLook(f);
  await successorRound(f.s,Date.now(),io);
  assert.ok(log.some(e=>e.step==='ended-silent'),JSON.stringify(log));
  assert.ok(positivelyGone(pid,process_start)&&positivelyGone(server,recorded.start)&&positivelyGone(watcher,watchStart));
  const request=openStart(f.s,'builder');
  assert.ok(Number.isInteger(request.silent_record));
  // As in the silent restart fixture above, stand in for the provider's successful start.
  startOutcome(f.s,'builder',io,request,'started',{worker_id:'replacement'});
  assert.equal(outcome().at(-1).action,'started');
  assert.equal(openStart(f.s,'builder'),undefined);
});

test('a failed silent restart report leaves the started outcome and the captured evidence',t=>{
  const {f,log,io,outcome}=unstarted(t),evidence={last_ping:'unanswered'};
  const silent_record=f.s.event('supervisor-restart','builder','ending-silent',{generation:1,evidence});
  const id=f.s.event('supervisor-start','builder','requested',{task:f.task.id,checkout:f.checkout.checkout_id,by:'restart',silent_record});
  f.s.run("CREATE TRIGGER reject_report_note BEFORE INSERT ON events WHEN NEW.entity='task' AND NEW.action='note' BEGIN SELECT RAISE(ABORT,'report note refused'); END");
  startOutcome(f.s,'builder',io,openStart(f.s,'builder'),'started',{worker_id:'replacement'});
  assert.deepEqual(outcome().at(-1),{action:'started',request:id,worker_id:'replacement'});
  assert.equal(openStart(f.s,'builder'),undefined);
  assert.equal(f.s.get("SELECT id FROM tasks WHERE title LIKE 'Feedback (issue): builder generation%'"),undefined);
  assert.deepEqual(restartEvents(f)[0].evidence,evidence);
  assert.match(log.find(entry=>entry.step==='report-failed').reason,/report note refused/);
});

test('a silent generation is not ended outside end_silent_roles, nor while its ping is only pending, nor during a protected job',async t=>{
  for(const [label,arrange] of [
    ['not in end_silent_roles',async t=>{const run=await runningGeneration(t,{silentEnd:false});run.io.look=silentLook(run.f);return run;}],
    ['ping pending',async t=>{const run=await runningGeneration(t);run.io.look=silentLook(run.f,{ping:'pending'});return run;}],
    ['one unanswered ping',async t=>{const run=await runningGeneration(t);run.io.look=silentLook(run.f,{missed:1});return run;}],
    ['a ping no wake has given it',async t=>{const run=await runningGeneration(t);run.io.look=silentLook(run.f,{missed:0,unseen:new Date().toISOString()});return run;}],
    ['wrote within half an hour',async t=>{const run=await runningGeneration(t);run.io.look=silentLook(run.f,{last_write:new Date().toISOString()});return run;}],
    ['a held gate lock',async t=>{const run=await runningGeneration(t);run.io.look=silentLook(run.f);
      const holder=spawn('flock',['--exclusive',run.io.locks[0],process.execPath,'-e','process.stdout.write("held");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore'],detached:true});
      t.after(()=>{try{process.kill(-holder.pid,'SIGKILL');}catch{/* gone */}});await once(holder.stdout,'data');return run;}],
  ])await t.test(label,async t=>{
    const {f,log,io,pid,process_start}=await arrange(t);
    await successorRound(f.s,Date.now(),io);
    assert.equal(log.some(e=>e.step==='signal'),false,JSON.stringify(log));assert.equal(positivelyGone(pid,process_start),false);
    assert.equal(restartEvents(f).length,0);assert.equal(blockedRole(f.s,'builder'),false);
  });
});

test('a silent generation whose guard refuses before the signal goes back to running and is not ended',async t=>{
  const {f,log,io,pid,process_start}=await runningGeneration(t);io.look=silentLook(f);
  // A job that comes at the signal: the guard just before it refuses. One on record earlier stands the round down (T6554).
  atSignal(io,()=>job(f));
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='signal'),true,JSON.stringify(log));
  assert.equal(log.some(e=>e.step==='back to running'),true,JSON.stringify(log));
  assert.equal(worker(f).state,'running');assert.equal(positivelyGone(pid,process_start),false);
});

test('a silent generation that writes while its tree is read is not frozen and not ended',async t=>{
  const {f,log,io,units,pid,process_start}=await runningGeneration(t);io.look=silentLook(f);
  // The write lands while the round reads the units, after the silence was read and before the record is frozen.
  const members=units.members;let once=false;
  units.members=unit=>{if(!once){once=true;f.s.run("INSERT INTO events(workspace_id,actor,entity,entity_id,action,detail,created_at) VALUES(?,?,?,?,?,?,?)",f.s.ws,'builder','task','T1','noted','{}',new Date().toISOString());}return members(unit);};
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.find(e=>e.event==='restart')?.step,'stand-down',JSON.stringify(log));assert.match(log.find(e=>e.event==='restart').reason,/wrote/);
  assert.equal(worker(f).state,'running');assert.equal(positivelyGone(pid,process_start),false);assert.equal(restartEvents(f).length,0);
});

test('an ending cut off by a crash after the freeze goes back to running while the process lives, and restarts once it is gone',async t=>{
  const {f,log,io,id,pid,process_start}=await runningGeneration(t);
  // What a crash leaves: frozen, the ending begun, no end recorded.
  f.s.run("UPDATE managed_workers SET state='retiring' WHERE id=?",id);
  f.s.event('supervisor-restart','builder','ending-silent',{role:'builder',worker_id:id,generation:1});
  await successorRound(f.s,Date.now(),io);
  assert.equal(log.find(e=>e.event==='restart')?.step,'back to running',JSON.stringify(log));assert.equal(worker(f).state,'running');
  // Cut again, and this time the TERM had gone: the process ends, and the restart takes over.
  f.s.run("UPDATE managed_workers SET state='retiring' WHERE id=?",id);
  f.s.event('supervisor-restart','builder','ending-silent',{role:'builder',worker_id:id,generation:1});
  process.kill(pid,'SIGTERM');await until(()=>positivelyGone(pid,process_start),'the process gone');
  // While the terminal holder still lives a round waits, ending nothing; once it has ended the restart takes over.
  for(let i=0;i<20;i++){log.length=0;await successorRound(f.s,Date.now(),io);if(!log.some(e=>e.step==='waiting'))break;
    assert.equal(restartEvents(f).at(-1).action,'ending-silent');await new Promise(r=>setTimeout(r,500));}
  assert.deepEqual(log.filter(e=>e.event==='restart').map(e=>e.step).filter(s=>s!=='tries-reset'),['ended-silent','asked'],JSON.stringify(log));
  assert.equal(worker(f),undefined);
});

test('an ending cut off after ended-silent, before the restart, is still finished by the next round',async t=>{
  const {f,log,io,id,pid,process_start}=await runningGeneration(t);
  f.s.run("UPDATE managed_workers SET state='retiring' WHERE id=?",id);
  f.s.event('supervisor-restart','builder','ending-silent',{role:'builder',worker_id:id,generation:1});
  process.kill(pid,'SIGTERM');await until(()=>positivelyGone(pid,process_start),'the process gone');
  f.s.event('supervisor-restart','builder','ended-silent',{role:'builder',worker_id:id,generation:1});
  for(let i=0;i<20;i++){log.length=0;await successorRound(f.s,Date.now(),io);if(!log.some(e=>e.step==='waiting'))break;await new Promise(r=>setTimeout(r,500));}
  assert.equal(log.filter(e=>e.event==='restart').at(-1)?.step,'asked',JSON.stringify(log));assert.equal(worker(f),undefined);
  assert.equal(restartEvents(f).filter(e=>e.action==='ended-silent').length,1);
});

test('end_silent_roles lists only roles in restart_roles',t=>{
  const {f}=unstarted(t);f.s.actor='human';f.s.run("UPDATE roles SET provider='claude' WHERE name='builder'");
  setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:['builder']});
  assert.throws(()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),end_silent_roles:['builder']}),/end_silent_roles lists only roles in restart_roles/);
  setWorkspaceSettings(f.s,{...workspaceSettings(f.s),restart_roles:['builder'],end_silent_roles:['builder']});
  assert.deepEqual(workspaceSettings(f.s).end_silent_roles,['builder']);
});

test('two sleep gaps leave the same live generation in place with a fresh ping each time', async t => {
  const { f, io, log, id, pid } = await runningGeneration(t);
  let now = Date.now();
  io.clock = {previous:now, interval:60000};
  io.look = (...args) => silentLook(f, {ping:lookAt(...args).ping, checkpoint_minutes:5, stalled_task:null})(...args);
  const seen = new Set();
  for (let i=0; i<3; i++) {
    const result = runRound(f.s,now,io).find(row=>row.role==='builder');
    assert.equal(result.decision.verdict,'nudge');
    const ping = f.s.get("SELECT * FROM supervisor_pings WHERE role='builder' ORDER BY rowid DESC LIMIT 1");
    assert.equal(ping.generation,1);
    assert.equal(Date.parse(ping.deadline),now+900000);
    seen.add(ping.nonce);
    await successorRound(f.s,now,io);
    assert.equal(worker(f).id,id);
    assert.equal(worker(f).pid,pid);
    assert.equal(worker(f).state,'running');
    assert.equal(openStart(f.s,'builder'),undefined);
    now += 3600000;
  }
  assert.equal(seen.size,3);
  assert.ok(!log.some(e=>e.step==='signal'));
});

test('resume between sleep observation and actuation cannot end a stopped generation (T4097)', async t => {
  const { f, io, log, id, pid } = await runningGeneration(t);
  let now = Date.now();
  io.clock = {previous:now, interval:60000};
  io.look = (...args) => silentLook(f, {ping:lookAt(...args).ping, checkpoint_minutes:5, stalled_task:null})(...args);
  const round = () => runRound(f.s,now,io).find(row=>row.role==='builder')?.decision.verdict;
  assert.equal(round(),'nudge');
  asHuman(f,()=>requestStop(f.s,['builder']));
  now += 3600000;
  round();
  asHuman(f,()=>resumeWork(f.s,['builder']));
  await successorRound(f.s,now,io);
  now += 60000;
  assert.equal(round(),'nudge');
  await successorRound(f.s,now,io);
  assert.equal(worker(f).id,id);
  assert.equal(worker(f).pid,pid);
  assert.equal(worker(f).state,'running');
  assert.ok(!log.some(e=>e.step==='signal'));
});

test('a dead orchestrator that holds no task is blocked and told, never retired in silence (T4728)',async t=>{
  const {f,log,io,outcome,id}=await deadGeneration(t);done(f);
  asHuman(f,()=>setWorkspaceSettings(f.s,{orchestrator:'builder'}));
  const mails=toldOf(f),asks=outcome().length;
  await successorRound(f.s,Date.now(),io);
  assert.equal(worker(f)?.id,id,JSON.stringify(log));assert.equal(outcome().length,asks);
  assert.equal(blockedRole(f.s,'builder'),true);assert.equal(toldOf(f),mails+2,'the first two of the chain, as any block');
  assert.match(JSON.stringify(log),/holds no task to be started on/);
  await successorRound(f.s,Date.now(),io);assert.equal(toldOf(f),mails+2,'once');
});
