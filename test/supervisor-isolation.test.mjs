import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { asHuman, successorKit } from './fixtures/successor.mjs';
import { registerCheckout } from '../dist/checkouts.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { openStart, requestStart, START } from '../dist/supervisor-start.js';
import { captureFixtureConfiguration } from '../dist/supervisor-snapshot.js';
import { checkFirstStart } from '../dist/supervisor-check.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { requestStop } from '../dist/control.js';
import { setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';

const other = 'other-worker';
async function setup(t) {
  const f = fixture(t, true), { s } = f, second = join(f.dir, 'second');
  execFileSync('git', ['-C', f.root, 'worktree', 'add', '-q', '-b', 'second', second], {stdio:'pipe'});
  s.actor = other;
  const checkout = registerCheckout(s, second);
  s.actor = 'reviewer';
  const secret = await f.controller.beginLaunch({role:other, task:f.extraTask.id, checkout:checkout.checkout_id,
    directory:second, configuration:captureFixtureConfiguration(s,other,f.program), idempotency_key:'first'}, f.maintenance);
  s.event('supervisor-replace', other, 'blocked', {phase:'first start', transition:secret.transition_id, reason:'registration failed'});
  f.controller.cancelUnreleasedIntent(secret.transition_id, 'registration failed', f.maintenance);
  s.run('UPDATE managed_controllers SET pid=?,process_start=?',2**22+1,'00000000-0000-0000-0000-000000000000:1');
  const kit = successorKit('builder'), fake = kit.supervise(t,f), {io,log,units} = kit.service(t,f);
  fake.real();
  io.read = path => path.endsWith('/environ') ? '' : readFileSync(path,'utf8');
  const ask = () => asHuman(f, () => requestStart(s,'builder',f.task.id,f.checkout.checkout_id,io));
  const held = () => [s.get('SELECT * FROM managed_workers WHERE role=?',other),
    s.get('SELECT * FROM managed_transitions WHERE id=?',secret.transition_id), s.task(f.extraTask.id)];
  return {f,s,io,log,units,ask,held,checkout};
}

test('recovery of an unrelated first start preserves a cancelled generation, block and checkout', async t=>{
  const {s,io,log,units,ask,held} = await setup(t), before = held();
  ask();
  await successorRound(s, Date.now(), io);
  assert.equal(units.started.length,1,JSON.stringify(log));
  assert.equal(openStart(s,'builder'),undefined);
  assert.deepEqual(held(),before);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='supervisor-replace' AND action='cleared'").n,0);
  assert.ok(log.some(e=>e.step==='reserved' && e.role===other && e.generation===1));
});


function preflight({f,s,io}) {
  const host={ ...io, runtime:f.dir, service:()=>({matchingExecutable:true,locks:io.locks,role:'reviewer',workspace:'demo'}) };
  return checkFirstStart(s,'builder',{task:f.task.id,checkout:f.checkout.checkout_id},host).checks.find(c=>c.condition==='controller-reservations');
}

for(const [label,change,reason] of [
  ['active group',({units})=>{units.members=()=>[42];},/left in the unit/],
  ['unavailable manager',({units})=>{units.show=()=>{throw new Error('offline');};},/Cannot verify/],
  ['missing cancellation',({s})=>s.run("UPDATE managed_transitions SET payload=json_remove(payload,'$.cancelled')"),/verified cancellation/],
  ['half identity',({s})=>s.run("UPDATE managed_transitions SET bootstrap_pid=42"),/verified cancellation/],
  ['live waiter enrollment',({s})=>s.event('wake-enrollment',other,'opened',{}),/Waiter/],
  ['STOP',({f})=>asHuman(f,()=>requestStop(f.s,[other])),/STOP/],
  ['capacity',({s})=>{
    const row=s.get("SELECT entity_id,detail FROM events WHERE entity='supervisor-policy'");
    const detail=JSON.parse(row.detail);detail.policy.maximum_workers=1;
    s.event('supervisor-policy',row.entity_id,'configured',detail);
  },/spare capacity/],
]) test('preflight and request refuse '+label,t=>setup(t).then(r=>{
  change(r);
  const check=preflight(r);
  assert.equal(check.state,'unmet');
  assert.match(check.reason,/other-worker generation 1/);
  assert.match(check.reason,reason);
  assert.throws(r.ask,reason);
  assert.equal(openStart(r.s,'builder'),undefined);
}));

test('shared checkout is refused before a request',async t=>{
  const {f,s,io,checkout}=await setup(t);
  assert.throws(()=>asHuman(f,()=>requestStart(s,'builder',f.task.id,checkout.checkout_id,io)),/separation/);
});

test('legacy request cannot ride the new recovery, and a repeated incident is reported once',async t=>{
  const {f,s,io,units,log}=await setup(t);
  asHuman(f,()=>s.event(START,'builder','requested',{task:f.task.id,checkout:f.checkout.checkout_id}));
  await successorRound(s,Date.now(),io);
  await successorRound(s,Date.now(),io);
  assert.equal(units.started.length,0);
  assert.equal(log.filter(e=>e.step==='stand-down' && /other-worker generation 1: Request predates/.test(e.reason)).length,1,JSON.stringify(log));
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='supervisor-recovery'").n,1);
  assert.equal(openStart(s,'builder'),undefined);
});

test('proof changes before execution and a held policy lock both prevent launch',async t=>{
  const r=await setup(t),{s,io,units,ask,held,f}=r;
  const before=held();
  assert.equal(preflight(r).state,'met');
  ask();
  const lock=acquireSupervisorLock(f.controllerPath,'exclusive');
  try {await successorRound(s,Date.now(),io);assert.equal(units.started.length,0);}finally{lock.close();}
  units.members=()=>[42];
  await successorRound(s,Date.now(),io);
  assert.equal(units.started.length,0);
  assert.deepEqual(held(),before);
  assert.equal(s.get("SELECT count(*) n FROM managed_workers").n,1);
});

test('same-role retirement requires positive evidence, then a fresh request and new worker ID',async t=>{
  const f=fixture(t),{s}=f,secret=await f.launch();
  s.event('supervisor-replace','builder','blocked',{transition:secret.transition_id,reason:'failed'});
  f.controller.cancelUnreleasedIntent(secret.transition_id,'failed',f.maintenance);
  const kit=successorKit('builder'),fake=kit.supervise(t,f),{io,units}=kit.service(t,f);
  fake.real();
  io.read=path=>path.endsWith('/environ')?'':readFileSync(path,'utf8');
  const retire=()=>asHuman(f,()=>retireGeneration(s,'builder','verified inactive',io));
  const members=units.members;
  units.members=()=>[123];assert.throws(retire,/left in the unit/);units.members=members;
  assert.equal(retire().worker_id,secret.worker_id);
  assert.equal(s.task(f.task.id).owner,'builder');
  assert.equal(openStart(s,'builder'),undefined);
  assert.equal(units.started.length,0);
  asHuman(f,()=>requestStart(s,'builder',f.task.id,f.checkout.checkout_id,io));
  await successorRound(s,Date.now(),io);
  assert.equal(units.started.length,1);
  assert.notEqual(s.get('SELECT id FROM managed_workers').id,secret.worker_id);
});

for(const released of [false,true]) test('interrupted reserved start at full capacity closes once, released='+released,async t=>{
  const {s,io,units,ask,held,log}=await setup(t), before=held();
  ask();
  const event=s.event.bind(s);
  s.event=(entity,id,action,detail)=>{
    if(released ? entity===START : entity==='supervisor-replace'||action==='refused')throw new Error('inert cut');
    return event(entity,id,action,detail);
  };
  await successorRound(s,Date.now(),io);
  s.event=event;
  assert.equal(s.get('SELECT count(*) n FROM managed_workers').n,2,JSON.stringify(log));
  assert.ok(openStart(s,'builder'));
  await successorRound(s,Date.now(),io);
  assert.equal(openStart(s,'builder'),undefined,JSON.stringify(log));
  assert.equal(s.get("SELECT action FROM events WHERE entity='supervisor-start' ORDER BY id DESC LIMIT 1").action,released?'started':'refused');
  if(!released) assert.ok(log.some(e=>e.phase==='found half way'));
  assert.equal(units.started.length,released?1:0);
  assert.deepEqual(held(),before);
});

test('partial takeover does not authorize the next controller in the same process',async t=>{
  const {FixtureController}=await import('../dist/fixture-controller.js');
  const {s,io,ask,f}=await setup(t);
  ask();await successorRound(s,Date.now(),io);
  const lock=acquireSupervisorLock(f.controllerPath,'exclusive'), maintenance=acquireSupervisorLock(f.maintenancePath,'exclusive');
  try {
    const next=new FixtureController(s,lock);
    assert.equal(next.needsRecovery,true);
    await assert.rejects(next.reconcileController(maintenance));
    assert.equal(next.needsRecovery,true);
  } finally {maintenance.close();lock.close();}
});

test('the same reservation reports a new reason when its unit becomes occupied',async t=>{
  const {s,io,units,f}=await setup(t);
  const legacy=()=>asHuman(f,()=>s.event(START,'builder','requested',{task:f.task.id,checkout:f.checkout.checkout_id}));
  legacy();await successorRound(s,Date.now(),io);
  units.members=()=>[42];
  legacy();await successorRound(s,Date.now(),io);
  const reasons=s.all("SELECT detail FROM events WHERE entity='supervisor-recovery' ORDER BY id").map(r=>JSON.parse(r.detail).reason);
  assert.equal(reasons.length,2);
  assert.match(reasons[0],/Request predates/);
  assert.match(reasons[1],/left in the unit/);
});

/** The human's ceiling, as it is once more roles run than it allows: written past the check that a policy is set with. */
const ceiling=(s,maximum_workers)=>{const row=s.get("SELECT entity_id,detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1"),{policy}=JSON.parse(row.detail);s.event('supervisor-policy',row.entity_id,'configured',{policy:{...policy,maximum_workers}});};

test('a reservation kept beside a start counts workers only: not the orchestrator\'s record, nor its start (T4728)',async t=>{
  const r=await setup(t),{f,s,io,log,units,ask}=r;
  ceiling(s,1);assert.throws(ask,/spare capacity/);
  asHuman(f,()=>setWorkspaceSettings(s,{orchestrator:other}));
  assert.equal(preflight(r).state,'met');ask();await successorRound(s,Date.now(),io);
  assert.equal(units.started.length,1,JSON.stringify(log));
  // The other way round: the worker is the one reserved, and the orchestrator's start is asked for beside it.
  const q=await setup(t);asHuman(q.f,()=>{setRole(q.s,'lead',{kind:'agent',provider:'claude'});q.s.event(START,'lead','requested',{task:'T1',checkout:'elsewhere'});});
  assert.throws(q.ask,/spare capacity/);
  asHuman(q.f,()=>setWorkspaceSettings(q.s,{orchestrator:'lead'}));q.ask();assert.ok(openStart(q.s,'builder'));
});
