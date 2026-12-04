import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture,until } from './fixtures/controller.mjs';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { runRound } from '../dist/supervisor-service.js';
import { send } from '../dist/coordination.js';
import { supervisorDigest } from '../dist/supervisor-snapshot.js';

const report=f=>({version:1,objective:'Preserve worker objective',acceptance:['Dirty files and owner survive'],decisions:[{decision:'Same role',source:'Fixture test'}],open_issues:['Real providers remain unproven'],validation:[{command:'fixture bootstrap',result:'passed'}],artifacts:[],next_action:'Continue with the saved files',configuration:{digest:supervisorDigest(f.configuration),provenance:['Observed fixture executable and role settings']},jobs:[{id:'fixture-tool',state:'completed',evidence:'No active fixture jobs'}]});

/** A generation launched by the real controller, run, drained and ready: its waiter armed and ended by the real wake. */
async function readyGeneration(f,child,secret,key){
  await until(()=>child.messages.find(row=>row.acting||row.fatal),'reconciliation');
  assert.equal(child.messages.find(row=>row.fatal),undefined,JSON.stringify(child.messages));
  const drain=f.controller.requestDrain(secret.worker_id,secret.generation,key);
  f.s.actor='reviewer';send(f.s,['builder'],'Drain: finish and hand over',{urgent:true});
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
