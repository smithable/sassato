import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
const bin=resolve('bin/sassato.js');
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'sassato-feedback-')),db=join(dir,'state.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));const args=['--db',db,'--workspace','team'],stopFile=join(dir,'absent-stop');function raw(a){if(a[0]==='init')a=[...a,'--config',fixtureConfig];if(a[0]==='wait')a=[...a,'--stop-file',stopFile];return spawnSync(process.execPath,[bin,...args,...a],{encoding:'utf8',env:{...process.env,SASSATO_ROLE:''}});}function run(a){const r=raw([...a,'--json']);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);}run(['init']);return {args,raw,run,stopFile};}
test('version identifies the package build without opening a database',t=>{
 const {run}=fixture(t),info=run(['--version']),pkg=JSON.parse(readFileSync('package.json','utf8'));assert.equal(info.version,pkg.version);assert.match(info.build,/^[a-f0-9]{16}$/);assert.ok(Date.parse(info.built_at));
});
test('task pages expose a continuation in JSON and terminal output',t=>{
 const {run,raw}=fixture(t);const tasks=[1,2,3].map(n=>run(['add',`Task ${n}`,'--as','a']));
 const page=run(['tasks','--limit','2']);assert.equal(page.items.length,2);assert.equal(page.has_more,true);assert.equal(page.next_after,tasks[1].id);
 const next=run(['tasks','--limit','2','--after',page.next_after]);assert.equal(next.items[0].id,tasks[2].id);assert.equal(next.has_more,false);
 assert.match(raw(['tasks','--limit','2']).stdout,/More tasks exist.*--after T2/);
});
test('CLI waiter exits on later urgent mail, prints one line, and timeout exits 5',async t=>{
 const {args,run,raw,stopFile}=fixture(t);
 const cursor=String(run(['context','--as','b']).snapshot_cursor);
 const child=spawn(process.execPath,[bin,...args,'wait','--settle','0','--since',cursor,'--urgent','--as','b','--timeout','3','--stop-file',stopFile],{stdio:['ignore','pipe','pipe']});
 t.after(()=>{if(child.exitCode===null)child.kill();});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);const done=new Promise(resolveExit=>child.on('close',code=>resolveExit(code)));
 const message=run(['send','b','Please inspect the failure','--urgent','--no-confirm','--as','a']);assert.equal(message.urgent,true);
 assert.equal(await done,0,err);assert.match(out,/^URGENT M\d+ from a: Please inspect the failure · cursor \d+\n$/);
 assert.equal(run(['inbox','--peek','--as','b'])[0].state,'unread');run(['inbox','--as','b']);run(['ack',message.id,'--as','b']);
 const timed=raw(['wait','--settle','0','--since',cursor,'--urgent','--timeout','1','--as','b','--json']);assert.equal(timed.status,5,timed.stderr);assert.equal(JSON.parse(timed.stdout).reason,'timeout');
 assert.equal(raw(['wait','--settle','0','--since',cursor,'--as','b','--timeout','1']).status,5);
});
test('answer --close completes a human-only task without a separate claim',t=>{
 const {run}=fixture(t);const task=run(['add','Human decision','--human-only','--as','a']);const q=run(['ask-human',task.id,'Approve?','--as','a']);run(['answer',q.id,'yes','--close','--as','human']);assert.equal(run(['show',task.id]).status,'done');
});

test('wait --since catches a human answer committed between context and watcher startup',t=>{
 const {run}=fixture(t);const task=run(['add','Decision for B','--as','b']);const q=run(['ask-human',task.id,'Choose an approach','--as','b']);
 const cursor=run(['context','--as','b']).snapshot_cursor;run(['answer',q.id,'Proceed with the small change','--as','human']);
 const event=run(['wait','--settle','0','--since',String(cursor),'--as','b','--timeout','1']);assert.equal(event.reason,'answer');assert.equal(event.question,q.id);assert.equal(event.task,task.id);assert.ok(event.cursor>cursor);
 assert.equal(run(['inbox','--peek','--as','b'])[0].state,'unread','workflow notification does not consume ordinary answer mail');
});
test('wait distinguishes blocked assignment from resolved work and ignores ordinary mail',t=>{
 const {run,raw}=fixture(t);const cursor=run(['context','--as','b']).snapshot_cursor;
 const task=run(['add','Assigned but blocked','--owner','b','--as','a']);const blocker=run(['block',task.id,'Needs operator','--kind','human','--waits-on','human','--as','b']);
 const assigned=run(['wait','--settle','0','--since',String(cursor),'--as','b','--timeout','1']);assert.equal(assigned.reason,'task-assigned');assert.equal(assigned.task,task.id);
 run(['send','b','Ordinary update','--as','a']);const timed=raw(['wait','--settle','0','--since',String(assigned.cursor),'--as','b','--timeout','1','--json']);assert.equal(timed.status,5,timed.stderr);
 const nextCursor=JSON.parse(timed.stdout).cursor;run(['resolve',blocker.id,'Operator finished','--as','human']);
 const ready=run(['wait','--settle','0','--since',String(nextCursor),'--as','b','--timeout','1']);assert.equal(ready.reason,'blocker-resolved');assert.equal(ready.blocker,blocker.id);assert.equal(ready.task,task.id);
});


test('WIP version errors tell the caller the current expected version',t=>{
 const {run,raw}=fixture(t);run(['wip','set','--current','Initial work','--as','a']);
 const missing=raw(['wip','set','--current','Overwrite','--as','a']);assert.equal(missing.status,4);assert.match(missing.stderr,/current version is 1.*--expect 1/);
 run(['wip','set','--current','Updated work','--expect','1','--as','a']);
 const zero=raw(['wip','set','--current','Stale creation','--expect','0','--as','a']);assert.equal(zero.status,4);assert.match(zero.stderr,/current version is 2.*--expect 2/);
 const stale=raw(['wip','set','--current','Stale work','--expect','1','--as','a']);assert.equal(stale.status,4);assert.match(stale.stderr,/current version is 2.*--expect 2/);
 assert.equal(run(['wip','show','--as','a']).current,'Updated work');
});

test('resolve and done give concise terminal success while JSON keeps full records',t=>{
 const {run,raw}=fixture(t),task=run(['add','Clear confirmation','--as','a']);run(['take',task.id,'--as','a']);
 const blocker=run(['block',task.id,'Wait for validation','--kind','agent','--waits-on','b','--as','a']);
 const resolved=raw(['resolve',blocker.id,'Validated','--as','b']);assert.equal(resolved.status,0,resolved.stderr);assert.equal(resolved.stdout,`${blocker.id} resolved for ${task.id}. ${task.id} is back in doing, held by a; no take needed.\n`);
 run(['note',task.id,'No evidence: a test of the terminal output','--as','a']);const completed=raw(['done',task.id,'--as','a']);assert.equal(completed.status,0,completed.stderr);assert.equal(completed.stdout,`${task.id} done: Clear confirmation\n`);
 const another=run(['add','JSON unchanged','--as','a']);run(['take',another.id,'--as','a']);
 const held=run(['block',another.id,'Wait','--kind','agent','--waits-on','b','--as','a']);
 const json=run(['resolve',held.id,'Done','--as','b']);assert.equal(json.id,held.id);assert.equal(json.task_id,another.id);assert.equal(json.status,'resolved');assert.equal(json.body,'Wait');
 run(['note',another.id,'No evidence: a test of the JSON output','--as','a']);const done=run(['done',another.id,'--as','a']);assert.equal(done.id,another.id);assert.equal(done.status,'done');assert.equal(done.title,'JSON unchanged');assert.ok(done.completed_at);
});
test('resolve directs only the owner to reclaim an open task after the last blocker',t=>{
 const {args,run,raw}=fixture(t);
 const task=run(['add','Wait past the lease','--as','a']).id;
 const block=()=>run(['block',task,'Wait','--kind','agent','--waits-on','b','--as','a']).id;
 const lift=(id,role)=>{
  const reply=raw(['resolve',id,'Ready','--as',role]);
  assert.equal(reply.status,0,reply.stderr);
  return reply.stdout;
 };
 const unowned=block();
 assert.equal(lift(unowned,'b'),`${unowned} resolved for ${task}. ${task} is open: sas take ${task} claims it.\n`);
 run(['take',task,'--as','a']);
 const first=block(),last=block();
 const db=new DatabaseSync(args[1]);
 try { db.prepare('UPDATE tasks SET lease_until=? WHERE id=?').run('2000-01-01T00:00:00.000Z',Number(task.slice(1))); }
 finally { db.close(); }
 assert.equal(lift(first,'a'),`${first} resolved for ${task}. ${task} is still blocked by ${last}.\n`);
 assert.equal(lift(last,'a'),`${last} resolved for ${task}. ${task} is open without a lease. Run sas take ${task} before continuing.\n`);
 const reopened=run(['show',task,'--as','a']);
 assert.equal(reopened.status,'open');assert.equal(reopened.owner,'a');assert.equal(reopened.lease_until,null);
 const other=block();
 assert.equal(lift(other,'b'),`${other} resolved for ${task}. ${task} is open without a lease. Its owner a must reclaim it before continuing.\n`);
 const json=run(['resolve',block(),'Ready','--as','a']);
 assert.equal(json.status,'resolved');assert.equal(json.task_status,'open');assert.equal(json.task_owner,'a');
 assert.equal(json.held_by_you,true);assert.deepEqual(json.still_blocked_by,[]);
 assert.equal(run(['take',task,'--as','a']).status,'doing');
});

test('wip get shows the version; a non-number --expect says where the version is',t=>{
 const {run,raw}=fixture(t);run(['wip','set','--current','Start','--as','a']);
 assert.equal(run(['wip','get','--as','a']).version,1);
 const wip=raw(['wip','set','--current','Next','--expect','v1','--as','a']);assert.notEqual(wip.status,0);assert.match(wip.stderr,/WIP version, from sassato wip show/);
 const progress=raw(['progress','save','--cursor','1','--expect','x','--as','a']);assert.notEqual(progress.status,0);assert.match(progress.stderr,/progress show/);
 const task=run(['add','Task','--as','a']);
 const update=raw(['update',task.id,'--expect','latest','--title','New','--as','a']);assert.notEqual(update.status,0);assert.match(update.stderr,/sassato show ID/);
 const stale=raw(['checkpoint','save','--current','a','--next','b','--notes','c','--expect','9','--as','a']);assert.equal(stale.status,4);assert.match(stale.stderr,/current version is 1/);
});

test('wip set and checkpoint save warn on a wait on a human with no question recorded, and still save',t=>{
 const {run,raw}=fixture(t);
 const warned=raw(['wip','set','--current','Ready','--next','Waiting on human for the logo choice','--as','a','--json']);
 assert.equal(warned.status,0);assert.match(warned.stderr,/warning: --next names a wait on human with no question recorded/);
 const saved=JSON.parse(warned.stdout);assert.equal(saved.warnings.length,1);assert.equal(run(['wip','show','--as','a']).next,'Waiting on human for the logo choice');
 const recorded=raw(['checkpoint','save','--current','Done','--next','Waits on human: H12','--notes','n','--expect','1','--as','a','--json']);
 assert.equal(recorded.status,0);assert.doesNotMatch(recorded.stderr,/warning/);assert.equal(JSON.parse(recorded.stdout).warnings,undefined);
 const other=raw(['wip','set','--current','Waiting for CI, then ask the human','--expect','2','--as','a']);
 assert.equal(other.status,0);assert.doesNotMatch(other.stderr,/warning/);
 const sentence=raw(["wip","set","--current","Waiting for CI. Ask human then","--notes","Waiting on human to say how many humans come","--expect","3","--as","a","--json"]);
 assert.equal(JSON.parse(sentence.stdout).warnings.length,1);assert.match(sentence.stderr,/--notes names a wait on human/);
 const listed=raw(["wip","set","--current","Waiting on human: see sas humans --for human","--expect","4","--as","a"]);assert.doesNotMatch(listed.stderr,/warning/);
});
