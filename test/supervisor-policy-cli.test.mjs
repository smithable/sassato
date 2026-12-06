import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixtures/controller.mjs';

const run=(f,args,as='human')=>{const r=spawnSync(process.execPath,[resolve('bin/sassato.js'),'supervise','policy',...args,'--as',as,'--workspace','demo','--json'],{env:{...process.env,SASSATO_DB:f.db},encoding:'utf8'});return {code:r.status,out:r.stdout,err:r.stderr};};
const stored=f=>JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1").detail).policy;

test('supervise policy shows the policy and a human sets it from a file; others and bad files are refused (T2491)',t=>{
  const f=fixture(t),policy=stored(f),dir=mkdtempSync(join(tmpdir(),'sas-policy-')),file=join(dir,'p.json');
  const shown=run(f,[],'builder');assert.equal(shown.code,0,shown.err);assert.deepEqual(JSON.parse(shown.out),policy);
  writeFileSync(file,JSON.stringify(policy));
  const same=run(f,['--file',file]);assert.equal(same.code,0,same.err+same.out);assert.deepEqual(JSON.parse(same.out),policy);
  const moved={...policy,controller_lock:join(dir,'moved.lock')};writeFileSync(file,JSON.stringify(moved));assert.equal(run(f,['--file',file]).code,0);assert.deepEqual(JSON.parse(run(f,[],'builder').out),moved);
  writeFileSync(file,JSON.stringify(policy));
  const other=run(f,['--file',file],'builder');assert.notEqual(other.code,0);assert.match(other.err+other.out,/human/i);
  f.s.event('supervisor-start','builder','requested',{task:'T1',checkout:'x'});writeFileSync(file,JSON.stringify(policy));const open=run(f,['--file',file]);assert.notEqual(open.code,0);assert.match(open.err+open.out,/asked for/);
  writeFileSync(file,'x'.repeat(70000));const big=run(f,['--file',file]);assert.notEqual(big.code,0);assert.match(big.err+big.out,/larger than 64 KiB/);
  writeFileSync(file,'{not json');const bad=run(f,['--file',file]);assert.notEqual(bad.code,0);assert.match(bad.err+bad.out,/valid JSON/);
  writeFileSync(file,JSON.stringify({...policy,controller_lock:'relative.lock'}));const rel=run(f,['--file',file]);assert.notEqual(rel.code,0);assert.match(rel.err+rel.out,/absolute|orphan/);
});
