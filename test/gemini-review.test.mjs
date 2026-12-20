import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const start=spawnSync('/bin/sh',['-c',settings.hooks.SessionStart[0].hooks[0].command], {encoding:'utf8'});
assert.equal(start.status,0);
const before=spawnSync('/bin/sh',['-c',settings.hooks.BeforeTool[0].hooks[0].command], {
  encoding:'utf8',input:JSON.stringify({tool_name:'run_shell_command',tool_input:{command:'fixture'}}),
});
assert.equal(JSON.parse(before.stdout).decision,'deny');
assert.equal(readFileSync('/scratch/guard','utf8'),'Bash');
console.log(JSON.stringify({response:'synthetic advisory'}));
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
  const guardCode = "import { readFileSync,writeFileSync } from 'node:fs'; writeFileSync('/scratch/guard',JSON.parse(readFileSync(0,'utf8')).tool_name);";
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
  const start = () => geminiReview(s, profile.role, path, write());
  const lockPath = join(s.path+'.launch','fixture');
  const clean = () => assert.deepEqual(readdirSync(lockPath),[]);
  t.after(() => {s.close();rmSync(dir,{recursive:true,force:true});});
  return { s,task,profile,path,start,write,clean,input,guard,lockPath };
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
  assert.equal((await first).status,'offline-verified');
  await assert.rejects(f.start(),/already consumed/);
  f.clean();
});

test('mid-run STOP and a lost STOP reader abort and clean up', {skip:!namespaces}, async t => {
  const script=cli.replace("console.log(JSON.stringify({response:'synthetic advisory'}));","setInterval(()=>{},1000);");
  for (const loseReader of [false,true]) {
    const f=fixture(t,script);
    const first=f.start();
    const refused=assert.rejects(first,/stopped|STOP/);
    const deadline=Date.now()+5_000;
    try {
      while (!readdirSync(f.lockPath).some(name => name.startsWith('.gemini-review-') && existsSync(join(f.lockPath,name,'hook')))) {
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

test('an absent startup hook is refused even when the CLI reports success', {skip:!namespaces}, async t => {
  const f=fixture(t,"console.log(JSON.stringify({response:'synthetic advisory'}));");
  await assert.rejects(f.start(),/could not verify/);
  f.clean();
});

test('normal launch CLI dispatches the offline review and rejects watched options', {skip:!namespaces}, t => {
  const f=fixture(t);
  const digest=f.write();
  const args=[resolve('bin/sassato.js'),'launch',f.profile.role,'--gemini-review',f.path,'--profile-digest',digest,
    '--db',f.s.path,'--workspace',f.profile.workspace,'--as','human','--json'];
  const watched=spawnSync(process.execPath,[...args,'--watched'],{encoding:'utf8'});
  assert.notEqual(watched.status,0);
  assert.match(watched.stderr,/fresh offline native launch only/);
  const offline=spawnSync(process.execPath,args,{
    encoding:'utf8',env:{...process.env,GEMINI_API_KEY:'synthetic-do-not-forward',GOOGLE_APPLICATION_CREDENTIALS:'/synthetic/credential.json'},
  });
  assert.equal(offline.status,0,offline.stderr);
  assert.equal(JSON.parse(offline.stdout).status,'offline-verified');
  assert.doesNotMatch(offline.stdout,/synthetic advisory/);
  f.clean();
});
