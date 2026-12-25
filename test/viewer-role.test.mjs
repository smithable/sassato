import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixtures/controller.mjs';

const run=(f,args,as)=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),...args,'--as',as,'--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db??f.s.path,SASSATO_ROLE:'',SASSATO_WORKSPACE:''},encoding:'utf8'});return {code:r.status,out:r.stdout,err:r.stderr};};

test('a viewer is made by a human as a new role and only reads status, checkpoints and tasks (T2496)',t=>{
  const f=fixture(t);
  const agent=run(f,['role','set','eye','--viewer'],'builder');assert.notEqual(agent.code,0);assert.match(agent.err+agent.out,/human/i);
  const made=run(f,['role','set','eye','--viewer'],'human');assert.equal(made.code,0,made.err+made.out);assert.equal(JSON.parse(made.out).viewer,1);
  assert.notEqual(run(f,['role','set','builder','--viewer'],'human').code,0,'an existing role cannot become a viewer');
  const withProvider=run(f,['role','set','eye2','--viewer','--provider','codex'],'human');assert.notEqual(withProvider.code,0);
  for(const args of [['supervise','status'],['checkpoint','show','builder'],['tasks']]){const r=run(f,args,'eye');assert.equal(r.code,0,args.join(' ')+r.err+r.out);JSON.parse(r.out);}
  for(const args of [['add','a task'],['inbox'],['send','builder','hi'],['note','T1','x'],['role','set','eye','--model','m'],['progress','show'],['wait'],['machine'],['migrate'],['restore','x'],['index','build'],['init','--config','x']]){const r=run(f,args,'eye');assert.notEqual(r.code,0,args.join(' '));assert.match(r.err+r.out,/viewer role may only/,args.join(' '));}
  assert.equal(run(f,['tasks'],'builder').code,0);
});

test('the human feedback mark is explicit in task JSON; anyone who writes the task sets it, only a human clears it; its older name still works (T2497)',t=>{
  const f=fixture(t);
  const added=run(f,['add','a report','--human-feedback'],'builder');assert.equal(added.code,0,added.err+added.out);const task=JSON.parse(added.out);assert.deepEqual([task.human_feedback,task.johan_feedback],[true,true]);
  const plain=JSON.parse(run(f,['add','another'],'builder').out);assert.deepEqual([plain.human_feedback,plain.johan_feedback],[false,false]);
  const listed=JSON.parse(run(f,['tasks'],'builder').out);const rows=listed.items;assert.equal(rows.find(r=>r.id===task.id).human_feedback,true);assert.equal(rows.find(r=>r.id===plain.id).johan_feedback,false);
  const set=run(f,['update',plain.id,'--expect',String(plain.version),'--johan-feedback'],'builder');assert.equal(set.code,0,set.err+set.out);assert.equal(JSON.parse(set.out).johan_feedback,true);
  const clear=run(f,['update',plain.id,'--expect',String(JSON.parse(set.out).version),'--no-human-feedback'],'builder');assert.notEqual(clear.code,0);assert.match(clear.err+clear.out,/human/i);
  const human=run(f,['update',plain.id,'--expect',String(JSON.parse(set.out).version),'--no-johan-feedback'],'human');assert.equal(human.code,0,human.err+human.out);assert.equal(JSON.parse(human.out).human_feedback,false);
});

test('a viewer is never given work or mail: add --for/--owner, update --for, handoff, send, and a broadcast skip it (T2502)',t=>{
  const f=fixture(t);
  assert.equal(run(f,['role','set','eye','--viewer'],'human').code,0);
  const refused=run(f,['add','for the viewer','--for','eye'],'builder');assert.notEqual(refused.code,0);assert.match(refused.err+refused.out,/viewer/);
  assert.notEqual(run(f,['add','owned','--owner','eye'],'builder').code,0);
  const plain=JSON.parse(run(f,['add','plain'],'builder').out);
  assert.notEqual(run(f,['update',plain.id,'--expect',String(plain.version),'--for','eye'],'builder').code,0);
  const sent=run(f,['send','eye','hi'],'builder');assert.notEqual(sent.code,0);assert.match(sent.err+sent.out,/viewer/);
  const all=run(f,['send','all','hello'],'builder');assert.equal(all.code,0,all.err+all.out);
  const reads=run(f,['sent'],'builder');assert.equal(reads.code,0,reads.err);assert.ok(!JSON.stringify(JSON.parse(reads.out)).includes('"eye"'),'a broadcast leaves the viewer out');
});

test('a viewer is left out of the worker list and stop targets (T2513)',t=>{
  const f=fixture(t);
  assert.equal(run(f,['role','set','eye','--viewer'],'human').code,0);
  const status=run(f,['supervise','status'],'eye');assert.equal(status.code,0,status.err);
  assert.ok(!status.out.includes('"eye"'),'supervise status lists no viewer as a worker');
  assert.equal(JSON.parse(status.out).placement_advice,undefined);
  const operator=run(f,['supervise','status'],'human');assert.equal(operator.code,0,operator.err);
  assert.ok(JSON.parse(operator.out).placement_advice,'operator status includes placement advice');
  const stop=run(f,['stop','request','--all'],'human');
  assert.ok(!(stop.out+stop.err).includes('eye'),'a stop of all agents does not name the viewer');
});

test('a viewer is refused on every entry path: the report and said hooks, no --workspace, and the session role (T2951)',t=>{
  const f=fixture(t);
  assert.equal(run(f,['role','set','eye','--viewer'],'human').code,0);
  const raw=(args,env={})=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),...args],{env:{...process.env,SASSATO_DB:f.db??f.s.path,SASSATO_ROLE:'',SASSATO_WORKSPACE:'',...env},encoding:'utf8',input:'text'});return {code:r.status,text:r.stdout+r.stderr};};
  const refused=(r,what)=>{assert.equal(r.code,3,what+r.text);assert.match(r.text,/A viewer role may only run/,what);};
  // The two hooks run quietly: a viewer's call does nothing and writes nothing.
  const before=f.s.get('SELECT count(*) n FROM events').n;
  for(const hook of ['report','said']){const r=raw([hook,'--as','eye','--workspace','demo']);assert.equal(r.code,0,hook+r.text);assert.equal(r.text,'',hook);}
  assert.equal(f.s.get('SELECT count(*) n FROM events').n,before,'the hooks wrote nothing');
  refused(raw(['add','x','--as','eye']),'no --workspace, none in the environment');
  refused(raw(['add','x','--as=eye','--workspace=demo']),'the --name=value form');
  refused(raw(['add','x','--as','builder','--workspace','nowhere'],{SASSATO_ROLE:'eye'}),'the session role in another workspace');
  refused(raw(['add','x','--as','builder','--workspace','demo'],{SASSATO_ROLE:'eye'}),'the session role is the viewer');
  assert.equal(raw(['tasks','--as','eye','--workspace','demo']).code,0);
  const status=raw(['supervise','status','--as','builder','--workspace','demo','--json'],{SASSATO_ROLE:'eye'});
  assert.equal(status.code,0,status.text);
  assert.equal(JSON.parse(status.text).placement_advice,undefined);
});
