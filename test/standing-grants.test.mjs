import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { Store } from '../dist/storage.js';
import { addTask, reviewTask, submitTask, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { checkStandingGrant, endStandingGrantBeta, finishStandingUse, issueStandingGrant, previewStandingGrant, reconcileStandingUse, recordStandingRefusal, reserveStandingUse, revokeStandingGrant, showStandingGrant, startStandingUse } from '../dist/standing-grants.js';
import { authorizeStandingInstallSwitch, installReplayConfiguration, recordInstallReview, runStandingInstall, verifyReviewedMerge } from '../dist/standing-install.js';
import { stripStandingGrantsSql } from './fixtures/team.mjs';
import { coordinationIdentity } from '../dist/standing-install-identity.js';

const cli = resolve('bin/sassato.js');
const linux = { skip: process.platform !== 'linux' };
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
const refused = (result, message) => { assert.notEqual(result.status, 0); assert.match(result.stderr, message); };
const remote = { as: 'human', caller: 'assistant' };
const human = { as: 'human', caller: 'human' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-standing-grant-'));
  const db = join(dir, 'state.db'), worktree = join(dir, 'checkout');
  const s = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', worktree]);
  initWorkspace(s, 'fixture', { roles: [
    { name: 'human', kind: 'human' }, { name: 'other-human', kind: 'human' },
    { name: 'assistant', kind: 'agent' }, { name: 'other-relay', kind: 'agent' },
    { name: 'worker', kind: 'agent', provider: 'forest', model: 'oak-1', working_dir: worktree },
  ] });
  setWorkspaceSettings(s, { assistant: 'assistant', human_relays: { human: ['assistant', 'other-relay'] }, said_relays: ['assistant', 'other-relay'] });
  const checkout = registerCheckout(s, worktree);
  const spec = join(dir, 'grant.json'), install = { kind: 'reviewed-install', repository: 'smithable/sassato', checkout: checkout.checkout_id };
  const writeSpec = (overrides = {}) => {
    writeFileSync(spec, JSON.stringify({ human: 'human', relay: 'assistant', expiresAt: null, actions: [install], exclusions: [], ...overrides }));
    return spec;
  };
  const environment = caller => ({ ...process.env, SASSATO_ROLE: caller, SASSATO_WORKER_TOKEN: '', SASSATO_WORKER_GENERATION: '' });
  const args = (tail, as) => [cli, '--db', db, '--workspace', 'fixture', '--as', as, '--json', ...tail];
  const run = (tail, actor = human) => spawnSync(process.execPath, args(tail,actor.as), {
    env: environment(actor.caller), encoding: 'utf8', timeout: 20_000,
  });
  const action = { ...install, commit: 'a'.repeat(40) };
  const admit = (grant, changes, caller) => asRelay(s, () => checkStandingGrant(s, grant, { ...action, ...changes }), caller);
  const preview = (overrides) => ok(run(['grant','preview',writeSpec(overrides)],{as:'assistant',caller:'assistant'}));
  const issue = () => ok(run(['grant','issue',preview().grant])).grant;
  let sequence = 0;
  const said = words => Number(s.run(`INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook)
    VALUES(?,?,?,?,?,?,?,1)`, s.ws, `decision-${++sequence}`, 'human', 'assistant', new Date().toISOString(), new Date().toISOString(), words).lastInsertRowid);
  return { s, db, checkout, worktree, install, action, writeSpec, run, admit, preview, issue, said, environment };
}

function asRelay(s, act, caller = 'assistant') {
  const prior = process.env.SASSATO_ROLE;
  const back = () => { s.relay = null; if (prior === undefined) delete process.env.SASSATO_ROLE; else process.env.SASSATO_ROLE = prior; };
  process.env.SASSATO_ROLE = caller; s.relay = caller;
  let result;
  try { result = act(); } catch (error) { back(); throw error; }
  if (result instanceof Promise) return result.finally(back);
  back(); return result;
}

test('one preview decision binds the named relay and the immutable action', linux, t => {
  const f = fixture(t), draft = f.preview();
  assert.equal(draft.actions[0].target, 'smithable/sassato');
  assert.equal(draft.actions[0].end, 'authenticated beta end');
  assert.throws(() => f.admit(draft.grant), /not active/);
  const said = f.said('A separate general approval.');
  refused(f.run(['grant','issue',draft.grant,'--approved-by-human',String(said)],remote), /exact preview issue command/);
  assert.equal(ok(f.run(['grant','issue',draft.grant])).state, 'issued');
  assert.throws(() => f.admit(draft.grant, {}, 'other-relay'), /named relay/);
  assert.throws(() => f.admit(draft.grant, { checkout: '00000000-0000-0000-0000-000000000001' }), /outside the standing grant/);
  f.admit(draft.grant);
  refused(f.run(['role','set','worker','--model','changed','--approved-by-human',draft.grant],remote), /only to a reviewed installation/);
  const shown = ok(f.run(['grant','show',draft.grant]));
  assert.equal(shown.uses.length, 0);
  assert.equal(shown.history.filter(event => event.action === 'refused').length, 1);
  assert.equal(f.s.role('worker').model, 'oak-1');
});

test('one recorded human answer issues its exact preview and withdrawal prevents use', linux, t => {
  const f = fixture(t), draft = f.preview(), relay = { as:'assistant', caller:'assistant' };
  const requested = ok(f.run(['add','Standing approval decision'],relay));
  const asked = ok(f.run(['ask-human',requested.id,'Approve this standing scope?', '--for','human','--command',draft.issue],relay));
  const words = 'Yes, approve this preview.';
  const entry = f.said(words);
  ok(f.run(['answer',asked.id,words,'--said',String(entry),'--approves',draft.issue],remote));
  const another = f.preview();
  refused(f.run(['grant','issue',another.grant,'--approved-by-human',asked.id],remote), /exact preview issue command/);
  ok(f.run(['grant','issue',draft.grant,'--approved-by-human',asked.id],remote));
  ok(f.run(['said','remove',String(entry)]));
  assert.throws(() => f.admit(draft.grant), /not active/);
  assert.equal(ok(f.run(['grant','show',draft.grant])).state, 'source-withdrawn');
});

test('exclusions, expiry and revocation refuse an action', linux, t => {
  const f = fixture(t), { kind, repository, commit } = f.action;
  const excluded = f.preview({ exclusions: [{ kind, repository, commit }] });
  ok(f.run(['grant','issue',excluded.grant]));
  assert.throws(() => f.admit(excluded.grant), /explicitly excluded/);
  f.admit(excluded.grant, { commit: 'b'.repeat(40) });
  const grant = f.issue();
  ok(f.run(['grant','revoke',grant]));
  assert.equal(ok(f.run(['grant','show',grant])).state, 'revoked');
  assert.throws(() => f.admit(grant), /not active/);
  const clock = new Date(Date.now()+60_000);
  t.mock.timers.enable({ apis:['Date'], now:clock });
  const draft = previewStandingGrant(f.s,f.writeSpec({ expiresAt:new Date(clock.getTime()+1_000).toISOString() }));
  issueStandingGrant(f.s,draft.grant);
  const use = asRelay(f.s, () => reserveStandingUse(f.s,draft.grant,f.action,'queued'));
  t.mock.timers.tick(2_000);
  assert.throws(() => asRelay(f.s, () => startStandingUse(f.s,draft.grant,use,f.action)), /not active/);
  finishStandingUse(f.s,draft.grant,use,'failed');
  assert.equal(showStandingGrant(f.s,draft.grant).state, 'expired');
  recordStandingRefusal(f.s,draft.grant,'admission',4);
  t.mock.timers.setTime(clock.getTime());
  assert.equal(showStandingGrant(f.s,draft.grant).state, 'expired');
});

test('a review action of an earlier version is shown and grants nothing; beta end closes the installs', linux, t => {
  const f = fixture(t), review = { kind: 'earlier-review', role: 'worker', task: 7, checkout: f.install.checkout, model: 'oak-1' };
  const stored = (changes) => {
    const row = f.s.get('SELECT * FROM standing_grants WHERE id=?', Number(f.preview().grant.slice(1)));
    const id = f.s.run('INSERT INTO standing_grants(workspace_id,human,relay,scope,previewed_by,previewed_at) VALUES(?,?,?,?,?,?)',
      row.workspace_id, row.human, row.relay, JSON.stringify({ ...JSON.parse(row.scope), ...changes }), row.previewed_by, row.previewed_at).lastInsertRowid;
    return ok(f.run(['grant','issue',`G${id}`])).grant;
  };
  const both = stored({ actions: [review, f.install], exclusions: [{ kind: 'earlier-review', role: 'worker', task: 8 }] });
  f.admit(both);
  assert.deepEqual(ok(f.run(['grant','show',both])).actions.map(action => [action.target, action.ended]), [['worker on T7', true], ['smithable/sassato', false]]);
  const { stdout } = spawnSync(process.execPath, [cli, '--db', f.db, '--workspace', 'fixture', '--as', 'human', 'grant', 'show', both], { env: f.environment('human'), encoding: 'utf8' });
  assert.match(stdout, /Review by worker on T7 · ended[^]*Excludes worker on T8/);
  const only = stored({ actions: [review] });
  assert.equal(showStandingGrant(f.s, only).state, 'ended');
  assert.throws(() => f.admit(only), /outside the standing grant/);
  refused(f.run(['grant','preview',f.writeSpec({ actions: [review] })], { as:'assistant', caller:'assistant' }), /Unknown standing grant action type/);
  endStandingGrantBeta(f.s);
  assert.equal(showStandingGrant(f.s, both).state, 'ended');
  assert.throws(() => f.admit(both), /terminal condition/);
});

test('one reservation wins a race and survives process exit until human reconciliation', linux, async t => {
  const f = installFixture(t), { grant } = f;
  const code=`import {Store} from './dist/storage.js';
import {reserveStandingUse} from './dist/standing-grants.js';
const [db, action, grant] = process.argv.slice(1);
const s = new Store(db,'human'); s.use('fixture'); s.relay='assistant';
try { reserveStandingUse(s,grant,JSON.parse(action),'synthetic-digest'); }
catch (error) { process.exitCode=Number(error.code??1); }
finally { s.close(); }`;
  const race = () => new Promise((resolve,reject) => {
    const child=spawn(process.execPath,['--input-type=module','-e',code,f.db,JSON.stringify(f.action),grant],{env:f.environment('assistant'),stdio:'ignore'});
    child.once('error',reject); child.once('exit',resolve);
  });
  assert.deepEqual((await Promise.all([race(),race()])).sort(),[0,4]);
  const [use] = ok(f.run(['grant','show',grant])).uses;
  assert.equal(use.outcome,'unknown');
  assert.throws(() => f.admit(grant),/in-flight or unreconciled/);
  refused(f.run(['grant','reconcile',grant,use.id,'failed'],remote),/human's own|human’s own/);
  refused(f.run(['grant','reconcile',grant,use.id,'failed']),/evidence is missing/);
  f.s.run('INSERT INTO standing_install_uses(use_id,receipt,checkout,merge_commit,ci_run) VALUES(?,?,?,?,?)',
    Number(use.id.slice(2)),Number(f.request.receipt.slice(2)),f.request.checkout,f.request.commit,f.request.ciRun);
  assert.throws(() => reconcileStandingUse(f.s,grant,use.id,'succeeded',()=>f.baseline),/never started/);
  assert.equal(reconcileStandingUse(f.s,grant,use.id,'failed',()=>f.baseline).uses[0].outcome,'failed');
  f.admit(grant);
});

test('upgrading schema 53 retains one-shot use and creates no standing grant', t => {
  const f = fixture(t), entry=f.said('Fixture one-shot decision.');
  f.s.run(`INSERT INTO relay_actions(entry,workspace_id,human,relay,command,action,invoked_at,finished_at,exit_code)
    VALUES(?,?,?,?,?,?,?,?,?)`,entry,f.s.ws,'human','assistant','[]','[]',new Date().toISOString(),new Date().toISOString(),0);
  f.s.db.exec(stripStandingGrantsSql+'PRAGMA user_version=53;');
  assert.equal(ok(f.run(['migrate'])).schema,56);
  assert.equal(f.s.get('SELECT exit_code FROM relay_actions WHERE entry=?',entry).exit_code,0);
  refused(f.run(['role','set','worker','--model','changed','--approved-by-human',String(entry)],remote),/already been used/);
  assert.deepEqual(ok(f.run(['grant','list'])),[]);
});

test('a database copy preserves grant audit without conveying execution authority', async t => {
  const f=fixture(t), grant=f.issue(), copy=join(f.worktree,'coordination-copy.db');
  await backup(f.s.db,copy);
  const cloned=new Store(copy,'human',{ readonly:true });
  try { cloned.use('fixture'); assert.equal(showStandingGrant(cloned,grant).state,'database-changed'); }
  finally { cloned.close(); }
});

function installFixture(t) {
  const f=fixture(t), s=f.s;
  s.run("INSERT INTO roles(workspace_id,name,kind,provider,model) VALUES(?, 'builder', 'agent', 'codex', 'gpt-6.2-sol'), (?, 'reviewer', 'agent', 'codex', 'gpt-6.3-astra')",s.ws,s.ws);
  const task=addTask(s,{title:'Reviewed fixture build',forRole:'builder',reviewRequired:true});
  s.actor='builder'; takeTask(s,task.id); submitTask(s,task.id,'Synthetic review request',['reviewer']);
  s.actor='reviewer'; reviewTask(s,task.id,{approve:true,note:'Fixture independent approval',expected_version:s.task(task.id).version});
  const baseline={ root:'/fixture/installation', commit:'a'.repeat(40), build:'b'.repeat(16), coordination:coordinationIdentity(s.path) };
  const evidence={pull:31,head:'c'.repeat(40),tree:'d'.repeat(40),baselineCommit:baseline.commit,
    baselineBuild:baseline.build,replayBuild:'e'.repeat(16),replayConfig:installReplayConfiguration(s).configurationFingerprint};
  const receipt=recordInstallReview(s,task.id,evidence,baseline);
  s.actor='human';
  const request={ receipt:receipt.receipt,checkout:f.checkout.checkout_id,commit:'2'.repeat(40),ciRun:51 };
  const grant=ok(f.run(['grant','issue',f.preview().grant])).grant;
  const observations={ pull:{merged:true,base:{ref:'main'},merge_commit_sha:request.commit,head:{sha:evidence.head}},
    merged:{sha:request.commit,tree:{sha:evidence.tree}},
    ci:{id:request.ciRun,head_sha:request.commit,head_branch:'main',event:'push',path:'.github/workflows/ci.yml',status:'completed',conclusion:'success'} };
  return { ...f, baseline, evidence, request, observations, grant };
}

test('reviewed install checks green exact CI and the tree, and rechecks at the inert switch', linux, async t => {
  const f=installFixture(t), { s, request, observations, grant, baseline }=f;
  let live=baseline, childCount=0, switchError;
  const runtime={
    installed:()=>live,
    verify:(_s,request,receipt)=>{
      verifyReviewedMerge(request,receipt,observations.pull,observations.merged,observations.ci);
      return {path:'/fixture/installer',checkoutRoot:f.worktree};
    },
    spawn:(plan,request,use)=>{
      childCount++;
      assert.deepEqual(plan,{path:'/fixture/installer',checkoutRoot:f.worktree});
      const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
      setImmediate(()=>{
        try {
          authorizeStandingInstallSwitch(s,`GU${use}`,request.commit,f.evidence.replayBuild,request.ciRun,runtime.installed,()=>true);
          live={...baseline,commit:request.commit,build:f.evidence.replayBuild};
        } catch(error) { switchError=error; }
        finally { child.stdin.end(); }
      });
      return child;
    },
  };
  await asRelay(s,async()=>{
    observations.ci.head_sha='3'.repeat(40);
    await assert.rejects(runStandingInstall(s,grant,request,runtime),/not green on the exact/);
    assert.equal(childCount,0);
    observations.ci.head_sha=request.commit;
    observations.merged.tree.sha='4'.repeat(40);
    await assert.rejects(runStandingInstall(s,grant,request,runtime),/tree differs/);
    assert.equal(childCount,0);
    observations.merged.tree.sha=f.evidence.tree;
    const done=await runStandingInstall(s,grant,request,runtime);
    assert.ifError(switchError);
    assert.equal(done.build,f.evidence.replayBuild);
    assert.equal(childCount,1);
    await assert.rejects(runStandingInstall(s,grant,request,runtime),/reviewed baseline/);
  });
  assert.deepEqual(ok(f.run(['grant','show',grant])).uses.map(use=>use.outcome),['succeeded']);
});

test('revocation during inert installation preparation prevents the switch', linux, async t => {
  const f=installFixture(t), { s, request, grant, baseline }=f;
  let switchRefusal;
  const runtime={
    installed:()=>baseline,
    verify:()=>({path:'/fixture/installer',checkoutRoot:f.worktree}),
    spawn:(_plan,request,use)=>{
      const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
      setImmediate(()=>{
        s.relay=null;
        try { revokeStandingGrant(s,grant); } finally { s.relay='assistant'; }
        try { authorizeStandingInstallSwitch(s,`GU${use}`,request.commit,f.evidence.replayBuild,request.ciRun,runtime.installed,()=>true); }
        catch(error) { switchRefusal=error; }
        finally { child.stdin.end(); }
      });
      return child;
    },
  };
  await asRelay(s,()=>assert.rejects(runStandingInstall(s,grant,request,runtime),/before the authorized switch/));
  assert.match(switchRefusal.message,/not active/);
  assert.equal(ok(f.run(['grant','show',grant])).state,'revoked');
});
