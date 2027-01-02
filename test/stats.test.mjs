import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {AppError} from '../dist/errors.js';
import { fixtureConfig, stripRepliesSql } from './fixtures/team.mjs';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {Store} from '../dist/storage.js';
import {initWorkspace} from '../dist/admin.js';
import {send,inbox,context,setRole} from '../dist/coordination.js';
import {saveNotificationProgress} from '../dist/notification-progress.js';
import {addTask,takeTask,submitTask,reviewTask,askHuman,showTask,noteTask,doneTask,recordRefusal,updateTask,blockTask,resolveBlocker,reopenTask,answerQuestion,releaseTask} from '../dist/tasks.js';
const cli=new URL('../bin/sassato.js',import.meta.url).pathname;
import {stats,formatStats,taskStats,formatTaskStats,importTokens} from '../dist/stats.js';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'sassato-stats-')),path=join(dir,'state.db'),s=new Store(path,'a',{create:true,managedCredentials:fixtureCredentials});
  initWorkspace(s,'team',fixtureConfig);s.use('team');
  t.after(()=>{if(s.db.isOpen)s.close();rmSync(dir,{recursive:true,force:true});});
  return s;
}
const later=minutes=>new Date(Date.now()+minutes*60_000);

test('stats reports unread mail, late urgent mail, mail a cursor passed unread, reviews and questions from stored records (T1241)',t=>{
  const s=fixture(t);
  s.actor='a';
  const ordinary=send(s,['b'],'Ordinary note');
  const urgent=send(s,['b'],'Look now',{urgent:true});
  const passed=send(s,['c'],'Read me some time');
  s.actor='b';inbox(s);
  s.actor='c';saveNotificationProgress(s,{cursor:context(s).snapshot_cursor,expected_version:0});
  s.actor='a';const task=addTask(s,{title:'Change for review',forRole:'a'});takeTask(s,task.id);submitTask(s,task.id,'Ready');
  s.actor='c';reviewTask(s,task.id,{approve:true,note:'Fine',expected_version:showTask(s,task.id).version});
  s.actor='a';const other=addTask(s,{title:'Needs a decision',forRole:'a'});const question=askHuman(s,other.id,{question:'Which one?'});

  const r=stats(s,{now:later(120)});
  const b=r.mail_unread.by_role.find(row=>row.role==='b'),c=r.mail_unread.by_role.find(row=>row.role==='c');
  assert.equal(b.ordinary.count,1);assert.equal(b.ordinary.open,0);assert.equal(b.urgent.count,1);
  assert.equal(c.ordinary.open,1);assert.ok(c.ordinary.longest_minutes>=119);
  assert.equal(r.mail_unread.longest[0].message,passed.id);
  assert.deepEqual(r.urgent_unacknowledged.longest.map(m=>[m.message,m.to,m.open]),[[urgent.id,'b',true]]);
  assert.deepEqual(r.passed_unread.longest.map(m=>[m.message,m.to,m.open]),[[passed.id,'c',true]],'b read its mail before any cursor passed it');
  assert.equal(r.reviews.count,1);assert.equal(r.reviews.longest[0].reviewer,'c');assert.equal(r.reviews.open,0);
  assert.deepEqual(r.human_questions.longest.map(q=>[q.question,q.open]),[[question.id,true]]);
  assert.ok(r.not_stored.some(line=>/refused writes before schema 19/.test(line)));
  assert.deepEqual(r.refused_writes,{count:0,by_role:{},by_verb:{},latest:[]});
  assert.ok(!r.mail_unread.longest.some(m=>m.message===ordinary.id&&m.open));

  const text=formatStats(r);
  assert.match(text,/^Stats\./);assert.match(text,new RegExp(`${passed.id} ordinary to c: unread (?:1h5\\dm?|2h00) after, listed unknown \\(still open\\)`));
  assert.match(text,/Not stored, so not counted:/);

  const onlyC=stats(s,{role:'c',now:later(120)});
  assert.deepEqual(onlyC.mail_unread.by_role.map(row=>row.role),['c']);
  assert.equal(onlyC.urgent_unacknowledged.count,0);
  assert.equal(stats(s,{since:'2999-01-01'}).mail_unread.by_role.length,0);
  assert.match(formatStats(stats(s,{since:'2026-11-22T14:30:00Z'})),/^Stats since 2026-11-22 14:30 UTC\./);
  assert.match(formatStats(stats(s,{since:'2026-11-22'})),/^Stats since 2026-11-22\./);
});

test('a saved cursor names the mail its wake listed, so stats tells listed-but-unread from never listed (T1241)',t=>{
  const s=fixture(t);
  s.actor='a';
  const listed=send(s,['c'],'Listed and left',{needsReply:true});
  const missed=send(s,['c'],'Never listed');
  const ordinary=send(s,['c'],'Listed, ordinary');
  s.actor='c';
  const first=saveNotificationProgress(s,{cursor:context(s).snapshot_cursor,expected_version:0,delivered:[listed.id,listed.id,ordinary.id]});
  // Ordinary mail the wake listed was read there (T1534); mail that waits for a reply stays open until acknowledged.
  const state=(m)=>s.get("SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient='c'",s.ws,Number(m.id.slice(1))).state;
  assert.deepEqual([state(listed),state(missed),state(ordinary)],['unread','unread','read']);
  const r=stats(s,{now:later(90)});
  assert.deepEqual(Object.fromEntries(r.passed_unread.longest.map(m=>[m.message,m.listed])),{[listed.id]:'yes',[missed.id]:'no'});
  assert.deepEqual(r.passed_unread.listed,{yes:1,no:1});
  assert.match(formatStats(r),/listed by a wake before it was read: yes 1, no 1, unknown 0/);
  const saved=s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' ORDER BY id DESC LIMIT 1",s.ws);
  assert.deepEqual(JSON.parse(saved.detail).delivered,[listed.id,ordinary.id]);
  assert.throws(()=>saveNotificationProgress(s,{cursor:context(s).snapshot_cursor,expected_version:first.version,delivered:['T1']}),/Invalid delivered mail list/);
  // A later save without a list, or with a cut one, leaves the never-listed mail unknown (review).
  const plain=saveNotificationProgress(s,{cursor:context(s).snapshot_cursor,expected_version:first.version,scored:undefined,idle:undefined});
  s.actor='a';const third=send(s,['c'],'After the plain save');s.actor='c';
  assert.equal(stats(s,{now:later(90)}).passed_unread.longest.find(m=>m.message===missed.id).listed,'unknown');
  const many=Array.from({length:250},(_,i)=>`M${100000+i}`);
  saveNotificationProgress(s,{cursor:context(s).snapshot_cursor,expected_version:plain.version,delivered:many});
  const cut=s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='notification-progress' ORDER BY id DESC LIMIT 1",s.ws);
  assert.equal(JSON.parse(cut.detail).delivered.length,200);assert.equal(JSON.parse(cut.detail).delivered_cut,true);
  assert.equal(stats(s,{now:later(90)}).passed_unread.longest.find(m=>m.message===third.id).listed,'unknown');
});

test('stats refuses a since that is not a date and a role that does not exist',t=>{
  const s=fixture(t);
  assert.throws(()=>stats(s,{since:'yesterday-ish'}),error=>error.code===2);
  assert.throws(()=>stats(s,{role:'nobody'}));
});

test('a refused take, note or done is stored and counted by stats; a usage error from an unknown role is not (T1387)',t=>{
  const s=fixture(t);
  s.actor='a';const task=addTask(s,{title:'Held by a',forRole:'a'});takeTask(s,task.id);
  s.actor='b';
  // Any role may note a task (T2251), so the refused note is one on a task that does not exist.
  for(const [verb,id,run] of [['take',task.id,()=>takeTask(s,task.id)],['note','T999',()=>noteTask(s,'T999','Mine now')],['done',task.id,()=>doneTask(s,task.id,{})]]){
    let error;try{run();}catch(e){error=e;}
    assert.ok(error,`${verb} by b is refused`);recordRefusal(s,verb,id,error);
  }
  s.actor='nobody';recordRefusal(s,'take',task.id,new AppError('Unknown role',3));
  s.actor='a';recordRefusal(s,'take',task.id,new Error('not a refusal'));recordRefusal(s,'take',task.id,new AppError('Usage error',2));
  const r=stats(s);
  assert.equal(r.refused_writes.count,3);assert.deepEqual(r.refused_writes.by_role,{b:3});assert.deepEqual(r.refused_writes.by_verb,{take:1,note:1,done:1});
  assert.deepEqual(r.refused_writes.latest.map(x=>[x.verb,x.task,x.role]),[['done',task.id,'b'],['note','T999','b'],['take',task.id,'b']]);
  assert.ok(r.refused_writes.latest.every(x=>x.reason.length>0&&x.code>0));
  assert.equal(stats(s,{role:'a'}).refused_writes.count,0);
  assert.match(formatStats(r),/Refused take, note, done, ask-human and add: 3 \(b 3; done 1, note 1, take 1\)/);
});

test('the CLI stores a refused take and still exits with the refusal (T1387)',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-refusal-')),db=join(dir,'state.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=new Store(db,'a',{create:true});initWorkspace(s,'team',fixtureConfig);s.use('team');const task=addTask(s,{title:'Held by a',forRole:'a'});takeTask(s,task.id);s.close();
  const take=()=>spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','take',task.id,'--as','b'],{env:{...process.env,SASSATO_ROLE:''},encoding:'utf8'});
  const run=take();
  assert.equal(run.status,4);assert.match(run.stderr,/^sassato: Task is not open for claiming: .+\n$/);
  const usage=spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','take',task.id,'--hours','x','--as','b'],{env:{...process.env,SASSATO_ROLE:''},encoding:'utf8'});
  assert.equal(usage.status,2,'a usage error is not a refusal');
  const locked=new DatabaseSync(db);locked.exec('CREATE TRIGGER no_refusals BEFORE INSERT ON refusals BEGIN SELECT RAISE(ABORT,\'blocked\'); END');locked.close();
  const again=take();
  assert.equal(again.status,run.status);assert.equal(again.stderr,run.stderr,'a failed record keeps the refusal as it was');
  const after=new Store(db,'a');after.use('team');t.after(()=>after.close());
  assert.deepEqual(after.all('SELECT role,verb,task FROM refusals').map(r=>({...r})),[{role:'b',verb:'take',task:task.id}]);
});

test('a refused ask-human and a refused add are stored with what they named and never with a question, note or title (T3068)',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-refusal-')),db=join(dir,'state.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=new Store(db,'a',{create:true});initWorkspace(s,'team',fixtureConfig);s.use('team');t.after(()=>s.close());
  const run=(...argv)=>spawnSync(process.execPath,[cli,'--db',db,'--workspace','team',...argv],{env:{...process.env,SASSATO_ROLE:''},encoding:'utf8'});
  const ok=(...argv)=>{const r=run(...argv);assert.equal(r.status,0,r.stderr);};
  const first=addTask(s,{title:'Zebra hosting',forRole:'a'}).id,second=addTask(s,{title:'Zebra hosting once more',forRole:'a'}).id;
  const question='Which zebra provider hosts the secret giraffe database for the beta?';
  ok('ask-human',first,question,'--as','a');
  // An earlier question looks alike: on a task, with a newer note, and with --new, which has no task.
  ok('note',second,'A private walrus remark','--as','b');
  assert.equal(run('ask-human',second,question,'--as','a').status,4);
  assert.equal(run('ask-human','--new','Zebra again',question,'--as','a').status,4);
  // Refused for another reason: the task does not exist. Neither a usage error nor a recorded question counts.
  assert.equal(run('ask-human','T999',question,'--as','a').status,3);
  assert.equal(run('ask-human',question,'--as','a').status,2);
  ok('ask-human',second,question,'--seen','H1','--seen-notes','--as','a');
  // add: another session's open task names the same thing.
  const held=addTask(s,{title:'Fix the walrus in src/zoo/walrus.ts',forRole:'b'}).id;
  const doubled=run('add','Fix the secret in src/zoo/walrus.ts','--for','c','--as','a');
  assert.equal(doubled.status,4,doubled.stderr);assert.match(doubled.stderr,/walrus/);
  ok('add','Fix the secret in src/zoo/walrus.ts','--for','c','--seen-tasks',held,'--as','a');
  const kept=s.all('SELECT verb,task,reason,code FROM refusals ORDER BY id').map(r=>({...r}));
  assert.deepEqual(kept,[
    {verb:'ask-human',task:second,reason:`earlier questions look alike: H1; a newer note or question on ${second}`,code:4},
    {verb:'ask-human',task:null,reason:'earlier questions look alike: H1',code:4},
    {verb:'ask-human',task:'T999',reason:'another reason (exit 3)',code:3},
    {verb:'add',task:null,reason:`another open task names the same thing: ${held}`,code:4},
  ]);
  const r=stats(s);
  assert.deepEqual(r.refused_writes.by_verb,{'ask-human':3,add:1});
  const text=formatStats(r);
  assert.match(text,/Refused take, note, done, ask-human and add: 4 \(a 4; add 1, ask-human 3\)/);
  assert.match(text,/ a add: another open task names/);
  assert.doesNotMatch(text.slice(text.indexOf('Refused take')).split('\n\n')[0],/zebra|walrus|giraffe/i);
});

test('schema 39 keeps the refusals there were, with their numbers (T3068)',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-refusal-')),db=join(dir,'state.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=new Store(db,'a',{create:true});initWorkspace(s,'team',fixtureConfig);s.use('team');
  // The table as schema 19 made it, with a gap in its numbers.
  s.db.exec(stripRepliesSql);
  s.db.exec("DROP TABLE refusals; CREATE TABLE refusals(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL REFERENCES workspaces(id), role TEXT NOT NULL, verb TEXT NOT NULL CHECK(verb IN ('take','note','done')), task TEXT NOT NULL, reason TEXT NOT NULL, code INTEGER NOT NULL, created_at TEXT NOT NULL); CREATE INDEX refusals_time ON refusals(workspace_id,created_at); INSERT INTO refusals VALUES(7,1,'b','take','T1','held',4,'2026-12-01T00:00:00.000Z'); DELETE FROM schema_migrations WHERE version=39; PRAGMA user_version=38;");
  s.close();
  const after=new Store(db,'a');t.after(()=>after.close());after.use('team');
  assert.deepEqual({...after.get('SELECT id,role,verb,task,reason,code FROM refusals')},{id:7,role:'b',verb:'take',task:'T1',reason:'held',code:4});
  recordRefusal(after,'add',null,new AppError('quoted words',4,'another open task names the same thing: T2'));
  assert.deepEqual({...after.get('SELECT id,task,reason FROM refusals ORDER BY id DESC')},{id:8,task:null,reason:'another open task names the same thing: T2'});
  assert.ok(after.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='refusals_time'"));
});

test('idle with ready work names the tasks the wakes named, so a spell can be checked (T1534)',t=>{
  const s=fixture(t);
  s.actor='a';
  const one=addTask(s,{title:'One',forRole:'c'}),two=addTask(s,{title:'Two',forRole:'c'});
  s.actor='c';
  const cursor=context(s).snapshot_cursor,start=Date.now()-30*60_000;
  const first=saveNotificationProgress(s,{cursor,expected_version:0,idle:{kind:'own-work',tasks:[{id:one.id,version:1}],observed:cursor,since:start,delivered:start+20*60_000,repeats:0}});
  saveNotificationProgress(s,{cursor,expected_version:first.version,idle:{kind:'own-work',tasks:[{id:one.id,version:1},{id:two.id,version:1}],observed:cursor,since:start+25*60_000,delivered:start+30*60_000,repeats:0}});
  const r=stats(s,{now:later(1)});
  assert.deepEqual(r.idle_with_work.map(x=>[x.role,x.count,x.tasks]),[['c',2,[one.id,two.id]]]);
  assert.match(formatStats(r),new RegExp(`  c: 2 · .* · 20m · ready: ${one.id}, ${two.id}`));
});

// T3033: figures per closed task and their sums.
const ago=minutes=>new Date(Date.now()-minutes*60_000).toISOString();
// Moves the first event of each action on a task back in time, so minutes are not all zero (events are append-only: a fixture-only trigger drop).
function shift(s,task,map){s.db.exec('DROP TRIGGER IF EXISTS immutable_events_update');for(const [action,at] of map)s.run("UPDATE events SET created_at=? WHERE id=(SELECT min(id) FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action=?)",at,s.ws,task,action);}

test('a task takes a category and a size at add and update; unknown values are refused, none clears (T3033)',t=>{
  const s=fixture(t);s.actor='a';
  const task=addTask(s,{title:'Sized',category:'sassato',size:'medium'});
  assert.equal(task.category,'sassato');assert.equal(task.size,'medium');
  assert.equal(addTask(s,{title:'Unset'}).category,null);
  assert.throws(()=>addTask(s,{title:'x',category:'engines'}),/Unknown category engines; use one of: engine, studio/);
  assert.throws(()=>addTask(s,{title:'x',size:'huge'}),/Unknown size huge; use one of: small, medium, large/);
  const u=updateTask(s,task.id,{version:task.version,category:'engine',size:null});
  assert.equal(u.category,'engine');assert.equal(u.size,null);
});

test('done writes one row with the holder, its model, minutes, blocked minutes, refusals, verdicts, the Verify line and a human answer (T3033)',t=>{
  const s=fixture(t);s.actor='human';
  setRole(s,'lead',{provider:'codex',model:'gpt-6.3-astra'});managedEffort(s,dirname(s.path),'lead','high');
  s.actor='lead';
  const task=addTask(s,{title:'Measured',category:'sassato',size:'small',effort:'high',johanFeedback:true,reviewRequired:true,forRole:'a'});
  s.actor='a';takeTask(s,task.id);
  const blocked=blockTask(s,task.id,{body:'Waits on b',kind:'agent',waitingOn:'b'});
  const blocker=s.get("SELECT id FROM blockers WHERE task_id=?",Number(task.id.slice(1))).id;
  resolveBlocker(s,`B${blocker}`,'b answered');
  s.actor='b';let error;try{doneTask(s,task.id,{});}catch(e){error=e;}recordRefusal(s,'done',task.id,error);
  s.actor='a';askHuman(s,task.id,{question:'Ship it?',options:['yes','no']});
  s.actor='human';answerQuestion(s,task.id,'yes, ship it');
  s.actor='a';
  const sub=submitTask(s,task.id,'Ready');
  s.actor='lead';reviewTask(s,task.id,{approve:false,note:'One more test',expected_version:sub.version});
  s.actor='a';
  const again=submitTask(s,task.id,'Test added');
  s.actor='lead';reviewTask(s,task.id,{approve:true,note:'Good',expected_version:again.version});
  s.actor='a';noteTask(s,task.id,'Evidence: test/stats.test.mjs passes\nVerify: nothing to see: a sassato figure, read with sas stats tasks');
  shift(s,task.id,[['claimed',ago(90)],['blocked',ago(80)],['blocker-resolved',ago(50)]]);
  doneTask(s,task.id,{evidence:true});
  const rows=s.all('SELECT * FROM task_closings');
  assert.equal(rows.length,1);const r=rows[0];
  assert.equal(r.role,'a');assert.equal(r.provider,'claude');assert.equal(r.model,'fixture-model');assert.equal(r.task_effort,'high');
  assert.equal(r.category,'sassato');assert.equal(r.size,'small');
  assert.ok(r.minutes>=89&&r.minutes<=91,`minutes ${r.minutes}`);
  assert.ok(r.blocked_minutes>=29&&r.blocked_minutes<=31,`blocked ${r.blocked_minutes}`);
  assert.equal(r.refusals,1);assert.equal(r.review_rounds,2);assert.equal(r.johan_feedback,1);
  assert.equal(typeof r.verify_note,'number','the note that holds the Verify line, not its text');
  assert.equal(taskStats(s).tasks[0].verify,'nothing to see: a sassato figure, read with sas stats tasks');
  // A removed note (said remove rewrites it) leaves no Verify text behind in the figures.
  s.db.exec('DROP TRIGGER IF EXISTS immutable_events_update');
  s.run("UPDATE events SET detail=json_replace(detail,'$.note','Removed by human') WHERE id=?",r.verify_note);
  assert.equal(taskStats(s).tasks[0].verify,null);
  assert.equal(JSON.parse(r.answered_questions).length,1,'the question number, not its answer');
  assert.ok(!JSON.stringify(r).includes('ship it')&&!JSON.stringify(r).includes('nothing to see'),'no answer or Verify text is copied into the row');
  assert.deepEqual(taskStats(s).tasks[0].human_answers.map(x=>x.answer),['yes, ship it']);
});

test('stats tasks sums per category, size, model and effort, with reopenings, feedback naming the task and tokens spread over held tasks (T3033)',t=>{
  const s=fixture(t);s.actor='a';
  const one=addTask(s,{title:'One',category:'sassato',size:'small'}),two=addTask(s,{title:'Two',category:'sassato',size:'large'}),three=addTask(s,{title:'Three',category:'docs'});
  for(const x of [one,two,three]){takeTask(s,x.id);noteTask(s,x.id,'Evidence: fixture work done');}
  shift(s,one.id,[['claimed',ago(60)]]);shift(s,two.id,[['claimed',ago(30)]]);
  for(const x of [one,two,three])doneTask(s,x.id,{evidence:true});
  reopenTask(s,one.id,'Not done after all');takeTask(s,one.id);noteTask(s,one.id,'Evidence: fixture work done again');doneTask(s,one.id,{evidence:true});
  addTask(s,{title:'Feedback (workflow): the close of '+one.id+' missed a step',body:'see '+one.id});
  // One span over the hour in which a held one, then two: a third of it is before any take.
  const tokens=join(mkdtempSync(join(tmpdir(),'sassato-tokens-')),'t.tsv');
  writeFileSync(tokens,`# role session from to input output cached\na\ts1\t${ago(90)}\t${ago(0)}\t9000\t900\t90000\n`);
  const imported=importTokens(s,readFileSync(tokens,'utf8'));
  assert.deepEqual(imported,{spans:1,added:1,replaced:0});
  assert.deepEqual(importTokens(s,readFileSync(tokens,'utf8')),{spans:1,added:0,replaced:1},'the same span again replaces its figures');
  const r=taskStats(s);
  assert.equal(r.count,3);
  const byTask=Object.fromEntries(r.tasks.map(x=>[x.task,x]));
  assert.equal(byTask[one.id].reopenings,1);assert.equal(byTask[one.id].feedback,1);assert.equal(byTask[two.id].reopenings,0);
  const given=r.tasks.reduce((n,x)=>n+(x.tokens?.input??0),0)+r.tokens_unassigned.input;
  assert.ok(Math.abs(given-9000)<=3,`all input tokens accounted for: ${given}`);
  assert.ok(r.tokens_unassigned.input>=2900&&r.tokens_unassigned.input<=3100,`the first half hour is in no task: ${r.tokens_unassigned.input}`);
  const sassato=r.by_category.find(g=>g.category==='sassato');
  assert.equal(sassato.count,2);assert.equal(sassato.reopenings,1);assert.equal(sassato.feedback,1);
  assert.deepEqual(r.by_size.map(g=>[g.size,g.count]),[['large',1],['small',1],['unset',1]]);
  assert.deepEqual(r.by_model.map(g=>[g.model,g.count]),[['fixture-model',3]]);
  assert.equal(taskStats(s,{since:new Date(Date.now()+60_000).toISOString()}).count,0);
  // Reopened and not closed again: out of the figures until its next done.
  reopenTask(s,two.id,'Back to work');
  assert.deepEqual(taskStats(s).tasks.map(x=>x.task).sort(),[one.id,three.id].sort());
  assert.match(formatTaskStats(r),/By category \(count · median minutes · median tokens/);
  assert.match(formatTaskStats(r),/  sassato: 2 · /);
});

test('import-tokens refuses a file with a bad line and imports none of it (T3033)',t=>{
  const s=fixture(t);s.actor='a';
  assert.throws(()=>importTokens(s,`a s1 ${ago(10)} ${ago(0)} 1 2 3\na s2 ${ago(10)} ${ago(0)} 1 two 3\n`),/Line 2: input, output and cached are whole numbers/);
  assert.throws(()=>importTokens(s,`a s1 ${ago(0)} ${ago(10)} 1 2 3\n`),/Line 1: from is after to/);
  assert.throws(()=>importTokens(s,`nobody s1 ${ago(10)} ${ago(0)} 1 2 3\n`),/nobody/);
  assert.throws(()=>importTokens(s,`a s1 ${ago(10)} 1 2 3\n`),/7 fields, 6 given/);
  assert.equal(s.get('SELECT count(*) AS n FROM token_spans').n,0);
});

test('the CLI imports a token file and prints stats tasks as text and JSON (T3033)',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-stats-cli-')),db=join(dir,'state.db');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const s=new Store(db,'a',{create:true});initWorkspace(s,'team',fixtureConfig);s.use('team');
  const task=addTask(s,{title:'Closed',category:'scripts'});takeTask(s,task.id);noteTask(s,task.id,'Evidence: fixture work done');doneTask(s,task.id,{evidence:true});s.close();
  const file=join(dir,'tokens.tsv');writeFileSync(file,`a\ts1\t${ago(5)}\t${ago(0)}\t10\t20\t30\n`);
  const run=(...args)=>spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','--as','a',...args],{env:{...process.env,SASSATO_ROLE:''},encoding:'utf8'});
  const imported=spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','--as','human','stats','import-tokens',file,'--json'],{env:{...process.env,SASSATO_ROLE:''},encoding:'utf8'});
  assert.equal(imported.status,0,imported.stderr);assert.equal(JSON.parse(imported.stdout).added,1);
  const json=run('stats','tasks','--json');
  assert.equal(json.status,0,json.stderr);assert.equal(JSON.parse(json.stdout).by_category[0].category,'scripts');
  const text=run('stats','tasks','--since','2026-01-01');
  assert.equal(text.status,0,text.stderr);assert.match(text.stdout,/Closed tasks since 2026-01-01: 1\./);
  const bad=run('add','x','--category','nope');assert.equal(bad.status,2);assert.match(bad.stderr,/Unknown category nope/);
});

test('a done after an event with unreadable detail still writes its row (T3033)',t=>{
  const s=fixture(t);s.actor='a';
  const task=addTask(s,{title:'Old history'});takeTask(s,task.id);noteTask(s,task.id,'Evidence: fixture work done');
  s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)",s.ws,'task',task.id,'a','legacy','not json',new Date().toISOString());
  doneTask(s,task.id,{evidence:true});
  assert.equal(s.get('SELECT count(*) AS n FROM task_closings').n,1);
});

test('a reopened task keeps only its holder\'s tokens; another role that held it first is not credited to this model (T3033)',t=>{
  const s=fixture(t);
  s.actor='b';const task=addTask(s,{title:'Two holders'});takeTask(s,task.id);noteTask(s,task.id,'Evidence: fixture work done');doneTask(s,task.id,{evidence:true});
  shift(s,task.id,[['claimed',ago(60)],['completed',ago(40)]]);
  reopenTask(s,task.id,'Again');if(showTask(s,task.id).status!=='doing')takeTask(s,task.id);releaseTask(s,task.id,'For a');
  s.actor='a';takeTask(s,task.id);noteTask(s,task.id,'Evidence: fixture work done again');
  s.run("UPDATE events SET created_at=? WHERE id=(SELECT max(id) FROM events WHERE entity='task' AND entity_id=? AND action='claimed')",ago(20),task.id);
  doneTask(s,task.id,{evidence:true});
  importTokens(s,`b s1 ${ago(60)} ${ago(40)} 1000 0 0\na s2 ${ago(20)} ${ago(0)} 50 0 0\n`);
  const r=taskStats(s);
  assert.equal(r.tasks[0].role,'a');assert.equal(r.tasks[0].tokens.input,50);assert.equal(r.tasks[0].reopenings,1);
});
