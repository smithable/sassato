import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sessionsGone, CLOCK_MARGIN_S } from '../dist/supervisor-sessions.js';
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
