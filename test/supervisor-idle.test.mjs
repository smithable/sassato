import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/controller.mjs';
import { idleWorkFinished } from '../dist/supervisor-idle.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { addTask, blockTask, dropTask, handoffTask, releaseTask } from '../dist/tasks.js';
import { send } from '../dist/coordination.js';

// A disposable task and store only. No checkout binding, process or supervisor is started.
function idle(t) {
  const {s,task:{id}} = fixture(t);
  const roles = ['builder'];
  s.actor = 'human';
  setWorkspaceSettings(s, {supervised_roles:roles,replace_roles:roles,actuate_roles:roles,real_roles:roles,finish_roles:roles});
  const eligible = (kind='supervised') => idleWorkFinished(s, {
    role:'builder', context:JSON.stringify({task_id:id,evidence_kind:kind}),
  });
  return {s,id,eligible};
}

test('a dropped task allows only a supervised worker opted into idle shutdown to finish', t => {
  const {s,id,eligible} = idle(t);
  dropTask(s,id,'No longer needed');
  assert.equal(eligible(),true);
  assert.equal(eligible('fixture'),false);
  setWorkspaceSettings(s,{finish_roles:[]});
  assert.equal(eligible(),false);
});

test('an explicit handoff allows idle shutdown until the task comes back', t => {
  const {s,id,eligible} = idle(t);
  handoffTask(s,id,'reviewer','Please finish this');
  assert.equal(eligible(),true);
  handoffTask(s,id,'builder','Please continue');
  s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='builder'",s.ws);
  assert.equal(eligible(),false);
});

test('parking alone keeps the worker, even after release while still assigned', t => {
  const {s,id,eligible} = idle(t);
  blockTask(s,id,{kind:'other',waitingOn:'reviewer',body:'Waiting for a decision'});
  assert.equal(eligible(),false);
  handoffTask(s,id,'reviewer','Take over the parked task');
  assert.equal(s.task(id).status,'blocked');
  assert.equal(eligible(),true);
  handoffTask(s,id,'builder','Park this here');
  releaseTask(s,id,'Keep assigned to builder');
  s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='builder'",s.ws);
  assert.equal(s.task(id).for_role,'builder');
  assert.equal(eligible(),false);
});

test('a release without a new owner does not establish a transfer', t => {
  const {s,id,eligible} = idle(t);
  releaseTask(s,id,'Unassigned');
  assert.equal(eligible(),false);
});

test('other work, pending receipts and jobs still protect the former owner', t => {
  const {s,id,eligible} = idle(t);
  handoffTask(s,id,'reviewer','Continue independently');
  assert.equal(eligible(),true);
  for (const assignment of [{owner:'builder'},{forRole:'builder'}]) {
    const next = addTask(s,{title:'Another task',...assignment});
    assert.equal(eligible(),false);
    dropTask(s,next.id,'Resolved');
  }
  send(s,['builder'],'Please check this');
  const mark = state => s.run("UPDATE receipts SET state=? WHERE workspace_id=? AND recipient='builder'",state,s.ws);
  assert.equal(eligible(),false);
  mark('read');
  assert.equal(eligible(),false);
  mark('done');
  assert.equal(eligible(),true);
  s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    s.ws,'builder','gate','[]','waiting',1,1,1,process.pid,new Date().toISOString());
  assert.equal(eligible(),false);
  s.run("UPDATE jobs SET status='running' WHERE workspace_id=?",s.ws);
  assert.equal(eligible(),false);
});
