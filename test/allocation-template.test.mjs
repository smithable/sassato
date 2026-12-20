import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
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
