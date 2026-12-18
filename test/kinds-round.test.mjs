import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { until } from './fixtures/controller.mjs';
import { successorKit,json,asHuman } from './fixtures/successor.mjs';
import { addTask } from '../dist/tasks.js';
import { successorRound } from '../dist/supervisor-successor.js';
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
