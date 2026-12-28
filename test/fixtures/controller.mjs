// The fixture controller's setup, shared by its own tests and the successor's. No model calls.
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,copyFileSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { execFileSync,spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../../dist/storage.js';
import { initWorkspace } from '../../dist/admin.js';
import { addTask,takeTask } from '../../dist/tasks.js';
import { registerCheckout } from '../../dist/checkouts.js';
import { saveNotificationProgress } from '../../dist/notification-progress.js';
import { setWorkspaceSettings } from '../../dist/workspace-settings.js';
import { setSupervisorPolicy } from '../../dist/supervisor-policy.js';
import { captureFixtureConfiguration } from '../../dist/supervisor-snapshot.js';
import { acquireSupervisorLock } from '../../dist/supervisor-locks.js';
import { FixtureController } from '../../dist/fixture-controller.js';
import { setRole } from '../../dist/coordination.js';
import { workerEnvironment } from '../../dist/supervisor-successor.js';

export async function until(predicate,label='condition'){
  // Only for what never comes: five seconds were too few beside a busy loop on every core (T3161).
  const deadline=Date.now()+60_000;
  while(Date.now()<deadline){const result=predicate();if(result)return result;await new Promise(r=>setTimeout(r,20));}
  throw new Error('Timed out: '+label);
}
/** role: the worker's name, builder unless a test needs another (a kind's slot, T4155). */
export function fixture(t,extraWorker=false,{withProgress=true,role='builder',openTask=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'sassato-controller-')),root=join(dir,'checkout'),db=join(dir,'state.db');mkdirSync(root);
  const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'pipe'});
  git('init','-b','main');writeFileSync(join(root,'file.txt'),'initial');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Initial');
  writeFileSync(join(root,'file.txt'),'preserved dirty file');
  const program=join(dir,'claude.mjs');copyFileSync(resolve('test/fixtures/managed-bootstrap.mjs'),program);
  const s=new Store(db,role,{create:true});initWorkspace(s,'demo');
  if(role!=='builder'){s.actor='human';setRole(s,role,{kind:'agent',provider:'claude',model:'claude-opus-5-6'});s.actor=role;} // the demo workspace knows builder only
  s.run("UPDATE roles SET model='claude-opus-5-6' WHERE workspace_id=? AND provider='claude' AND kind='agent' AND model IS NULL",s.ws); // a Claude start needs a full model id (T4624)
  const task=addTask(s,{title:'Preserve worker objective',owner:openTask?role:undefined});
  if(!openTask)takeTask(s,task.id);
  const checkout=registerCheckout(s,root),cursor=s.get('SELECT max(id) n FROM events').n;
  const progress=withProgress?saveNotificationProgress(s,{cursor,expected_version:0}):null,configuration=captureFixtureConfiguration(s,role,program);
  s.actor='human';setWorkspaceSettings(s,{busy_checks:[{name:'fixture-protected-jobs',type:'command',argv:[process.execPath,'-e','process.exit(1)'],cwd:dir,timeout_ms:10000}]}); // a node start passes 1 s on a loaded machine; the check's time is not what these tests read (T3109)
  let extraTask;
  if(extraWorker){
    setRole(s,'other-worker',{kind:'agent',provider:'claude',model:'claude-opus-5-6'});s.actor='other-worker';extraTask=addTask(s,{title:'Independent competing work'});takeTask(s,extraTask.id);saveNotificationProgress(s,{cursor:s.get('SELECT max(id) n FROM events').n,expected_version:0});s.actor='human';
  }
  const controllerPath=join(dir,'controller.lock'),maintenancePath=join(dir,'maintenance.lock');
  setSupervisorPolicy(s,{version:1,controller_id:randomUUID(),controller_role:'reviewer',worker_roles:extraWorker?[role,'other-worker']:[role],repository_ids:[checkout.repository_id],controller_lock:controllerPath,maintenance_lock:maintenancePath,maximum_workers:extraWorker?2:1});s.actor='reviewer';
  const lock=acquireSupervisorLock(controllerPath,'exclusive'),maintenance=acquireSupervisorLock(maintenancePath,'exclusive'),controller=new FixtureController(s,lock),children=[];
  t.after(async()=>{
    // Successors the supervisor itself started are no children of the test: ask the records for them while they can be read.
    for(const row of s.all('SELECT pid FROM managed_workers UNION SELECT bootstrap_pid FROM managed_transitions'))if(row.pid&&row.pid!==process.pid&&!children.some(child=>child.pid===row.pid))try{if(readFileSync(`/proc/${row.pid}/cmdline`,'utf8').includes(program))process.kill(row.pid,'SIGKILL');}catch{/* gone */}
    for(const child of children)if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}maintenance.close();lock.close();s.close();
    // A killed successor may still be on its way out and writing here.
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
  const launch=()=>controller.beginLaunch({role,task:task.id,checkout:checkout.checkout_id,directory:root,configuration,idempotency_key:'initial'},maintenance);
  function start(secret,overrides={},cwd=root){
    assert.equal(secret.new_intent,true,'Replayed intents never carry credentials or authorize another spawn');
    const child=spawn(process.execPath,[program],{cwd,env:{...workerEnvironment(db,secret),...(role==='builder'?{}:{SASSATO_FIXTURE_ROLE:role}),...overrides},stdio:['ignore','ignore','pipe','ipc'],detached:true});children.push(child);
    child.messages=[];child.on('message',message=>child.messages.push(message));let request=0;
    child.request=async message=>{const id=++request;child.send({...message,request:id});return until(()=>child.messages.find(row=>row.request===id),'fixture reply');};
    return child;
  }
  return {role,dir,root,db,s,task,progress,configuration,controller,maintenance,launch,start,lock,controllerPath,maintenancePath,checkout,program,extraTask};
}
