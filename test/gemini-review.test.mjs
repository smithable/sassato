import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, claimGeminiReview, takeTask } from '../dist/tasks.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { geminiReview } from '../dist/launch.js';
import { openReviewCredential, stageGeminiReview } from '../dist/gemini-review-runtime.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const noAuth = `console.error(JSON.stringify({ session_id:'fixture-session',
  error:{ type:'Error', code:41, message:'Please set an Auth method in your fixture settings' } }));
process.exit(41);`;
const cli = `import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
assert.deepEqual(process.argv.slice(2, 8), ['--approval-mode','default','--model','gemini-helium','--output-format','json']);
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
  s.run(`INSERT INTO roles(workspace_id,name,kind,provider,model,working_dir) VALUES(?, 'gemini-reviewer', 'agent', 'gemini', 'gemini-helium', ?)`, s.ws,root);
  const checkout = registerCheckout(s,root);
  const task = addTask(s,{ title:'Review the approved packet', forRole:'gemini-reviewer' });
  s.actor = 'gemini-reviewer'; takeTask(s, task.id); s.actor = 'human';
  const input = join(dir,'packet.txt'), guard = join(dir,'guard.mjs'), path = join(dir,'profile.json');
  const guardCode = `import { readFileSync,readlinkSync,writeFileSync } from 'node:fs';
if (Object.keys(process.env).some(key=>key.startsWith('GOOGLE_')) || process.env.NODE_OPTIONS || process.execArgv.length) process.exit(3);
try { if (readlinkSync('/proc/self/fd/3').includes('private-adc')) process.exit(3); } catch {}
writeFileSync(process.env.HOME+'/guard',JSON.parse(readFileSync(0,'utf8')).tool_name);`;
  writeFileSync(input,'Offline review input'); writeFileSync(guard,guardCode);
  writeFileSync(join(runtime,'package.json'), JSON.stringify({name:'@google/gemini-cli',version:'0.74.1'}));
  writeFileSync(join(bundle,'gemini.js'), script);
  const profile = {
    version:1, workspace:'fixture', role:'gemini-reviewer', task:task.id, taskVersion:s.task(task.id).version,
    checkout:checkout.checkout_id, worktree:root, model:'gemini-helium', expiresAt:Date.now()+60_000,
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
function usePinnedRuntime(profile) {
  const hash=createHash('sha256');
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
  profile.runtime=pinnedRuntime;
  profile.bundleDigest=hash.digest('hex');
}

test('installed pinned Gemini CLI reaches the offline boundary through launch', {skip:!namespaces || !pinnedRuntime}, t => {
  const f=fixture(t);
  usePinnedRuntime(f.profile);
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

const plainCli=String.raw`
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
assert.deepEqual(process.argv.slice(2,8),['--approval-mode','default','--model','gemini-helium','--output-format','json']);
assert.match(process.cwd(), /\/checkout\/\.gemini-review-[^/]+\/task$/);
assert.equal(process.env.HOME,process.cwd().replace(/\/task$/,'/scratch'));
assert.equal(process.env.GEMINI_CLI_HOME,process.env.HOME);
assert.equal(readFileSync('.gemini/.env','utf8'),'');
assert.equal(readFileSync(0,'utf8'),'Offline review input');
assert.equal(statSync('review.txt').mode & 0o777,0o400);
assert.equal(process.env.CLOUDSDK_CONFIG,undefined);
assert.equal(process.env.GEMINI_API_KEY,undefined);
assert.equal(process.env.HTTPS_PROXY,undefined);
assert.equal(process.env.NODE_OPTIONS,undefined);
assert.equal(process.env.GOOGLE_GENAI_USE_VERTEXAI,'true');
assert.equal(process.env.GOOGLE_CLOUD_PROJECT,'fixture-project');
assert.equal(process.env.GOOGLE_CLOUD_LOCATION,'global');
assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS,'/proc/self/fd/3');
const adc=JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS,'utf8'));
assert.equal(adc.source_credentials.refresh_token,${JSON.stringify(dummyRefresh)});
const settings=JSON.parse(readFileSync(process.env.HOME+'/.gemini/settings.json','utf8'));
assert.deepEqual(settings.tools.core,[]);
assert.deepEqual(settings.context,{memoryBoundaryMarkers:[],discoveryMaxDirs:0});
assert.deepEqual(settings.security.auth,{selectedType:'vertex-ai',enforcedType:'vertex-ai'});
const hook=(command,input)=>spawnSync('/bin/sh',['-c',command],{input:JSON.stringify(input),encoding:'utf8'});
const start=hook(settings.hooks.SessionStart[0].hooks[0].command,{hook_event_name:'SessionStart',source:'startup',cwd:process.cwd()});
assert.equal(start.status,0);
const before=hook(settings.hooks.BeforeTool[0].hooks[0].command,{tool_name:'run_shell_command',tool_input:{command:'fixture'}});
assert.equal(JSON.parse(before.stdout).decision,'deny');
assert.equal(readFileSync(process.env.HOME+'/guard','utf8'),'Bash');
writeFileSync(process.env.HOME+'/fixture','private scratch');
${liveSuccess}
`;

test('offline review refuses plain mode before profile consumption or staging',linux,t => {
  const f=fixture(t);
  f.profile.runtimeMode='plain';
  const result=spawnSync(process.execPath,launchArgs(f),{encoding:'utf8'});
  assert.equal(result.status,4);
  assert.equal(result.stdout,'');
  assert.deepEqual(JSON.parse(result.stderr),{error:'Invalid offline Gemini review profile',code:4});
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-review'").n,0);
  assert.ok(!readdirSync(f.profile.worktree).some(name=>name.startsWith('.gemini-review-')));
  f.clean();
});

test('plain review uses the registered worktree, fresh environment and guarded tools',linux,async t => {
  const f=fixture(t,plainCli), original=withVertex(f);
  f.profile.runtimeMode='plain';
  const result=spawnSync(process.execPath,launchArgs(f,'--gemini-live-review'),{
    encoding:'utf8',env:{...process.env,CLOUDSDK_CONFIG:'/synthetic/unrelated',GEMINI_API_KEY:'synthetic-unrelated-key'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).advisory,liveAdvisory);
  assert.equal(result.stderr,'');
  assert.equal(readFileSync(f.profile.vertex.adc,'utf8'),original);
  assert.ok(!readdirSync(f.profile.worktree).some(name=>name.startsWith('.gemini-review-')));
  await assert.rejects(f.start(true),/already consumed/);
  f.clean();
});

test('a guard that takes longer than half a second still runs before the tool is denied (T4602)',linux,async t => {
  const f=fixture(t,plainCli);
  // Its imports come first; then it waits as Node's own start does on a loaded machine.
  const code=readFileSync(f.guard,'utf8').replace(';\n',';\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,800);\n');
  withVertex(f);
  f.profile.runtimeMode='plain';
  writeFileSync(f.guard,code);
  f.profile.guards[0].digest=sha(code);
  assert.deepEqual((await f.start(true)).advisory,liveAdvisory);
  f.clean();
});

test('guards that hang end within one budget for them all, and the tool is still denied (T4655)',linux,t => {
  const f=fixture(t);
  withVertex(f);
  // It takes no notice of a polite end.
  const code="process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);";
  writeFileSync(f.guard,code);
  f.profile.guards=Array.from({length:16},(_,i)=>{const path=join(f.dir,`hangs-${i}.mjs`);writeFileSync(path,code);return {path,digest:sha(code)};});
  const stage=mkdtempSync(join(f.dir,'guard-budget-'));
  stageGeminiReview(stage,{...f.profile,runtimeMode:'plain'},Buffer.from('test packet'));
  const hook=readFileSync(join(stage,'policy','hook.mjs'),'utf8'), budget='performance.now() + 20000';
  assert.ok(hook.includes(budget),'a third of the minute the CLI gives a hook');
  const quick=join(f.dir,'quick-hook.mjs');
  writeFileSync(quick,hook.replace(budget,'performance.now() + 1500'));
  const result=spawnSync(process.execPath,[quick,'tool'],{input:JSON.stringify({tool_name:'run_shell_command',tool_input:{command:'fixture'}}),encoding:'utf8',timeout:30_000});
  // One guard alone has five seconds: had each its own, sixteen would take eighty.
  assert.equal(result.error,undefined);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).decision,'deny');
});

test('plain review refuses altered inputs and removes scratch after a sanitized failure',linux,async t => {
  const f=fixture(t,plainCli.replace(liveSuccess,`console.error(adc.source_credentials.client_secret);process.exit(9);`));
  withVertex(f);
  f.profile.runtimeMode='plain';
  writeFileSync(f.input,'Changed packet');
  await assert.rejects(f.start(true),/review input differs/);
  writeFileSync(f.input,'Offline review input');
  await assert.rejects(f.start(true),{message:'Gemini review child exited with code 9 after the startup hook',code:4});
  assert.ok(!readdirSync(f.profile.worktree).some(name=>name.startsWith('.gemini-review-')));
  f.clean();
});

test('plain auth reads the verified descriptor after the source pathname is replaced',linux,t => {
  const f=fixture(t), original=withVertex(f), directory=join(f.dir,'plain-stage');
  mkdirSync(directory);
  const staged=stageGeminiReview(directory,{...f.profile,runtimeMode:'plain'},Buffer.from('test packet'));
  const credential=openReviewCredential(f.profile.vertex);
  t.after(()=>closeSync(credential.fd));
  renameSync(f.profile.vertex.adc,join(f.dir,'private-adc-original.json'));
  writeFileSync(f.profile.vertex.adc,'synthetic replacement canary',{mode:0o600});
  const probe=`import {createReadStream,lstatSync,readFileSync,realpathSync} from 'node:fs';
const approved=realpathSync(process.env.GOOGLE_APPLICATION_CREDENTIALS);
if (approved !== '/proc/self/fd/3' || !lstatSync(approved).isFile()) process.exit(10);
let bytes=''; for await (const chunk of createReadStream(approved)) bytes+=chunk;
if (bytes !== ${JSON.stringify(original)}) process.exit(11);
if (readFileSync(realpathSync(${JSON.stringify(f.profile.vertex.adc)}),'utf8') !== 'synthetic replacement canary') process.exit(12);
`;
  const call=fd=>spawnSync(staged.executable,[...staged.args.slice(0,2),'--input-type=module','-e',probe],{
    stdio:['ignore','pipe','pipe',...(fd===undefined?[]:[fd])],env:staged.plain.env,encoding:'utf8',
  });
  assert.equal(call(credential.fd).status,0);
  assert.notEqual(call(undefined).status,0);
  const wrong=openReviewCredential({...f.profile.vertex,adc:join(f.dir,'private-adc-original.json')});
  try {
    writeFileSync(join(f.dir,'private-adc-original.json'),'synthetic changed descriptor content');
    assert.equal(call(wrong.fd).status,2);
  } finally { closeSync(wrong.fd); }
});

test('pinned plain CLI reads only the approved synthetic ADC after pathname replacement', {skip:!namespaces || !pinnedRuntime}, t => {
  const f=fixture(t), original=withVertex(f);
  usePinnedRuntime(f.profile);
  mkdirSync(join(f.profile.worktree,'.gemini'));
  writeFileSync(join(f.profile.worktree,'.gemini','.env'),'GEMINI_FIXTURE_AMBIENT=loaded\n');
  const directory=mkdtempSync(join(f.profile.worktree,'.gemini-review-'));
  const staged=stageGeminiReview(directory,{...f.profile,runtimeMode:'plain'},Buffer.from('test packet'));
  const credential=openReviewCredential(f.profile.vertex);
  t.after(()=>closeSync(credential.fd));
  renameSync(f.profile.vertex.adc,join(f.dir,'private-adc-original.json'));
  writeFileSync(f.profile.vertex.adc,'synthetic replacement canary',{mode:0o600});

  const observe=join(f.dir,'observe-pinned-adc.mjs');
  writeFileSync(observe,`import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
if (fs.readFileSync('/proc/net/route','utf8').trim().split('\\n').length !== 1) process.exit(91);
const open = fs.createReadStream;
fs.createReadStream = (path,...args) => {
  const stream=open(path,...args);
  if (path === '/proc/self/fd/3') {
    const hash=createHash('sha256');
    stream.on('data',chunk=>hash.update(chunk));
    stream.on('end',()=> {
      if (hash.digest('hex') !== ${JSON.stringify(sha(original))} || process.env.GEMINI_FIXTURE_AMBIENT) process.exit(92);
      setInterval(()=>{
        try { if (fs.readFileSync(${JSON.stringify(join(directory,'hook'))},'utf8') === 'ready') process.exit(77); } catch {}
      },20);
    });
  }
  return stream;
};
syncBuiltinESMExports();
`);
  const [flag,loader,...cliArgs]=staged.args;
  const launched=spawnSync('/usr/bin/unshare',['--user','--map-root-user','--net','--',
    staged.executable,flag,loader,'--import',observe,...cliArgs],{
    cwd:staged.plain.cwd,env:staged.plain.env,stdio:['pipe','pipe','pipe',credential.fd],
    input:'test packet',encoding:'utf8',timeout:15_000,
  });
  const stage = {
    hook:staged.hookRan(), trust:/trust/i.test(launched.stderr), auth:/auth/i.test(launched.stderr),
    refusedSettings:/Skipping.*system settings|Invalid configuration/i.test(launched.stderr), model:/model/i.test(launched.stderr),
  };
  assert.equal(launched.status,77,`pinned CLI did not stream the approved ADC (${JSON.stringify(stage)})`);
  assert.equal(launched.stdout,'');
  assert.ok(!launched.stderr.includes(dummyRefresh) && !launched.stderr.includes(dummySecret));
  assert.equal(staged.hookRan(),true);
});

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
    ["console.error(adc.source_credentials.client_secret);process.exit(9);",/^Gemini review child exited with code 9 after the startup hook$/],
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

test('live review reports fixed failure stages without child details', {skip:!namespaces}, async t => {
  for (const [script, message] of [
    [`console.error('Invalid configuration in ' + ${JSON.stringify(dummySecret)}); process.exit(1);`,
      'Gemini review CLI configuration was rejected'],
    [`console.error(${JSON.stringify(dummySecret)}); process.exit(9);`,
      'Gemini review child exited with code 9 before the startup hook'],
    [`${liveSuccess}`, 'Gemini review did not verify its startup hook'],
  ]) {
    const f=fixture(t,script);
    withVertex(f);
    await assert.rejects(f.start(true), {message,code:4});
    f.clean();
  }
});

test('only the pinned stderr error shape distinguishes Vertex status 400 from exit 144',linux,async t => {
  const report = { session_id:'01ab0123-4567-89ab-cdef-0123456789ab',
    error:{ type:'Error', message:dummySecret, code:400 } };
  const json = JSON.stringify(report);
  const diagnostic = (stderr, stdout = '', code = 144) =>
    `console.error(${JSON.stringify(stderr)}); console.log(${JSON.stringify(stdout)}); process.exit(${code});`;
  const generic = 'Gemini review child exited with code 144 after the startup hook';
  for (const [ending, message] of [
    [diagnostic(`Synthetic preamble\n${json}`), 'Gemini review reported structured Vertex status 400 after the startup hook'],
    [diagnostic('Unstructured status 400'), generic],
    [diagnostic(json, json), generic],
    [diagnostic(`${json}\n${json}`), generic],
    [diagnostic(JSON.stringify({ ...report, session_id:'forged' })), generic],
    [diagnostic(JSON.stringify({ ...report, error:{ ...report.error, code:'400' } })), generic],
    [diagnostic(json, '', 9), 'Gemini review child exited with code 9 after the startup hook'],
  ]) {
    const f=fixture(t,plainCli.replace(liveSuccess,ending));
    withVertex(f);
    f.profile.runtimeMode='plain';
    await assert.rejects(f.start(true), {message,code:4});
    assert.ok(!readdirSync(f.profile.worktree).some(name=>name.startsWith('.gemini-review-')));
    f.clean();
  }
});

test('unsupported Gemini models are rejected before launching an advisory', linux, async t => {
  const f = fixture(t);
  for (const model of ['gemini-4-carbon', 'gemini-helium-preview', 'gemini']) {
    f.profile.model = model;
    await assert.rejects(f.start(), { message: `Gemini model ${model} is not eligible`, code: 4 });
  }
});

test('Vertex request policy removes only the scoped empty Tool placeholder',linux,t => {
  const f=fixture(t);
  withVertex(f);
  const stage=mkdtempSync(join(f.dir,'vertex-request-'));
  stageGeminiReview(stage,{...f.profile,runtimeMode:'plain'},Buffer.from('test packet'));
  const test = `import assert from 'node:assert/strict';
const calls = [];
globalThis.fetch = (input, init) => { calls.push({ input, init }); };
await import(process.argv[1]);
const method = 'POST';
const address = 'https://aiplatform.googleapis.com/v1/projects/fixture-project/locations/global/publishers/google/models/${f.profile.model}:streamGenerateContent?alt=sse';
const headers = { 'content-length':'100', 'x-fixture':'preserved' };
const empty = { contents:[], generationConfig:{ topK:64 }, tools:[{ functionDeclarations:[] }] };
const declared = { ...empty, tools:[{ functionDeclarations:[{ name:'test' }] }] };
const otherTool = { ...empty, tools:[{ functionDeclarations:[], googleSearch:{} }] };
const configured = { ...empty, toolConfig:{} };
const init = { method, headers, body:JSON.stringify(empty) };
fetch(new URL(address), init);
assert.deepEqual(JSON.parse(calls.at(-1).init.body), { contents:[], generationConfig:{ topK:64 } });
assert.equal(calls.at(-1).init.headers.get('x-fixture'),'preserved');
assert.equal(calls.at(-1).init.headers.has('content-length'),false);
for (const packet of [declared, otherTool, configured]) {
  const unchanged = { ...init, body:JSON.stringify(packet) };
  fetch(address, unchanged);
  assert.equal(calls.at(-1).init, unchanged);
}
fetch(address.replace('fixture-project','other-project'), init);
assert.equal(calls.at(-1).init,init);
fetch(address.replace('aiplatform.googleapis.com','other.invalid'),init);
assert.equal(calls.at(-1).init,init);
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',test,join(stage,'policy','vertex-request.mjs')],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

for (const mode of [undefined,'plain']) test(`mid-run STOP terminates the dummy live CLI (${mode ?? 'default'})`, {skip:mode ? process.platform!=='linux' : !namespaces}, async t => {
  const f=fixture(t,(mode ? plainCli : liveCli).replace(liveSuccess,'setInterval(()=>{},1000);'));
  if (mode) f.profile.runtimeMode=mode;
  const original=withVertex(f), pending=assert.rejects(f.start(true), {message:'Gemini review stopped because launch admission changed',code:4});
  const stageParent=mode ? f.profile.worktree : f.lockPath;
  const deadline=Date.now()+5_000;
  try {
    while (!readdirSync(stageParent).some(name => {
      const hook=join(stageParent,name,'hook');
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
  assert.ok(!readdirSync(stageParent).some(name=>name.startsWith('.gemini-review-')));
  f.clean();
});

test('review children outlive profile freshness but still respect STOP and the task lease',linux,async t => {
  const untilReleased = success => `
const fallback = setTimeout(()=>process.exit(94), 15_000);
const wait = setInterval(() => {
  try { readFileSync('finish-fixture'); } catch { return; }
  clearTimeout(fallback);
  clearInterval(wait);
  ${success}
}, 10);
`;
  const admission = 'Gemini review stopped because launch admission changed';
  const cases = [
    { name:'live advisory succeeds after five minutes and profile expiry', finish:'result' },
    { name:'offline preflight succeeds after five minutes and profile expiry', offline:true, finish:'result' },
    { name:'STOP still cancels after five minutes', finish:'stop', message:admission },
    { name:'expiry of the actual task lease stops a hung child', finish:'lease', message:admission },
  ];
  for (const scenario of cases) await t.test(scenario.name, {skip:scenario.offline && !namespaces}, async sub => {
    const live = !scenario.offline;
    const f = fixture(sub, live ? plainCli.replace(liveSuccess,untilReleased(liveSuccess)) : cli.replace(noAuth,untilReleased(noAuth)));
    if (live) { withVertex(f); f.profile.runtimeMode = 'plain'; }
    sub.mock.timers.enable({ apis:['Date','setTimeout'], now:Date.now() });
    const kill = sub.mock.method(process,'kill');
    const groupKilled = () => kill.mock.calls.some(({ arguments:args }) => args[0]<0 && args[1]==='SIGKILL');
    f.profile.expiresAt = Date.now() + 30_000;
    if (scenario.finish === 'lease') {
      f.s.run('UPDATE tasks SET lease_until=? WHERE workspace_id=? AND id=?',
        new Date(Date.now()+360_000).toISOString(), f.s.ws, Number(f.task.id.slice(1)));
    }
    let finished = false;
    const outcome = f.start(live).then(value => ({ value }), error => ({ error })).finally(() => { finished = true; });
    const parent = live ? f.profile.worktree : f.lockPath;
    const until = performance.now() + 10_000;
    let stage;
    try {
      while (!stage) {
        assert.ok(!finished && performance.now()<until, 'fixture did not reach its startup hook');
        stage = readdirSync(parent).find(name => {
          const hook = join(parent,name,'hook');
          return name.startsWith('.gemini-review-') && existsSync(hook) && readFileSync(hook,'utf8')==='ready';
        });
        if (!stage) await turn();
      }
      sub.mock.timers.tick(61_000);
      assert.equal(groupKilled(),false,'no private one-minute deadline');
      sub.mock.timers.tick(300_000);
      assert.equal(groupKilled(),false,'no private five-minute deadline');
      if (scenario.finish === 'result') writeFileSync(join(parent,stage,'task','finish-fixture'),'complete');
      if (scenario.finish === 'stop') requestStop(f.s,[f.profile.role]);
      const { error, value } = await outcome;
      if (scenario.message) {
        assert.deepEqual({ message:error?.message, code:error?.code }, { message:scenario.message, code:4 });
        assert.equal(groupKilled(),true);
      } else if (live) assert.deepEqual(value?.advisory,liveAdvisory,error?.message);
      else assert.equal(value?.status,'offline-preflight-verified',error?.message);
    } finally {
      if (!finished) requestStop(f.s,[f.profile.role]);
      await outcome;
    }
    assert.ok(!readdirSync(parent).some(name=>name.startsWith('.gemini-review-')));
    f.clean();
  });
});

test('pinned Vertex CLI reaches its startup hook with a synthetic ADC in an isolated network', {skip:!namespaces || !pinnedRuntime}, async t => {
  const f=fixture(t);
  withVertex(f);
  usePinnedRuntime(f.profile);
  const child=spawn('/usr/bin/unshare',['--user','--map-root-user','--net','--',process.execPath,...launchArgs(f,'--gemini-live-review')],{
    env:{PATH:process.env.PATH,LANG:'C.UTF-8'},stdio:['ignore','pipe','pipe'],
  });
  let output='',error='';
  child.stdout.setEncoding('utf8').on('data',data=>{output+=data;});
  child.stderr.setEncoding('utf8').on('data',data=>{error+=data;});
  const done=new Promise((res,rej)=>{child.once('close',res);child.once('error',rej);});
  const deadline=Date.now()+25_000;
  try {
    while (!existsSync(f.lockPath) || !readdirSync(f.lockPath).some(name=>{
      const hook=join(f.lockPath,name,'hook');
      return name.startsWith('.gemini-review-') && existsSync(hook) && readFileSync(hook,'utf8')==='ready';
    })) {
      assert.equal(child.exitCode,null,error);
      assert.ok(Date.now()<deadline,'waiting for the network-isolated pinned CLI startup hook');
      await delay(20);
    }
    requestStop(f.s,[f.profile.role]);
    assert.equal(await done,4,error);
    assert.equal(output,'');
    assert.deepEqual(JSON.parse(error),{error:'Gemini review stopped because launch admission changed',code:4});
    f.clean();
  } finally {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGTERM');
    await done;
  }
});

function humanAdvisory(t, script=liveCli) {
  const model='gemini-helium';
  const dir=mkdtempSync(join(tmpdir(),'sassato-gemini-human-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'checkout'), runtime=join(dir,'runtime'), db=join(dir,'state.db');
  const workspace='fixture', role='gemini-1', profilePath=join(dir,'profile.json');
  const input=join(dir,'packet.txt'), guard=join(dir,'guard.mjs'), config=join(dir,'workspace.json');
  const guardCode="import { readFileSync,writeFileSync } from 'node:fs'; writeFileSync(process.env.HOME+'/guard',JSON.parse(readFileSync(0,'utf8')).tool_name);";
  mkdirSync(root);
  execFileSync('git',['init','-q',root]);
  mkdirSync(join(runtime,'bundle'),{recursive:true});
  writeFileSync(join(runtime,'package.json'),JSON.stringify({name:'@google/gemini-cli',version:'0.74.1'}));
  const runtimeScript=script.replaceAll('gemini-helium',model);
  writeFileSync(join(runtime,'bundle','gemini.js'),runtimeScript);
  writeFileSync(input,'Offline review input');
  writeFileSync(guard,guardCode);
  writeFileSync(config,JSON.stringify({roles:[
    {name:'human',kind:'human'},
    {name:'other-worker',kind:'agent',provider:'claude',working_dir:root},
  ]}));
  const argv=args=>[resolve('bin/sassato.js'),'--db',db,'--workspace',workspace,'--as','human','--json',...args];
  const env=(actor='human')=>({...process.env,SASSATO_ROLE:actor,SASSATO_WORKER_TOKEN:'',SASSATO_WORKER_GENERATION:'',
    SASSATO_PRINCIPAL_ID:'',SASSATO_PRINCIPAL_TOKEN:''});
  const call=(...args)=>spawnSync(process.execPath,argv(args),{
    env:env(args.includes('--as') ? args[args.lastIndexOf('--as')+1] : 'human'),encoding:'utf8',timeout:70_000,
  });
  function okay(...args) {
    const result=call(...args);
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  function fails(code,reason,...args) {
    const result=call(...args);
    assert.equal(result.status,code,result.stderr);
    assert.match(result.stderr,reason);
  }
  const refuses=(reason,...args)=>fails(4,reason,...args);
  okay('init','--config',config);
  okay('role','set',role,'--provider','gemini','--model',model,'--dir',root);
  okay('workspace','set','--open-work-roles',`other-worker,${role}`);
  const checkout=okay('checkout','register','--dir',root);
  function profile(task) {
    const value={
      version:1,workspace,role,task:task.id,taskVersion:task.version,checkout:checkout.checkout_id,
      worktree:root,model,expiresAt:Date.now()+60_000,input,inputDigest:sha('Offline review input'),
      runtime,bundleDigest:sha(JSON.stringify(['gemini.js',sha(runtimeScript)])+'\n'),guards:[{path:guard,digest:sha(guardCode)}],
      claimOpen:true,
    };
    withVertex({dir,profile:value});
    return value;
  }
  function args(value) {
    const bytes=JSON.stringify(value);
    writeFileSync(profilePath,bytes);
    return ['launch',role,'--gemini-live-review',profilePath,'--profile-digest',sha(bytes)];
  }
  return {role,checkout,okay,fails,refuses,profile,args,argv,env,db,workspace,lockPath:join(db+'.launch',workspace)};
}

test('human CLI hands off, launches and completes a named Gemini advisory', linux, t => {
  const f=humanAdvisory(t,plainCli), task=f.okay('add','Synthetic Gemini advisory','--type','review','--needs','tier-3');
  f.okay('role','set','second-worker','--provider','claude');
  f.okay('workspace','set','--close-confirmers','other-worker,second-worker');
  assert.equal(f.okay('placement','check',task.id,f.role,'--act','route').refused,false);
  f.okay('handoff',task.id,f.role,'Route the synthetic advisory');
  const open=f.okay('show',task.id), profile={...f.profile(open),runtimeMode:'plain'};
  assert.equal(open.status,'open');
  assert.equal(open.owner,f.role);
  assert.equal(open.lease_until,null);
  assert.ok(f.okay('pick','--load','0','--mem','8192').picked.some(line=>line.task===task.id && line.to===`to ${f.role}`));
  f.refuses(/no claim to renew/i,'renew',task.id);
  const existing={...profile};
  delete existing.claimOpen;
  f.refuses(/requires the current, unblocked named assignment/, ...f.args(existing));
  assert.equal(f.okay('show',task.id).version,open.version);
  const result=f.okay(...f.args(profile));
  assert.deepEqual(result.advisory,liveAdvisory);
  const closed=f.okay('show',task.id);
  assert.equal(closed.status,'closing');
  assert.equal(closed.owner,f.role);
  assert.equal(closed.closed_by,f.role);
  assert.equal(closed.lease_until,null);
  const claim=closed.history.find(e=>e.action==='gemini-review-claimed');
  assert.equal(claim.actor,'human');
  assert.equal(claim.detail.after.owner,f.role);
  const completion=closed.history[0];
  assert.equal(completion.action,'completed');
  assert.equal(completion.actor,'human');
  assert.equal(completion.detail.claimed_version,claim.detail.after.version);
  assert.match(closed.history[1].detail.note,/Evidence: Accepted Gemini advisory recorded in E\d+/);
  const evidence=f.okay('show',completion.detail.advisory_event);
  assert.equal(evidence.detail.advisory_digest,sha(JSON.stringify(liveAdvisory)));
  f.refuses(/current open named review/, ...f.args(profile));
  f.okay('confirm',`${task.id}@${closed.version}`,'--as','other-worker');
  assert.equal(f.okay('show',task.id).status,'done');
});

test('accepted advisory releases its claim when the ordinary close still requires review', linux, t => {
  const f=humanAdvisory(t,plainCli);
  const task=f.okay('add','Needs a separate review','--for',f.role,'--type','review','--review-required');
  const result=f.okay(...f.args({...f.profile(task),runtimeMode:'plain'}));
  assert.deepEqual(result.advisory,liveAdvisory);
  const released=f.okay('show',task.id);
  assert.equal(released.status,'open');
  assert.equal(released.lease_until,null);
  assert.equal(released.history[0].action,'gemini-review-claim-released');
  assert.match(released.history[0].detail.advisory_event,/^E\d+$/);
});

function legacyAdvisory(t, f, {withheld=false, verified=true, expired=true}={}) {
  const task=f.okay('add','Legacy advisory','--for',f.role,'--type','review');
  const s=new Store(f.db,'human',{managedCredentials:{}});
  try {
    s.use(f.workspace);
    if (expired) t.mock.timers.enable({apis:['Date'],now:Date.now()-5*60*60*1000});
    const claim=claimGeminiReview(s,task.id,f.role,task.version);
    const digest=sha(`Synthetic legacy profile on ${task.id}`);
    s.event('gemini-review',digest,'consumed',{role:f.role,task:task.id,version:task.version,
      claim_version:claim.version,mode:'vertex',runtime_mode:'plain'});
    const event=verified ? `E${s.event('gemini-review',digest,'advisory-verified',{
      role:f.role,task:task.id,profile_version:task.version,...(withheld ? {advisory_withheld:true} : {}),
    })}` : 'E999999';
    const args=followUp=>['gemini-review','reconcile',f.role,task.id,event,'--expect',String(claim.version),'--ref',followUp];
    return {task,version:claim.version,event,args};
  } finally {
    if (expired) t.mock.timers.reset();
    s.close();
  }
}

test('concurrent legacy reconciliation links the follow-up exactly once and preserves confirmation', linux, async t => {
  const f=humanAdvisory(t);
  f.okay('role','set','second-worker','--provider','claude');
  f.okay('workspace','set','--close-confirmers','other-worker,second-worker');
  const followUp=f.okay('add','Receiving task');
  const legacy=legacyAdvisory(t,f);
  f.fails(3,/requires a human role/,...legacy.args(followUp.id),'--as','other-worker');
  const argv=f.argv(legacy.args(followUp.id));
  const reconcile=()=>new Promise((resolve,reject)=>{
    execFile(process.execPath,argv,{env:f.env()},(error,stdout,stderr)=>{
      if (error) reject(new Error(stderr,{cause:error})); else resolve(JSON.parse(stdout));
    });
  });
  const [closed,repeated]=await Promise.all([reconcile(),reconcile()]);
  assert.deepEqual(repeated,closed);
  assert.equal(closed.status,'closing');
  assert.equal(closed.closed_by,f.role);
  assert.equal(closed.lease_until,null);
  const shown=f.okay('show',legacy.task.id);
  assert.equal(shown.history.filter(entry=>entry.action==='completed').length,1);
  assert.equal(shown.history[0].detail.ref,followUp.id);
  assert.equal(shown.history[0].detail.advisory_event,legacy.event);
  assert.equal(shown.history[0].actor,'human');
  assert.match(shown.history[1].detail.note,new RegExp(`completed for ${followUp.id}`));
  assert.deepEqual(f.okay(...legacy.args(followUp.id)),closed);
  const confirmed=f.okay('confirm',`${legacy.task.id}@${closed.version}`,'--as','other-worker');
  assert.equal(confirmed.status,'done');
  assert.deepEqual(f.okay(...legacy.args(followUp.id)),confirmed);
  const wrong=f.okay('add','Another follow-up');
  f.refuses(/different claim or disposition/,...legacy.args(wrong.id));
  f.okay('reopen',legacy.task.id,'Reopen for additional work');
  f.refuses(/exact expired, unchanged claim/,...legacy.args(followUp.id));
});

test('legacy reconciliation refuses withheld, missing, active, stopped, and superseded claims', linux, t => {
  const f=humanAdvisory(t), followUp=f.okay('add','Receiving task');
  const refused=[
    [{withheld:true},/No accepted Gemini advisory/],
    [{verified:false},/No accepted Gemini advisory/],
    [{expired:false},/exact expired, unchanged claim/],
  ];
  for (const [options,reason] of refused) {
    const legacy=legacyAdvisory(t,f,options);
    f.refuses(reason,...legacy.args(followUp.id));
    assert.equal(f.okay('show',legacy.task.id).version,legacy.version);
  }
  const legacy=legacyAdvisory(t,f);
  mkdirSync(f.lockPath,{recursive:true});
  const lock=join(f.lockPath,`${f.role}.lock`);
  writeFileSync(lock,'unverifiable lock');
  f.refuses(/ordinary launcher reserves this role/,...legacy.args(followUp.id));
  rmSync(lock);
  f.okay('stop',f.role,'--no-wait');
  f.refuses(/STOP or an install hold/,...legacy.args(followUp.id));
  f.okay('resume-work',f.role);
  const changed=f.okay('note',legacy.task.id,'Concurrent edit after launch.');
  f.refuses(/exact expired, unchanged claim/,...legacy.args(followUp.id));
  assert.equal(f.okay('show',legacy.task.id).version,changed.version);
});

test('legacy reconciliation refuses waiting, running, and orphaned job reservations', linux, t => {
  const f=humanAdvisory(t), followUp=f.okay('add','Receiving task');
  const legacy=legacyAdvisory(t,f), before=f.okay('show',legacy.task.id);
  const s=new Store(f.db,'human',{managedCredentials:{}});
  try {
    s.use(f.workspace);
    for (const [status,orphans] of [['waiting',null],['running',null],['done','[123]']]) {
      const job=s.run(`INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at,orphans)
        VALUES(?,?,'fixture','[]',?,1,1,1,?,datetime('now'),?)`,s.ws,f.role,status,process.pid,orphans).lastInsertRowid;
      f.refuses(/Waiting, running or unreconciled jobs/,...legacy.args(followUp.id));
      assert.deepEqual(f.okay('show',legacy.task.id),before);
      s.run('DELETE FROM jobs WHERE id=?',job);
    }
    assert.equal(f.okay(...legacy.args(followUp.id)).status,'done');
  } finally { s.close(); }
});

test('Gemini Helium is ineligible for automatic routing and supervisor starts', t => {
  const f=humanAdvisory(t);
  const task=f.okay('add','Unassigned advisory','--type','review','--needs','tier-3');
  const check=f.okay('placement','check',task.id,f.role,'--act','take');
  assert.ok(check.findings.some(finding=>finding.rule==='gemini-manual' && finding.level==='refuse'));
  assert.ok(!f.okay('pick','--load','0','--mem','8192').picked.some(line=>line.task===task.id));
  assert.deepEqual(f.okay('kinds','gemini-*').slots,[]);
  f.fails(2,/placement_roles lists only roles in real_roles/,'workspace','set','--placement-roles',f.role);
  f.fails(2,/placement_start_roles lists only roles in placement_roles/,'workspace','set','--placement-start-roles',f.role);
  const settings=f.okay('workspace','settings');
  assert.ok(settings.open_work_roles.includes(f.role));
  for (const list of ['supervised_roles','replace_roles','actuate_roles','real_roles','placement_roles','placement_start_roles']) {
    assert.ok(!(settings[list]??[]).includes(f.role));
  }
  f.okay('handoff',task.id,f.role,'Name the advisory for manual launch');
  const start=f.okay('supervise','check',f.role,'--task',task.id,'--checkout',f.checkout.checkout_id);
  assert.equal(start.ready,false);
  assert.ok(start.checks.some(check=>check.condition==='provider' && check.state==='unmet' &&
    /Only a claude or a codex role can be started supervised/.test(check.reason)));
  f.okay('role','set',f.role,'--model','gemini-helium-preview');
  const unknown=f.okay('placement','check',task.id,f.role,'--act','route');
  assert.ok(unknown.findings.some(finding=>finding.rule==='model-tier' && finding.level==='refuse'));
});

test('human Gemini claim refuses stale, unrelated, blocked and stopped work', {skip:!namespaces}, t => {
  const f=humanAdvisory(t);
  const other=f.okay('add','Unrelated work','--for','other-worker','--type','review');
  const build=f.okay('add','Build work','--for',f.role,'--type','feature');
  const human=f.okay('add','Human-only work','--human-only','--type','review');
  for(const task of [other,build,human]) {
    f.refuses(/current open named review/, ...f.args(f.profile(task)));
    assert.equal(f.okay('show',task.id).version,task.version);
  }
  const tier=f.okay('add','Tier-1 eligibility fixture','--for',f.role,'--type','review','--needs','tier-1');
  const route=f.okay('placement','check',tier.id,f.role,'--act','route');
  assert.equal(route.refused,true);
  assert.ok(route.findings.some(finding=>finding.rule==='model-tier' && finding.level==='refuse'));
  f.refuses(/Gemini review placement refused.*does not fit tier-1/, ...f.args(f.profile(tier)));
  assert.equal(f.okay('show',tier.id).version,tier.version);
  const task=f.okay('add','Advisory with a prerequisite','--for',f.role,'--type','review');
  f.okay('after',task.id,other.id);
  const waiting=f.okay('show',task.id);
  f.refuses(/unresolved blockers|current open named review/, ...f.args(f.profile(waiting)));
  f.refuses(/current open named review/, ...f.args(f.profile(task)));
  assert.equal(f.okay('show',task.id).version,waiting.version);
  f.okay('stop',f.role,'--no-wait');
  f.refuses(/Stop requested|STOP/, ...f.args(f.profile(waiting)));
  assert.equal(f.okay('show',task.id).version,waiting.version);
});

test('failed human Gemini launch restores an unchanged named open task', {skip:!namespaces}, t => {
  const f=humanAdvisory(t,liveCli.replace(liveSuccess,'process.exit(9);'));
  const task=f.okay('add','Failing Gemini advisory','--for',f.role,'--type','review');
  const profile=f.profile(task);
  f.refuses(/child exited with code 9 after the startup hook/,...f.args(profile));
  const open=f.okay('show',task.id);
  assert.equal(open.status,'open');
  assert.equal(open.owner,task.owner);
  assert.equal(open.for_role,f.role);
  assert.equal(open.lease_until,null);
  assert.equal(open.version,task.version+2);
  assert.equal(open.history[0].action,'gemini-review-claim-released');
  assert.equal(open.history[0].actor,'human');
  f.refuses(/current open named review/,...f.args(profile));
});

test('failed operator launch preserves a concurrent task edit', {skip:!namespaces}, async t => {
  const f=humanAdvisory(t,liveCli.replace(liveSuccess,'setInterval(()=>{},1000);'));
  const task=f.okay('add','Advisory with concurrent note','--for',f.role,'--type','review');
  const child=spawn(process.execPath,f.argv(f.args(f.profile(task))),{env:f.env(),stdio:['ignore','ignore','pipe']});
  let error='';
  child.stderr.setEncoding('utf8').on('data',data=>{error+=data;});
  const done=new Promise((res,rej)=>{child.once('close',res);child.once('error',rej);});
  const deadline=Date.now()+10_000;
  try {
    while (!existsSync(f.lockPath) || !readdirSync(f.lockPath).some(name=>{
      const hook=join(f.lockPath,name,'hook');
      return name.startsWith('.gemini-review-') && existsSync(hook) && readFileSync(hook,'utf8')==='ready';
    })) {
      assert.ok(Date.now()<deadline,'waiting for the disposable CLI startup');
      await delay(20);
    }
    const noted=f.okay('note',task.id,'Concurrent operator note.');
    assert.equal(await done,4,error);
    assert.match(error,/Gemini review stopped because launch admission changed/);
    const current=f.okay('show',task.id);
    assert.equal(current.status,'doing');
    assert.equal(current.owner,f.role);
    assert.equal(current.version,noted.version);
    assert.equal(current.history[0].action,'note');
  } finally {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGTERM');
    await done;
  }
});
