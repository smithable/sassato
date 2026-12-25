import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync,readdirSync,mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { registerSession,endSession,sessionState,processIdentity } from '../dist/coordination.js';
import { launchWatched,checkSettings,watchRoles } from '../dist/extensions/codex/launch-watched.js';
import { watchStatus } from '../dist/extensions/codex/launch-watch.js';

const thread='a3f1c2d4-5b6e-4f70-8a9b-0c1d2e3f4a5b';
// A fake codex: `app-server` on stdio answers initialize and thread/start with the -c settings it was given
// (FAKE_MODEL overrides the model, to show a mismatch); `app-server --listen unix://P` opens P and stays up;
// a window (`--remote E resume T`) stays up.
const fake=`#!/usr/bin/env node
const net=require('net'),args=process.argv.slice(2);
const c=key=>{const i=args.findIndex((a,j)=>args[j-1]==='-c'&&a.startsWith(key+'='));return i<0?undefined:JSON.parse(args[i].slice(key.length+1));};
if(args[0]==='--version'&&process.env.FAKE_WATCH_VERSION){console.log('unrecognised fixture version');process.exit(0);}
const listen=args.indexOf('--listen');
if(args[0]==='app-server'&&listen>0){net.createServer().listen(args[listen+1].slice(7));}
else if(args[0]==='app-server'){
  let buf='';process.stdin.on('data',d=>{buf+=d;let at;while((at=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,at));buf=buf.slice(at+1);
    if(m.id===1)console.log(JSON.stringify({id:1,result:{}}));
    if(m.id===2){const sandbox={'read-only':'readOnly','workspace-write':'workspaceWrite'}[c('sandbox_mode')];
      console.log(JSON.stringify({id:2,result:{model:process.env.FAKE_MODEL||c('model'),sandbox:{type:sandbox},approvalPolicy:c('approval_policy'),reasoningEffort:c('model_reasoning_effort')??'medium'}}));}}});
}
setInterval(()=>{},1000);
`;

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'sas-lwatched-')),db=join(dir,'db'),codex=join(dir,'codex');
  writeFileSync(codex,fake,{mode:0o700});
  const originalPath=process.env.PATH,distro=process.env.WSL_DISTRO_NAME;process.env.PATH=dir+':'+originalPath;
  const operator=new Store(db,'human',{create:true});
  initWorkspace(operator,'team',{roles:[{name:'human',kind:'human'},{name:'b',provider:'codex',working_dir:dir,model:'gpt-test',sandbox_mode:'read-only',approval_policy:'never'}]});
  operator.use('team');
  const worker=new Store(db,'b');worker.use('team');
  registerSession(worker,{provider:'codex',external_id:thread});endSession(worker,thread);
  const children=[];
  const openWindow=(exe,args,cwd)=>{const child=spawn(exe,args,{cwd,stdio:'ignore'});children.push(child);};
  const watchers=[];
  t.after(()=>{
    process.env.PATH=originalPath;
    for(const child of children)child.kill();
    worker.close();operator.close();rmSync(dir,{recursive:true,force:true});
  });
  return {dir,operator,worker,codex,children,openWindow,watchers,options:{openWindow,startWatcher:roles=>{watchers.push(roles);return 4242;},waitMs:5000},distro};
}
const stopServer=r=>{try{process.kill(r.server);}catch{}};

test('launch --watched checks the settings, starts the server hidden, opens the window, registers it and starts one watcher (T1193)',async t=>{
  const f=fixture(t);
  const [r]=await launchWatched(f.operator,['b'],f.options);
  t.after(()=>stopServer(r));
  assert.equal(r.status,'started');assert.equal(r.thread,thread);assert.equal(r.watcher,4242);
  assert.deepEqual(f.watchers,[['b']]);
  const session=f.operator.get("SELECT * FROM sessions WHERE workspace_id=? AND role='b' AND ended_at IS NULL",f.operator.ws);
  assert.equal(session.external_id,thread);assert.equal(session.pid,r.window);assert.equal(sessionState(session),'running');
  // A second run refuses while the window and server it started are open, and says how to close them.
  await assert.rejects(launchWatched(f.operator,['b'],f.options),/already has an open window pid \d+.*--close-stale/);
  // --close-stale closes only what the earlier run started, then starts again.
  const [again]=await launchWatched(f.operator,['b'],{...f.options,closeStale:true});
  t.after(()=>stopServer(again));
  assert.notEqual(again.server,r.server);assert.notEqual(again.window,r.window);
  await delay(100);
  assert.throws(()=>process.kill(r.server,0));
});

test('a detached watcher keeps the authorised operator identity through its CLI entry point',async t=>{
  const f=fixture(t), prior=process.env.FAKE_WATCH_VERSION;
  process.env.FAKE_WATCH_VERSION='1';
  t.after(()=>{if(prior===undefined)delete process.env.FAKE_WATCH_VERSION;else process.env.FAKE_WATCH_VERSION=prior;});
  const [r]=await launchWatched(f.operator,['b'],{openWindow:f.openWindow,waitMs:2500});
  t.after(()=>stopServer(r));
  assert.equal(r.status,'started');
  assert.ok(r.watcher);
  const logPath=join(f.dir,'db.launch','team','watched','watcher.log');
  const refusal=/Not watching b: .*Codex.*version/i;
  const deadline=Date.now()+15000;
  let log=readFileSync(logPath,'utf8');
  while(!refusal.test(log)&&Date.now()<deadline) {await delay(20);log=readFileSync(logPath,'utf8');}
  assert.match(log,refusal,`Watcher ${r.watcher} did not report the fixture version refusal. Output: ${JSON.stringify(log)}`);
  assert.doesNotMatch(log,/write as a human|not a relay for human/);
});

test('--close-stale closes a recorded window started before the update flag (T1193 review)',async t=>{
  const f=fixture(t);
  const [r]=await launchWatched(f.operator,['b'],f.options);
  t.after(()=>stopServer(r));
  // Swap the window for one started the way an earlier build did, without the flag, and record it.
  const file=join(f.dir,'db.launch','team','watched','b.json');
  const state=JSON.parse(readFileSync(file,'utf8'));
  process.kill(r.window);await delay(100);
  const old=spawn(f.codex,['--remote',state.endpoint,'resume',thread],{stdio:'ignore'});
  t.after(()=>old.kill());
  await delay(200);
  state.window={...state.window,pid:old.pid,identity:processIdentity(old.pid)};
  writeFileSync(file,JSON.stringify(state));
  const [again]=await launchWatched(f.operator,['b'],{...f.options,closeStale:true});
  t.after(()=>stopServer(again));
  await delay(100);
  assert.ok(old.exitCode!==null||old.signalCode!==null,'the old window was closed');
});

test('launch --watched refuses a window it did not start, and never closes it',async t=>{
  const f=fixture(t);
  const foreign=spawn(f.codex,['--remote','unix:///elsewhere','resume',thread],{stdio:'ignore'});
  t.after(()=>foreign.kill());
  await delay(200);
  await assert.rejects(launchWatched(f.operator,['b'],{...f.options,closeStale:true}),new RegExp(`window pid ${foreign.pid}.*did not start it`));
  assert.equal(foreign.exitCode,null);
  assert.equal(f.watchers.length,0);
});

test('the settings check refuses a mismatch before anything starts',async t=>{
  const f=fixture(t);
  process.env.FAKE_MODEL='gpt-other';t.after(()=>{delete process.env.FAKE_MODEL;});
  await assert.rejects(launchWatched(f.operator,['b'],f.options),/model gpt-other, not gpt-test: settings mismatch/);
  assert.equal(f.children.length,0);assert.equal(f.watchers.length,0);
  delete process.env.FAKE_MODEL;
  await checkSettings(f.codex,['-c','model="m"','-c','sandbox_mode="workspace-write"','-c','approval_policy="never"'],{model:'m',sandbox:'workspaceWrite',approval:'never',effort:null},f.dir,5000);
  await assert.rejects(checkSettings(f.codex,['-c','model="m"','-c','sandbox_mode="read-only"','-c','approval_policy="never"'],{model:'m',sandbox:'workspaceWrite',approval:'never',effort:null},f.dir,5000),/sandbox readOnly, not workspaceWrite/);
});

test('launch --watched needs the human, a resumable session and a fully set role; dry run neither starts anything nor creates launch state',async t=>{
  const f=fixture(t);
  await assert.rejects(launchWatched(f.worker,['b'],f.options));
  const watched=join(f.dir,'db.launch','team','watched');
  assert.equal(existsSync(watched),false);
  const [plan]=await launchWatched(f.operator,['b'],{...f.options,dryRun:true});
  assert.equal(plan.status,'ready');assert.deepEqual(plan.window.slice(1),['-c','check_for_update_on_startup=false','--remote',plan.server.at(-1),'resume',thread]);
  assert.ok(plan.server.includes('model="gpt-test"'));
  assert.equal(f.children.length,0);
  assert.equal(existsSync(watched),false);
  f.operator.run("UPDATE roles SET approval_policy=NULL WHERE workspace_id=? AND name='b'",f.operator.ws);
  await assert.rejects(launchWatched(f.operator,['b'],f.options),/Set a model, sandbox and approval policy/);
});

test('a dry run with --close-stale names what it would close and closes nothing (T1193 review)',async t=>{
  const f=fixture(t);
  const [r]=await launchWatched(f.operator,['b'],f.options);
  t.after(()=>stopServer(r));
  const [plan]=await launchWatched(f.operator,['b'],{...f.options,closeStale:true,dryRun:true});
  assert.match(plan.would_close,new RegExp(`window pid ${r.window}`));
  process.kill(r.server,0);process.kill(r.window,0);
});

test('a window that never opens stops the server again and records nothing; earlier roles still get the watcher',async t=>{
  const f=fixture(t);
  await assert.rejects(launchWatched(f.operator,['b'],{...f.options,openWindow:()=>{},waitMs:1000}),/window did not start/);
  await delay(100);
  const servers=readdirSync('/proc').filter(p=>/^\d+$/.test(p)).filter(p=>{try{return readFileSync(`/proc/${p}/cmdline`,'utf8').includes(join(f.dir,'db.launch'))&&readFileSync(`/proc/${p}/cmdline`,'utf8').includes('--listen');}catch{return false;}});
  assert.deepEqual(servers,[]);
  assert.equal(f.watchers.length,0);
  // b starts, then an unknown role fails: b still gets its watcher.
  await assert.rejects(launchWatched(f.operator,['b','nobody'],f.options));
  assert.deepEqual(f.watchers,[['b']]);
  const session=f.operator.get("SELECT pid FROM sessions WHERE workspace_id=? AND role='b' AND ended_at IS NULL",f.operator.ws);
  t.after(()=>{for(const p of readdirSync('/proc').filter(p=>/^\d+$/.test(p))){try{if(readFileSync(`/proc/${p}/cmdline`,'utf8').includes(join(f.dir,'db.launch')))process.kill(Number(p));}catch{}}});
  assert.ok(session.pid);
});

test('a state file that does not match what this command writes is not trusted: no process is signalled',async t=>{
  const f=fixture(t);
  const victim=spawn(f.codex,['--remote','unix:///x','resume',thread],{stdio:'ignore'});
  t.after(()=>victim.kill());
  await delay(200);
  const watched=join(f.dir,'db.launch','team','watched');
  mkdirSync(watched,{recursive:true});
  writeFileSync(join(watched,'b.json'),JSON.stringify({role:'b',thread,endpoint:'unix:///x',server:{pid:victim.pid},window:{pid:victim.pid,identity:''}}));
  await assert.rejects(launchWatched(f.operator,['b'],{...f.options,closeStale:true}),/did not start it/);
  // Well formed, with the right start time, but for another endpoint: still not this command's window.
  const id={pid:victim.pid,identity:processIdentity(victim.pid)};
  writeFileSync(join(watched,'b.json'),JSON.stringify({role:'b',thread,endpoint:'unix:///x',server:id,window:id}));
  await assert.rejects(launchWatched(f.operator,['b'],{...f.options,closeStale:true}),/did not start it/);
  assert.equal(victim.exitCode,null);
});

test('an enrollment left open by a gone watcher refuses the launch before any window, and --close-stale closes it (T1299)',async t=>{
  const f=fixture(t);
  const epoch=f.worker.event('wake-enrollment','b','opened',{session:1,thread});
  await assert.rejects(launchWatched(f.operator,['b'],f.options),new RegExp(`open waiter enrollment E${epoch}.*watch-close b --epoch ${epoch}.*--close-stale`));
  assert.equal(f.children.length,0);
  const [plan]=await launchWatched(f.operator,['b'],{...f.options,closeStale:true,dryRun:true});
  assert.equal(plan.would_close_enrollment,epoch);assert.equal(watchStatus(f.operator,'b').epoch,epoch);
  const [r]=await launchWatched(f.operator,['b'],{...f.options,closeStale:true});
  t.after(()=>stopServer(r));
  assert.equal(r.status,'started');assert.equal(r.closed_enrollment,epoch);
  assert.equal(watchStatus(f.operator,'b').epoch,null);
});

test('an open enrollment with a wake not yet delivered is never closed by a launch (T1299)',async t=>{
  const f=fixture(t);
  const epoch=f.worker.event('wake-enrollment','b','opened',{session:1,thread});
  f.worker.event('wake-delivery','b','pending',{epoch});
  await assert.rejects(launchWatched(f.operator,['b'],{...f.options,closeStale:true}),new RegExp(`E${epoch} with a wake not yet delivered`));
  assert.equal(f.children.length,0);assert.equal(watchStatus(f.operator,'b').epoch,epoch);
});

test('watch-roles writes a role it does not watch to stderr at once (T1299)',async t=>{
  const f=fixture(t);
  const [r]=await launchWatched(f.operator,['b'],f.options);
  t.after(()=>stopServer(r));
  const lines=[],original=console.error;console.error=(...a)=>lines.push(a.join(' '));
  t.after(()=>{console.error=original;});
  // The fake codex prints no version, so the watch is refused before it enrolls.
  // A role with no started window is refused too, without keeping b from its own try.
  const [row,missing]=await watchRoles(f.operator,['b','human']);
  console.error=original;
  assert.ok(row.error);assert.match(missing.error,/No started window recorded for human/);
  assert.ok(lines.some(l=>l.startsWith('Not watching b: ')),lines.join('\n'));
  assert.ok(lines.some(l=>l.startsWith('Not watching human: No started window')),lines.join('\n'));
});
