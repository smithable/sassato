import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { registerCheckout } from '../dist/checkouts.js';
import { processIdentity } from '../dist/coordination.js';
import { requestStop } from '../dist/control.js';
import { SCHEMA_VERSION, Store } from '../dist/storage.js';
import { addTask, reviewTask, submitTask, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { checkRunningStandingUse, checkStandingGrant, endStandingGrantBeta, finishStandingUse, issueStandingGrant, previewStandingGrant, reconcileStandingUse, recordStandingRefusal, reserveStandingUse, revokeStandingGrant, showStandingGrant, startStandingUse } from '../dist/standing-grants.js';
import { authorizeStandingInstallSwitch, installReplayConfiguration, recordInstallReview, runStandingInstall, verifyReviewedMerge } from '../dist/standing-install.js';
import { stripStandingGrantsSql } from './fixtures/team.mjs';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';
import { coordinationIdentity } from '../dist/standing-install-identity.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const cli = resolve('bin/sassato.js');
const fixtureModel = 'gemini-4-neon';
const linux = { skip: process.platform !== 'linux' };
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
const refused = (result, message) => { assert.notEqual(result.status, 0); assert.match(result.stderr, message); };
const remote = { as: 'human', caller: 'hassist' };
const human = { as: 'human', caller: 'human' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-standing-grant-'));
  const db = join(dir, 'state.db'), runtime = join(dir, 'runtime'), worktree = join(dir, 'checkout');
  const s = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(worktree);
  mkdirSync(join(runtime, 'bundle'), { recursive: true });
  execFileSync('git', ['init', '-q', worktree]);
  initWorkspace(s, 'fixture', { roles: [
    { name: 'human', kind: 'human' }, { name: 'other-human', kind: 'human' },
    { name: 'hassist', kind: 'agent' }, { name: 'other-relay', kind: 'agent' },
    { name: 'gemini-reviewer', kind: 'agent', provider: 'gemini', model: fixtureModel, working_dir: worktree },
  ] });
  setWorkspaceSettings(s, { human_relays: { human: ['hassist', 'other-relay'] }, said_relays: ['hassist', 'other-relay'] });
  const checkout = registerCheckout(s, worktree);
  const task = addTask(s, { title: 'Review the fixture packet', forRole: 'gemini-reviewer', type: 'review' });
  const input = join(dir, 'packet.txt'), guard = join(dir, 'guard.mjs'), adc = join(dir, 'private-adc.json');
  const success = join(dir, 'allow-success'), linger = join(dir,'keep-running');
  const file = join(dir, 'profile.json'), spec = join(dir, 'grant.json');
  const script = `import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
if (readFileSync(0,'utf8') !== 'Synthetic approved packet') process.exit(83);
const settings = JSON.parse(readFileSync(process.env.HOME+'/.gemini/settings.json','utf8'));
const hook = spawnSync('/bin/sh',['-c',settings.hooks.SessionStart[0].hooks[0].command],{
  input:JSON.stringify({hook_event_name:'SessionStart',source:'startup',cwd:process.cwd()}),
});
if (hook.status !== 0) process.exit(84);
if (existsSync(${JSON.stringify(linger)})) setInterval(()=>{},1000);
else if (!existsSync(${JSON.stringify(success)})) process.exit(9);
else console.log(JSON.stringify({response:JSON.stringify({covered:['fixture'],unproven:[],improvement:'Keep replay evidence.'})}));`;
  const serviceAccount = 'gemini-review@fixture-project.iam.gserviceaccount.com';
  const fakeAdc = JSON.stringify({ type: 'impersonated_service_account', delegates: [],
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:generateAccessToken`,
    source_credentials: { type: 'authorized_user', client_id: 'fixture-client',
      client_secret: 'synthetic-standing-test-secret', refresh_token: 'synthetic-standing-test-token' } });
  writeFileSync(input, 'Synthetic approved packet');
  writeFileSync(guard, 'process.exit(0)');
  writeFileSync(adc, fakeAdc, { mode: 0o600 });
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@google/gemini-cli', version: '0.74.1' }));
  writeFileSync(join(runtime, 'bundle', 'gemini.js'), script);
  const profile = { version: 1, workspace: 'fixture', role: 'gemini-reviewer', task: task.id,
    taskVersion: task.version, checkout: checkout.checkout_id, worktree, model: fixtureModel,
    expiresAt: Date.now() + 60_000, input, inputDigest: sha('Synthetic approved packet'), runtime,
    bundleDigest: sha(JSON.stringify(['gemini.js', sha(script)])+'\n'), guards: [{ path: guard, digest: sha('process.exit(0)') }],
    claimOpen: true, runtimeMode: 'plain', vertex: { project: 'fixture-project', location: 'global', serviceAccount, adc, adcDigest: sha(fakeAdc) } };
  const writeProfile = updates => {
    const bytes = JSON.stringify({ ...profile, taskVersion: s.task(task.id).version, expiresAt: Date.now()+60_000, ...updates });
    writeFileSync(file, bytes, { mode: 0o600 });
    return sha(bytes);
  };
  writeProfile();
  const writeSpec = (overrides = {}) => {
    writeFileSync(spec, JSON.stringify({ human: 'human', relay: 'hassist', expiresAt: null,
      actions: [{ kind: 'gemini-review', profile: file, maxProfileMinutes: 10 }], exclusions: [], ...overrides }));
    return spec;
  };
  writeSpec();
  const environment = caller => ({ ...process.env, SASSATO_ROLE: caller, SASSATO_WORKER_TOKEN: '', SASSATO_WORKER_GENERATION: '' });
  const args = (tail, as) => [cli, '--db', db, '--workspace', 'fixture', '--as', as, '--json', ...tail];
  const run = (tail, actor = human) => spawnSync(process.execPath, args(tail,actor.as), {
    env: environment(actor.caller), encoding: 'utf8', timeout: 20_000,
  });
  const start = (grant, changes, actor = remote) => run(['launch', 'gemini-reviewer', '--gemini-live-review', file,
    '--profile-digest', writeProfile(changes), '--approved-by-human', grant], actor);
  const preview = (overrides) => ok(run(['grant','preview',writeSpec(overrides)],{as:'hassist',caller:'hassist'}));
  const issue = () => ok(run(['grant','issue',preview().grant])).grant;
  let sequence = 0;
  const said = words => Number(s.run(`INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook)
    VALUES(?,?,?,?,?,?,?,1)`, s.ws, `decision-${++sequence}`, 'human', 'hassist', new Date().toISOString(), new Date().toISOString(), words).lastInsertRowid);
  return { s, db, task, checkout, profile, file, writeSpec, run, start, preview, issue, said, writeProfile,
    allowSuccess: () => writeFileSync(success,'confirmed'), keepRunning:()=>writeFileSync(linger,'hold'), args, environment };
}

test('one preview decision binds the named relay and the immutable effective review', linux, t => {
  const f = fixture(t), draft = f.preview();
  assert.equal(draft.actions[0].target, `gemini-reviewer on ${f.task.id}`);
  assert.equal(draft.actions[0].end, 'first verified advisory');
  refused(f.start(draft.grant), /not active/);
  const said = f.said('A separate general approval.');
  refused(f.run(['grant','issue',draft.grant,'--approved-by-human',String(said)],remote), /exact preview issue command/);
  assert.equal(ok(f.run(['grant','issue',draft.grant])).state, 'issued');
  refused(f.start(draft.grant,{}, { as:'human', caller:'other-relay' }), /named relay/);
  refused(f.start(draft.grant,{ runtimeMode:undefined }), /outside the standing grant/);
  refused(f.run(['role','set','gemini-reviewer','--model','changed','--approved-by-human',draft.grant],remote), /scoped live Vertex review/);
  const shown = ok(f.run(['grant','show',draft.grant]));
  assert.equal(shown.uses.length, 0);
  assert.equal(shown.history.filter(event => event.action === 'refused').length, 4);
  assert.equal(f.s.role('gemini-reviewer').model, fixtureModel);
  assert.doesNotMatch(JSON.stringify(shown), /private-adc\.json|synthetic-standing-test-(secret|token)/);
});

test('one recorded human answer issues its exact preview and withdrawal prevents use', linux, t => {
  const f = fixture(t), draft = f.preview(), relay = { as:'hassist', caller:'hassist' };
  const requested = ok(f.run(['add','Standing approval decision'],relay));
  const asked = ok(f.run(['ask-human',requested.id,'Approve this standing review scope?', '--for','human','--command',draft.issue],relay));
  const words = 'Yes, approve this preview.';
  const entry = f.said(words);
  ok(f.run(['answer',asked.id,words,'--said',String(entry),'--approves',draft.issue],remote));
  const another = f.preview();
  refused(f.run(['grant','issue',another.grant,'--approved-by-human',asked.id],remote), /exact preview issue command/);
  ok(f.run(['grant','issue',draft.grant,'--approved-by-human',asked.id],remote));
  ok(f.run(['said','remove',String(entry)]));
  refused(f.start(draft.grant), /not active/);
  assert.equal(ok(f.run(['grant','show',draft.grant])).state, 'source-withdrawn');
});

test('failed review restores its claim and verified advisory permanently ends the action', linux, t => {
  const f = fixture(t), grant = f.issue();
  const before = f.s.task(f.task.id).version;
  refused(f.start(grant), /code 9 after the startup hook/);
  assert.equal(f.s.task(f.task.id).status, 'open');
  assert.equal(f.s.task(f.task.id).version, before + 2);
  f.allowSuccess();
  assert.equal(ok(f.start(grant)).status, 'review-completed');
  const shown = ok(f.run(['grant','show',grant]));
  assert.equal(shown.state, 'ended');
  assert.deepEqual(shown.uses.map(use=>use.outcome),['succeeded','failed']);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-review' AND action='consumed'").n, 2);
  const later = f.issue();
  refused(f.start(later), /terminal condition/);
});

test('exclusions, STOP, expiry and revocation refuse before profile consumption', linux, t => {
  const f = fixture(t);
  const excluded = f.preview({ exclusions:[{ kind:'gemini-review', role:'gemini-reviewer', task:f.task.id }] });
  ok(f.run(['grant','issue',excluded.grant]));
  refused(f.start(excluded.grant), /explicitly excluded/);
  const grant = f.issue();
  requestStop(f.s,['gemini-reviewer']);
  refused(f.start(grant), /STOP|Stop requested/);
  ok(f.run(['grant','revoke',grant]));
  assert.equal(ok(f.run(['grant','show',grant])).state, 'revoked');
  const clock = new Date(Date.now()+60_000);
  t.mock.timers.enable({ apis:['Date'], now:clock });
  const draft = previewStandingGrant(f.s,f.writeSpec({ expiresAt:new Date(clock.getTime()+1_000).toISOString() }));
  issueStandingGrant(f.s,draft.grant);
  t.mock.timers.tick(2_000);
  assert.equal(showStandingGrant(f.s,draft.grant).state, 'expired');
  recordStandingRefusal(f.s,draft.grant,'admission',4);
  t.mock.timers.setTime(clock.getTime());
  assert.equal(showStandingGrant(f.s,draft.grant).state, 'expired');
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-review' AND action='consumed'").n, 0);
});

test('a late claim transaction failure rolls back the reservation and profile consumption together', linux, t => {
  const f=fixture(t), grant=f.issue(), before=f.s.task(f.task.id).version;
  f.s.db.exec(`CREATE TRIGGER reject_fixture_consumption BEFORE INSERT ON events
    WHEN NEW.entity='gemini-review' AND NEW.action='consumed'
    BEGIN SELECT RAISE(ABORT,'Synthetic claim transaction failure'); END;`);
  refused(f.start(grant), /Synthetic claim transaction failure/);
  assert.equal(f.s.task(f.task.id).version,before);
  assert.equal(ok(f.run(['grant','show',grant])).uses.length,0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-review' AND action='consumed'").n,0);
  f.s.db.exec('DROP TRIGGER reject_fixture_consumption');
  f.allowSuccess();
  assert.equal(ok(f.start(grant)).status,'review-completed');
});

test('beta end closes install actions independently of advisory actions', linux, t => {
  const f = fixture(t);
  const install = { kind:'reviewed-install', repository:'smithable/sassato', checkout:f.checkout.checkout_id };
  const draft = f.preview({ actions:[{ kind:'gemini-review', profile:f.file, maxProfileMinutes:10 },install] });
  ok(f.run(['grant','issue',draft.grant]));
  endStandingGrantBeta(f.s);
  assert.deepEqual(ok(f.run(['grant','show',draft.grant])).actions.map(action=>action.ended),[false,true]);
  f.s.relay = 'hassist';
  const prior = process.env.SASSATO_ROLE;
  process.env.SASSATO_ROLE = 'hassist';
  try { assert.throws(()=>checkStandingGrant(f.s,draft.grant,{ ...install,commit:'a'.repeat(40) }),/terminal condition/); }
  finally { if (prior===undefined) delete process.env.SASSATO_ROLE; else process.env.SASSATO_ROLE=prior; }
});

test('a started review can outlive profile freshness but not standing consent', linux, t => {
  const f = fixture(t), start = Date.now();
  const grant = f.preview({ expiresAt:new Date(start+420_000).toISOString() }).grant;
  ok(f.run(['grant','issue',grant]));
  const action = { kind:'gemini-review', profile:{ ...f.profile, expiresAt:start+30_000 } };
  const previous = process.env.SASSATO_ROLE;
  process.env.SASSATO_ROLE = 'hassist';
  f.s.relay = 'hassist';
  t.mock.timers.enable({ apis:['Date'], now:start });
  try {
    const queued = reserveStandingUse(f.s,grant,action,'queued');
    t.mock.timers.tick(30_000);
    assert.throws(()=>startStandingUse(f.s,grant,queued,action),/outside the standing grant/);
    finishStandingUse(f.s,grant,queued,'failed');

    t.mock.timers.setTime(start);
    const running = reserveStandingUse(f.s,grant,action,'running');
    startStandingUse(f.s,grant,running,action);
    t.mock.timers.tick(361_000);
    assert.doesNotThrow(()=>checkRunningStandingUse(f.s,grant,running,action));
    t.mock.timers.tick(59_000);
    assert.throws(()=>checkRunningStandingUse(f.s,grant,running,action),/not active/);
    finishStandingUse(f.s,grant,running,'failed');
  } finally {
    f.s.relay = undefined;
    if (previous===undefined) delete process.env.SASSATO_ROLE;
    else process.env.SASSATO_ROLE = previous;
  }
});

test('revocation cancels a running Gemini use and restores its claim', linux, async t => {
  const f=fixture(t), grant=f.issue();
  f.keepRunning();
  const args=f.args(['launch','gemini-reviewer','--gemini-live-review',f.file,'--profile-digest',f.writeProfile(),'--approved-by-human',grant],'human');
  const child=spawn(process.execPath,args,{env:f.environment('hassist'),stdio:'ignore'});
  const done=new Promise((res,rej)=>{child.once('error',rej);child.once('exit',res);});
  const deadline=Date.now()+10_000;
  try {
    while(!f.s.get('SELECT id FROM standing_grant_uses WHERE started_at IS NOT NULL AND finished_at IS NULL')) {
      assert.equal(child.exitCode,null);
      assert.ok(Date.now()<deadline,'review did not start');
      await delay(20);
    }
    ok(f.run(['grant','revoke',grant]));
    assert.equal(await done,4);
  } finally {
    if(child.exitCode===null && child.signalCode===null) child.kill('SIGTERM');
    await done;
  }
  assert.equal(f.s.task(f.task.id).status,'open');
  assert.equal(ok(f.run(['grant','show',grant])).uses[0].outcome,'failed');
});

test('a verified advisory is withheld at completion if the grant or task admission changed', linux, async t => {
  for (const change of ['revocation', 'STOP']) await t.test(change, sub => {
    const f = fixture(sub), grant = f.issue();
    f.allowSuccess();
    const preload = join(f.profile.worktree, 'change-admission-on-close.mjs');
    const command = change === 'revocation' ? ['grant', 'revoke', grant] : ['stop', 'gemini-reviewer', '--no-wait'];
    writeFileSync(preload, `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  child.prependOnceListener('close', code => {
    if (code !== 0) throw new Error('Expected the inert provider to succeed');
    const result = childProcess.spawnSync(process.execPath, ${JSON.stringify(f.args(command, 'human'))}, {
      env: { ...process.env, SASSATO_ROLE: 'human' }, encoding: 'utf8', timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(result.stderr || 'Could not change fixture admission');
  });
  return child;
};
syncBuiltinESMExports();
`);
    const digest = f.writeProfile();
    const commandArgs = f.args(['launch', 'gemini-reviewer', '--gemini-live-review', f.file,
      '--profile-digest', digest, '--approved-by-human', grant], 'human');
    const result = spawnSync(process.execPath, ['--import', preload, ...commandArgs], {
      env: f.environment('hassist'), encoding: 'utf8', timeout: 20_000,
    });
    assert.equal(result.status, 4, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /advisory withheld because authorization changed/);
    const shown = ok(f.run(['grant','show',grant]));
    assert.equal(shown.actions[0].ended, true);
    assert.equal(shown.uses[0].outcome, 'succeeded');
    assert.ok(shown.history.some(event => event.action === 'refused' && event.reason === 'admission'));
    const event = f.s.get("SELECT detail FROM events WHERE entity='gemini-review' AND entity_id=? AND action='advisory-verified'", digest);
    assert.equal(JSON.parse(event.detail).advisory_withheld, true);
    assert.equal(f.s.task(f.task.id).status, 'open');
    if (change === 'revocation') refused(f.start(f.issue()), /terminal condition/);
  });
});

test('one reservation wins a race and survives process exit until human reconciliation', linux, async t => {
  const f = fixture(t), grant = f.issue();
  const code=`import {readFileSync} from 'node:fs';
import {Store} from './dist/storage.js';
import {parseReviewProfile} from './dist/gemini-review-profile.js';
import {reserveStandingUse} from './dist/standing-grants.js';
const [db, file, grant] = process.argv.slice(1);
const s = new Store(db,'human'); s.use('fixture'); s.relay='hassist';
try { console.log(reserveStandingUse(s,grant,{kind:'gemini-review',profile:parseReviewProfile(readFileSync(file),true)},'synthetic-digest')); }
catch (error) { console.error(error.message); process.exitCode=Number(error.code??1); }
finally { s.close(); }`;
  const race = () => new Promise((resolve,reject) => {
    const child=spawn(process.execPath,['--input-type=module','-e',code,f.db,f.file,grant],{env:f.environment('hassist'),stdio:'ignore'});
    child.once('error',reject); child.once('exit',resolve);
  });
  assert.deepEqual((await Promise.all([race(),race()])).sort(),[0,4]);
  const [use] = ok(f.run(['grant','show',grant])).uses;
  assert.equal(use.outcome,'unknown');
  refused(f.start(grant),/in-flight or unreconciled/);
  refused(f.run(['grant','reconcile',grant,use.id,'failed'],remote),/human's own|human’s own/);
  assert.equal(ok(f.run(['grant','reconcile',grant,use.id,'failed'])).uses[0].outcome,'failed');
  f.allowSuccess();
  assert.equal(ok(f.start(grant)).status,'review-completed');
});

test('upgrading schema 53 retains one-shot use and creates no standing grant', t => {
  const f = fixture(t), entry=f.said('Fixture one-shot decision.');
  f.s.run(`INSERT INTO relay_actions(entry,workspace_id,human,relay,command,action,invoked_at,finished_at,exit_code)
    VALUES(?,?,?,?,?,?,?,?,?)`,entry,f.s.ws,'human','hassist','[]','[]',new Date().toISOString(),new Date().toISOString(),0);
  f.s.db.exec(stripStandingGrantsSql+'PRAGMA user_version=53;');
  assert.equal(ok(f.run(['migrate'])).schema,SCHEMA_VERSION);
  assert.equal(f.s.get('SELECT exit_code FROM relay_actions WHERE entry=?',entry).exit_code,0);
  refused(f.run(['role','set','gemini-reviewer','--model','changed','--approved-by-human',String(entry)],remote),/already been used/);
  assert.deepEqual(ok(f.run(['grant','list'])),[]);
});

test('a database copy preserves grant audit without conveying execution authority', async t => {
  const f=fixture(t), grant=f.issue(), copy=join(f.profile.worktree,'coordination-copy.db');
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
  s.actor='human'; managedEffort(s,f.profile.worktree,'reviewer','high');
  // The reviewer writes as its own generation, whose recorded effort the receipt asks for.
  const reader=new Store(s.path,'reviewer',{ managedCredentials:fixtureCredentials }); reader.use('fixture'); t.after(()=>reader.close());
  reviewTask(reader,task.id,{approve:true,note:'Fixture independent approval',expected_version:s.task(task.id).version});
  const baseline={ root:'/fixture/installation', commit:'a'.repeat(40), build:'b'.repeat(16), coordination:coordinationIdentity(s.path) };
  const evidence={pull:31,head:'c'.repeat(40),tree:'d'.repeat(40),baselineCommit:baseline.commit,
    baselineBuild:baseline.build,replayBuild:'e'.repeat(16),replayConfig:installReplayConfiguration(s).configurationFingerprint};
  const receipt=recordInstallReview(reader,task.id,evidence,baseline);
  const request={ receipt:receipt.receipt,checkout:f.checkout.checkout_id,commit:'2'.repeat(40),ciRun:51 };
  const install={kind:'reviewed-install',repository:'smithable/sassato',checkout:f.checkout.checkout_id};
  const grant=ok(f.run(['grant','issue',f.preview({actions:[install]}).grant])).grant;
  const observations={ pull:{merged:true,base:{ref:'main'},merge_commit_sha:request.commit,head:{sha:evidence.head}},
    merged:{sha:request.commit,tree:{sha:evidence.tree}},
    ci:{id:request.ciRun,head_sha:request.commit,head_branch:'main',event:'push',path:'.github/workflows/ci.yml',status:'completed',conclusion:'success'} };
  return { ...f, baseline, evidence, request, observations, grant };
}

/** An installed package with the files a build is read from. */
function installedPackage(f, build) {
  const path = join(dirname(f.s.path), 'package');
  mkdirSync(join(path, 'dist'), { recursive: true });
  writeFileSync(join(path, 'INSTALLED_COMMIT'), build.commit);
  writeFileSync(join(path, 'INSTALLED_COORDINATION'), build.coordination);
  writeFileSync(join(path, 'dist/build-info.json'), JSON.stringify({ build: build.build }));
  return path;
}

async function asRelay(s, action) {
  const prior = process.env.SASSATO_ROLE;
  process.env.SASSATO_ROLE='hassist'; s.relay='hassist';
  try { return await action(); }
  finally { s.relay=null; if(prior===undefined)delete process.env.SASSATO_ROLE;else process.env.SASSATO_ROLE=prior; }
}

for (const live of ['launcher', 'installer']) test(`reconciliation requires positive exit evidence for the ${live}`, linux, t => {
  const f = installFixture(t), { s, grant, baseline, request } = f, path = installedPackage(f, baseline);
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  // The installer case must get past the launcher check even when /proc is unreadable.
  const launcher = live === 'launcher' ? { pid: process.pid, stdout: identity } :
    spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { processIdentity } from './dist/coordination.js'; process.stdout.write(processIdentity(process.pid))"],
    { encoding: 'utf8' });
  assert.ok(launcher.stdout);
  const use = s.run(`INSERT INTO standing_grant_uses(grant_id,action_index,request_digest,pid,process_identity,reserved_at)
    VALUES(?,0,?,?,?,?)`, Number(grant.slice(1)), request.commit, launcher.pid,
    launcher.stdout, new Date().toISOString()).lastInsertRowid;
  s.run(`INSERT INTO standing_install_uses(use_id,receipt,checkout,merge_commit,ci_run,child_pid,child_identity)
    VALUES(?,?,?,?,?,?,?)`, use, Number(request.receipt.slice(2)), request.checkout, request.commit, request.ciRun,
    live === 'installer' ? process.pid : null, live === 'installer' ? identity : null);
  const reconcile = () => reconcileStandingUse(s, grant, 'GU' + use, 'failed', () => path);
  const reason = live === 'launcher' ? /Standing grant use/ : /installer/;
  assert.throws(reconcile, reason);
  const read = fs.readFileSync;
  const stat = `/proc/${process.pid}/stat`;
  try {
    for (const blocked of [stat, '/proc/sys/kernel/random/boot_id']) {
      fs.readFileSync = (path, ...args) => {
        if (path === blocked) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
        return read(path, ...args);
      };
      syncBuiltinESMExports();
      assert.equal(processIdentity(process.pid), null);
      assert.throws(reconcile, reason);
      assert.equal(s.get('SELECT finished_at FROM standing_grant_uses WHERE id=?', use).finished_at, null);
    }
    // A readable, different start time proves the recorded process is gone.
    fs.readFileSync = (path, ...args) => {
      if (path === stat) return `${process.pid} (fixture) S ${'0 '.repeat(18)}999999999999`;
      return read(path, ...args);
    };
    syncBuiltinESMExports();
    assert.equal(reconcile().uses[0].outcome, 'failed');
  } finally { fs.readFileSync = read; syncBuiltinESMExports(); }
});

test('reconciliation asks npm without the writer lock, and checks everything again after it (T6683)', linux, t => {
  const f = installFixture(t), { s, grant, baseline, request } = f, path = installedPackage(f, baseline);
  const over = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { processIdentity } from './dist/coordination.js'; process.stdout.write(processIdentity(process.pid))"], { encoding: 'utf8' });
  let use;
  const reserve = () => {
    use = Number(s.run(`INSERT INTO standing_grant_uses(grant_id,action_index,request_digest,pid,process_identity,reserved_at)
      VALUES(?,0,?,?,?,?)`, Number(grant.slice(1)), request.commit, over.pid, over.stdout, new Date().toISOString()).lastInsertRowid);
    s.run('INSERT INTO standing_install_uses(use_id,receipt,checkout,merge_commit,ci_run) VALUES(?,?,?,?,?)',
      use, Number(request.receipt.slice(2)), request.checkout, request.commit, request.ciRun);
  };
  reserve();
  const other = new DatabaseSync(s.path, { timeout: 0 });
  t.after(() => other.close());
  let asked = 0;
  const reconcile = (meanwhile = () => {}, outcome = 'failed') => reconcileStandingUse(s, grant, 'GU' + use, outcome, () => {
    asked++; other.exec('BEGIN IMMEDIATE'); meanwhile(); other.exec('COMMIT'); return path;
  });
  const open = () => assert.equal(s.get('SELECT finished_at FROM standing_grant_uses WHERE id=?', use).finished_at, null);
  assert.throws(() => reconcile(undefined, 'succeeded'), /never started/);
  assert.equal(asked, 0, 'npm is not asked for an outcome the store refuses');
  assert.throws(() => reconcile(() => installedPackage(f, { ...baseline, build: 'f'.repeat(16) })), /do not match the reconciled outcome/); open();
  assert.throws(() => reconcile(() => installedPackage(f, { ...baseline, coordination: '0'.repeat(64) })), /not the installed Sassato coordination database/); open();
  installedPackage(f, baseline);
  assert.equal(reconcile().uses[0].outcome, 'failed');
  assert.throws(() => reconcile(), /missing, finished/);
  reserve();
  assert.throws(() => reconcile(() => other.prepare('UPDATE standing_install_uses SET child_pid=?,child_identity=? WHERE use_id=?')
    .run(process.pid, processIdentity(process.pid), use)), /installer is still running/); open();
});

test('reviewed install checks green exact CI and the tree, and rechecks at the inert switch', linux, async t => {
  const f=installFixture(t), { s, request, observations, grant, baseline }=f;
  let live=baseline, childCount=0, switchError;
  const runtime={
    installed:()=>live,
    verify:(_s,request,receipt)=>{
      verifyReviewedMerge(request,receipt,observations.pull,observations.merged,observations.ci);
      return {path:'/fixture/installer',checkoutRoot:f.profile.worktree};
    },
    spawn:(plan,request,use)=>{
      childCount++;
      assert.deepEqual(plan,{path:'/fixture/installer',checkoutRoot:f.profile.worktree});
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
    verify:()=>({path:'/fixture/installer',checkoutRoot:f.profile.worktree}),
    spawn:(_plan,request,use)=>{
      const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
      setImmediate(()=>{
        s.relay=null;
        try { revokeStandingGrant(s,grant); } finally { s.relay='hassist'; }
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
