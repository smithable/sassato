import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import fs, { copyFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { processIdentity, setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { awaitingVerification, fenced, installFence, publishRecord, publishRelease, readRelease, releaseWait, supervisorUnit, verifyRelease } from '../dist/supervisor-release.js';
import { checkInstallOperator, finishSupervisorInstall, restartBlockers } from '../dist/supervisor-install.js';
import { getSupervisorPolicy } from '../dist/supervisor-policy.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { START, openStart } from '../dist/supervisor-start.js';

function setup(t) {
  const f=fixture(t), {s,dir}=f;
  f.lock.close(); f.maintenance.close();
  const stop=join(dir,'STOP'), lock=join(dir,'protected.lock');
  writeFileSync(lock,'');
  s.actor='human';
  setWorkspaceSettings(s,{stop_file:stop,busy_checks:[{name:'protected',type:'flock',path:lock}]});
  s.actor='reviewer';
  const root=join(dir,'release'), commit='a'.repeat(40);
  mkdirSync(join(root,'dist'),{recursive:true});
  for(const name of ['build-info.json','supervised-bootstrap.js','supervisor-unit-bootstrap.js'])
    copyFileSync(join('dist',name),join(root,'dist',name));
  writeFileSync(join(root,'INSTALLED_COMMIT'),commit);
  const release=readRelease(root);
  let pid=100, restarts=0;
  const group='/fixture/'+supervisorUnit;
  const io={
    preflight(){}, start(){assert.fail('unexpected start');},
    identity:p=>'boot:'+p, gone:p=>p!==pid, retries:0,
    service:()=>({pid,identity:'boot:'+pid,role:'reviewer',workspace:'demo',locks:[lock],executable:join(root,'bin/sassato.js'),unit:{active:'active',mainPid:pid,cgroup:group}}),
    units:{members:g=>g===group?[pid]:[],cgroupOf:()=>group,cgroup:u=>'/fixture/'+u,show:()=>({active:'inactive'})},
    verify:()=>release, restart:()=>{restarts++;pid++;},
  };
  const finish=(action='restart')=>finishSupervisorInstall(s,{root,commit,build:release.build},action,io);
  return {f,s,root,stop,io,release,finish,restarts:()=>restarts};
}

test('a reused PID publishes a private receipt beside stale temporary files and still requires the same boot and start', t => {
  const { s } = fixture(t), pid = 12345678, cli = resolve('bin/sassato.js');
  const file = s.path + '.supervisor-' + pid, legacy = file + '.tmp';
  writeFileSync(legacy, 'stale');
  const original = Object.getOwnPropertyDescriptor(process, 'pid');
  const { readFileSync: read, openSync: open } = fs;
  let boot = 'boot-a', ticks = 100;
  const temporary = [];
  try {
    Object.defineProperty(process, 'pid', { value: pid });
    fs.readFileSync = (path, ...args) => {
      if (path === '/proc/sys/kernel/random/boot_id') return boot;
      if (path === `/proc/${pid}/stat`) return `${pid} (fixture) S ${'0 '.repeat(18)}${ticks}`;
      return read(path, ...args);
    };
    fs.openSync = (path, flags, mode) => {
      if (typeof path === 'string' && path.startsWith(file + '.') && flags !== 'r') {
        assert.equal(flags, 'wx');
        assert.equal(mode, 0o600);
        temporary.push(path);
      }
      return open(path, flags, mode);
    };
    syncBuiltinESMExports();
    const { build } = readRelease(process.cwd());
    const publish = () => publishRelease(s, cli, build);
    const verify = start => verifyRelease(s, pid, start, s.actor, cli);
    const close = publish();
    try {
      assert.equal(verify('boot-a:100').build, build);
      ticks++;
      assert.throws(() => verify('boot-a:100'), /Restart/);
      ticks--;
      boot = 'boot-b';
      assert.throws(() => verify('boot-a:100'), /Restart/);
    } finally { close(); }
    assert.equal(temporary.length, 1);
    copyFileSync(legacy, temporary[0]);
    const finish = publish();
    try {
      assert.equal(verify('boot-b:100').build, build);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(new Set(temporary).size, 2);
      assert.equal(read(legacy, 'utf8'), 'stale');
      assert.equal(read(temporary[0], 'utf8'), 'stale');
    } finally { finish(); }
    assert.equal(fs.existsSync(file), false);
  } finally {
    Object.defineProperty(process, 'pid', original);
    fs.readFileSync = read;
    fs.openSync = open;
    syncBuiltinESMExports();
  }
});

test('repointing the CLI after load leaves a pending request untouched even with no install hold', async t=>{
  const {s,dir}=fixture(t), link=join(dir,'sassato'), cli=resolve('bin/sassato.js');
  symlinkSync(cli,link);
  assert.throws(()=>publishRelease(s,link,'wrong'),/Restart/);
  const close=publishRelease(s,link,readRelease(process.cwd()).build);
  try {
    const start=processIdentity(process.pid);
    assert.equal(verifyRelease(s,process.pid,start,s.actor,link).build,readRelease(process.cwd()).build);
    assert.throws(()=>verifyRelease(s,process.pid,start+'0',s.actor,link),/Restart/);
    assert.throws(()=>verifyRelease(s,process.pid,start,'other',link),/Restart/);
    s.event(START,'builder','requested',{task:'T1',checkout:'fixture'});
    const before=openStart(s,'builder');
    unlinkSync(link); symlinkSync(resolve('package.json'),link);
    assert.match(releaseWait(s),/Restart/);
    const log=[];
    await successorRound(s,Date.now()+3600000,{locks:[],log:e=>log.push(e)});
    assert.match(log[0].waits,/Restart/);
    assert.deepEqual(openStart(s,'builder'),before);
    unlinkSync(link);
    assert.match(releaseWait(s),/Restart/);
  } finally {close();}
  assert.throws(()=>verifyRelease(s,process.pid,processIdentity(process.pid),s.actor,cli),/Restart/);
});

test('operator verifies changed PID, build and both bootstraps, then removes inhibition',async t=>{
  const {s,finish,release,restarts}=setup(t);
  assert.equal(fenced(s),false);
  assert.equal(awaitingVerification(s,'reviewer',release),true);
  const result=await finish();
  assert.equal(result.pid,101);assert.equal(result.build,release.build);
  assert.deepEqual(result.bootstrap,release.bootstrap);
  assert.equal(restarts(),1);assert.equal(fenced(s),false);
  assert.equal(awaitingVerification(s,'reviewer',release),false);
  assert.equal(awaitingVerification(s,'other',release),true);
  for (const change of [{root:'/other'},{build:'b'.repeat(16)},{commit:'b'.repeat(40)},{bootstrap:{}}])
    assert.equal(awaitingVerification(s,'reviewer',{...release,...change}),true);
  writeFileSync(s.path+'.supervisor-verified','invalid');
  assert.equal(awaitingVerification(s,'reviewer',release),true);
  await assert.rejects(finish('verify'),/No pending/);
});

test('only explicit recovery can retarget an interrupted install, without an unfenced gap',async t=>{
  const {s,io,root,stop,finish,restarts}=setup(t), restart=io.restart;
  const fail=()=>{assert.equal(fenced(s),true);throw new Error('inert failure');};
  io.restart=fail;
  await assert.rejects(finish(),/inert failure/);
  await assert.rejects(finish('recover'),/same build/);
  const commit='b'.repeat(40);
  writeFileSync(join(root,'INSTALLED_COMMIT'),commit);
  const release=readRelease(root);
  const run=action=>finishSupervisorInstall(s,{root,commit,build:release.build},action,io);
  await assert.rejects(run('verify'),/different build/);
  await assert.rejects(run('restart'),/different build/);
  writeFileSync(stop,'STOP');
  await assert.rejects(run('recover'),/STOP/);
  unlinkSync(stop);
  restart(); // The service came back by itself while still inhibited.
  const gone=io.gone;io.gone=(p,start)=>p!==100 && gone(p,start);
  await assert.rejects(run('recover'),/exit is uncertain/);
  io.gone=gone;
  await assert.rejects(run('recover'),/inert failure/);
  assert.equal(fenced(s),true);
  assert.equal(awaitingVerification(s,'reviewer',release),true);
  io.restart=restart;
  io.verify=()=>release;
  await run('restart');
  assert.equal(restarts(),2);
  assert.equal(awaitingVerification(s,'reviewer',release),false);
});

test('a blocked worker whose program lives is named before the install, and by the restart that it refuses (T6716)',async t=>{
  const {s,io,finish,restarts}=setup(t), policy=getSupervisorPolicy(s), at=new Date().toISOString();
  assert.deepEqual(restartBlockers(s,io),[]);
  s.run('DELETE FROM managed_controllers');
  s.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,pid,process_start,created_at) VALUES(?,?,?,?,?,?,?)',policy.controller_id,s.ws,policy.controller_role,realpathSync(policy.controller_lock),100,'boot:100',at);
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at)
    VALUES('w1',?,'builder',?,3,'x','blocked','claude',4242,'boot:4242','x',?)`,s.ws,policy.controller_id,at);
  s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,payload,created_at,updated_at)
    VALUES('t1','w1',3,'k','blocked','{}','{}',?,?)`,at,at);
  const gone=io.gone, named=/builder generation 3 \(blocked\), its program 4242 not known to be gone: Pending or uncertain worker transition/;
  io.gone=(pid,start)=>pid!==4242 && gone(pid,start);
  const before=s.get('SELECT count(*) n FROM events').n, said=restartBlockers(s,io);
  assert.equal(said.length,1); assert.match(said[0],named);
  assert.equal(s.get('SELECT count(*) n FROM events').n,before);
  await assert.rejects(finish(),named);
  assert.equal(restarts(),0); assert.equal(fenced(s),false);
  // Its program gone, the record alone still refuses, and the name is still said.
  io.gone=gone;
  assert.match(restartBlockers(s,io)[0],/^builder generation 3 \(blocked\): Pending/);
  // More workers than the policy has places for refuse the restart too, whatever each of them is.
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,'extra','agent')",s.ws);
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at)
    VALUES('w2',?,'extra',?,1,'x','blocked','claude','x',?)`,s.ws,policy.controller_id,at);
  assert.equal(policy.maximum_workers,1);
  assert.match(restartBlockers(s,io)[0],/inconsistent capacity/);
});

test('operator origin excludes unattended callers, self-declared assistants and ordinary workers',t=>{
  const {s}=setup(t);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,'hassist','agent')",s.ws);
  assert.throws(()=>checkInstallOperator(s,undefined,undefined,false),/terminal/);
  assert.throws(()=>checkInstallOperator(s,'builder','hassist',true),/Conflicting/);
  assert.throws(()=>checkInstallOperator(s,'builder',undefined,true),/human terminal/);
  assert.throws(()=>checkInstallOperator(s,undefined,'hassist',false),/human terminal/);
  checkInstallOperator(s,'hassist','hassist',false);
  checkInstallOperator(s,undefined,undefined,true);
});

test('dependency checks precede publication and repeat before restarting',async t=>{
  const {s,io,finish,restarts}=setup(t);
  io.preflight=()=>{throw new Error('propagation unknown');};
  await assert.rejects(finish(),/propagation/);
  assert.equal(fenced(s),false);
  io.preflight=()=>{if(fenced(s))throw new Error('relations changed');};
  await assert.rejects(finish(),/relations changed/);
  assert.equal(fenced(s),true);
  assert.equal(restarts(),0);
});

test('an exclusive record never publishes partial data or overwrites another fence',t=>{
  const {s}=setup(t), file=installFence(s);
  assert.throws(()=>publishRecord(file,{bad:1n},true),/BigInt/);
  assert.equal(fenced(s),false);
  publishRecord(file,{first:true},true);
  assert.throws(()=>publishRecord(file,{second:true},true),/EEXIST/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{first:true});
});

test('an explicit start recovers a failed restart only under the existing fence and positive absence',async t=>{
  const {s,io,finish,stop,restarts}=setup(t);
  const original=io.service(), restart=io.restart, members=io.units.members;
  await assert.rejects(finish('start'),/No pending/);
  io.restart=()=>{throw new Error('failed after stop');};
  await assert.rejects(finish(),/failed after stop/);
  io.units.show=()=>({active:'failed',mainPid:0,cgroup:''});
  await assert.rejects(finish('start'),/No proof/);
  io.units.members=()=>[];
  await assert.rejects(finish('start'),/No proof/);
  io.gone=()=>true;
  io.units.show=()=>({active:'activating',mainPid:0,cgroup:''});
  await assert.rejects(finish('start'),/No proof/);
  io.units.show=()=>({active:'inactive',mainPid:0,cgroup:''});
  writeFileSync(stop,'STOP');
  await assert.rejects(finish('start'),/STOP/);
  unlinkSync(stop);
  io.start=()=>{assert.equal(fenced(s),true);io.units.members=members;restart();};
  assert.equal((await finish('start')).pid,original.pid+1);
  assert.equal(fenced(s),false);
  assert.equal(restarts(),1);
});

test('failed restart stays inhibited, explicit recovery restarts only the verified original',async t=>{
  const {s,io,finish,restarts}=setup(t), restart=io.restart;
  io.restart=()=>{throw new Error('inert failure');};
  await assert.rejects(finish(),/inert failure/);
  assert.match(releaseWait(s),/pending/);
  await assert.rejects(finish('verify'),/Previous supervisor/);
  io.restart=restart;
  await finish();assert.equal(restarts(),1);assert.equal(fenced(s),false);
});

test('wrong loaded build after restart requires verify instead of a second restart',async t=>{
  const {s,io,finish,release,restarts}=setup(t);
  io.verify=()=>({...release,build:'b'.repeat(16)});
  await assert.rejects(finish(),/different release/);
  assert.equal(fenced(s),true);
  await assert.rejects(finish(),/changed/);
  io.verify=()=>release;await finish('verify');
  assert.equal(fenced(s),false);assert.equal(restarts(),1);
});

for (const [label,change,reason] of [
  ['STOP',r=>writeFileSync(r.stop,''),/STOP/],
  ['new request',r=>r.s.event(START,'builder','requested',{task:'T1'}),/pending start/],
  ['shared service group',r=>{r.io.units.members=()=>[100,200];},/not alone/],
  ['changed bootstrap',r=>writeFileSync(join(r.root,'dist/supervised-bootstrap.js'),'wrong'),/bootstrap differs/],
  ['different commit',r=>writeFileSync(join(r.root,'INSTALLED_COMMIT'),'b'.repeat(40)),/intended release/],
  ['unknown prior controller',r=>{r.io.gone=()=>false;},/ownership uncertain/],
  ['pending launch',pending,/Pending or uncertain/],
]) test('no supervisor restart on '+label,async t=>{
  const r=setup(t);await change(r);
  await assert.rejects(r.finish(),reason);assert.equal(r.restarts(),0);
});

async function pending({f}) {
    const {acquireSupervisorLock}=await import('../dist/supervisor-locks.js');
    const {FixtureController}=await import('../dist/fixture-controller.js');
    const lock=acquireSupervisorLock(f.controllerPath,'exclusive'), maintenance=acquireSupervisorLock(f.maintenancePath,'exclusive');
    try {
      return await new FixtureController(f.s,lock).beginLaunch({role:'builder',task:f.task.id,checkout:f.checkout.checkout_id,directory:f.root,configuration:f.configuration,idempotency_key:'pending'},maintenance);
    } finally {maintenance.close();lock.close();}
}

async function runningWorker(t) {
  const r=setup(t), {s,io}=r;
  const {transition_id}=await pending(r);
  s.run("UPDATE managed_workers SET state='running',pid=42,process_start='boot:42'");
  s.run("UPDATE managed_transitions SET state='complete',bootstrap_pid=42,bootstrap_start='boot:42',bootstrap_released_at=?,launch_token_hash=NULL WHERE id=?",new Date().toISOString(),transition_id);
  const before=s.get('SELECT * FROM managed_workers');
  const group=io.units.cgroup('sassato-gen-'+before.id+'-1.service');
  const supervisor=io.service().unit.cgroup, members=io.units.members;
  io.units.members=g=>g===group?[42]:members(g);
  io.units.show=()=>({active:'active',cgroup:group});
  io.units.cgroupOf=p=>p===42?group:supervisor;
  return {...r,before,supervisor,group};
}

test('restart preserves a running worker in its own generation unit',async t=>{
  const r=await runningWorker(t), {s,io,before,supervisor}=r;
  assert.equal((await r.finish()).workers,1);
  assert.deepEqual(s.get('SELECT * FROM managed_workers'),before);
  io.units.cgroupOf=()=>supervisor;
  await assert.rejects(r.finish(),/separation uncertain/);
  assert.equal(r.restarts(),1);
});

test('exit during restart requires positive process and empty unit evidence, preserving the reservation',async t=>{
  const {s,io,before,finish,restarts,group}=await runningWorker(t);
  const restart=io.restart, identity=io.identity, members=io.units.members, gone=io.gone;
  io.restart=()=>{
    restart();
    io.identity=p=>p===42?null:identity(p);
    io.units.show=()=>({active:'inactive',mainPid:0,cgroup:''});
  };
  await assert.rejects(finish(),/separation uncertain/);
  io.units.members=g=>g===group?[]:members(g);
  io.gone=(p,start)=>p!==42 && gone(p,start);
  await assert.rejects(finish('verify'),/separation uncertain/);
  assert.equal(fenced(s),true);
  io.gone=gone;
  assert.equal((await finish('verify')).workers,1);
  assert.equal(restarts(),1);
  assert.deepEqual(s.get('SELECT * FROM managed_workers'),before);
  assert.equal(fenced(s),false);
  io.gone=(p,start)=>p!==42 && gone(p,start);
  await assert.rejects(finish(),/separation uncertain/);
  assert.equal(fenced(s),false);
  io.gone=gone;
  assert.equal((await finish()).workers,1);
  assert.deepEqual(s.get('SELECT * FROM managed_workers'),before);
});

test('STOP during supervisor restart leaves verification pending',async t=>{
  const {s,io,stop,finish,restarts}=setup(t), restart=io.restart;
  io.restart=()=>{restart();writeFileSync(stop,'');};
  await assert.rejects(finish(),/STOP/);
  assert.equal(fenced(s),true);
  unlinkSync(stop);
  await finish('verify');
  assert.equal(restarts(),1);
});

test('missing release receipt after restart leaves verification pending',async t=>{
  const {s,io,finish}=setup(t);
  io.verify=()=>{throw new Error('receipt missing');};
  await assert.rejects(finish(),/receipt missing/);
  assert.equal(fenced(s),true);
});

test('an install\'s inventory counts workers only, and still checks the orchestrator\'s record (T4728)',async t=>{
  const r=await runningWorker(t),{s,io,before,group}=r,human=fn=>{const actor=s.actor;s.actor='human';try{return fn();}finally{s.actor=actor;}};
  // A second generation, of the orchestrator, beside the one worker the policy allows.
  human(()=>setRole(s,'lead',{kind:'agent',provider:'claude'}));
  const copy=(table,change,where)=>{const row={...s.get(`SELECT * FROM ${table} WHERE ${where}`),...change},keys=Object.keys(row);s.run(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`,...Object.values(row));};
  copy('managed_workers',{id:'lead-worker',role:'lead',pid:43,process_start:'boot:43',checkout_id:null,binding_id:null},`id='${before.id}'`);
  copy('managed_transitions',{id:'lead-transition',worker_id:'lead-worker',idempotency_key:'lead',bootstrap_pid:43,bootstrap_start:'boot:43'},`worker_id='${before.id}'`);
  const row=s.get("SELECT entity_id,detail FROM events WHERE entity='supervisor-policy'"),{policy}=JSON.parse(row.detail);
  s.event('supervisor-policy',row.entity_id,'configured',{policy:{...policy,maximum_workers:1,worker_roles:['builder','lead']}});
  const lead=io.units.cgroup('sassato-gen-lead-worker-1.service'),{members,cgroupOf}=io.units;
  io.units.members=g=>g===lead?[43]:members(g);io.units.cgroupOf=p=>p===43?lead:cgroupOf(p);io.units.show=u=>({active:'active',cgroup:u.includes('lead-worker')?lead:group});
  await assert.rejects(r.finish(),/inconsistent capacity/);
  human(()=>setWorkspaceSettings(s,{orchestrator:'lead'}));
  io.units.cgroupOf=p=>p===43?group:cgroupOf(p);await assert.rejects(r.finish(),/separation uncertain/,'its record is checked');io.units.cgroupOf=p=>p===43?lead:cgroupOf(p);
  assert.equal((await r.finish()).workers,2);
});
