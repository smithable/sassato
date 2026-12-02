import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { busyReason } from '../scripts/test-guard.mjs';

const folder=(t)=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-test-guard-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};

test('the full suite is refused while a queue lock is held or another full run goes, not for its own or with no lock', async (t) => {
  const home=folder(t),proc=folder(t),lock=join(home,'lock');
  const asked=(env={},self)=>busyReason({env:{SASSATO_TEST_BUSY_LOCK:lock,...env},proc,self});
  assert.equal(asked(),undefined,'no lock file');
  writeFileSync(lock,'');
  writeFileSync(`${lock}.who`,'x in /tmp/wt since 12:00\n');
  writeFileSync(`${lock}.step`,'units\n');
  assert.equal(asked(),undefined,'its lock free');
  const holder=spawn('bash',['-ec','exec 9>>"$0"; flock 9; echo locked; read -r _',lock]);
  t.after(()=>holder.kill());
  await new Promise((done)=>holder.stdout.once('data',done));
  assert.match(asked(),/a run holds the queue \(step units\): x in \/tmp\/wt/);
  assert.equal(asked({SASSATO_TEST_OWN:'1'}),undefined,"the holder's own run");
  holder.kill();
  await new Promise((done)=>holder.once('exit',done));
  assert.equal(asked(),undefined,'the holder ended');

  const proc_=(pid,parent,...args)=>{
    mkdirSync(join(proc,String(pid)));
    writeFileSync(join(proc,String(pid),'cmdline'),`${args.join('\0')}\0`);
    writeFileSync(join(proc,String(pid),'stat'),`${pid} (a (b) c) S ${parent} 1 1`);
  };
  proc_(40,1,'node','other.mjs');
  proc_(41,1,'/usr/bin/node','--test','test/ask-guard.test.mjs');
  assert.equal(asked({},20),undefined,'a few files, or something else');
  proc_(44,1,'/usr/bin/node','--test','test/a.test.mjs','test/b.test.mjs','test/c.test.mjs');
  assert.equal(asked({},20),undefined,'three files are a few');
  rmSync(join(proc,'44'),{recursive:true});
  proc_(42,1,'/usr/bin/node','--test','--test-concurrency=3','test/a.test.mjs','test/b.test.mjs','test/c.test.mjs','test/d.test.mjs');
  assert.match(asked({},20),/another full test run is going \(pid 42\)/);
  assert.equal(asked({},42),undefined,'the run itself');
  proc_(43,42,'node','child.mjs');
  assert.equal(asked({},43),undefined,'its child');
});
