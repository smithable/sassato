import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRawSessionsGone, processOver, sessionsGone, CLOCK_MARGIN_S } from '../dist/supervisor-sessions.js';
import { fixture } from './fixtures/controller.mjs';

const BOOT=1_000_000_000, stat=()=>`cpu 1 2 3\nbtime ${BOOT}\n`, iso=seconds=>new Date(seconds*1000).toISOString();
function bare(t,ended){
  const f=fixture(t),at=iso(BOOT-10_000);
  f.s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at,ended_at) VALUES(?,?,?,?,?,?)',f.s.ws,'builder','claude',at,at,ended);
  return f;
}

test('a session row without process identity that ended before this boot is over',t=>{
  const f=bare(t,iso(BOOT-CLOCK_MARGIN_S-1));
  assert.equal(sessionsGone(f.s,'builder',stat),true);
  // And by the real boot time: this end is long before it.
  assert.equal(sessionsGone(f.s,'builder'),true);
});

test('a session row without process identity with no end, or ended in this boot, is unknown',t=>{
  const f=bare(t,null);
  assert.equal(sessionsGone(f.s,'builder',stat),false);
  for(const ended of [BOOT-CLOCK_MARGIN_S,BOOT+60]){
    f.s.run('UPDATE sessions SET ended_at=? WHERE role=?',iso(ended),'builder');
    assert.equal(sessionsGone(f.s,'builder',stat),false);
  }
});

test('a session row without process identity is unknown when the boot time cannot be read',t=>{
  const f=bare(t,iso(BOOT-10_000));
  assert.equal(sessionsGone(f.s,'builder',()=>{throw new Error('no /proc');}),false);
  assert.equal(sessionsGone(f.s,'builder',path=>readFileSync(path,'utf8').replace(/^btime .*$/m,'')),false);
});

test('a process that has ended is over, collected or not; a live one is not (T6210)',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-over-'));
  // The shell's child ends only once the shell has become a sleep, which waits for nobody: it is never collected.
  const parent=spawn('/bin/sh',['-c','sh -c "for n in \\$(seq 2000); do grep -q sleep /proc/\\$PPID/comm && break; done" & echo $!; exec sleep 30'],{cwd:dir,stdio:['ignore','pipe','ignore']});
  t.after(()=>{parent.kill('SIGKILL');rmSync(dir,{recursive:true,force:true});});
  const ended=Number(await new Promise(done=>parent.stdout.once('data',done)));
  for(let i=0;i<100&&!processOver(ended);i++)await new Promise(done=>setTimeout(done,20));
  assert.equal(existsSync(`/proc/${ended}`),true,'still in the inventory');
  assert.equal(processOver(ended),true);
  assert.equal(processOver(parent.pid),false);
  assert.equal(processOver(2**22+1),true,'no such process');
});

test('processes that come and go in the directory never make its liveness uncertain (T6210)',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-churn-'));
  const churn=spawn('/bin/sh',['-c','while kill -0 $PPID 2>/dev/null; do /bin/true; done'],{cwd:'/',stdio:'ignore'});
  // The short-lived ones work in the directory; the loop that starts them does not.
  const inside=spawn('/bin/sh',['-c','while kill -0 $PPID 2>/dev/null; do (cd "$1" && exec /bin/true); done','sh',dir],{cwd:'/',stdio:'ignore'});
  t.after(()=>{churn.kill('SIGKILL');inside.kill('SIGKILL');rmSync(dir,{recursive:true,force:true});});
  for(let i=0;i<25;i++)assertRawSessionsGone(dir);
});
