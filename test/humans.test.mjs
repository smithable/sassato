import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace, search, showRecord } from '../dist/admin.js';
import { setRole, inbox, context, renderContext } from '../dist/coordination.js';
import * as tasks from '../dist/tasks.js';
import { previewImport, applyImport, exportMarkdown } from '../dist/migration.js';

import { stripQuestionNextSql } from './fixtures/team.mjs';
import { updateQuestionNextSteps } from '../dist/humans.js';
import { removeText } from '../dist/remove-text.js';
import { pendingQuestions } from '../dist/pending-questions.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const cli = resolve('bin/sassato.js');
function fixture(t, humans=['alice']) {
  const dir=mkdtempSync(join(tmpdir(),'sassato-humans-'));
  const db=join(dir,'state.db'),s=new Store(db,undefined,{create:true});
  initWorkspace(s,'team',undefined,humans);s.actor='builder';
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});
  return {s,dir,db};
}
function as(s,actor,fn) {const before=s.actor;s.actor=actor;try{return fn();}finally{s.actor=before;}}
function raw(db,args,workspace='team') {
  return spawnSync(process.execPath,[cli,'--db',db,'--workspace',workspace,'--json',...args],{
    encoding:'utf8',timeout:5000,env:{...process.env,SASSATO_ROLE:'',SASSATO_WORKSPACE:'',SASSATO_DB:''}
  });
}
function run(db,args,workspace) {const r=raw(db,args,workspace);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);}

test('a workspace with a custom human name routes questions, mail, human work and answers to its human',t=>{
  const {s}=fixture(t),task=tasks.addTask(s,{title:'Choose host'});
  assert.equal(s.get('PRAGMA user_version').user_version,SCHEMA_VERSION);
  assert.equal(s.get("SELECT name FROM roles WHERE name='human'"),undefined);
  assert.equal(s.get("SELECT actor FROM events WHERE action='created' AND entity='workspace'").actor,'alice');
  const q=tasks.askHuman(s,task.id,{question:'Which host?',options:['local','hosted']});
  assert.equal(q.for_role,'alice');assert.equal(showRecord(s,q.id).for_role,'alice');
  assert.equal(tasks.showTask(s,task.id).blockers[0].waiting_on,'alice');
  assert.equal(context(s).sections.questions[0].for_role,'alice');
  assert.equal(search(s,'Which host',{type:'question',role:'alice'})[0].id,q.id);
  assert.throws(()=>tasks.answerQuestion(s,q.id,'1'),e=>e.code===3);
  as(s,'alice',()=>{
    assert.equal(inbox(s,{peek:true})[0].task_id,task.id);
    assert.equal(tasks.humanQueue(s)[0].id,q.id);
    assert.equal(tasks.answerQuestion(s,q.id,'2').answered_by,'alice');
  });
  assert.equal(tasks.showTask(s,task.id).status,'open');
  assert.equal(search(s,'Which host',{type:'question',role:'alice',status:'answered'})[0].id,q.id);
  assert.match(inbox(s,{peek:true})[0].body,/answered by alice/);
  const human=tasks.addTask(s,{title:'Publish',humanOnly:true});assert.equal(human.for_role,'alice');
  assert.throws(()=>tasks.takeTask(s,human.id),e=>e.code===3);
  as(s,'alice',()=>{tasks.takeTask(s,human.id);assert.equal(tasks.doneTask(s,human.id).status,'done');});
  const plain=tasks.addTask(s,{title:'Human step'});
  assert.equal(tasks.updateTask(s,plain.id,{version:plain.version,humanOnly:true}).for_role,'alice');
});

test('multiple humans require an explicit recipient for agents, with independent queues and no partial writes',t=>{
  const {s}=fixture(t,['alice','bob']),task=tasks.addTask(s,{title:'Decisions'});
  const before=s.get('SELECT count(*) AS n FROM events').n;
  assert.throws(()=>tasks.askHuman(s,task.id,{question:'Who?'}),/--for NAME/);
  assert.throws(()=>tasks.addTask(s,{title:'Ambiguous',humanOnly:true}),/--for NAME/);
  assert.throws(()=>tasks.askHuman(s,task.id,{question:'Agent?',forRole:'reviewer'}),/human role/);
  assert.equal(s.get('SELECT count(*) AS n FROM events').n,before);
  assert.equal(tasks.showTask(s,task.id).status,'open');
  const qa=tasks.askHuman(s,task.id,{question:'First?',forRole:'alice'});
  const qb=tasks.askHuman(s,task.id,{question:'Second?',forRole:'bob'});
  assert.deepEqual(tasks.humanQueue(s,{forRole:'alice'}).map(x=>x.id),[qa.id]);
  assert.deepEqual(tasks.humanQueue(s,{forRole:'bob'}).map(x=>x.id),[qb.id]);
  assert.equal(as(s,'alice',()=>inbox(s,{peek:true})).length,1);
  assert.equal(as(s,'bob',()=>inbox(s,{peek:true})).length,1);
  // Routing is not a new authorization boundary: any human may answer, as before.
  as(s,'bob',()=>tasks.answerQuestion(s,qa.id,'Yes'));
  assert.equal(tasks.showTask(s,task.id).status,'blocked');
  as(s,'alice',()=>tasks.answerQuestion(s,qb.id,'Yes'));
  assert.equal(tasks.showTask(s,task.id).status,'open');
  const owned=tasks.addTask(s,{title:'Bob handles this',humanOnly:true,owner:'bob'});
  assert.equal(owned.for_role,'bob');
  const directed=tasks.addTask(s,{title:'Alice handles this',forRole:'alice'});
  const promoted=tasks.updateTask(s,directed.id,{version:directed.version,humanOnly:true});
  assert.equal(promoted.for_role,'alice');
  assert.deepEqual(tasks.humanQueue(s,{forRole:'bob'}).map(x=>x.id),[owned.id]);
  assert.deepEqual(tasks.humanQueue(s,{forRole:'alice'}).map(x=>x.id),[directed.id]);
  as(s,'alice',()=>assert.equal(tasks.addTask(s,{title:'My human step',humanOnly:true}).for_role,'alice'));
});

test('humans can be added as roles while agents cannot promote themselves or remove human safeguards',t=>{
  const {s}=fixture(t);
  assert.throws(()=>setRole(s,'builder',{kind:'human'}),e=>e.code===3);
  assert.throws(()=>setRole(s,'bob',{kind:'human'}),e=>e.code===3);
  as(s,'alice',()=>{
    assert.throws(()=>setRole(s,'alice',{kind:'agent'}),/last human/);
    assert.equal(setRole(s,'bob',{kind:'human'}).kind,'human');
  });
  const task=tasks.addTask(s,{title:'Pending question'});
  const question=tasks.askHuman(s,task.id,{question:'Ready?',forRole:'bob'});
  as(s,'alice',()=>{
    assert.throws(()=>setRole(s,'bob',{kind:'agent'}),/pending human work/);
    tasks.answerQuestion(s,question.id,'Yes');
    assert.equal(setRole(s,'bob',{kind:'agent'}).kind,'agent');
    setRole(s,'bob',{kind:'human'});
  });
  const human=tasks.addTask(s,{title:'Pending task',humanOnly:true,forRole:'bob'});
  as(s,'alice',()=>{
    assert.throws(()=>setRole(s,'bob',{kind:'agent'}),/pending human work/);
    tasks.updateTask(s,human.id,{version:human.version,forRole:'alice'});
    assert.equal(setRole(s,'bob',{kind:'agent'}).kind,'agent');
  });
});

test('existing workspaces retain roles when init is repeated',t=>{
  const {s,db}=fixture(t,['human']);
  as(s,'human',()=>setRole(s,'alice',{kind:'human'}));
  const task=tasks.addTask(s,{title:'Legacy decision'});
  assert.equal(tasks.askHuman(s,task.id,{question:'Continue?',forRole:'human'}).for_role,'human');
  assert.throws(()=>tasks.askHuman(s,task.id,{question:'Default?'}),/--for/);
  assert.equal(tasks.addTask(s,{title:'Legacy human task',humanOnly:true,forRole:'human'}).for_role,'human');
  assert.equal(run(db,['init','--humans','carol']).created,false);
  assert.deepEqual(run(db,['roles']).filter(r=>r.kind==='human').map(r=>r.name),['alice','human']);
  assert.equal(run(db,['init'],'legacy').created,true);
  assert.ok(run(db,['roles'],'legacy').some(r=>r.name==='human'&&r.kind==='human'));
});

test('CLI setup accepts named humans and custom configurations without prompting or adding a default human',t=>{
  const {dir,db}=fixture(t);
  const preview=run(db,['init','--humans','alice,bob','--dry-run'],'preview');
  assert.equal(preview.would_create,true);assert.equal(preview.roles.some(r=>r.name==='human'),false);
  assert.equal(raw(db,['roles'],'preview').status,3);
  run(db,['init','--humans','alice,bob'],'cli');
  run(db,['role','set','carol','--kind','human','--as','alice'],'cli');
  const task=run(db,['add','CLI question','--as','builder'],'cli');
  const q=run(db,['ask-human',task.id,'Ready?','--for','carol','--as','builder'],'cli');
  assert.equal(run(db,['humans','--for','carol'],'cli')[0].id,q.id);
  assert.deepEqual(run(db,['humans','--for','bob'],'cli'),[]);
  assert.equal(run(db,['answer',q.id,'Yes','--as','carol'],'cli').answered_by,'carol');
  const config=join(dir,'config.json');
  writeFileSync(config,JSON.stringify({roles:[{name:'worker',provider:'codex'},{name:'dana',kind:'human'}]}));
  assert.equal(run(db,['init','--config',config],'custom').created,true);
  assert.equal(raw(db,['init','--config',config,'--humans','alice'],'invalid').status,2);
  for(const names of ['', 'Alice', 'alice,alice', 'alice,', 'builder'])assert.equal(raw(db,['init','--humans',names],'invalid').status,2);
  assert.equal(raw(db,['init','--interactive'],'invalid').status,2);
  assert.equal(run(db,['init','--no-interactive','--humans','erin'],'explicit').created,true);
});

test('imports and exports route decisions to a custom human name',t=>{
  const {s,dir}=fixture(t),actions=join(dir,'actions');mkdirSync(actions);
  writeFileSync(join(actions,'pending.md'),'# Publish package\n\nChoose a release date.\n');
  writeFileSync(join(actions,'answered.md'),'# Choose a host\n\nAnswer: local\n');
  const options={actions};
  as(s,'alice',()=>{
    const preview=previewImport(s,options);assert.ok(preview.items.every(i=>i.owner==='alice'));
    const result=applyImport(s,options,preview.digest);assert.equal(result.created.length,2);
    assert.ok(tasks.humanQueue(s).every(i=>i.for_role==='alice'));
    assert.equal(previewImport(s,{...options,repair:true}).summary.repair,0);
    const out=join(dir,'export');exportMarkdown(s,out);
    assert.match(readFileSync(join(out,'humans.md'),'utf8'),/For: alice/);
    assert.equal(existsSync(join(out,'human.md')),false);
    setRole(s,'human',{kind:'human'});
    const legacy=join(dir,'legacy-export');exportMarkdown(s,legacy);
    assert.equal(existsSync(join(legacy,'humans.md')),true);
  });
});

test('import confirmation binds the human recipient even for ownerless reconciliation work',t=>{
  const {s,dir}=fixture(t,['alice','bob']),backlog=join(dir,'backlog.md');
  writeFileSync(backlog,'## Anyone\n1. Investigate the callback\n');
  const options={backlog};
  assert.throws(()=>previewImport(s,options),/--as HUMAN/);
  const preview=as(s,'alice',()=>previewImport(s,options));
  as(s,'bob',()=>assert.throws(()=>applyImport(s,options,preview.digest),/preview changed/));
  assert.equal(s.get('SELECT count(*) AS n FROM tasks').n,0);
  as(s,'alice',()=>{
    const result=applyImport(s,options,preview.digest);
    assert.equal(tasks.showTask(s,result.created[0]).blockers[0].waiting_on,'alice');
  });
});


test('context hides legacy pending questions and blockers on closed tasks without erasing history',t=>{
  const {s}=fixture(t);
  for(const status of ['done','dropped']) {
    const task=tasks.addTask(s,{title:`Legacy ${status}`,owner:'builder'});
    const question=tasks.askHuman(s,task.id,{question:`Obsolete ${status} decision?`});
    const blocker=tasks.blockTask(s,task.id,{kind:'agent',waitingOn:'reviewer',body:'Old explicit blocker'});
    // Simulate a legacy closed row that retained its pending question and open blockers.
    s.run('UPDATE tasks SET status=? WHERE workspace_id=? AND id=?',status,s.ws,Number(task.id.slice(1)));
    for(const role of ['builder','alice','reviewer'])as(s,role,()=>{
      const data=context(s);
      assert.ok(!data.sections.questions.some(row=>row.id===question.id),`${role}: obsolete ${status} question`);
      assert.ok(!data.sections.blockers.some(row=>row.task===task.id),`${role}: obsolete ${status} blockers`);
    });
    const detail=tasks.showTask(s,task.id);assert.equal(detail.questions[0].id,question.id);assert.equal(detail.questions[0].status,'pending');
    assert.ok(detail.blockers.some(row=>row.id===blocker.id));assert.equal(showRecord(s,question.id).status,'pending');
  }
  const active=tasks.addTask(s,{title:'Current decision',owner:'builder'}),question=tasks.askHuman(s,active.id,{question:'Still needed?'});
  assert.ok(context(s).sections.questions.some(row=>row.id===question.id));
  assert.ok(as(s,'alice',()=>context(s)).sections.blockers.some(row=>row.task===active.id));
});

test('dropping and reopening work keeps cancelled questions out of actionable context',t=>{
  const {s}=fixture(t),task=tasks.addTask(s,{title:'Deferred decision',owner:'builder'}),old=tasks.askHuman(s,task.id,{question:'Proceed now?'});
  tasks.dropTask(s,task.id,'No longer needed');
  for(const role of ['builder','alice'])as(s,role,()=>{
    const data=context(s);assert.ok(!data.sections.questions.some(row=>row.id===old.id));assert.ok(!data.sections.blockers.some(row=>row.task===task.id));
  });
  assert.equal(showRecord(s,old.id).status,'cancelled');
  tasks.reopenTask(s,task.id,'A new requirement');
  assert.ok(!context(s).sections.questions.some(row=>row.id===old.id));
  const fresh=tasks.askHuman(s,task.id,{question:'Proceed under the new requirement?'});
  assert.notEqual(fresh.id,old.id);assert.deepEqual(context(s).sections.questions.map(row=>row.id),[fresh.id]);
  assert.deepEqual(as(s,'alice',()=>tasks.humanQueue(s)).map(row=>row.id),[fresh.id]);
  const history=tasks.showTask(s,task.id).questions;assert.equal(history.find(q=>q.id===old.id).status,'cancelled');assert.equal(history.find(q=>q.id===fresh.id).status,'pending');
});


test('actionable reviews exclude approved work and permit human self-review',t=>{
  const {s}=fixture(t),own=tasks.addTask(s,{title:'Builder implementation',owner:'builder'});
  tasks.takeTask(s,own.id);tasks.submitTask(s,own.id,'Ready for another reviewer');
  assert.ok(!context(s).sections.reviews.some(row=>row.id===own.id),'agent cannot review its own work');
  assert.ok(as(s,'reviewer',()=>context(s)).sections.reviews.some(row=>row.id===own.id));
  as(s,'reviewer',()=>tasks.reviewTask(s,own.id,{approve:true,note:'Approved reviewed version',expected_version:s.task(own.id).version}));
  assert.equal(s.task(own.id).status,'review');
  for(const role of ['builder','reviewer','alice'])assert.ok(!as(s,role,()=>context(s)).sections.reviews.some(row=>row.id===own.id),'approval is no longer an actionable review');
  as(s,'alice',()=>{
    const human=tasks.addTask(s,{title:'Human-owned change',owner:'alice',humanOnly:true});
    tasks.takeTask(s,human.id);tasks.submitTask(s,human.id,'Ready for my review');
    assert.ok(context(s).sections.reviews.some(row=>row.id===human.id),'human may review own work');
    tasks.reviewTask(s,human.id,{approve:true,note:'Human self-review complete',expected_version:s.task(human.id).version});
    assert.ok(!context(s).sections.reviews.some(row=>row.id===human.id));
  });
});

test('the asker, the task creator or a human withdraws a pending question with a reason; others may not',t=>{
  const {s,db}=fixture(t),task=tasks.addTask(s,{title:'Pick a host'});
  const old=tasks.askHuman(s,task.id,{question:'Which host?',options:['local','hosted']});
  assert.equal(tasks.showTask(s,task.id).status,'blocked');
  assert.throws(()=>as(s,'reviewer',()=>tasks.withdrawQuestion(s,old.id,'not mine')),e=>e.code===3);
  assert.throws(()=>tasks.withdrawQuestion(s,old.id,''),/withdraw reason/);
  const out=tasks.withdrawQuestion(s,old.id,'reworded as a new question');
  assert.equal(out.status,'cancelled');assert.equal(out.cancelled_by,'builder');assert.equal(out.cancel_reason,'reworded as a new question');
  assert.equal(tasks.showTask(s,task.id).status,'open');
  as(s,'alice',()=>assert.equal(tasks.humanQueue(s).filter(r=>r.id===old.id).length,0));
  assert.throws(()=>tasks.withdrawQuestion(s,old.id,'again'),e=>e.code===4);
  assert.throws(()=>as(s,'alice',()=>tasks.answerQuestion(s,old.id,'1')),/cancelled/);
  // The new question is untouched; the human may withdraw it too, through the command.
  const next=tasks.askHuman(s,task.id,{question:'Which host, local or ours?',options:['local','hosted']});
  const cli=run(db,['withdraw',next.id,'settled','in','chat','--as','alice']);
  assert.equal(cli.status,'cancelled');assert.equal(cli.cancel_reason,'settled in chat');assert.equal(cli.cancelled_by,'alice');
  assert.equal(tasks.showTask(s,task.id).status,'open');
});

test('the human queue says who asked, how long ago, and marks what nobody touched for a week (T1085)',t=>{
  const {s,db}=fixture(t),old=new Date(Date.now()-9*86_400_000).toISOString();
  const asked=tasks.addTask(s,{title:'Choose host'}),q=tasks.askHuman(s,asked.id,{question:'Which host?'});
  const work=tasks.addTask(s,{title:'Sign the form',humanOnly:true}),fresh=tasks.addTask(s,{title:'Read the note',humanOnly:true});
  s.run('UPDATE questions SET created_at=? WHERE id=?',old,Number(q.id.slice(1)));
  s.run('UPDATE tasks SET created_at=?,updated_at=? WHERE id IN (?,?)',old,old,Number(asked.id.slice(1)),Number(work.id.slice(1)));
  const rows=run(db,['--as','alice','humans','--for','alice']),by=id=>rows.find(r=>r.id===id);
  assert.deepEqual([by(q.id).asked_by,by(q.id).age_days,by(q.id).untouched],['builder',9,true]);
  assert.deepEqual([by(work.id).asked_by,by(work.id).age_days,by(work.id).untouched],['builder',9,true]);
  assert.deepEqual([by(fresh.id).age_days,by(fresh.id).untouched],[0,false]);
  assert.deepEqual(run(db,['--as','alice','humans','--untouched']).map(r=>r.id).sort(),[q.id,work.id].sort());
  // A change to the question's task counts as touching it.
  s.run('UPDATE tasks SET updated_at=? WHERE id=?',new Date().toISOString(),Number(asked.id.slice(1)));
  assert.deepEqual(run(db,['--as','alice','humans','--untouched']).map(r=>r.id),[work.id]);
  const text=spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','--as','alice','humans'],{encoding:'utf8'}).stdout;
  assert.match(text,/Sign the form.*\(asked by builder, 9 d, untouched\)/);
  assert.match(text,/Which host\? \(asked by builder, 9 d\)/);
});

test('context shows a role its own open questions with their age and the untouched mark (T1085)',t=>{
  const {s}=fixture(t),old=new Date(Date.now()-10*86_400_000).toISOString();
  const task=tasks.addTask(s,{title:'Choose host',owner:'builder'}),q=tasks.askHuman(s,task.id,{question:'Which host?'});
  let row=context(s).sections.questions.find(r=>r.id===q.id);
  assert.deepEqual([row.age_days,row.untouched],[0,false]);
  s.run('UPDATE questions SET created_at=? WHERE id=?',old,Number(q.id.slice(1)));
  s.run('UPDATE tasks SET updated_at=? WHERE id=?',old,Number(task.id.slice(1)));
  row=context(s).sections.questions.find(r=>r.id===q.id);
  assert.deepEqual([row.age_days,row.untouched],[10,true]);
  assert.match(renderContext(context(s)),new RegExp(`questions: ${q.id} · task=${task.id} · for_role=alice · age_days=10 · untouched=true · question=Which host\\?`));
});

test('ask-human --new makes the task and asks the question in one step (T1085)',t=>{
  const {s,db}=fixture(t);
  const q=run(db,['--as','builder','ask-human','--new','Pick a host','Which host for the beta?','--options','local|hosted']);
  assert.match(q.id,/^H\d+$/);assert.equal(q.for_role,'alice');assert.equal(q.task_title,'Pick a host');
  const task=tasks.showTask(s,q.task_id);
  assert.deepEqual([task.title,task.body,task.owner,task.for_role,task.creator],['Pick a host','Which host for the beta?','builder','builder','builder']);
  assert.equal(task.blockers[0].waiting_on,'alice');
  assert.ok(run(db,['--as','alice','humans']).some(r=>r.id===q.id));
  const both=raw(db,['--as','builder','ask-human','--new','Again',task.id,'Which host?']);
  assert.equal(both.status,2);assert.match(both.stderr,/either --new TITLE or a task id/);
  // Options given as two words, not 'a|b', would leave the second in the question text (T1275).
  for(const argv of [['ask-human',task.id,'Which host?','--options','local','hosted'],['ask-human','--new','Split','Which host?','--options','local','hosted']]) {
    const extra=raw(db,['--as','builder',...argv]);
    assert.equal(extra.status,2);assert.match(extra.stderr,/one question text: quote it, and separate options with \|/);
  }
  // A refused question leaves no task behind: the two writes share one transaction.
  const before=s.get('SELECT count(*) AS n FROM tasks').n;
  const bad=raw(db,['--as','builder','ask-human','--new','Orphan','Which?','--for','nobody']);
  assert.notEqual(bad.status,0);assert.equal(s.get('SELECT count(*) AS n FROM tasks').n,before);
});

test('answer --asked records a question nobody recorded and its answer together (T1085)',t=>{
  const {s,db}=fixture(t),task=tasks.addTask(s,{title:'Choose host',owner:'builder'});
  const on=run(db,['--as','alice','answer','--asked','Which host?','--on',task.id,'--relayed-by','builder','Hosted']);
  assert.deepEqual([on.status,on.answer,on.answered_by,on.asked_by,on.relayed_by,on.task_id],['answered','Hosted','alice','builder','builder',task.id]);
  assert.equal(tasks.showTask(s,task.id).blockers.length,0);
  assert.equal(s.get("SELECT count(*) AS n FROM events WHERE entity='question' AND entity_id=? AND action='recorded'",on.id).n,1);
  const made=run(db,['--as','alice','answer','--asked','Ship on Monday?','--new','Ship date','--relayed-by','builder','--close','Yes']);
  const t2=tasks.showTask(s,made.task_id);
  assert.deepEqual([t2.title,t2.owner,t2.for_role,t2.status],['Ship date','builder','builder','done']);
  // Only a human records an answer, and always says who heard it.
  assert.equal(raw(db,['--as','builder','answer','--asked','Q?','--on',task.id,'--relayed-by','builder','A']).status,3);
  assert.match(raw(db,['--as','alice','answer','--asked','Q?','--on',task.id,'A']).stderr,/--relayed-by ROLE/);
  assert.match(raw(db,['--as','alice','answer','--asked','Q?','--relayed-by','builder','A']).stderr,/--on T1.*--new TITLE/);
  assert.match(raw(db,['--as','alice','answer',on.id,'A','--on',task.id]).stderr,/go with --asked/);
  assert.equal(s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='human-question'",task.id).detail.includes('"asked_by":"builder"'),true);
  // A failure after the new task is made rolls the task back with the question.
  s.run("CREATE TRIGGER boom BEFORE INSERT ON questions WHEN NEW.question='Boom?' BEGIN SELECT RAISE(ABORT,'boom'); END");
  const before=s.get('SELECT count(*) AS n FROM tasks').n;
  assert.notEqual(raw(db,['--as','alice','answer','--asked','Boom?','--new','Orphan','--relayed-by','builder','A']).status,0);
  assert.equal(s.get('SELECT count(*) AS n FROM tasks').n,before);
});

test('a human\'s queue is shown whole by default, and a --limit cut says how many it left out (T1379)',t=>{
  const {s,db}=fixture(t);
  const asked=[];
  for(let i=0;i<53;i++){const task=tasks.addTask(s,{title:`Choice ${i}`});asked.push(tasks.askHuman(s,task.id,{question:`Question ${i}?`}).id);}
  const work=tasks.addTask(s,{title:'Sign the form',forRole:'alice'});
  const whole_queue=tasks.humanQueue(s,{forRole:'alice'});
  assert.deepEqual(whole_queue.map(r=>r.id).sort(),[...asked,work.id].sort());
  let hidden=0;
  assert.deepEqual(tasks.humanQueue(s,{forRole:'alice',limit:50,cut:n=>{hidden=n;}}).map(r=>r.id),whole_queue.slice(0,50).map(r=>r.id));
  assert.equal(hidden,4);
  const whole=raw(db,['humans','--for','alice','--as','builder']);
  assert.equal(whole.status,0,whole.stderr);assert.equal(JSON.parse(whole.stdout).length,54);assert.doesNotMatch(whole.stderr,/not shown/);
  const cut=raw(db,['humans','--for','alice','--limit','50','--as','builder']);
  assert.equal(JSON.parse(cut.stdout).length,50);assert.match(cut.stderr,/4 more not shown; leave out --limit/);
});

test('humans --brief splits what waits on a human into what holds work back and what can wait, oldest first (T1411)',t=>{
  const {s,db}=fixture(t);
  const own=tasks.addTask(s,{title:'Pick a host',forRole:'builder'});
  const held=tasks.askHuman(s,own.id,{question:'Which host?'});
  const loose=tasks.addTask(s,{title:'Someday',forRole:'alice'});
  const idle=tasks.askHuman(s,loose.id,{question:'A colour, some day?'});
  const install=tasks.addTask(s,{title:'Install the build',humanOnly:true});
  const after=tasks.addTask(s,{title:'Use the build',forRole:'builder'});run(db,['block',after.id,'--on',install.id,'--as','builder']);
  const gone=tasks.addTask(s,{title:'Finished',forRole:'builder'});const stale=tasks.askHuman(s,gone.id,{question:'Still needed?'});
  as(s,'alice',()=>tasks.dropTask(s,gone.id,'not needed'));
  const later=tasks.addTask(s,{title:'Read the notes',humanOnly:true});
  const brief=tasks.humanBrief(s,{forRole:'alice'});
  assert.deepEqual(brief.blocks_work.map(r=>[r.id,r.holds_back]),[[held.id,[`${own.id} (builder)`]],[install.id,[`${after.id} (builder)`]]]);
  assert.deepEqual(brief.can_wait.map(r=>r.id).filter(id=>id!==stale.id),[idle.id,later.id]);
  assert.ok(!brief.blocks_work.some(r=>r.id===stale.id));
  assert.equal(run(db,['humans','--brief','--for','alice','--as','builder']).blocks_work.length,2);
  const text=spawnSync(process.execPath,[cli,'--db',db,'--workspace','team','--as','builder','humans','--brief','--for','alice'],{encoding:'utf8',env:{...process.env,SASSATO_ROLE:'',SASSATO_WORKSPACE:'',SASSATO_DB:''}});
  assert.equal(text.status,0,text.stderr);
  const lines=text.stdout.trim().split('\n');
  assert.equal(lines[0],'Blocks work (2), oldest first:');
  assert.match(lines[1],new RegExp(`^${held.id} on ${own.id} · 0d · Which host\\? · holds back ${own.id} \\(builder\\)$`));
  assert.match(lines[2],new RegExp(`^${install.id} · 0d · Install the build · holds back ${after.id} \\(builder\\)$`));
  assert.equal(lines[3],'Can wait (2), oldest first:');
  assert.ok(lines.length>=6);
  const refused=raw(db,['humans','--brief','--limit','1','--as','builder']);
  assert.notEqual(refused.status,0);assert.match(refused.stderr,/whole queue/);
  assert.match(raw(db,['humans','--line-length','80','--as','builder']).stderr,/goes with --brief/);
  const many=tasks.renderHumanBrief({for_role:'alice',blocks_work:[{id:'T1',kind:'task',age_days:0,text:'x',holds_back:['T2','T3','T4','T5','T6']}],can_wait:[]});
  assert.match(many,/holds back T2, T3, T4, 2 more$/m);
});

test('ask-human refuses once when an earlier question looks like the new one, until it is named as seen',t=>{
  const {s,db}=fixture(t);
  const add=title=>tasks.addTask(s,{title}).id;
  const first=add('Preview picture of an invitation');
  const q=tasks.askHuman(s,first,{question:'The browser crashes inside the sandbox on the host: where should the invitation preview picture be made?',guard:true});
  as(s,'alice',()=>tasks.answerQuestion(s,q.id,'On the development machine'));
  const second=add('Invitation landing page');
  const again='The preview picture cannot be made on the host, the browser crashes in its sandbox: what should the invitation page show?';
  s.actor='builder';
  const ask=extra=>raw(db,['--as','builder','ask-human',second,again,...extra]);
  const refused=ask([]);
  assert.equal(refused.status,4,refused.stderr);
  assert.match(refused.stderr,/H1 on T1 \(answered/);assert.match(refused.stderr,/On the development machine/);assert.match(refused.stderr,/--seen H1/);
  assert.equal(tasks.showTask(s,second).status,'open');
  const tasksBefore=s.get('SELECT count(*) n FROM tasks').n;
  assert.equal(raw(db,['--as','builder','ask-human','--new','Invitation preview picture',again]).status,4);
  assert.equal(s.get('SELECT count(*) n FROM tasks').n,tasksBefore);
  assert.equal(ask(['--seen','H9']).status,3);
  const asked=run(db,['--as','builder','ask-human',second,again,'--seen','H1']);
  assert.deepEqual(asked.seen,['H1']);assert.deepEqual(showRecord(s,asked.id).seen,['H1']);
  // A pending question counts too; an unrelated one is recorded at once.
  assert.equal(raw(db,['--as','builder','ask-human',add('Invitation preview'),again,'--seen','H1']).status,4);
  assert.equal(run(db,['--as','builder','ask-human',add('Backups'),'How many days of database backups do we keep?']).seen,null);
});

test('an answered question on the same task does not refuse a follow-up, and unguarded callers are never refused',t=>{
  const {s,db}=fixture(t),id=tasks.addTask(s,{title:'Release the beta server'}).id,question='The beta server is behind main: release the new build tonight?';
  run(db,['--as','alice','ask-human',id,question]);
  as(s,'alice',()=>tasks.answerQuestion(s,'H1','Not tonight'));
  run(db,['--as','alice','ask-human',id,question]);
  const other=tasks.addTask(s,{title:'Release the beta server again'}).id;
  s.actor='alice';
  assert.equal(tasks.askHuman(s,other,{question}).seen,null);
});

test('an answered question gives way to one that names another build, pull request or task; a pending one does not (T3069)',t=>{
  const {s}=fixture(t),add=title=>tasks.addTask(s,{title}).id;
  const ask=(question,task=add('Install the new sassato build'))=>{s.actor='builder';return tasks.askHuman(s,task,{question,guard:true});};
  const held=(question,task)=>assert.throws(()=>ask(question,task),/earlier questions look like this one/,question);
  const text=what=>`May the new sassato build ${what} be installed on the machine tonight?`;
  const answer=q=>as(s,'alice',()=>tasks.answerQuestion(s,q.id,'Yes'));
  const first=ask(text('0a1ff46 (smithable/sassato#304, T900)'));
  // Pending: another build is still the same question waiting.
  held(text('fee5c36 (smithable/sassato#305, T901)'));
  answer(first);
  // Answered: the same again is held, however the same commit, pull request and task are written.
  held(text('0a1ff46 (smithable/sassato#304, T900)'));
  held(text(''));held(text('0a1ff4691103db2f6bbad5d76d6bc1b3b6e4bc0b'));held(text('sassato#304'));held(text('#304'));held(text('PR 304'));
  held(text('https://github.com/smithable/sassato/pull/304'));held(text('for T900'));
  // Its own task's number, a date, a plain number, a word of hex letters and a longer id are no other build.
  const own=add('Install the new sassato build');held(text(`(${own})`),own);
  held(text('of 2026-12-15T05:40, 20261215, defaced'));held(text('7b51a8bc-a079-406d-910a-ba0acfe56c87'));
  // Colours and counted things are no pull request or commit.
  for(const what of ['with colour #123456','with colour #ff000080','with colour: #333','with colours #333 and #444','with colours #333, #444 and #555','that pulls 3 cables','to pull 3 cables','with option #2','with option #12','in round #14','as our #1 wish','#123456'])held(text(what));
  // A commit of digits or letters alone counts after the word commit, and its longer form is the same one.
  answer(ask(text('of commit 3629842')));
  held(text('of commit 3629842'));held(text('of commit 3629842f'));held(text('3629842f'));
  answer(ask(text('of commit defaced')));held(text('of commit defaced'));
  // One new name is enough, beside old ones too; answered at once so that none is pending for the next.
  for(const what of ['fee5c36','0a1ff46 and fee5c37','smithable/sassato#306','smithable/smithable#304','pull request 307','pull requests #309 and #310','#311','https://github.com/smithable/sassato/pull/308','for T902'])answer(ask(text(what)));
  // Each of those is held now in its turn.
  held(text('fee5c36'));held(text('smithable/sassato#306'));held(text('for T902'));
});

test('the same question word for word is stopped however short it is',t=>{
  const {s,db}=fixture(t),ask=()=>raw(db,['--as','builder','ask-human',tasks.addTask(s,{title:'Release'}).id,'Deploy tonight?']);
  assert.equal(ask().status,0);
  assert.equal(ask().status,4);
});

test('recording an answer names open human tasks that share its words',t=>{
  const {s,db}=fixture(t);
  const check=tasks.addTask(s,{title:'Host check: does the browser sandbox run for the preview picture',body:'Run the browser on the host and see if the preview picture comes out.',humanOnly:true}).id;
  tasks.addTask(s,{title:'Renew the domain',body:'Pay the yearly fee.',humanOnly:true});
  const id=tasks.addTask(s,{title:'Preview picture of an invitation'}).id;
  tasks.askHuman(s,id,{question:'Where should the preview picture be made, now that the browser sandbox fails on the host?'});
  const r=raw(db,['--as','alice','answer','H1','On the development machine']);
  assert.equal(r.status,0,r.stderr);
  const warnings=JSON.parse(r.stdout).warnings;
  assert.equal(warnings.length,1);assert.match(warnings[0],new RegExp(`^${check} \\(alice\\) is an open human task`));
  assert.match(r.stderr,/sassato: warning: /);
});

test('agent next steps are versioned separately, persist through restart and stay out of human views', t => {
  const {s,db,dir}=fixture(t);
  const old=tasks.askHuman(s,tasks.addTask(s,{title:'Legacy queue item'}).id,{question:'Legacy question before upgrade?'});
  s.db.exec(stripQuestionNextSql + 'PRAGMA user_version=40');
  assert.equal(run(db,['migrate','--as','alice']).schema,SCHEMA_VERSION);
  const who = role => ['--as', role];
  const show = (ref,role) => run(db,['show',ref,...who(role)]);
  assert.equal(show(old.id,'builder').next_steps_version,0);
  assert.equal(show(old.id,'builder').next_steps,null);
  assert.equal(show(old.id,'alice').next_steps,undefined);
  assert.equal(run(db,['question-next',old.id,'--then','Legacy plan','--expect','0',...who('builder')]).next_steps_version,1);

  const task=run(db,['add','Review fixture estimate',...who('builder')]);
  const secretPlan='Prepare the fixture result after the answer';
  const ask=run(db,['ask-human',task.id,'Is the fixture estimate ready?','--then',secretPlan,...who('builder')]);
  assert.equal(ask.next_steps_version,1);
  assert.equal(ask.command,null);
  as(s,'alice',()=>{
    setRole(s,'web-viewer',{viewer:true});
    setWorkspaceSettings(s,{question_viewers:{'web-viewer':['alice']}});
  });
  const webQuestion=as(s,'web-viewer',()=>pendingQuestions(s,'alice').questions.find(q=>q.id===ask.id));
  assert.equal(webQuestion.question,'Is the fixture estimate ready?');
  assert.equal(webQuestion.next_steps,undefined);
  assert.equal(webQuestion.next_steps_version,undefined);
  const queued = run(db,['humans','--for','alice',...who('reviewer')]).find(q=>q.id===ask.id);
  assert.equal(queued.next_steps,secretPlan);
  assert.equal(show(ask.id,'reviewer').next_steps,secretPlan);
  assert.equal(showRecord(s,ask.id).next_steps,undefined,'the shared record API omits the plan by default');
  assert.equal(tasks.humanQueue(s).find(q=>q.id===ask.id).next_steps,undefined,'the shared queue omits it by default');
  for(const args of [
    ['humans','--for','alice',...who('alice')],
    ['humans','--for','alice','--brief',...who('builder')],
    ['show',ask.id,...who('alice')], ['show',task.id,...who('builder')],
    ['inbox','--peek',...who('alice')], ['search',secretPlan,...who('builder')],
  ]) {
    const result=raw(db,args);
    assert.equal(result.status,0,result.stderr);
    assert.ok(!result.stdout.includes(secretPlan), args.join(' '));
  }
  as(s,'alice',()=>exportMarkdown(s,join(dir,'human-view')));
  assert.ok(!readFileSync(join(dir,'human-view','humans.md'),'utf8').includes(secretPlan));
  const change=(role,version,value)=>raw(db,['question-next',ask.id,'--then',value,'--expect',String(version),...who(role)]);
  assert.equal(change('reviewer',1,'Wrong actor').status,3);
  as(s,'alice',()=>assert.throws(()=>updateQuestionNextSteps(s,ask.id,'Human actor',1),e=>e.code===3));
  assert.equal(change('builder',0,'Stale write').status,4);
  assert.equal(JSON.parse(change('builder',1,'Check the final fixture').stdout).next_steps_version,2);
  assert.equal(show(ask.id,'builder').next_steps,'Check the final fixture');
  const answer=as(s,'alice',()=>tasks.answerQuestion(s,ask.id,'The estimate is ready.'));
  assert.equal(answer.answer,'The estimate is ready.');
  assert.equal(answer.next_steps,undefined);
  assert.equal(show(ask.id,'builder').next_steps_version,2);
  as(s,'alice',()=>removeText(s,ask.id));
  const corrected=show(ask.id,'builder');
  assert.match(corrected.answer,/^Removed by alice/);
  assert.equal(corrected.next_steps,'Check the final fixture');
  assert.equal(JSON.parse(change('builder',2,'').stdout).next_steps_version,3);
  assert.equal(show(ask.id,'builder').next_steps,null);
});
