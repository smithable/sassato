import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { setRole } from '../dist/coordination.js';
import { checkFirstStart } from '../dist/supervisor-check.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixture } from './fixtures/controller.mjs';

const states = result => Object.fromEntries(result.checks.map(row => [row.condition, row.state]));
const eventCount = s => s.get('SELECT count(*) n FROM events').n;

function command(f, actor, args) {
  const systemctl = join(f.dir, 'systemctl');
  writeFileSync(systemctl, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = { ...process.env, PATH: `${f.dir}${delimiter}${process.env.PATH}`, NODE_DISABLE_COMPILE_CACHE: '1' };
  return spawnSync(process.execPath,[resolve('bin/sassato.js'),'--db',f.db,'--workspace','demo','--as',actor,'supervise','check',...args],{env,encoding:'utf8',timeout:5000});
}

test('supervise check collects independent blockers for a viewer without writing',t=>{
  const f=fixture(t);
  f.s.actor='human';
  setRole(f.s,'observer',{kind:'agent',viewer:true});
  f.s.run('UPDATE roles SET model=NULL WHERE workspace_id=? AND name=?',f.s.ws,'builder'); // the fixture gives it one (T4624)
  const before=eventCount(f.s);
  const run=command(f,'observer',['builder','--task','T999','--checkout','missing','--json']);
  assert.equal(run.status,0,run.stderr);
  const result=JSON.parse(run.stdout),conditions=states(result);
  assert.equal(result.ready,false);
  for(const name of ['supervised','replace-roles','real-roles','actuate-roles','model','model-id','task','registered-checkout','stop-file','supervisor-executable'])
    assert.equal(conditions[name],'unmet',name);
  assert.equal(conditions['notification-cursor'],'met');
  assert.equal(conditions.sessions,'met');
  assert.ok(result.checks.filter(row=>row.state==='unmet').every(row=>row.fix));
  const human=command(f,'observer',['builder']);
  assert.equal(human.status,0,human.stderr);
  assert.match(human.stdout,/unmet\s+supervised/);
  assert.equal(eventCount(f.s),before);
});

test('supervise check finds a ready Codex role and never starts the provider',t=>{
  const f=fixture(t), lock=join(f.dir,'protected.lock');
  writeFileSync(lock,'');
  writeFileSync(join(f.dir,'codex'), '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "codex-cli 0.177.3\\n"\n', { mode: 0o700 });
  const priorPath=process.env.PATH;
  process.env.PATH=`${f.dir}${delimiter}${priorPath}`;
  t.after(()=>{process.env.PATH=priorPath;});
  f.s.actor='human';
  setRole(f.s,'builder',{provider:'codex',model:'fixture',sandbox_mode:'workspace-write',approval_policy:'never',working_dir:f.root});
  setWorkspaceSettings(f.s,{default_human:'human',supervised_roles:['builder'],replace_roles:['builder'],actuate_roles:['builder'],real_roles:['builder'],stop_file:join(f.dir,'stop'),busy_checks:[{name:'protected',type:'flock',path:lock}]});
  const before=eventCount(f.s);
  const host={runtime:f.dir,service:()=>({matchingExecutable:true,locks:[lock],role:'reviewer',workspace:'demo'})};
  const result=checkFirstStart(f.s,'builder',{},host);
  assert.equal(result.ready,true,JSON.stringify(result.checks));
  assert.equal(result.task,f.task.id);
  assert.equal(result.checkout,f.checkout.checkout_id);
  assert.ok(result.checks.every(row=>row.state==='met'));
  assert.equal(eventCount(f.s),before);
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n,0);
});

test('supervise check refuses a Claude role whose model or advisor leaves the version to Claude Code (T4624)',t=>{
  const f=fixture(t);
  f.s.actor='human';
  setRole(f.s,'builder',{provider:'claude',model:'sonnet',working_dir:f.root});
  setWorkspaceSettings(f.s,{advisor:{builder:'opus'}});
  const host={runtime:f.dir,service:()=>({matchingExecutable:true,locks:[],role:'reviewer',workspace:'demo'})};
  const row=checkFirstStart(f.s,'builder',{},host).checks.find(check=>check.condition==='model-id');
  assert.equal(row.state,'unmet');
  assert.match(row.reason,/^builder: model is "sonnet".*role set builder --model claude-sonnet-5-6\)\. builder: advisor is "opus".*role set builder --advisor claude-opus-5-6\)\.$/);
  setRole(f.s,'builder',{provider:'claude',model:'claude-sonnet-5-6',working_dir:f.root});
  setWorkspaceSettings(f.s,{advisor:{builder:'claude-opus-5-6'}});
  assert.equal(states(checkFirstStart(f.s,'builder',{},host))['model-id'],'met');
});
