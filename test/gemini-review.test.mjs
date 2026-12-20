import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask } from '../dist/tasks.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { geminiReview } from '../dist/launch.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const noAuth = `console.error(JSON.stringify({ session_id:'fixture-session',
  error:{ type:'Error', code:41, message:'Please set an Auth method in your fixture settings' } }));
process.exit(41);`;
const cli = `import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
assert.deepEqual(process.argv.slice(2, 8), ['--approval-mode','default','--model','gemini-fixture','--output-format','json']);
assert.equal(process.cwd(), '/task');
assert.equal(readFileSync(0,'utf8'), 'Offline review input');
assert.equal(existsSync('/home'), false);
assert.equal(existsSync('/etc'), false);
assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert.equal(readFileSync('/proc/net/route','utf8').trim().split('\\n').length,1);
assert.throws(() => writeFileSync('/task/review.txt', 'modified'), { code:'EROFS' });
writeFileSync('/scratch/fixture', 'writable');
const settings = JSON.parse(readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,'utf8'));
assert.deepEqual(settings.tools.core, []);
assert.ok(settings.tools.exclude.includes('run_shell_command'));
assert.equal(settings.hooksConfig.enabled,true);
assert.equal(settings.security.auth.useExternal,true);
const start=spawnSync('/bin/bash',['-c',settings.hooks.SessionStart[0].hooks[0].command], {
  encoding:'utf8',input:JSON.stringify({hook_event_name:'SessionStart',source:'startup',cwd:'/task'}),
});
assert.equal(start.status,0);
const before=spawnSync('/bin/sh',['-c',settings.hooks.BeforeTool[0].hooks[0].command], {
  encoding:'utf8',input:JSON.stringify({tool_name:'run_shell_command',tool_input:{command:'fixture'}}),
});
assert.equal(JSON.parse(before.stdout).decision,'deny');
assert.equal(readFileSync('/scratch/guard','utf8'),'Bash');
${noAuth}
`;

const namespaces = process.platform === 'linux' && spawnSync('/usr/bin/unshare', [
  '--user','--map-root-user','--mount','--pid','--fork','--net','/bin/true',
], { stdio:'ignore' }).status === 0;
const linux = { skip: process.platform !== 'linux' };

function fixture(t, script = cli) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-gemini-review-'));
  const root = join(dir,'checkout'), runtime = join(dir,'runtime'), bundle = join(runtime,'bundle');
  mkdirSync(root); mkdirSync(bundle, { recursive:true });
  execFileSync('git',['init','-q',root]);
  const s = new Store(join(dir,'state.db'),'human',{ create:true });
  initWorkspace(s,'fixture',{ defaultHuman:'human' });
  s.run(`INSERT INTO roles(workspace_id,name,kind,provider,model,working_dir) VALUES(?, 'gemini-reviewer', 'agent', 'gemini', 'gemini-fixture', ?)`, s.ws,root);
  const checkout = registerCheckout(s,root);
  const task = addTask(s,{ title:'Review the approved packet', forRole:'gemini-reviewer' });
  s.actor = 'gemini-reviewer'; takeTask(s, task.id); s.actor = 'human';
  const input = join(dir,'packet.txt'), guard = join(dir,'guard.mjs'), path = join(dir,'profile.json');
  const guardCode = "import { readFileSync,writeFileSync } from 'node:fs'; if(process.env.GOOGLE_APPLICATION_CREDENTIALS)process.exit(3); writeFileSync('/scratch/guard',JSON.parse(readFileSync(0,'utf8')).tool_name);";
  writeFileSync(input,'Offline review input'); writeFileSync(guard,guardCode);
  writeFileSync(join(runtime,'package.json'), JSON.stringify({name:'@google/gemini-cli',version:'0.74.1'}));
  writeFileSync(join(bundle,'gemini.js'), script);
  const profile = {
    version:1, workspace:'fixture', role:'gemini-reviewer', task:task.id, taskVersion:s.task(task.id).version,
    checkout:checkout.checkout_id, worktree:root, model:'gemini-fixture', expiresAt:Date.now()+60_000,
    input, inputDigest:sha('Offline review input'), runtime,
    bundleDigest:sha(JSON.stringify(['gemini.js',sha(script)])+'\n'), guards:[{path:guard,digest:sha(guardCode)}],
  };
  const write = () => { const body = JSON.stringify(profile); writeFileSync(path,body); return sha(body); };
  const start = (live=false) => geminiReview(s, profile.role, path, write(), live);
  const lockPath = join(s.path+'.launch','fixture');
  const clean = () => assert.deepEqual(readdirSync(lockPath),[]);
  t.after(() => {s.close();rmSync(dir,{recursive:true,force:true});});
  return { s,task,profile,path,start,write,clean,input,guard,lockPath,dir };
}

test('rejects stale task, role config, expired profile, and changed source or guard',linux,async t => {
  const f=fixture(t);
  f.profile.taskVersion++;
  await assert.rejects(f.start(),/current, unblocked named assignment/);
  f.profile.taskVersion--;
  f.s.run("UPDATE roles SET model='other' WHERE workspace_id=? AND name=?", f.s.ws,f.profile.role);
  await assert.rejects(f.start(),/configuration/);
  f.s.run("UPDATE roles SET model=? WHERE workspace_id=? AND name=?",f.profile.model,f.s.ws,f.profile.role);
  const expiry=f.profile.expiresAt; f.profile.expiresAt=Date.now()-1;
  await assert.rejects(f.start(),/expired/);
  f.profile.expiresAt=expiry;
  writeFileSync(f.input,'changed');
  await assert.rejects(f.start(),/input differs/);
  writeFileSync(f.input,'Offline review input'); writeFileSync(f.guard,'// changed');
  await assert.rejects(f.start(),/guard changed/);
  f.clean();
});

test('rejects unnamed operator approval, STOP, and outstanding numbered or supervisor reservations',linux,async t => {
  const f=fixture(t);
  f.write();
  await assert.rejects(geminiReview(f.s,f.profile.role,f.path,'0'.repeat(64)),/profile digest differs/);
  f.s.actor=f.profile.role;
  await assert.rejects(f.start(),/human role/);
  f.s.actor='human';
  f.s.event('supervisor-start','other-role','requested',{checkout:f.profile.checkout});
  await assert.rejects(f.start(),/conflicts/);
  f.s.event('supervisor-start','other-role','refused',{});
  f.s.event('allocation-reservation','synthetic','reserved',{checkout:f.profile.checkout});
  await assert.rejects(f.start(),/conflicts/);
  requestStop(f.s,[f.profile.role]);
  await assert.rejects(f.start(),/Stop requested/);
  f.clean();
});

test('offline CLI receives read-only input, scoped scratch and guarded permissions', {skip:!namespaces}, async t => {
  const f=fixture(t);
  const first=f.start();
  await assert.rejects(f.start(),/Launch lock exists/);
  assert.equal((await first).status,'offline-preflight-verified');
  await assert.rejects(f.start(),/already consumed/);
  f.clean();
});

test('mid-run STOP and a lost STOP reader abort and clean up', {skip:!namespaces}, async t => {
  const script=cli.replace(noAuth,'setInterval(()=>{},1000);');
  for (const loseReader of [false,true]) {
    const f=fixture(t,script);
    const first=f.start();
    const refused=assert.rejects(first,/stopped|STOP/);
    const deadline=Date.now()+5_000;
    try {
      while (!readdirSync(f.lockPath).some(name => {
        const hook=join(f.lockPath,name,'hook');
        return name.startsWith('.gemini-review-') && existsSync(hook) && readFileSync(hook,'utf8')==='ready';
      })) {
        assert.ok(Date.now()<deadline, 'waiting for the disposable CLI namespace');
        await delay(20);
      }
    } finally {
      if (loseReader) {
        const original=f.s.get.bind(f.s);
        f.s.get=(sql,...args)=>{
          if (/stop_requests/.test(sql)) throw new Error('injected STOP reader failure');
          return original(sql,...args);
        };
      } else requestStop(f.s,[f.profile.role]);
      await refused;
    }
    assert.ok(!existsSync(join(f.lockPath,f.profile.role+'.lock')));
    f.clean();
  }
});

test('requires a startup hook and the no-auth boundary instead of a model response', {skip:!namespaces}, async t => {
  for (const script of [noAuth, cli.replace(noAuth,"console.log(JSON.stringify({response:'synthetic advisory'}));")]) {
    const f=fixture(t,script);
    await assert.rejects(f.start(),/did not verify startup and the no-auth boundary/);
    f.clean();
  }
});

test('normal launch CLI dispatches the offline review and rejects watched options', {skip:!namespaces}, t => {
  const f=fixture(t);
  const args=launchArgs(f);
  const watched=spawnSync(process.execPath,[...args,'--watched'],{encoding:'utf8'});
  assert.notEqual(watched.status,0);
  assert.match(watched.stderr,/fresh offline native launch only/);
  const offline=spawnSync(process.execPath,args,{
    encoding:'utf8',env:{...process.env,GEMINI_API_KEY:'synthetic-do-not-forward',GOOGLE_APPLICATION_CREDENTIALS:'/synthetic/credential.json'},
  });
  assert.equal(offline.status,0,offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout),{
    role:f.profile.role,task:f.profile.task,provider:'gemini',status:'offline-preflight-verified',modelResponse:false,
  });
  assert.doesNotMatch(offline.stdout,/fixture settings/);
  f.clean();
});

function launchArgs(f, mode='--gemini-review') {
  return [resolve('bin/sassato.js'),'launch',f.profile.role,mode,f.path,'--profile-digest',f.write(),
    '--db',f.s.path,'--workspace',f.profile.workspace,'--as','human','--json'];
}

const pinnedRuntime = process.env.SASSATO_TEST_GEMINI_RUNTIME;
test('installed pinned Gemini CLI reaches the offline boundary through launch', {skip:!namespaces || !pinnedRuntime}, t => {
  const f=fixture(t), hash=createHash('sha256');
  const bundle=join(pinnedRuntime,'bundle');
  function walk(prefix) {
    for (const entry of readdirSync(join(bundle,prefix),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      const file=join(prefix,entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        assert.ok(entry.isFile());
        hash.update(JSON.stringify([file,sha(readFileSync(join(bundle,file)))])+'\n');
      }
    }
  }
  walk('');
  f.profile.runtime=pinnedRuntime;
  f.profile.bundleDigest=hash.digest('hex');
  const launched=spawnSync(process.execPath,launchArgs(f),{encoding:'utf8',timeout:70_000});
  assert.equal(launched.status,0,launched.stderr);
  assert.deepEqual(JSON.parse(launched.stdout),{
    role:f.profile.role,task:f.profile.task,provider:'gemini',status:'offline-preflight-verified',modelResponse:false,
  });
  assert.equal(launched.stderr,'');
  f.clean();
});

const dummySecret='synthetic-oauth-secret-4474';
const dummyRefresh='synthetic-oauth-refresh-4474';
const serviceAccount='gemini-review@fixture-project.iam.gserviceaccount.com';
const iamEndpoint='https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';
const impersonationUrl=(target)=>iamEndpoint+target+':generateAccessToken';
const sourceCredential={
  type:'authorized_user',client_id:'fixture-client',client_secret:dummySecret,refresh_token:dummyRefresh,
  quota_project_id:'fixture-project',
};
const impersonatedCredential={
  type:'impersonated_service_account',delegates:[],quota_project_id:'fixture-project',
  service_account_impersonation_url:impersonationUrl(serviceAccount),source_credentials:sourceCredential,
};
const liveAdvisory={ covered:['The input is read-only'], unproven:['Provider-side execution'], improvement:'Verify the separate deployment.' };
const liveSuccess=`console.log(JSON.stringify({response:JSON.stringify(${JSON.stringify(liveAdvisory)}),stats:{ignored:true}}));`;
const liveCli=cli.replace(noAuth,liveSuccess)
  .replace("assert.equal(existsSync('/etc'), false);",`
assert.equal(existsSync('/etc/resolv.conf'),true);
assert.equal(existsSync('/etc/passwd'),false);
assert.equal(existsSync('/run'),false);
assert.equal(existsSync('/root'),false);
assert.equal(process.env.GOOGLE_CLOUD_PROJECT,'fixture-project');
assert.equal(process.env.GOOGLE_CLOUD_LOCATION,'global');
assert.equal(process.env.GOOGLE_GENAI_USE_VERTEXAI,'true');
assert.equal(process.env.GOOGLE_VERTEX_BASE_URL,undefined);
assert.equal(process.env.HTTPS_PROXY,undefined);
`)
  .replace("assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);",`
assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS,'/runtime/adc.json');
const adc=JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS,'utf8'));
assert.equal(adc.type,'impersonated_service_account');
assert.equal(adc.service_account_impersonation_url,${JSON.stringify(impersonationUrl(serviceAccount))});
assert.equal(adc.source_credentials.type,'authorized_user');
assert.equal(adc.source_credentials.refresh_token,${JSON.stringify(dummyRefresh)});
assert.throws(() => writeFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS,'changed'), { code:'EROFS' });
`)
  .replace("assert.equal(readFileSync('/proc/net/route','utf8').trim().split('\\n').length,1);",'')
  .replace("assert.equal(settings.security.auth.useExternal,true);",
    "assert.deepEqual(settings.security.auth,{selectedType:'vertex-ai',enforcedType:'vertex-ai'});");

function withVertex(f, credential=impersonatedCredential) {
  const adc=join(f.dir,'private-adc.json'), bytes=JSON.stringify(credential);
  writeFileSync(adc,bytes,{mode:0o600});
  f.profile.vertex={ project:'fixture-project', location:'global', serviceAccount, adc, adcDigest:sha(bytes) };
  return bytes;
}

test('live mode needs an exact private Vertex profile and respects provider usage holds',linux,async t => {
  const f=fixture(t);
  withVertex(f);
  await assert.rejects(f.start(),/Invalid offline Gemini review profile/);
  const oldDigest=f.profile.vertex.adcDigest;
  f.profile.vertex.adcDigest='0'.repeat(64);
  await assert.rejects(f.start(true),/Could not verify the private impersonated Google ADC/);
  f.profile.vertex.adcDigest=oldDigest;
  f.s.event('usage-reading','gemini','read',{
    provider:'gemini',window:'fixture',used_percent:100,out:true,read_at:new Date().toISOString(),
    resets_at:Math.floor(Date.now()/1000)+60,source:'fixture',
  });
  await assert.rejects(f.start(true),/provider usage is on hold/);
  f.clean();
});

test('live mode refuses a direct user credential or a different impersonation target',linux,async t => {
  const f=fixture(t);
  for (const credential of [
    sourceCredential,
    { ...impersonatedCredential, service_account_impersonation_url:
      impersonationUrl('other-review@fixture-project.iam.gserviceaccount.com') },
    { ...impersonatedCredential, service_account_impersonation_url:
      impersonationUrl(serviceAccount).replace('iamcredentials.googleapis.com','fixture.invalid') },
    { ...impersonatedCredential, delegates:[serviceAccount] },
  ]) {
    withVertex(f,credential);
    await assert.rejects(f.start(true),/Could not verify the private impersonated Google ADC/);
    assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-review'").n,0);
    f.clean();
  }
});

test('native live command scopes matching impersonated ADC and returns only the advisory', {skip:!namespaces}, t => {
  const f=fixture(t,liveCli), original=withVertex(f);
  const launched=spawnSync(process.execPath,launchArgs(f,'--gemini-live-review'),{
    encoding:'utf8',timeout:70_000,env:{...process.env,GEMINI_API_KEY:'synthetic-unrelated-key',
      GOOGLE_APPLICATION_CREDENTIALS:'/synthetic/unrelated.json',GOOGLE_VERTEX_BASE_URL:'https://fixture.invalid',HTTPS_PROXY:'https://fixture.invalid'},
  });
  assert.equal(launched.status,0,launched.stderr);
  assert.deepEqual(JSON.parse(launched.stdout),{
    role:f.profile.role,task:f.profile.task,provider:'gemini',status:'review-completed',modelResponse:true,advisory:liveAdvisory,
  });
  assert.equal(launched.stderr,'');
  assert.equal(readFileSync(f.profile.vertex.adc,'utf8'),original);
  f.clean();
});

test('live review discards failing diagnostics and refuses a credential in the advisory', {skip:!namespaces}, async t => {
  for (const [ending,reason] of [
    ["console.error(adc.source_credentials.client_secret);process.exit(9);",/did not complete/],
    ["console.log(JSON.stringify({response:JSON.stringify({covered:[adc.source_credentials.refresh_token],unproven:[],improvement:'Review'})}));",/publishable advisory/],
    ["console.log(JSON.stringify({response:JSON.stringify({covered:[],unproven:[],improvement:adc.source_credentials.client_secret})}));",/publishable advisory/],
  ]) {
    const f=fixture(t,liveCli.replace(liveSuccess,ending));
    withVertex(f);
    await assert.rejects(f.start(true), error=>{
      assert.match(error.message,reason);
      assert.ok(!error.message.includes(dummySecret) && !error.message.includes(dummyRefresh));
      return true;
    });
    f.clean();
  }
});

test('mid-run STOP terminates the dummy live CLI and releases the role lock', {skip:!namespaces}, async t => {
  const f=fixture(t,liveCli.replace(liveSuccess,'setInterval(()=>{},1000);'));
  const original=withVertex(f), pending=assert.rejects(f.start(true),/stopped/);
  const deadline=Date.now()+5_000;
  try {
    while (!readdirSync(f.lockPath).some(name => {
      const hook=join(f.lockPath,name,'hook');
      return name.startsWith('.gemini-review-') && existsSync(hook) && readFileSync(hook,'utf8')==='ready';
    })) {
      assert.ok(Date.now()<deadline, 'waiting for the disposable live CLI');
      await delay(20);
    }
  } finally {
    requestStop(f.s,[f.profile.role]);
    await pending;
  }
  assert.equal(readFileSync(f.profile.vertex.adc,'utf8'),original);
  f.clean();
});
