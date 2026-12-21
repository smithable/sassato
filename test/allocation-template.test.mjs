import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { reserveSynthetic } from '../dist/allocation-reserve.js';
import { requestStop } from '../dist/control.js';
import { readyRows } from '../dist/pick.js';
import { change } from '../dist/tasks.js';
import { setRole } from '../dist/coordination.js';
import { recordStartRequest, usedStartSeats } from '../dist/supervisor-start.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { getSupervisorPolicy, setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { approveTemplate, readTemplate, revokeTemplate, approveBudget, enableCapability, revokeControl, allocationAuthority } from '../dist/allocation-template.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'template-'));
  const s = new Store(join(dir, 'fixture.db'), 'human', {create:true});
  t.after(() => { s.close(); rmSync(dir, {recursive:true, force:true}); });
  s.db.exec(`
    INSERT INTO workspaces VALUES(1,'fiction','now'),(2,'other','now');
    INSERT INTO roles(workspace_id,name,kind) VALUES(1,'human','human'),(1,'controller','agent'),(1,'astra-1','agent');
    INSERT INTO registry_projects VALUES('project',1),('outside',2);
    INSERT INTO registry_repositories VALUES('repo','fp','/repo','{}','now');
    INSERT INTO registry_checkouts VALUES('a','repo','one','/a','/gita','{}','now'),('b','repo','two','/b','/gitb','{}','now');
    INSERT INTO project_checkouts VALUES('project','a'),('outside','b');
  `);
  s.use('fiction');
  const controller = '11111111-2222-3333-4444-555555555555';
  setSupervisorPolicy(s, { version:1, controller_id:controller, controller_role:'controller',
    worker_roles:['astra-1'], repository_ids:['repo'], controller_lock:'/controller',
    maintenance_lock:'/maintenance', maximum_workers:1 });
  const input = { version:1, workspace:'fiction', controller, expires:new Date(Date.now()+3600000).toISOString(),
    provider:'claude', model:'claude-sonnet-5-5', advisor:'claude-opus-5-5', effort:'high',
    classes:['tier-3'], first:1, last:4, seats:1, pool:[{repository:'repo',checkout:'a'}],
    gates:{supervision:true,lifecycle:true,placement:true,start:true},
    launch:{sandbox:'read-only',tools:[],approval:'never'} };
  return {s,input};
}

test('direct human approval and revocation require the latest revision and grant no starts', t => {
  const {s,input} = fixture(t);
  const a = approveTemplate(s,'test',input,0);
  assert.throws(() => approveTemplate(s,'test',input,0), /Stale/);
  const b = approveTemplate(s,'test',{...input,first:2},a);
  assert.throws(() => readTemplate(s,'test',a), /superseded/);
  assert.equal(readTemplate(s,'test',b).range.first,2);
  assert.throws(() => revokeTemplate(s,'test',a), /Stale/);
  s.actor = 'astra-1';
  assert.throws(() => approveTemplate(s,'test',input,b), /human/);
  assert.throws(() => revokeTemplate(s,'test',b), /human/);
  s.actor = 'human';
  s.relay = 'astra-1';
  assert.throws(() => approveTemplate(s,'test',input,b), /relayed/);
  assert.throws(() => revokeTemplate(s,'test',b), /relayed/);
  s.relay = null;
  const revoked = revokeTemplate(s,'test',b);
  assert.throws(() => readTemplate(s,'test',b), /revoked/);
  assert.throws(() => readTemplate(s,'test',revoked), /revoked/);
  assert.throws(() => approveTemplate(s,'test',input,0), /Stale/);
  assert.equal(s.all("SELECT * FROM events WHERE entity='supervisor-start'").length,0);
  assert.equal(s.all('SELECT * FROM roles').length,3);
});

test('reject privilege expansion, unpinned models, wrong tiers and foreign checkouts', t => {
  const {s,input} = fixture(t);
  for (const patch of [{version:2},{workspace:'other'},{controller:'other'},{expires:'yesterday'},
    {expires:'2000-01-01T00:00:00.000Z'},{provider:'codex'},{advisor:null},{model:'sonnet'},
    {classes:['tier-1']},{effort:null},{seats:0},{last:2**53},{maximum_workers:32},
    {gates:{...input.gates,restart:true}},{gates:{...input.gates,start:false}},
    {launch:{...input.launch,command:'anything'}},{launch:{...input.launch,tools:['shell']}},
    {pool:[{repository:'repo',checkout:'b'}]},{pool:[...input.pool,...input.pool]}])
    assert.throws(() => approveTemplate(s,'test',{...input,...patch},0));
  assert.equal(s.all("SELECT * FROM events WHERE entity='allocation-template'").length,0);
});

test('registry drift invalidates use without preventing independent revocation', t => {
  const {s,input} = fixture(t);
  const a = approveTemplate(s,'test',input,0);
  s.run("UPDATE registry_checkouts SET fingerprint='changed' WHERE id='a'");
  assert.throws(() => readTemplate(s,'test',a), /configuration changed/);
  revokeTemplate(s,'test',a);
  assert.throws(() => readTemplate(s,'test',a), /revoked/);
});

test('template seats share enrollment limits and replacement does not count twice', t => {
  const {s,input} = fixture(t);
  const supervised_roles = Array.from({length:15}, (_,i) => 'astra-' + (i+1));
  s.event('workspace','fiction','settings-updated',{settings:{supervised_roles}});
  const a = approveTemplate(s,'first',input,0);
  const b = approveTemplate(s,'first',input,a);
  assert.throws(() => approveTemplate(s,'second',input,0), /enrollment/);
  revokeTemplate(s,'first',b);
  const terra = {...input,provider:'codex',model:'gpt-6.3-terra',advisor:null};
  const revision = approveTemplate(s,'second',terra,0);
  assert.equal(readTemplate(s,'second',revision).range.model,'terra');
});

test('one template seat fits 31 policy roles but a second would exceed 32', t => {
  const {s,input} = fixture(t);
  const workers = Array.from({length:31}, (_,i) => 'astra-' + (i+1));
  for (const role of workers.slice(1))
    s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(1,?,'agent')",role);
  setSupervisorPolicy(s,{...getSupervisorPolicy(s),worker_roles:workers});
  approveTemplate(s,'first',input,0);
  assert.throws(() => approveTemplate(s,'second',input,0), /enrollment/);
  assert.equal(getSupervisorPolicy(s).maximum_workers,1);
});

const limits = { template:1, provider:2, workspace:2, controller:1, host:3, starts:2, windowSeconds:60, lifetime:10 };

test('separate approvals default off and reuse revocation leaves fresh allocation intact', t => {
  const {s,input} = fixture(t);
  const a = approveTemplate(s,'test',input,0);
  assert.throws(() => allocationAuthority(s,'test',false), /Missing budget/);
  const b = approveBudget(s,'test',a,limits,0);
  const r = enableCapability(s,'test','reuse',a,b,0);
  assert.throws(() => allocationAuthority(s,'test',true), /allocation disabled/);
  const g = enableCapability(s,'test','allocation',a,b,0);
  assert.deepEqual(allocationAuthority(s,'test',true).revisions,{template:a,budget:b,allocation:g,reuse:r});
  revokeControl(s,'test','reuse',r);
  assert.throws(() => allocationAuthority(s,'test',true), /reuse disabled/);
  assert.equal(allocationAuthority(s,'test',false).revisions.allocation,g);
  const next = approveBudget(s,'test',a,limits,b);
  assert.throws(() => allocationAuthority(s,'test',false), /allocation disabled or stale/);
  assert.throws(() => enableCapability(s,'test','allocation',a,b,g), /stale budget/);
  enableCapability(s,'test','allocation',a,next,g);
  revokeControl(s,'test','budget',next);
  assert.throws(() => allocationAuthority(s,'test',false), /Missing budget/);
});

test('budget limits and control changes fail closed for bad inputs and agent writes', t => {
  const {s,input} = fixture(t);
  const a = approveTemplate(s,'test',input,0);
  for (const patch of [{template:2},{controller:2},{host:-1},{provider:1.5},{starts:undefined},
    {windowSeconds:0},{lifetime:2**53},{restart:true}])
    assert.throws(() => approveBudget(s,'test',a,{...limits,...patch},0));
  const b = approveBudget(s,'test',a,{...limits,host:0},0);
  const g = enableCapability(s,'test','allocation',a,b,0);
  assert.throws(() => allocationAuthority(s,'test',false), /No capacity/);
  assert.throws(() => enableCapability(s,'test','budget',a,b,0), /Unknown capability/);
  s.actor = 'astra-1';
  assert.throws(() => approveBudget(s,'test',a,limits,b), /human/);
  assert.throws(() => enableCapability(s,'test','reuse',a,b,0), /human/);
  assert.throws(() => revokeControl(s,'test','allocation',g), /human/);
});

test('template replacement fences prior authority and stale revocations cannot change it', t => {
  const {s,input} = fixture(t);
  const a = approveTemplate(s,'test',input,0);
  const b = approveBudget(s,'test',a,limits,0);
  const g = enableCapability(s,'test','allocation',a,b,0);
  approveTemplate(s,'test',input,a);
  assert.throws(() => allocationAuthority(s,'test',false), /superseded/);
  assert.throws(() => revokeControl(s,'test','allocation',0), /Stale control/);
  revokeControl(s,'test','allocation',g);
});

function reservationFixture(t, bounds = {}) {
  const {s,input} = fixture(t);
  const template = approveTemplate(s,'test',input,0);
  const budget = approveBudget(s,'test',template,{...limits,...bounds},0);
  const gate = enableCapability(s,'test','allocation',template,budget,0);
  const io = { synthetic:true, epoch:'fixture', singleHost:true, memoryMB:8000, highLoad:false, providerReady:true, cleanCheckouts:['a'] };
  s.run("INSERT INTO managed_controllers VALUES(?,1,'controller','/controller',NULL,NULL,?)", input.controller,io.epoch);
  for (const title of ['First','Next'])
    s.run("INSERT INTO tasks(workspace_id,title,creator,created_at,updated_at,needs) VALUES(1,?,'human','now','now','tier-3')",title);
  s.actor = 'controller';
  return {s,io,gate, reserve:(patch = {},task = 'T1') => reserveSynthetic(s,'test',task,1,{...io,...patch})};
}

test('a reservation with no task does not hide unrelated ready work or release the held task', t => {
  const {s,reserve} = reservationFixture(t);
  reserve();
  s.event('allocation-reservation','missing','reserved',{});
  s.event('allocation-reservation','null','reserved',{task:null});
  assert.deepEqual(readyRows(s).rows.map(row=>row.id),[2]);
});

test('a reserved number blocks later static registration in the same or another workspace', t => {
  const {s,reserve} = reservationFixture(t);
  const {alias}=reserve();
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'human','human')");
  s.actor='human';
  for (const workspace of ['fiction','other']) {
    s.use(workspace);
    assert.throws(()=>setRole(s,alias,{kind:'agent'}),/overlap/);
    assert.throws(()=>setRole(s,alias.replace(/-1$/,'-01'),{kind:'agent'}),/overlap/);
    assert.equal(s.get('SELECT count(*) n FROM roles WHERE name=?',alias).n,0);
    assert.equal(s.get('SELECT count(*) n FROM role_principals WHERE alias=?',alias).n,1);
  }
});

for (const state of ['exited','stopped']) test('worker in state '+state+' still holds the last seat until retirement', t => {
  const {s}=reservationFixture(t);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(1,'prior','agent')");
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at)
    VALUES('prior',1,'prior',?,1,'fixture',?,'claude','fixture','now')`,getSupervisorPolicy(s).controller_id,state);
  assert.equal(usedStartSeats(s),1);
  assert.throws(()=>recordStartRequest(s,'astra-1',{task:'T1',checkout:'a'}),/all in use/);
  assert.equal(s.all("SELECT * FROM events WHERE entity='supervisor-start'").length,0);
});

test('one synthetic intent holds its task, number, seat and checkout across start paths without enrolling a role', t => {
  const {s,reserve,gate} = reservationFixture(t);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'sonnet-opus-01','agent')");
  s.event('checkpoint','sonnet-opus-2','saved',{});
  const r = reserve();
  assert.equal(r.alias,'sonnet-opus-3');
  assert.equal(r.seat,1);
  assert.equal(r.revisions.allocation,gate);
  assert.equal(s.get('SELECT role_key FROM role_principals WHERE principal_id=?',r.id).role_key,'@'+r.id);
  assert.deepEqual(readyRows(s).rows.map(x => x.id),[2]);
  assert.throws(() => change(s,s.task('T1'),{owner:'astra-1'},'assigned'), /held for a numbered/);
  assert.throws(() => recordStartRequest(s,'astra-1',{task:'T2',checkout:'a'}),/numbered allocation/);
  assert.throws(() => recordStartRequest(s,'astra-1',{task:'T1',checkout:'another'}),/numbered allocation/);
  assert.throws(() => reserve({},'T2'),/budget exhausted/);
  s.actor = 'human';
  revokeControl(s,'test','allocation',gate);
  s.actor = 'controller';
  assert.throws(() => reserve({},'T2'),/disabled/);
  assert.equal(usedStartSeats(s),1);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='supervisor-start'").n,0);
  assert.equal(s.get("SELECT count(*) n FROM roles WHERE name GLOB '@*'").n,0);
});

test('reservation rechecks authority, STOP, capacity and demand inside the writer', t => {
  const {s,reserve} = reservationFixture(t);
  for (const patch of [{epoch:'old'},{singleHost:false},{synthetic:false},{memoryMB:2999},{providerReady:false},{cleanCheckouts:[]}])
    assert.throws(() => reserve(patch));
  s.run("UPDATE tasks SET for_role='astra-1' WHERE id=1");
  assert.throws(() => reserve(), /named/);
  s.run("UPDATE tasks SET for_role=NULL,version=2 WHERE id=1");
  assert.throws(() => reserve(), /Stale task/);
  s.actor = 'human';
  requestStop(s,['controller']);
  s.actor = 'controller';
  assert.throws(() => reserve({},'T2'), /STOP/);
  assert.equal(usedStartSeats(s),0);
  assert.equal(s.get('SELECT count(*) n FROM role_principals WHERE incarnation>0').n,0);
});

test('checkout evidence requires a list of exact identifiers', t => {
  const {s,reserve} = reservationFixture(t);
  for (const cleanCheckouts of ['another', null, ['a', false], ['a', '']])
    assert.throws(() => reserve({cleanCheckouts}), /Invalid clean checkout evidence/);
  assert.throws(() => reserve({cleanCheckouts:['another']}), /No clean/);
  assert.equal(usedStartSeats(s),0);
});

test('two failed holds follow the task across numbers without barring other demand', t => {
  const {s,reserve} = reservationFixture(t);
  for (const slot of ['sonnet-opus-1','sonnet-opus-2'])
    s.event('task','T1','reservation-ended',{reservation:{slot}});
  assert.throws(() => reserve(), /Two failed holds/);
  assert.equal(usedStartSeats(s),0);
  assert.equal(reserve({},'T2').task,'T2');
});

test('an unanswered manual start consumes the last seat and resolved requests still consume rate', t => {
  const {s,reserve} = reservationFixture(t,{starts:1});
  const request = recordStartRequest(s,'astra-1',{task:'T2',checkout:'a'});
  assert.throws(() => reserve(),/controller budget/);
  s.event('supervisor-start','astra-1','refused',{request});
  assert.equal(usedStartSeats(s),0);
  assert.throws(() => reserve(),/Start rate/);
});

for (const [label,provider,bounds,checkout,reason] of [
  ['host','codex',{host:1},'b',/Host budget/],
  ['shared provider','claude',{provider:1},'b',/Provider budget/],
  ['unknown provider',null,{provider:1},'b',/Provider budget/],
  ['checkout','codex',{},'a',/No clean/],
  ['other provider','codex',{provider:1},'b',null],
]) test(`cross-workspace pending manual request respects ${label} limits`, t => {
  const {s,reserve} = reservationFixture(t,bounds);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'controller','agent')");
  s.run("INSERT INTO roles(workspace_id,name,kind,provider) VALUES(2,'worker','agent',?)",provider);
  s.use('other');
  recordStartRequest(s,'worker',{task:'T1',checkout});
  s.use('fiction');
  assert.equal(usedStartSeats(s),0);
  if (reason) {
    assert.throws(() => reserve(),reason);
    assert.equal(usedStartSeats(s),0);
  } else {
    assert.equal(reserve().task,'T1');
    assert.equal(usedStartSeats(s),1);
  }
});

test('allocation off leaves unrelated manual starts available even with zero template capacity', t => {
  const {s,input} = fixture(t);
  const revision = approveTemplate(s,'test',input,0);
  approveBudget(s,'test',revision,{...limits,template:0,provider:0,host:0},0);
  assert.throws(() => allocationAuthority(s,'test',false), /No capacity/);
  recordStartRequest(s,'astra-1',{task:'T1',checkout:'a'});
  assert.equal(usedStartSeats(s),1);
});

test('a refused start follows demand to a new slot', t => {
  const {s,reserve} = reservationFixture(t);
  const request = recordStartRequest(s,'astra-1',{task:'T1',checkout:'a'});
  s.event('supervisor-start','astra-1','refused',{request});
  assert.throws(() => reserve(), /Prior start refusal/);
  assert.equal(usedStartSeats(s),0);
  assert.equal(reserve({},'T2').task,'T2');
});

for (const [label,provider,bounds,reason] of [
  ['last host seat','codex',{host:1},/Shared host/],
  ['last provider seat','claude',{provider:1},/Shared provider/],
  ['uncertain provider',null,{provider:1},/Shared provider/],
  ['different provider','codex',{provider:1},null],
]) test(`numbered reservation precedes a foreign manual request for the ${label}`, t => {
  const {s,reserve,gate} = reservationFixture(t,bounds);
  reserve();
  s.actor = 'human';
  revokeControl(s,'test','allocation',gate);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'human','human')");
  s.run("INSERT INTO roles(workspace_id,name,kind,provider) VALUES(2,'worker','agent',?)",provider);
  s.use('other');
  const request = () => recordStartRequest(s,'worker',{task:'T2',checkout:'b'});
  if (reason) assert.throws(request,reason);
  else request();
  assert.equal(usedStartSeats(s),reason ? 0 : 1);
});

test('heavy demand respects load and a reservation in a different workspace', t => {
  const {s,reserve} = reservationFixture(t);
  s.run("UPDATE tasks SET heavy=1 WHERE id=1");
  assert.throws(() => reserve({highLoad:true}), /Machine capacity/);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'controller','agent')");
  s.use('other');
  s.event('allocation-reservation','foreign','reserved',
    {task:'T9',alias:'sonnet-9',checkout:'b',provider:'claude',heavy:1});
  s.use('fiction');
  assert.throws(() => reserve(), /Heavy work/);
  assert.equal(reserve({},'T2').task,'T2');
});

test('concurrent controllers racing for the last seat leave exactly one intent and principal', async t => {
  const {s,io} = reservationFixture(t);
  const runners = ['T1','T2'].map(task => new Worker(`
    const {parentPort,workerData:d} = require('node:worker_threads');
    Promise.all([import(d.storage), import(d.allocation)]).then(([{Store},{reserveSynthetic}]) => {
      const conn = new Store(d.path,'controller');
      conn.use('fiction');
      parentPort.once('message', () => {
        try { parentPort.postMessage(reserveSynthetic(conn,'test',d.task,1,d.io).task); }
        catch (e) { parentPort.postMessage(e.message); }
        finally { conn.close(); }
      });
      parentPort.postMessage('ready');
    });
  `, {eval:true, workerData:{task,io,path:s.path,storage:new URL('../dist/storage.js',import.meta.url).href,
    allocation:new URL('../dist/allocation-reserve.js',import.meta.url).href}}));
  t.after(() => Promise.all(runners.map(r => r.terminate())));
  await Promise.all(runners.map(r => once(r,'message')));
  const outcomes = runners.map(r => once(r,'message'));
  const exits = runners.map(r => once(r,'exit'));
  for (const r of runners) r.postMessage('reserve');
  const results = (await Promise.all(outcomes)).flat();
  await Promise.all(exits);
  assert.equal(results.filter(r => /^T[12]$/.test(r)).length,1,JSON.stringify(results));
  assert.ok(results.includes('Workspace or controller budget exhausted'));
  assert.equal(usedStartSeats(s),1);
  assert.equal(s.get('SELECT count(*) n FROM role_principals WHERE incarnation>0').n,1);
  assert.equal(readyRows(s).rows.length,1);
});

test('failed audit rolls back the alias and leaves the task available', t => {
  const {s,reserve} = reservationFixture(t);
  s.db.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON events WHEN NEW.entity='allocation-reservation' BEGIN SELECT RAISE(ABORT,'audit failed'); END");
  assert.throws(() => reserve(), /audit failed/);
  assert.equal(usedStartSeats(s),0);
  assert.equal(s.get('SELECT count(*) n FROM role_principals WHERE incarnation>0').n,0);
  assert.equal(readyRows(s).rows.length,2);
});

test('eligible workers, provider holds and unsafe historical suffixes prevent new allocations', t => {
  const {s,reserve} = reservationFixture(t);
  s.run("UPDATE roles SET provider='claude',model='claude-sonnet-5-5' WHERE name='astra-1'");
  s.event('workspace','fiction','settings-updated',{settings:{advisor:{'astra-1':'claude-opus-5-5'}}});
  assert.throws(() => reserve(), /Existing worker/);
  s.run("UPDATE roles SET provider='codex',model='gpt-6-astra' WHERE name='astra-1'");
  s.event('checkpoint','sonnet-opus-9007199254740992','saved',{});
  assert.throws(() => reserve(), /Unsafe worker number/);
  s.event('usage-reading','claude','read',{out:true,resets_at:Date.now()/1000+3600,read_at:new Date().toISOString()});
  assert.throws(() => reserve(), /Provider unavailable/);
  assert.equal(usedStartSeats(s),0);
});
