import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { until } from './fixtures/controller.mjs';
import { successorKit,json,asHuman } from './fixtures/successor.mjs';
import { addTask, submitTask, takeTask } from '../dist/tasks.js';
import { setRole } from '../dist/coordination.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { wouldDecide } from '../dist/workers.js';
import { moveNames } from '../dist/workers-names.js';
import { requestStart } from '../dist/supervisor-start.js';
import { lookAt } from '../dist/supervisor-service.js';
import { unitName } from '../dist/supervisor-unit.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { currentReservation } from '../dist/kinds.js';

// T4155: kind work through the real fixture controller and successor rounds, for a slot of opus-*.
const ROLE='opus-1',k=successorKit(ROLE);
const starts=f=>f.s.all("SELECT id,action,detail FROM events WHERE entity='supervisor-start' AND entity_id=? ORDER BY id",ROLE).map(e=>({id:e.id,action:e.action,...JSON.parse(e.detail)}));
const ended=(f,task)=>f.s.all("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='reservation-ended'",task).map(e=>JSON.parse(e.detail));
const kindWork=({f})=>asHuman(f,()=>addTask(f.s,{title:'Kind work',forRole:'opus-*'})).id;
const ownOnly=path=>{try{return readFileSync(path,'utf8');}catch(error){if(path.endsWith('/environ')&&['EACCES','EPERM'].includes(error.code))return '';throw error;}};

/** Retired by the round, the slot's next start asked for and held: the hold, the old generation and the request. */
async function held(t){
  const run=await k.finished(t,{arrange:kindWork}),{f,made,retire,log}=run,old=k.worker(f);
  await retire();
  assert.equal(k.worker(f),undefined,JSON.stringify(log));
  const task=f.s.task(made),asked=starts(f).at(-1);
  assert.deepEqual([task.owner,task.for_role,task.for_kind,task.status],[ROLE,null,'opus-*','open']);
  assert.equal(asked.action,'requested','the request stays the last START event');
  assert.deepEqual(asked.reserved,{kind:'opus-*',retired:{worker_id:old.id,generation:old.generation}});
  assert.equal(currentReservation(f.s,task).request,asked.id);
  return {...run,old,asked};
}
/** The launched generation reconciled to running, as its session would. */
async function running({f,fake},generation=1){
  await until(()=>k.worker(f)?.generation===generation,'the launched generation');
  json(await fake.ask(generation,'supervise','assignment'));
  json(await fake.ask(generation,'supervise','reconcile','--session-id',`kind-${generation}`));
}

test('a finished slot\'s next start holds the kind work it picked, and the generation that start launches takes it (T4155)',async t=>{
  const run=await held(t),{f,io,log,made,asked}=run;
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(starts(f).at(-1).action,'started',JSON.stringify(log));
  assert.equal(JSON.parse(k.worker(f).context).task_id,made);
  await running(run);
  const taken=json(await run.fake.ask(1,'take',made));
  assert.deepEqual([taken.owner,taken.status,taken.for_kind],[ROLE,'doing','opus-*']);
  assert.equal(f.s.get("SELECT action FROM events WHERE entity='task' AND entity_id=? ORDER BY id DESC LIMIT 1",made).action,'claimed');
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(log.some(e=>e.step==='hold-ended'),false,JSON.stringify(log));
  assert.deepEqual(ended(f,made),[]);
  assert.equal(f.s.task(made).owner,ROLE);
  void asked;
});

test('an early claim before the start\'s outcome is written stands, and the recovered outcome takes nothing back (T4155)',async t=>{
  const run=await held(t),{f,io,log,made,asked}=run;
  await successorRound(f.s,Date.now(),io);
  // What a supervisor stopped between the launch and its outcome leaves: the intent and the generation, no outcome.
  f.s.run('DROP TRIGGER immutable_events_delete');
  f.s.run("DELETE FROM events WHERE entity='supervisor-start' AND entity_id=? AND action='started'",ROLE);
  assert.equal(starts(f).at(-1).id,asked.id);
  await running(run);
  const taken=json(await run.fake.ask(1,'take',made));
  assert.deepEqual([taken.owner,taken.status],[ROLE,'doing']);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(starts(f).at(-1).action,'started','the outcome is recovered: '+JSON.stringify(log));
  assert.equal(k.worker(f).generation,1);
  assert.deepEqual(ended(f,made),[]);
  assert.deepEqual([f.s.task(made).owner,f.s.task(made).status],[ROLE,'doing']);
});

test('a hold whose launched generation ended without taking it goes back to the kind at the next round (T4155)',async t=>{
  const run=await held(t),{f,io,log,units,made}=run;
  await successorRound(f.s,Date.now(),io);
  const w=k.worker(f);assert.equal(w.generation,1,JSON.stringify(log));
  // The generation is gone before it took anything, and a human retires its record.
  process.kill(w.pid,'SIGKILL');
  await until(()=>units.show(unitName(w.id,1)).active==='inactive','the generation ends');
  asHuman(f,()=>retireGeneration(f.s,ROLE,'looked: nothing is left',{log:()=>{},units,read:ownOnly}));
  assert.equal(f.s.task(made).owner,ROLE,'the retirement itself gives nothing back');
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.deepEqual(log.filter(e=>e.step==='hold-ended').map(e=>e.task),[made],JSON.stringify(log));
  const back=f.s.task(made);
  assert.deepEqual([back.owner,back.for_role,back.for_kind,back.status],[null,null,'opus-*','open']);
  assert.equal(ended(f,made).length,1);
  log.length=0;await successorRound(f.s,Date.now(),io);
  assert.equal(ended(f,made).length,1,'once');
});

test('a start held after a retirement that is no longer the role\'s latest is refused, and its task goes back to the kind (T4155)',async t=>{
  const {f,io,log,made}=await held(t);
  f.s.tx(()=>asHuman(f,()=>f.s.event('supervisor-replace',ROLE,'retired',{reason:'a later retirement',worker_id:'another-record',generation:1})));
  log.length=0;await successorRound(f.s,Date.now(),io);
  const last=starts(f).at(-1);
  assert.equal(last.action,'refused',JSON.stringify(log));
  assert.match(last.reason,/no longer the role's latest retirement/);
  assert.equal(k.worker(f),undefined);
  const back=f.s.task(made);
  assert.deepEqual([back.owner,back.for_kind,back.status],[null,'opus-*','open']);
  assert.equal(ended(f,made).length,1);
});

/** opus-1 retired with nothing to do, then moved under the workers setting with one place for its model. */
async function movedUnder(t){
  const run=await k.finished(t),{f}=run;await run.retire();assert.equal(k.worker(f),undefined);
  asHuman(f,()=>{
    setRole(f.s,'sol-1',{kind:'agent',provider:'codex',model:'gpt-6.2-sol'});
    setWorkspaceSettings(f.s,{...workspaceSettings(f.s),finish_roles:[],pick_start_roles:[],workers:[{model:'claude-opus-5-6',advisor:null,number:1}],workers_names:[ROLE]});
  });
  const task=(title)=>asHuman(f,()=>addTask(f.s,{title,needs:'tier-2'})).id;
  const read=()=>{const id=task('Written by another model'),actor=f.s.actor;f.s.actor='sol-1';try{takeTask(f.s,id);submitTask(f.s,id,'ready to read',[ROLE]);}finally{f.s.actor=actor;}return id;};
  const rounds=async(done,why)=>{for(let i=0;i<4&&!done();i++)await successorRound(f.s,Date.now(),run.io);assert.ok(done(),why+': '+JSON.stringify(run.log)+JSON.stringify(wouldDecide(f.s,{acting:true,room:run.io.room,nameOf:(m,kind,target)=>({role:target??ROLE})})));};
  run.log.length=0;return {...run,task,read,rounds};
}

test('a requested read launches its reader, which binds and judges the task without owning it, and is retired after the verdict (T4727)',async t=>{
  const run=await movedUnder(t),{f,fake,log,rounds}=run,id=run.read();
  await rounds(()=>starts(f).at(-1)?.action==='started','the reader starts');
  const asked=starts(f).find(e=>e.by==='workers');
  assert.deepEqual([asked.task,asked.model,asked.read.submission>0],[id,'claude-opus-5-6',true]);
  assert.equal(f.s.role(ROLE).model,'claude-opus-5-6','the setting wrote the model');
  const context=JSON.parse(k.worker(f).context);assert.deepEqual([context.task_id,context.read],[id,asked.read]);
  await until(()=>k.worker(f)?.generation===1&&k.worker(f).state==='reconciling','the launched generation');
  f.task=f.s.task(id);f.task.id=id;
  const {assignment,ready,endWaiter}=await k.handingOver(run,1);
  assert.match(JSON.parse(readFileSync(fake.seen,'utf8')).argv.at(-1),new RegExp(`for the review of ${id}[^]*do not take it`));
  assert.deepEqual({...f.s.get('SELECT mode,task_id FROM checkout_bindings WHERE role=? AND released_at IS NULL',ROLE)},{mode:'review',task_id:Number(id.slice(1))});
  // Its first wait delivers the submission it was started for; it waits on from there.
  const woken=json(await fake.ask(1,'wake','--since',String(assignment.handled_cursor),'--idle-minutes','50','--settle','0'));
  assert.deepEqual([woken.reason,woken.task],['review-submitted',id]);assignment.handled_cursor=woken.cursor;
  await endWaiter();f.s.run("UPDATE receipts SET state='done' WHERE recipient=?",ROLE);
  const requests=()=>f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-idle' AND entity_id=? AND action='requested' AND json_extract(detail,'$.worker_id')=?",ROLE,k.worker(f).id).n;
  await successorRound(f.s,Date.now(),run.io);assert.equal(requests(),0,'kept while the read waits');
  json(await fake.ask(1,'review',id,'--reject','--expect',String(f.s.task(id).version),'--note','One thing to fix'));
  assert.deepEqual([f.s.task(id).owner,f.s.task(id).status],['sol-1','doing']);
  await successorRound(f.s,Date.now(),run.io);assert.equal(requests(),1,JSON.stringify(log));
  // The author's next submission comes before it is ready: it goes on, and ends after that verdict.
  const actor=f.s.actor;f.s.actor='sol-1';submitTask(f.s,id,'fixed',[ROLE]);f.s.actor=actor;
  json(await fake.ask(1,'ack','M'+f.s.get('SELECT max(id) id FROM messages WHERE handover=1').id));
  const early=await ready();assert.notEqual(early.code,0);assert.match(early.err+early.out,/New work, mail or jobs prevent idle shutdown/);
  json(await fake.ask(1,'review',id,'--approve','--expect',String(f.s.task(id).version),'--note','Fixed'));
  json(await ready());
  await rounds(()=>!k.worker(f),'the reader is retired');
  assert.equal(starts(f).filter(e=>e.by==='workers').length,1,'no second start');
  assert.deepEqual([f.s.task(id).owner,f.s.task(id).status,f.s.task(id).reviewed_by],['sol-1','review',ROLE]);
});

test('a ready task launches a worker by the setting, and a read superseded before its launch is refused with the task untouched (T4727)',async t=>{
  const run=await movedUnder(t),{f,rounds,io}=run,look=io.look,id=run.read();
  // Asked for, and held back by a job until the author's submission is gone.
  io.look=(...args)=>({...lookAt(...args),jobs:1});await successorRound(f.s,Date.now(),io);io.look=look;
  assert.equal(starts(f).at(-1).action,'requested');
  f.s.run("UPDATE tasks SET status='doing' WHERE id=?",Number(id.slice(1)));
  await rounds(()=>starts(f).at(-1).action==='refused','refused');
  assert.match(starts(f).at(-1).reason,/no longer in review at submission/);assert.equal(f.s.task(id).owner,'sol-1');assert.equal(k.worker(f),undefined);
  const build=run.task('To do');
  await rounds(()=>starts(f).at(-1).action==='started','the task starts');
  assert.equal(JSON.parse(k.worker(f).context).task_id,build);assert.equal(JSON.parse(k.worker(f).context).read,undefined);
  await running(run);
  assert.equal(json(await run.fake.ask(1,'take',build)).status,'doing');
});

test('a start cancelled by a move while the supervisor is making it launches nothing, and has one outcome (T4728)',async t=>{
  const run=await k.finished(t),{f,io,log,units}=run;await run.retire();
  const task=asHuman(f,()=>addTask(f.s,{title:'Asked by a person',needs:'tier-2',forRole:ROLE})).id;
  f.s.run('UPDATE tasks SET owner=? WHERE id=?',ROLE,Number(task.slice(1)));
  asHuman(f,()=>{setWorkspaceSettings(f.s,{finish_roles:[],pick_start_roles:[]});requestStart(f.s,ROLE,task,f.checkout.checkout_id);});
  const asked=starts(f).at(-1);assert.deepEqual([asked.action,asked.task],['requested',task]);
  // Read, claimed and checked by the round; the move comes before its launch intent is written.
  const show=units.show;let moved=0;
  units.show=(...args)=>{if(!moved++)asHuman(f,()=>moveNames(f.s,ROLE));return show.apply(units,args);};
  log.length=0;await successorRound(f.s,Date.now(),io);units.show=show;
  assert.ok(moved,JSON.stringify(log));assert.equal(k.worker(f),undefined,JSON.stringify(log));
  assert.deepEqual(starts(f).filter(e=>e.id>asked.id).map(e=>[e.action,e.request,e.cancelled]),[['refused',asked.id,true]]);
  assert.match(log.find(e=>e.step==='start-refused').reason,/cancelled or refused while the start was made/);
});
