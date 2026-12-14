import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { checkOwnRole } from '../dist/cli.js';
import { parentRole, hasControllingTerminal } from '../dist/write-origin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

test('a session started as one agent role does not write as another', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-own-role-')), db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (own, as, ...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--db', db, '--workspace', 'team', '--as', as],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, SASSATO_ROLE: own, SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  const refused = cli('b', 'a', 'add', 'Mistyped');
  assert.equal(refused.status, 4, refused.stderr);
  assert.match(refused.stderr, /This session is b \(SASSATO_ROLE\), so it does not write as a/);
  // T2950: an agent session writes as a human only as a named relay.
  const person = cli('b', 'human', 'add', 'For a person');
  assert.equal(person.status, 4, person.stderr);
  assert.match(person.stderr, /b \(SASSATO_ROLE\), which is not a relay for human/);
  for (const [own, as, ...args] of [['b', 'b', 'add', 'Own'], ['b', 'a', 'tasks'], ['elsewhere', 'a', 'add', 'A role of another workspace']]) {
    const run = cli(own, as, ...args);
    assert.equal(run.status, 0, `${own} as ${as} ${args[0]}: ${run.stderr}`);
  }
});

test('parent identity skips unreadable environments and stops after 64 ancestors', () => {
  const files = {
    '/proc/12/stat': '12 (name with ) parens) S 19 0',
    '/proc/19/environ': 'OTHER=value\0SASSATO_ROLE=b\0',
  };
  assert.equal(parentRole(12,path=>{
    if (!(path in files)) throw new Error('unreadable');
    return files[path];
  }),'b');
  let visited=0;
  assert.equal(parentRole(90,path=>{
    const pid=Number(path.split('/')[2]);
    if(path.endsWith('/environ')) {visited++;return '';}
    return `${pid} (parent) S ${pid-1} 0`;
  }),undefined);
  assert.equal(visited,64);
  assert.equal(parentRole(90,()=>{throw new Error('no proc');}),undefined);
});

test('ordinary human writes require a terminal when no session role is known', (t) => {
  const s=new Store(':memory:','human',{create:true});
  t.after(()=>s.close());
  initWorkspace(s,'team',fixtureConfig);
  const tty=()=>hasControllingTerminal(path=>{assert.equal(path,'/dev/tty');return 42;},fd=>assert.equal(fd,42));
  const noTty=()=>hasControllingTerminal(()=>{throw new Error('no terminal');});
  assert.doesNotThrow(()=>checkOwnRole(s,undefined,tty));
  assert.throws(()=>checkOwnRole(s,undefined,noTty),/A write as a human comes from the human's own terminal/);
  setWorkspaceSettings(s,{human_relays:{human:['b']}});
  assert.doesNotThrow(()=>checkOwnRole(s,'b',noTty));
  assert.equal(s.relay,'b');
  s.actor='a';s.relay=null;
  assert.doesNotThrow(()=>checkOwnRole(s,undefined,noTty));
});

test('a child without a role inherits its parent role for writes and can still read as another role', (t) => {
  if(process.platform!=='linux'){t.skip('process ancestry uses procfs');return;}
  const dir=mkdtempSync(join(tmpdir(),'sassato-own-role-parent-')), db=join(dir,'state.db');
  const s=new Store(db,'human',{create:true});initWorkspace(s,'team',fixtureConfig);s.close();
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const script=`
    const {spawnSync}=require('node:child_process');
    const env={...process.env};delete env.SASSATO_ROLE;
    const args=process.argv.slice(1);
    const result=spawnSync(process.execPath,args,{env,stdio:'inherit'});
    process.exitCode=result.status ?? 99;
  `;
  const run=(...command)=>spawnSync(process.execPath,['-e',script,resolve('bin/sassato.js'),'--db',db,'--workspace','team','--as','human',...command],{encoding:'utf8',timeout:10_000,env:{...process.env,SASSATO_ROLE:'b'}});
  const denied=run('add','An unrelated write');
  assert.equal(denied.status,4,denied.stderr);
  assert.match(denied.stderr,/b \(SASSATO_ROLE\), which is not a relay for human/);
  const read=run('tasks');
  assert.equal(read.status,0,read.stderr);
});


test('plain backup can run headless as a human while retaining session and role checks', (t) => {
  const dir=mkdtempSync(join(tmpdir(),'sassato-own-role-backup-')), db=join(dir,'state.db');
  const s=new Store(db,'human',{create:true});initWorkspace(s,'team',fixtureConfig);
  setWorkspaceSettings(s,{human_relays:{human:['b']}});s.close();
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const script=`
    const {main}=await import('./dist/cli.js');
    const [parent,...args]=process.argv.slice(1);
    await main(args,{parentRole:()=>parent||undefined,hasControllingTerminal:()=>false});
  `;
  const run=(parent,as,...command)=>spawnSync(process.execPath,['--input-type=module','-e',script,'--',parent,'--db',db,'--workspace','team','--as',as,...command],
    {encoding:'utf8',timeout:10_000,env:{...process.env,SASSATO_ROLE:'',SASSATO_WORKER_TOKEN:'',SASSATO_WORKER_GENERATION:''}});
  const copy=join(dir,'copy.db');
  const backup=run('','human','backup',copy,'--json');
  assert.equal(backup.status,0,backup.stderr);
  const stored=new Store(copy,undefined,{readonly:true});
  try {stored.use('team');assert.equal(stored.role('human').kind,'human');} finally {stored.close();}
  const unrelated=run('a','human','backup',join(dir,'unrelated.db'));
  assert.equal(unrelated.status,4,unrelated.stderr);
  assert.match(unrelated.stderr,/not a relay for human/);
  const relay=run('b','human','backup',join(dir,'relay.db'));
  assert.equal(relay.status,3,relay.stderr);
  assert.match(relay.stderr,/the human's own and no relay does it/);
  assert.equal(existsSync(join(dir,'relay.db')),false);
  const write=run('','human','add','Terminal still required');
  assert.equal(write.status,4,write.stderr);
  assert.match(write.stderr,/A write as a human comes from the human's own terminal/);
});
