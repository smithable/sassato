// A supervised worker under the real fixture controller and successor rounds, for a role of the test's choosing.
// test/supervisor-successor.test.mjs uses them for the role builder; no model calls.
import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture,until } from './controller.mjs';
import { send,setRole } from '../../dist/coordination.js';
import { setWorkspaceSettings,workspaceSettings } from '../../dist/workspace-settings.js';
import { successorRound } from '../../dist/supervisor-successor.js';
import { lookAt } from '../../dist/supervisor-service.js';
import { providerConfigurationNow } from '../../dist/provider-configuration.js';
import { supervisorDigest } from '../../dist/supervisor-snapshot.js';

// Each test process gets its own hand-over directory without using the host runtime.
export const successorRuntime=mkdtempSync(join(tmpdir(),'sassato-runtime-'));
process.env.XDG_RUNTIME_DIR=successorRuntime;
process.on('exit',()=>rmSync(successorRuntime,{recursive:true,force:true}));
const processFields=pid=>{try{const stat=readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ');}catch{return [];}};
export const parentOf=pid=>Number(processFields(pid)[1]??0);
const tree=root=>[root,...readdirSync('/proc').filter(name=>/^\d+$/.test(name)).map(Number).filter(pid=>{
  const [state,parent]=processFields(pid);
  return state!=='Z'&&Number(parent)===root;
}).flatMap(tree)];
/** Units without systemd: each is one child started with no environment at all, in a control group of its own. */
export function fakeUnits(t){
  const running=new Map(),live=child=>child&&child.exitCode===null&&child.signalCode===null;
  const host={
    started:[],
    cgroup:unit=>'/fake/'+unit,
    members:group=>live(running.get(group))?tree(running.get(group).pid):[],
    async start(unit,cwd,command){host.started.push({unit,command});const child=spawn(command[0],command.slice(1),{cwd,env:{},detached:true,stdio:'ignore'});await once(child,'spawn');running.set('/fake/'+unit,child);},
    show:unit=>{const child=running.get('/fake/'+unit);return live(child)?{active:'active',mainPid:child.pid,cgroup:'/fake/'+unit}:{active:'inactive',mainPid:0,cgroup:''};},
    cgroupOf:pid=>[...running].find(([,child])=>live(child)&&tree(child.pid).includes(pid))?.[0]??'/init.scope',
  };
  t.after(async()=>{for(const child of running.values())if(live(child)){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}});
  return host;
}
export const json=result=>{assert.equal(result.code,0,result.err+result.out);return JSON.parse(result.out);};
export const refused=(result,why)=>{assert.notEqual(result.code,0,result.out);assert.match(result.err+result.out,why);};
export const asHuman=(f,fn)=>{const actor=f.s.actor;f.s.actor='human';try{return fn();}finally{f.s.actor=actor;}};
const report=f=>({version:1,objective:'Preserve worker objective',acceptance:['Dirty files and owner survive'],decisions:[{decision:'Same role',source:'Fixture test'}],open_issues:['Real providers remain unproven'],validation:[{command:'fixture bootstrap',result:'passed'}],artifacts:[],next_action:'Continue with the saved files',configuration:{digest:supervisorDigest(f.configuration),provenance:['Observed fixture executable and role settings']},jobs:[{id:'fixture-tool',state:'completed',evidence:'No active fixture jobs'}]});

/** The steps for one role. */
export function successorKit(role){
  const worker=f=>f.s.get('SELECT * FROM managed_workers WHERE role=?',role);
  async function readyGeneration(f,child,secret,key){
    await until(()=>child.messages.find(row=>row.acting||row.fatal),'reconciliation');
    assert.equal(child.messages.find(row=>row.fatal),undefined,JSON.stringify(child.messages));
    const drain=f.controller.requestDrain(secret.worker_id,secret.generation,key);
    f.s.actor='reviewer';send(f.s,[role],'Drain: finish and write ready',{handover:true});
    const waited=await child.request({type:'wait'});assert.equal(waited.error,undefined,JSON.stringify(waited));
    const ready=await child.request({type:'drain',transition:drain.id,nonce:JSON.parse(drain.payload).drain_nonce,report:report(f)});
    assert.equal(ready.error,undefined,JSON.stringify(ready));
    return drain;
  }
  async function launched(f){
    const secret=await f.launch(),child=f.start(secret);
    await until(()=>f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?',secret.transition_id).bootstrap_pid);
    await f.controller.releaseBootstrap(secret.transition_id,f.maintenance);
    return {secret,child};
  }
  async function drained(t){const f=fixture(t,false,{role}),{secret,child}=await launched(f);await readyGeneration(f,child,secret,'handoff');return {f,secret,child};}
  /** The service's side of a fixture: the test's own leases given up, the human switches set, a log to read. */
  function service(t,f,{actuate=true,stopFile=true,keepLocks=false}={}){
    const protectedLock=join(f.dir,'protected.lock');writeFileSync(protectedLock,'');
    f.s.actor='human';setRole(f.s,'first',{kind:'agent',provider:'claude',model:'claude-opus-5-6'});setRole(f.s,'second',{kind:'agent',provider:'claude',model:'claude-opus-5-6'});
    setWorkspaceSettings(f.s,{supervised_roles:[role],replace_roles:[role],...(actuate?{actuate_roles:[role]}:{}),nudge_chain:['first','second'],...(stopFile?{stop_file:join(f.dir,'stop')}:{})});f.s.actor='reviewer';
    if(!keepLocks){f.maintenance.close();f.lock.close();}
    const log=[],units=fakeUnits(t);return {log,units,io:{log:entry=>log.push(entry),locks:[protectedLock],units}};
  }
  // seedFails: how many of a generation's first seed calls fail; stopOnSeedFailure: a STOP appears as the first one does.
  function supervise(t,f,{provider='claude',seedFails=0,stopOnSeedFailure=false}={}){
    const bin=mkdtempSync(join(tmpdir(),'sassato-provider-')),seen=join(bin,'seen.json'),path=process.env.PATH;
    const state=process.env.XDG_STATE_HOME, fixtureState=join(f.dir,'state');
    const codexCalls=join(bin,'codex-calls.jsonl'),codexThread=generation=>`00000000-0000-4000-8000-${String(generation).padStart(12,'0')}`;
    const codex = provider === 'codex' ? `
const args=process.argv.slice(2),generation=process.env.SASSATO_WORKER_GENERATION;
const fs=require('node:fs');
if(args[0]==='exec'){
  fs.appendFileSync(${JSON.stringify(codexCalls)},JSON.stringify({generation,args})+'\\n');
  const tried=fs.readFileSync(${JSON.stringify(codexCalls)},'utf8').trim().split('\\n').map(line=>JSON.parse(line)).filter(call=>call.generation===generation&&call.args[0]==='exec').length;
  if(tried<=${seedFails}){${stopOnSeedFailure?`fs.writeFileSync(${JSON.stringify(join(f.dir,'stop'))},'');`:''}process.exit(3);}
  console.log(JSON.stringify({type:'thread.started',thread_id:'00000000-0000-4000-8000-'+generation.padStart(12,'0')}));
  process.exit(0);
}
if(args[0]==='app-server'){
  const option=key=>JSON.parse(args.find(value=>value.startsWith(key+'=')).split('=').slice(1).join('='));
  const at=args.indexOf('--listen');
  if(at<0){
    const config={model:option('model'),sandbox:{type:'readOnly'},approvalPolicy:option('approval_policy'),reasoningEffort:option('model_reasoning_effort')};
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line);
      if(id)console.log(JSON.stringify({id,result:id===2?config:{}}));
    });
  }else{
    fs.appendFileSync(${JSON.stringify(codexCalls)},JSON.stringify({generation,args})+'\\n');
    require('node:net').createServer().listen(args[at+1].slice(7));
    const parent=process.ppid;
    setInterval(()=>{if(process.ppid!==parent)process.exit(0);},50);
  }
  return;
}
if(args[0]==='queue'){
  if(args[1]==='--help')console.log('--thread --message --resume --remote');
  process.exit(0);
}
if(!args.includes('resume'))process.exit(2);
` : '';
    writeFileSync(join(bin,provider),`#!${process.execPath}
if(process.argv[2]==='--version'){console.log(${JSON.stringify(provider==='codex'?'codex-cli 99.0.0':'1.0')});process.exit(0);}
if(process.argv[2]==='--help'){console.log('  --effort <level>  Effort level for the current session');process.exit(0);}
${codex&&`{${codex}}`}
const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(seen+'.tmp')},JSON.stringify({env:process.env,argv:process.argv.slice(2),tty:process.stdin.isTTY===true}));fs.renameSync(${JSON.stringify(seen+'.tmp')},${JSON.stringify(seen)});
process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(seen+'.term-')}+process.env.SASSATO_WORKER_GENERATION,'');process.exit(143);});
const taken=new Set(),box=${JSON.stringify(bin)};
setInterval(()=>{for(const name of fs.readdirSync(box)){const m=/^(\\d+-\\d+)\\.cmd$/.exec(name);if(!m||taken.has(name)||!m[1].startsWith(process.env.SASSATO_WORKER_GENERATION+'-'))continue;taken.add(name);
  require('node:child_process').execFile('sassato',JSON.parse(fs.readFileSync(box+'/'+name,'utf8')),(error,out,err)=>{fs.writeFileSync(box+'/'+m[1]+'.tmp',JSON.stringify({code:error?error.code:0,out,err}));fs.renameSync(box+'/'+m[1]+'.tmp',box+'/'+m[1]+'.out');});}},20);
`,{mode:0o755});
    process.env.PATH=`${bin}:${path}`;t.after(()=>{process.env.PATH=path;rmSync(bin,{recursive:true,force:true});});
    if(provider==='codex'){
      process.env.XDG_STATE_HOME=fixtureState;
      t.after(()=>{if(state===undefined)delete process.env.XDG_STATE_HOME;else process.env.XDG_STATE_HOME=state;});
    }
    const actor=f.s.actor;f.s.actor='human';setRole(f.s,role,{kind:'agent',provider,working_dir:f.root,
      ...(provider==='codex'?{model:'gpt-6.3-astra',reasoning_effort:'medium',sandbox_mode:'read-only',approval_policy:'never'}:{})});f.s.actor=actor;
    const configuration={...providerConfigurationNow(f.s,role,{evidence_kind:'supervised',argv_template:['--fake']}),role_settings:f.s.role(role)};
    const digest=supervisorDigest(configuration);
    for(const row of f.s.all("SELECT id,payload FROM managed_transitions WHERE state='ready'")){
      const payload=JSON.parse(row.payload);
      for(const context of [payload.context,payload.ready_context])Object.assign(context,{evidence_kind:'supervised',configuration,configuration_digest:digest});
      delete payload.ready_barrier;payload.ready_declaration={worker_declared:true,at:new Date().toISOString()};
      f.s.run('UPDATE managed_transitions SET payload=? WHERE id=?',JSON.stringify(payload),row.id);
      f.s.run('UPDATE managed_workers SET context=?,configuration_digest=? WHERE role=?',JSON.stringify(payload.context),digest,role);
    }
    let count=0;
    // Renamed into place: the stand-in polls the folder, and one that reads half a command ends (T4745).
    const start=(generation,args)=>{const id=`${generation}-${++count}`,cmd=join(bin,id+'.cmd');writeFileSync(cmd+'.tmp',JSON.stringify([...args,'--json']));renameSync(cmd+'.tmp',cmd);
      return async()=>{const out=join(bin,id+'.out');await until(()=>existsSync(out),'sassato '+args.join(' '));return JSON.parse(readFileSync(out,'utf8'));};};
    const ask=(generation,...args)=>start(generation,args)();
    const termed=generation=>existsSync(`${seen}.term-${generation}`);
    return {bin,seen,configuration,start,ask,termed,codexThread,
      codexCalls:()=>readFileSync(codexCalls,'utf8').trim().split('\n').map(line=>JSON.parse(line)),
      real(){asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),real_roles:[role]}));}};
  }
  async function successor(t,model){
    const {f,secret,child}=await drained(t);
    if(model)asHuman(f,()=>setRole(f.s,role,{model}));
    const fake=supervise(t,f),{log,units,io}=service(t,f);fake.real();
    await successorRound(f.s,Date.now(),io);
    await until(()=>existsSync(fake.seen),'the provider started').catch(error=>{const dir=join(f.dir,readdirSync(f.dir).find(name=>name.startsWith('.sup-'))??'.');
      throw new Error(error.message+' | '+(existsSync(join(dir,'terminal.log'))?readFileSync(join(dir,'terminal.log'),'utf8').slice(-2000):readdirSync(dir).join())+' | '+JSON.stringify(log));});
    return {f,secret,child,fake,log,units,io};
  }
  async function handingOver({f,fake},generation,sessionId=`conversation-${generation}`){
    const assignment=json(await fake.ask(generation,'supervise','assignment'));
    json(await fake.ask(generation,'supervise','reconcile','--session-id',sessionId));
    assert.equal(worker(f).state,'running');
    const brief=join(fake.bin,`brief-${generation}.json`);
    writeFileSync(brief,JSON.stringify({...report(f),configuration:{digest:assignment.configuration_digest,provenance:['The assignment']}}));
    const ready=()=>fake.ask(generation,'supervise','ready','--file',brief,'--expect',String(f.s.task(f.task.id).version));
    const endWaiter=async()=>{
      for(const {id} of f.s.all("SELECT id FROM messages WHERE urgent=1 ORDER BY id"))await fake.ask(generation,'ack','M'+id);
      const waiting=fake.start(generation,['wake','--since',String(assignment.handled_cursor),'--idle-minutes','50','--settle','0']);
      let ended;const done=waiting();done.then(result=>{ended=result;},()=>{});
      await until(()=>{assert.equal(ended,undefined,'the waiter ended instead: '+JSON.stringify(ended));return lookAt(f.s,role,Date.now(),[]).waiter!=='ended';},'the waiter armed');
      const actor=f.s.actor;f.s.actor='reviewer';send(f.s,[role],'Hand over now',{urgent:true});f.s.actor=actor;
      json(await done);
    };
    return {assignment,ready,endWaiter};
  }
  /** Generation 2 finished its work and declared ready; finish_roles and pick_start_roles hold the role; retire() is the round that retires it. */
  async function finished(t,{model='claude-opus-5-5',arrange}={}){
    const run=await successor(t,model),{f,io,fake}=run;
    const {endWaiter,ready}=await handingOver(run,2);
    await endWaiter();
    f.s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient=?",f.s.ws,role);
    f.s.run("UPDATE tasks SET status='done' WHERE workspace_id=? AND id=?",f.s.ws,f.s.task(f.task.id).id);
    await successorRound(f.s,Date.now(),io);
    io.room={load:0,mem:9000};
    asHuman(f,()=>setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[role],pick_start_roles:[role]}));
    const made=await arrange?.(run);
    await successorRound(f.s,Date.now(),io);
    const request=f.s.get("SELECT id FROM messages WHERE workspace_id=? AND handover=1 ORDER BY id DESC LIMIT 1",f.s.ws);
    assert.ok(request,'the idle request');
    json(await fake.ask(2,'ack','M'+request.id));
    json(await ready());run.log.length=0;
    return {...run,made,retire:()=>successorRound(f.s,Date.now(),io)};
  }
  return {worker,readyGeneration,launched,drained,service,supervise,successor,handingOver,finished};
}
