import { closedSince } from '../dist/prune.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import * as tasks from '../dist/tasks.js';
import { requestStop, resumeWork } from '../dist/control.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-tasks-'));
  const path = join(dir, 'state.db');
  const s = new Store(path, undefined, { create: true });
  const at = new Date().toISOString();
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'work', at);
  for (const [role, kind, provider] of [['a','agent','claude'], ['b','agent','claude'], ['c','agent','codex'], ['human','human',null]]) {
    s.run('INSERT INTO roles(workspace_id,name,kind,provider) VALUES(1,?,?,?)', role, kind, provider);
  }
  s.use('work'); s.actor = 'a';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, path };
}
function as(s, actor, fn) { const before = s.actor; s.actor = actor; try { return fn(); } finally { s.actor = before; } }
function expectCode(fn, code) { assert.throws(fn, e => e.code === code); }
function count(s, table) { return s.get(`SELECT count(*) AS n FROM ${table}`).n; }

test('only an exact finalized pending handoff stops blocking subsequent unbound releases',t=>{
  const {s}=fixture(t),task=tasks.addTask(s,{title:'Reusable work'});tasks.takeTask(s,task.id);
  const pending=s.event('task-handoff',task.id,'pending',{brief_id:'fixture'});
  assert.throws(()=>tasks.releaseTask(s,task.id,'Still pending'),/Bound work/);
  s.event('task-handoff',task.id,'finalized',{pending_event:`E${pending+100}`});
  assert.throws(()=>tasks.releaseTask(s,task.id,'Wrong request finalized'),/Bound work/);
  s.event('task-handoff',task.id,'finalized',{pending_event:`E${pending}`});
  assert.equal(tasks.releaseTask(s,task.id,'Verified finalization').status,'open');
  tasks.takeTask(s,task.id);s.event('task-handoff',task.id,'pending',{brief_id:'next'});
  assert.throws(()=>tasks.releaseTask(s,task.id,'New request still pending'),/Bound work/);
});

// Separate process contention is covered by the CLI concurrency suite.
test('claim is exclusive, leased, owner-only, and stale claims are never stolen', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Implement coordinator' });
  assert.equal(tasks.listTasks(s, { available: true })[0].id, task.id);
  const claimed = tasks.takeTask(s, task.id);
  assert.equal(claimed.owner, 'a'); assert.equal(claimed.status, 'doing');
  assert.ok(Date.parse(claimed.lease_until) > Date.now() + 3.9 * 3_600_000);
  expectCode(() => tasks.takeTask(s, task.id), 4);
  as(s, 'b', () => {
    expectCode(() => tasks.takeTask(s, task.id), 4);
    expectCode(() => tasks.doneTask(s, task.id), 3);
  });
  s.run('UPDATE tasks SET lease_until=? WHERE id=?', '2000-01-01T00:00:00.000Z', Number(task.id.slice(1)));
  assert.equal(tasks.showTask(s, task.id).stale, true);
  as(s, 'c', () => expectCode(() => tasks.takeTask(s, task.id), 4));
  assert.equal(tasks.renewTask(s, task.id).stale, false);
  const history = tasks.showTask(s, task.id).history;
  assert.equal(history.filter(e => e.action === 'claimed').length, 1);
  // The owner's own take renews an expired claim; a running one is still refused.
  assert.throws(() => tasks.takeTask(s, task.id), /you already hold it/);
  s.run('UPDATE tasks SET lease_until=? WHERE id=?', '2000-01-01T00:00:00.000Z', Number(task.id.slice(1)));
  assert.equal(tasks.takeTask(s, task.id).stale, false);
  assert.equal(tasks.showTask(s, task.id).history.filter(e => e.action === 'claimed').length, 1);
});

test('assigned and directed work remains available only to its role', t => {
  const { s } = fixture(t);
  const owned = tasks.addTask(s, { title: 'Owned by B', owner: 'b' });
  const directed = tasks.addTask(s, { title: 'For C', forRole: 'c' });
  assert.deepEqual(tasks.listTasks(s, { available: true }), []);
  expectCode(() => tasks.takeTask(s, owned.id), 4);
  expectCode(() => tasks.takeTask(s, directed.id), 3);
  as(s, 'b', () => assert.equal(tasks.takeTask(s, owned.id).owner, 'b'));
  as(s, 'c', () => assert.equal(tasks.takeTask(s, directed.id).owner, 'c'));
});

test('human-only items cannot be claimed, reassigned or downgraded by agents', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Publish package', humanOnly: true });
  assert.equal(task.for_role, 'human');
  expectCode(() => tasks.takeTask(s, task.id), 3);
  expectCode(() => tasks.updateTask(s, task.id, { version: task.version, humanOnly: false }), 3);
  expectCode(() => tasks.handoffTask(s, task.id, 'b', 'Run this instead'), 3);
  expectCode(() => tasks.addTask(s, { title: 'Invalid human work', humanOnly: true, owner: 'a' }), 3);
  assert.equal(tasks.humanQueue(s)[0].id, task.id);
  as(s, 'human', () => {
    tasks.takeTask(s, task.id);
    assert.equal(tasks.doneTask(s, task.id).status, 'done');
  });
});

test('optimistic edits preserve history and update FTS in the same transaction', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Original title', body: 'oldbodyword' });
  const updated = tasks.updateTask(s, task.id, { version: task.version, body: 'replacementsearchword' });
  assert.equal(updated.version, task.version + 1);
  expectCode(() => tasks.updateTask(s, task.id, { version: task.version, title: 'stale overwrite' }), 4);
  const matches = query => s.all("SELECT d.entity_id FROM search JOIN documents d ON d.id=search.rowid WHERE search MATCH ? AND d.type='task'", query);
  assert.equal(matches('oldbodyword').length, 0);
  assert.equal(matches('replacementsearchword')[0].entity_id, task.id);
  assert.throws(() => s.run('DELETE FROM events WHERE workspace_id=1'), /append-only/);
  assert.throws(() => s.run("UPDATE events SET action='changed' WHERE workspace_id=1"), /append-only/);
  const history = tasks.showTask(s, task.id).history;
  assert.equal(history[0].detail.before.body, 'oldbodyword');
  assert.equal(history[0].detail.after.body, 'replacementsearchword');
  assert.equal(history.length, 2);
});

test('Human answer resolves only its question blocker, retains audit, and notifies owner', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Configure shipping', priority: 7 });
  tasks.takeTask(s, task.id);
  const external = tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'delivery vendor', body: 'Waiting for vendor contract' });
  const question = tasks.askHuman(s, task.id, { question: 'Which region?', options: ['North', 'South'], recommendation: 'North', command: 'echo inert metadata' });
  assert.equal(tasks.listBlockers(s, { task: task.id }).length, 2);
  expectCode(() => tasks.answerQuestion(s, question.id, '1'), 3);
  expectCode(() => tasks.resolveBlocker(s, question.blocker_id, 'Pretend answered'), 4);
  const queue = tasks.humanQueue(s); assert.equal(queue[0].question, 'Which region?'); assert.equal(queue[0].command, 'echo inert metadata');
  as(s, 'human', () => assert.equal(tasks.answerQuestion(s, task.id, '2').answer, '2: South'));
  assert.equal(tasks.showTask(s, task.id).status, 'blocked');
  assert.deepEqual(tasks.listBlockers(s, { task: task.id }).map(b => b.id), [external.id]);
  const receipt = s.get("SELECT r.state,m.body FROM receipts r JOIN messages m ON m.id=r.message_id WHERE r.recipient='a' ORDER BY m.id DESC LIMIT 1");
  assert.equal(receipt.state, 'unread'); assert.match(receipt.body, /2: South/);
  assert.equal(s.get("SELECT action FROM events WHERE entity='question' AND entity_id=? ORDER BY id DESC", question.id).action, 'answered');
  as(s, 'human', () => expectCode(() => tasks.answerQuestion(s, question.id, '1'), 4));
  tasks.resolveBlocker(s, external.id, 'Contract received');
  assert.equal(tasks.showTask(s, task.id).status, 'doing');
  assert.equal(tasks.doneTask(s, task.id).status, 'done');
});

test('ambiguous task answers require an explicit question id and invalid choices roll back', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Several decisions' });
  const first = tasks.askHuman(s, task.id, { question: 'Choice one?', options: ['A', 'B'] });
  const second = tasks.askHuman(s, task.id, { question: 'Choice two?' });
  as(s, 'human', () => {
    expectCode(() => tasks.answerQuestion(s, task.id, 'A'), 4);
    expectCode(() => tasks.answerQuestion(s, first.id, '3'), 2);
    assert.equal(s.get('SELECT status FROM questions WHERE id=?', Number(first.id.slice(1))).status, 'pending');
    tasks.answerQuestion(s, first.id, '1');
    tasks.answerQuestion(s, second.id, 'Proceed');
  });
  const row = tasks.showTask(s, task.id);
  assert.equal(row.status, 'open'); assert.equal(row.owner, null); assert.equal(row.questions.length, 2);
});

test('review gate enforces independent approval, rejection explanation and edits invalidate approval', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Critical change', reviewRequired: true });
  tasks.takeTask(s, task.id);
  expectCode(() => tasks.doneTask(s, task.id), 4);
  expectCode(() => tasks.updateTask(s, task.id, { version: tasks.showTask(s, task.id).version, reviewRequired: false }), 3);
  tasks.submitTask(s, task.id, 'Tests pass');
  expectCode(() => tasks.reviewTask(s, task.id, { expected_version: tasks.showTask(s, task.id).version, approve: true, note: 'Self-review' }), 3);
  as(s, 'b', () => tasks.reviewTask(s, task.id, { expected_version: tasks.showTask(s, task.id).version, approve: false, note: 'Fix race' }));
  assert.equal(tasks.showTask(s, task.id).status, 'doing');
  assert.equal(tasks.showTask(s, task.id).review_note, 'Fix race');
  tasks.submitTask(s, task.id, 'Race fixed');
  as(s, 'c', () => tasks.reviewTask(s, task.id, { expected_version: tasks.showTask(s, task.id).version, approve: true, note: 'Verified' }));
  const reviewed = tasks.showTask(s, task.id);
  tasks.updateTask(s, task.id, { version: reviewed.version, body: 'new scope' });
  expectCode(() => tasks.doneTask(s, task.id), 4);
  as(s, 'c', () => tasks.reviewTask(s, task.id, { expected_version: tasks.showTask(s, task.id).version, approve: true, note: 'New scope checked' }));
  assert.equal(tasks.doneTask(s, task.id, { ref: 'repo#42' }).status, 'done');
  assert.ok(tasks.showTask(s, task.id).history.some(e => e.action === 'review-rejected' && e.detail.note === 'Fix race'));
});

test('review approval and rejection require the inspected current version and fail atomically when stale', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'Version-bound review', reviewRequired: true });
  tasks.takeTask(s, task.id);const submitted=tasks.submitTask(s,task.id,'Inspect this revision');
  tasks.updateTask(s,task.id,{version:submitted.version,body:'Material change after reviewer read'});
  const before=tasks.showTask(s,task.id), events=count(s,'events'), messages=count(s,'messages');
  for(const approve of [true,false]) as(s,'b',()=>{
    expectCode(()=>tasks.reviewTask(s,task.id,{approve,note:'Missing version'}),2);
    expectCode(()=>tasks.reviewTask(s,task.id,{approve,note:'Old revision',expected_version:submitted.version}),4);
  });
  assert.deepEqual(tasks.showTask(s,task.id),before);assert.equal(count(s,'events'),events);assert.equal(count(s,'messages'),messages);
  expectCode(()=>tasks.doneTask(s,task.id),4);
  const approved=as(s,'b',()=>tasks.reviewTask(s,task.id,{approve:true,note:'Re-read updated revision',expected_version:before.version}));
  assert.equal(approved.reviewed_by,'b');assert.equal(approved.review_note,'Re-read updated revision');
  as(s,'c',()=>expectCode(()=>tasks.reviewTask(s,task.id,{approve:false,note:'Stale competing review',expected_version:before.version}),4));
  assert.equal(tasks.doneTask(s,task.id).status,'done');
});

test('drop cancels pending questions permanently, preserving answers and unrelated blockers', t => {
  const { s } = fixture(t), task=tasks.addTask(s,{title:'Obsolete work',owner:'a'});
  const answered=tasks.askHuman(s,task.id,{question:'Earlier decision?'});
  as(s,'human',()=>tasks.answerQuestion(s,answered.id,'Keep earlier answer'));
  const pending=tasks.askHuman(s,task.id,{question:'Obsolete decision?',options:['Continue','Stop']});
  const another=tasks.askHuman(s,task.id,{question:'Other obsolete decision?'});
  const external=tasks.blockTask(s,task.id,{kind:'external',waitingOn:'vendor',body:'Independent requirement'});
  const other=tasks.addTask(s,{title:'Still needed',owner:'a'}), otherQuestion=tasks.askHuman(s,other.id,{question:'Keep this request?'});
  const before=tasks.showTask(s,task.id);
  as(s,'b',()=>expectCode(()=>tasks.dropTask(s,task.id,'Unauthorized'),3));
  assert.deepEqual(tasks.showTask(s,task.id),before);
  tasks.dropTask(s,task.id,'Scope removed');
  const dropped=tasks.showTask(s,task.id);
  assert.equal(dropped.questions.find(q=>q.id===answered.id).answer,'Keep earlier answer');
  for(const id of [pending.id,another.id]){
    const q=dropped.questions.find(q=>q.id===id);assert.equal(q.status,'cancelled');assert.equal(q.answer,null);assert.equal(q.cancelled_by,'a');assert.equal(q.cancel_reason,'Scope removed');assert.ok(q.cancelled_at);
    assert.equal(s.get("SELECT status FROM documents WHERE type='question' AND entity_id=?",id).status,'cancelled');
    assert.equal(s.get("SELECT action FROM events WHERE entity='question' AND entity_id=? ORDER BY id DESC LIMIT 1",id).action,'cancelled');
  }
  assert.deepEqual(dropped.blockers.map(b=>b.id),[external.id]);
  assert.deepEqual(tasks.humanQueue(s).filter(q=>q.kind==='question').map(q=>q.id),[otherQuestion.id]);
  as(s,'human',()=>expectCode(()=>tasks.answerQuestion(s,pending.id,'Too late'),4));
  assert.equal(tasks.reopenTask(s,task.id,'New scope').status,'blocked');
  as(s,'human',()=>expectCode(()=>tasks.answerQuestion(s,pending.id,'Still obsolete'),4));
  tasks.resolveBlocker(s,external.id,'Vendor ready');
  const renewed=tasks.askHuman(s,task.id,{question:'New scope decision?'});assert.notEqual(renewed.id,pending.id);
  assert.ok(tasks.humanQueue(s).some(q=>q.id===renewed.id));assert.ok(!tasks.humanQueue(s).some(q=>q.id===pending.id));
});

test('closed legacy questions cannot be answered and failed drop rolls back cancellations and search', t => {
  const { s } = fixture(t), task=tasks.addTask(s,{title:'Transactional cancellation',owner:'a'});
  const q=tasks.askHuman(s,task.id,{question:'Should this survive rollback?'});
  const snapshot=tasks.showTask(s,task.id), events=count(s,'events');
  s.db.exec("CREATE TRIGGER reject_drop BEFORE UPDATE ON tasks WHEN new.status='dropped' BEGIN SELECT RAISE(ABORT,'simulated drop failure'); END");
  assert.throws(()=>tasks.dropTask(s,task.id,'Fails after cancellation'),/simulated drop failure/);
  assert.deepEqual(tasks.showTask(s,task.id),snapshot);assert.equal(count(s,'events'),events);
  assert.equal(s.get("SELECT status FROM documents WHERE type='question' AND entity_id=?",q.id).status,'pending');
  s.db.exec('DROP TRIGGER reject_drop');
  for(const status of ['done','dropped']) {
    s.run('UPDATE tasks SET status=? WHERE id=?',status,Number(task.id.slice(1)));
    as(s,'human',()=>expectCode(()=>tasks.answerQuestion(s,q.id,'Reject closed work'),4));
    assert.ok(!tasks.humanQueue(s).some(row=>row.id===q.id));
  }
  assert.equal(s.get('SELECT status FROM questions WHERE id=?',Number(q.id.slice(1))).status,'pending');
});

test('dependencies reject cycles, show root causes, clear on completion and block completion', t => {
  const { s } = fixture(t);
  const root = tasks.addTask(s, { title: 'Root dependency' }), middle = tasks.addTask(s, { title: 'Middle dependency' }), end = tasks.addTask(s, { title: 'Final delivery' });
  tasks.addDependency(s, middle.id, root.id); tasks.addDependency(s, end.id, middle.id);
  expectCode(() => tasks.addDependency(s, root.id, end.id), 4);
  expectCode(() => tasks.addDependency(s, root.id, root.id), 4);
  expectCode(() => tasks.takeTask(s, middle.id), 4);
  const chain = tasks.listBlockers(s, { chain: end.id });
  assert.ok(chain.some(b => b.waiting_on === root.id && b.root));
  assert.ok(chain.some(b => b.waiting_on === middle.id && !b.root));
  assert.ok(tasks.listBlockers(s).some(b => b.kind === 'dependency'));
  tasks.takeTask(s, root.id); tasks.doneTask(s, root.id);
  assert.equal(tasks.listBlockers(s, { task: middle.id }).length, 0);
  tasks.takeTask(s, middle.id); tasks.doneTask(s, middle.id);
  assert.deepEqual(tasks.listBlockers(s, { chain: end.id }), []);
  tasks.takeTask(s, end.id);
  const late = tasks.addTask(s, { title: 'Late dependency' }); tasks.addDependency(s, end.id, late.id);
  expectCode(() => tasks.doneTask(s, end.id), 4);
  tasks.removeDependency(s, end.id, late.id);
  assert.equal(tasks.doneTask(s, end.id).status, 'done');
});

test('handoff records summary, notifies successor and prevents former owner writes', t => {
  const { s } = fixture(t), task = as(s, 'b', () => tasks.addTask(s, { title: 'Handoff workflow' }));
  tasks.takeTask(s, task.id);
  const handed = tasks.handoffTask(s, task.id, 'c', 'Branch feature-x; tests pass; next review');
  assert.equal(handed.owner, 'c'); assert.equal(handed.status, 'open'); assert.equal(handed.lease_until, null);
  expectCode(() => tasks.doneTask(s, task.id), 3);
  as(s, 'c', () => {
    tasks.takeTask(s, task.id); tasks.noteTask(s, task.id, 'Recovered without transcript');
    tasks.releaseTask(s, task.id, 'Paused');
  });
  const released = tasks.showTask(s, task.id); assert.equal(released.owner, null); assert.equal(released.for_role, 'c');
  assert.equal(s.get("SELECT state FROM receipts WHERE recipient='c'").state, 'unread');
});

test('workspace isolation prevents cross-workspace task, dependency, question and blocker access', t => {
  const { s } = fixture(t), first = tasks.addTask(s, { title: 'Workspace one' });
  const question = tasks.askHuman(s, first.id, { question: 'Approve?' });
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'other', new Date().toISOString());
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'a','agent'),(2,'human','human')"); s.use('other');
  const second = tasks.addTask(s, { title: 'Workspace two' });
  expectCode(() => tasks.showTask(s, first.id), 3); expectCode(() => tasks.addDependency(s, second.id, first.id), 3);
  expectCode(() => tasks.resolveBlocker(s, question.blocker_id, 'not ours'), 3);
  as(s, 'human', () => expectCode(() => tasks.answerQuestion(s, question.id, 'yes'), 3));
  assert.deepEqual(tasks.listTasks(s).map(r => r.id), [second.id]);
});

test('invalid secret input rolls back all related records and search documents', t => {
  const { s } = fixture(t), task = tasks.addTask(s, { title: 'No credentials' });
  const before = Object.fromEntries(['tasks','blockers','questions','messages','events','documents'].map(table => [table, count(s, table)]));
  const secret = 'sk-' + 'q'.repeat(30);
  expectCode(() => tasks.askHuman(s, task.id, { question: 'Use key?', command: `tool --key ${secret}` }), 2);
  expectCode(() => tasks.noteTask(s, task.id, secret), 2);
  for (const [table, n] of Object.entries(before)) assert.equal(count(s, table), n, table);
  assert.equal(tasks.showTask(s, task.id).status, 'open');
});

test('persisted state survives fresh database handles and paging keeps priority order', t => {
  const { s, path } = fixture(t);
  const low = tasks.addTask(s, { title: 'Low', priority: 1 }), high = tasks.addTask(s, { title: 'High', priority: 9 }), medium = tasks.addTask(s, { title: 'Medium', priority: 5 });
  const first = tasks.listTasks(s, { limit: 1 }); assert.equal(first[0].id, high.id);
  const next = tasks.listTasks(s, { after: first[0].id, limit: 1 }); assert.equal(next[0].id, medium.id);
  assert.equal(tasks.listTasks(s, { after: next[0].id })[0].id, low.id);
  tasks.takeTask(s, high.id); tasks.noteTask(s, high.id, 'Continue from recorded branch');
  const fresh = new Store(path, 'a'); fresh.use('work');
  try {
    assert.equal(tasks.showTask(fresh, high.id).owner, 'a');
    assert.ok(tasks.showTask(fresh, high.id).history.some(e => e.detail.note === 'Continue from recorded branch'));
    tasks.dropTask(fresh, high.id, 'Superseded');
    assert.equal(tasks.listTasks(fresh, { status: 'dropped' })[0].id, high.id);
    assert.equal(tasks.reopenTask(fresh, high.id, 'Needed again').status, 'open');
  } finally { fresh.close(); }
});


test('stop blocks new claims atomically while existing work can be saved, renewed and completed', t => {
  const { s } = fixture(t);
  const current = tasks.addTask(s, { title: 'Already running' });
  const pending = tasks.addTask(s, { title: 'Next task' });
  const other = tasks.addTask(s, { title: 'Other role next task' });
  tasks.takeTask(s, current.id);
  as(s, 'human', () => requestStop(s, ['a']));
  const before = tasks.showTask(s, pending.id);
  expectCode(() => tasks.takeTask(s, pending.id), 4);
  const after = tasks.showTask(s, pending.id);
  assert.equal(after.status, 'open'); assert.equal(after.owner, null);
  assert.equal(after.version, before.version); assert.equal(after.history.length, before.history.length);
  tasks.noteTask(s, current.id, 'Saved reboot-safe progress');
  tasks.renewTask(s, current.id);
  assert.equal(tasks.doneTask(s, current.id).status, 'done');
  as(s, 'b', () => assert.equal(tasks.takeTask(s, other.id).owner, 'b'));
  as(s, 'human', () => resumeWork(s, ['a']));
  assert.equal(tasks.takeTask(s, pending.id).status, 'doing');
});

test('stop still permits release and handoff, and applies to the original workspace only', t => {
  const { s } = fixture(t);
  const release = tasks.addTask(s, { title: 'Release me' });
  const handoff = tasks.addTask(s, { title: 'Hand off me' });
  tasks.takeTask(s, release.id); tasks.takeTask(s, handoff.id);
  as(s, 'human', () => requestStop(s, ['a']));
  assert.equal(tasks.releaseTask(s, release.id, 'Stopped safely').status, 'open');
  assert.equal(tasks.handoffTask(s, handoff.id, 'b', 'Branch saved; continue later').owner, 'b');
  expectCode(() => tasks.takeTask(s, release.id), 4);
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'separate', new Date().toISOString());
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(2,'a','agent'),(2,'human','human')");
  s.use('separate');
  const independent = tasks.addTask(s, { title: 'Other workspace claim' });
  assert.equal(tasks.takeTask(s, independent.id).status, 'doing');
});

test('task pages expose continuation accurately with priority ties, filters and final empty pages', t => {
  const { s } = fixture(t);
  const low = tasks.addTask(s, { title: 'Low assigned', owner: 'a', priority: 1 });
  as(s, 'human', () => tasks.addTask(s, { title: 'Other owner', owner: 'b', priority: 100 }));
  const firstHigh = tasks.addTask(s, { title: 'First high', owner: 'a', priority: 9 });
  const secondHigh = tasks.addTask(s, { title: 'Second high', owner: 'a', priority: 9 });
  const middle = tasks.addTask(s, { title: 'Middle assigned', owner: 'a', priority: 5 });
  const first = tasks.listTaskPage(s, { owner: 'a', limit: 2 });
  assert.deepEqual(first.items.map(row => row.id), [firstHigh.id, secondHigh.id]);
  assert.equal(first.has_more, true); assert.equal(first.next_after, secondHigh.id);
  const last = tasks.listTaskPage(s, { owner: 'a', limit: 2, after: first.next_after });
  assert.deepEqual(last.items.map(row => row.id), [middle.id, low.id]);
  assert.equal(last.has_more, false); assert.equal(last.next_after, null);
  assert.deepEqual(tasks.listTaskPage(s, { owner: 'a', after: low.id }), { items: [], has_more: false, next_after: null });
  assert.deepEqual(tasks.listTaskPage(s, { status: 'done' }), { items: [], has_more: false, next_after: null });
  assert.deepEqual(tasks.listTasks(s, { owner: 'a', limit: 2 }), first.items);
  expectCode(() => tasks.listTaskPage(s, { limit: 0 }), 2);
});

function importedTask(s, options) {
  const task = as(s, 'human', () => tasks.addTask(s, options));
  as(s, 'human', () => s.tx(() => s.event('task', task.id, 'imported', { source: 'fixture-backlog.md', line: 1 })));
  return task;
}

test('unclaimed imported work is reconcilable by its owner or a human, without opening a generic completion bypass', t => {
  const { s } = fixture(t);
  const assigned = importedTask(s, { title: 'Imported completed work', owner: 'a' });
  as(s, 'b', () => expectCode(() => tasks.doneTask(s, assigned.id), 3));
  assert.equal(tasks.doneTask(s, assigned.id, { ref: 'already merged repo#42' }).status, 'done');
  assert.equal(tasks.showTask(s, assigned.id).history.some(e => e.action === 'claimed'), false);
  const unowned = importedTask(s, { title: 'Unowned imported work' });
  expectCode(() => tasks.doneTask(s, unowned.id), 3);
  as(s, 'human', () => assert.equal(tasks.doneTask(s, unowned.id).status, 'done'));
  const humanOnly = tasks.addTask(s, { title: 'Human completed action', humanOnly: true });
  expectCode(() => tasks.doneTask(s, humanOnly.id), 3);
  as(s, 'human', () => assert.equal(tasks.doneTask(s, humanOnly.id).status, 'done'));
  const ordinary = tasks.addTask(s, { title: 'Ordinary agent work', owner: 'a' });
  expectCode(() => tasks.doneTask(s, ordinary.id), 4);
  as(s, 'human', () => expectCode(() => tasks.doneTask(s, ordinary.id), 4));
});

test('imported completion still respects blockers, dependencies, human-only classification and required review', t => {
  const { s } = fixture(t);
  const blocked = importedTask(s, { title: 'Blocked import', owner: 'a' });
  tasks.blockTask(s, blocked.id, { kind: 'external', waitingOn: 'vendor', body: 'Still pending' });
  expectCode(() => tasks.doneTask(s, blocked.id), 4);
  const dependency = tasks.addTask(s, { title: 'Prerequisite', owner: 'a' });
  const dependent = importedTask(s, { title: 'Dependent import', owner: 'a' });
  tasks.addDependency(s, dependent.id, dependency.id);
  expectCode(() => tasks.doneTask(s, dependent.id), 4);
  as(s, 'human', () => expectCode(() => tasks.doneTask(s, dependent.id), 4));
  const gated = importedTask(s, { title: 'Review-gated import', owner: 'a', reviewRequired: true });
  expectCode(() => tasks.doneTask(s, gated.id), 4);
  as(s, 'human', () => expectCode(() => tasks.doneTask(s, gated.id), 4));
  const humanOnly = importedTask(s, { title: 'Human-only import', humanOnly: true });
  expectCode(() => tasks.doneTask(s, humanOnly.id), 3);
  assert.equal(tasks.showTask(s, dependent.id).status, 'open');
  assert.equal(tasks.showTask(s, gated.id).status, 'open');
});

test('explicit answer closure completes unclaimed work atomically while plain answer preserves it', t => {
  const { s } = fixture(t);
  const task = tasks.addTask(s, { title: 'A decision is all that remains', owner: 'a' });
  const question = tasks.askHuman(s, task.id, { question: 'Close this item?', options: ['Yes', 'No'] });
  expectCode(() => tasks.answerQuestion(s, question.id, '1', { close: true }), 3);
  const answered = as(s, 'human', () => tasks.answerQuestion(s, question.id, '1', { close: true }));
  assert.equal(answered.status, 'answered'); assert.equal(answered.task_status, 'done');
  const completed = tasks.showTask(s, task.id);
  assert.equal(completed.status, 'done'); assert.equal(completed.lease_until, null);
  assert.equal(completed.history.some(e => e.action === 'claimed'), false);
  assert.ok(completed.history.some(e => e.action === 'completed' && e.detail.ref === question.id));
  assert.equal(s.get("SELECT m.body FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='a' ORDER BY m.id DESC LIMIT 1").body.endsWith('Task closed.'), true);
  const normal = tasks.addTask(s, { title: 'Answer without closing', owner: 'a' });
  const nextQuestion = tasks.askHuman(s, normal.id, { question: 'What next?' });
  const plain = as(s, 'human', () => tasks.answerQuestion(s, nextQuestion.id, 'Continue'));
  assert.equal(plain.task_status, undefined); assert.equal(tasks.showTask(s, normal.id).status, 'open');
  const humanTask = tasks.addTask(s, { title: 'Human decision action', humanOnly: true });
  const humanQuestion = tasks.askHuman(s, humanTask.id, { question: 'Action finished?' });
  as(s, 'human', () => tasks.answerQuestion(s, humanQuestion.id, 'Finished', { close: true }));
  assert.equal(tasks.showTask(s, humanTask.id).status, 'done');
});

test('answer --close rolls back answer, resolution, history, search and mail when other requirements remain', t => {
  const { s } = fixture(t);
  for (const requirement of ['blocker', 'dependency', 'review']) {
    const task = tasks.addTask(s, { title: `Pending ${requirement}`, owner: 'a', reviewRequired: requirement === 'review' });
    if (requirement === 'blocker') tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'supplier', body: 'Await shipment' });
    if (requirement === 'dependency') {
      const dependency = tasks.addTask(s, { title: 'Unfinished prerequisite', owner: 'a' });
      tasks.addDependency(s, task.id, dependency.id);
    }
    const question = tasks.askHuman(s, task.id, { question: `Resolve ${requirement} decision?` });
    const beforeTask = tasks.showTask(s, task.id);
    const beforeCounts = Object.fromEntries(['events','messages','receipts','documents'].map(table => [table, count(s, table)]));
    as(s, 'human', () => expectCode(() => tasks.answerQuestion(s, question.id, 'Answer alone is insufficient', { close: true }), 4));
    const afterTask = tasks.showTask(s, task.id);
    assert.equal(afterTask.status, 'blocked'); assert.equal(afterTask.version, beforeTask.version);
    const unchanged = afterTask.questions.find(q => q.id === question.id);
    assert.equal(unchanged.status, 'pending'); assert.equal(unchanged.answer, null);
    assert.ok(afterTask.blockers.some(b => b.id === question.blocker_id));
    assert.equal(s.get("SELECT status FROM documents WHERE type='question' AND entity_id=?", question.id).status, 'pending');
    for (const [table, n] of Object.entries(beforeCounts)) assert.equal(count(s, table), n, `${requirement}: ${table}`);
  }
});

test('only a human puts a task in the now band or takes it out; context says who asked', t => {
  const { s } = fixture(t);
  expectCode(() => tasks.addTask(s, { title: 'Agent says urgent', priority: tasks.NOW }), 3);
  const mine = tasks.addTask(s, { title: 'Agent work', priority: 50 });
  expectCode(() => tasks.updateTask(s, mine.id, { version: mine.version, priority: 95 }), 3);
  const lower = tasks.updateTask(s, mine.id, { version: mine.version, priority: 10 });
  assert.equal(lower.priority, 10);
  const now = as(s, 'human', () => tasks.addTask(s, { title: 'Human says now', priority: tasks.NOW, forRole: 'a' }));
  expectCode(() => tasks.updateTask(s, now.id, { version: now.version, priority: 20 }), 3);
  const same = tasks.updateTask(s, now.id, { version: now.version, title: 'Human says now, retitled', priority: tasks.NOW });
  assert.equal(same.priority, tasks.NOW);
  const lowered = as(s, 'human', () => tasks.updateTask(s, now.id, { version: same.version, priority: 0 }));
  assert.equal(lowered.priority, 0);
});

test('any role notes any task; a note from outside is attributed, marked, and never read as the result', t => {
  const { s } = fixture(t);
  const task = tasks.addTask(s, { title: 'Built by b', forRole: 'b' });
  as(s, 'b', () => tasks.takeTask(s, task.id));
  assert.equal(tasks.noteTask(s, task.id, 'Requirement changed').owner, 'b');
  assert.equal(as(s, 'c', () => tasks.noteTask(s, task.id, 'Seen from outside')).owner, 'b');
  const noted = tasks.showTask(s, task.id).history.find(e => e.action === 'note' && e.actor === 'c');
  assert.ok(noted?.detail, 'the note carries its author');
  expectCode(() => tasks.updateTask(s, task.id, { version: 4, title: 'Still owner-only' }), 3);
  const led = () => closedSince(s, { since: '2000-01-01' }).items.find(item => item.id === task.id);
  as(s, 'b', () => tasks.doneTask(s, task.id));
  assert.equal(led().result, 'Requirement changed', 'the note from outside before done is passed over');
  assert.equal(as(s, 'c', () => tasks.noteTask(s, task.id, 'merged as #7')).status, 'done');
  for (let i = 0; i < 50; i++) as(s, 'c', () => tasks.noteTask(s, task.id, `later ${i}`));
  assert.deepEqual([led().result, led().names_result], ['Requirement changed', false]);
});

test('a fact marks the human task it answers; the human queue says so and closing stays human', t => {
  const { s } = fixture(t);
  const decision = tasks.addTask(s, { title: 'Pick a host', humanOnly: true });
  const work = tasks.addTask(s, { title: 'Plain work' });
  tasks.markFactAnswer(s, decision.id, { id: 'F1', key: 'decisions.host' });
  expectCode(() => tasks.markFactAnswer(s, work.id, { id: 'F1', key: 'decisions.host' }), 4);
  const queued = as(s, 'human', () => tasks.humanQueue(s)).find(r => r.id === decision.id);
  assert.match(queued.answered_in, /^F1 \(decisions\.host\)/);
  expectCode(() => tasks.doneTask(s, decision.id), 3);
});

test('a blocked task\'s take and done refusals name what holds it (T1417)', t => {
  const { s } = fixture(t);
  const task = tasks.addTask(s, { title: 'Wait for the publish' });
  const b = tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'docs-publish', body: 'Check the headers after the publish' });
  assert.throws(() => tasks.takeTask(s, task.id), e => e.code === 4 && e.message === `Task is not open for claiming: ${task.id} is blocked by ${b.id} (external, waiting on docs-publish): when it no longer holds, sas resolve ${b.id} REASON (resolved by ${b.id}: a or a human), then take it`);
  assert.throws(() => tasks.doneTask(s, task.id), e => e.code === 4 && e.message.startsWith(`Cannot complete: ${task.id} is blocked by ${b.id} (external, waiting on docs-publish)`) && e.message.endsWith('then take it and complete it'));
  // Status and blockers disagree: said plainly, not as "claim it first".
  s.run("UPDATE blockers SET status='resolved' WHERE workspace_id=? AND task_id=?", s.ws, Number(task.id.slice(1)));
  assert.throws(() => tasks.takeTask(s, task.id), /is blocked with no open blocker, which should not happen/);
  const other = tasks.addTask(s, { title: 'Plain' }); tasks.takeTask(s, other.id); tasks.doneTask(s, other.id);
  assert.throws(() => tasks.takeTask(s, other.id), /Task is not open for claiming: T\d+ is done/);
  assert.throws(() => tasks.doneTask(s, other.id), /Cannot complete: T\d+ is already done/);
  // A blocker and an unfinished dependency: both steps are named.
  const first = tasks.addTask(s, { title: 'First' }), mixed = tasks.addTask(s, { title: 'Mixed' });
  tasks.addDependency(s, mixed.id, first.id);
  const mb = tasks.blockTask(s, mixed.id, { kind: 'external', waitingOn: 'vendor', body: 'x' });
  assert.throws(() => tasks.takeTask(s, mixed.id), e => e.message.includes(`sas resolve ${mb.id} REASON (resolved by ${mb.id}: a or a human); finish what it depends on, then take it`) && e.message.includes(`${first.id} (not done)`));
});

test('a hold a human placed is cleared by a human or the role it waits on, not by the task\'s holder (T2989)', t => {
  const { s } = fixture(t);
  const task = tasks.addTask(s, { title: 'Held work', owner: 'a' });
  const placed = as(s, 'human', () => tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'b', body: 'Hold until b says' }));
  expectCode(() => as(s, 'a', () => tasks.resolveBlocker(s, placed.id, 'on my own word')), 3);
  assert.equal(as(s, 'b', () => tasks.resolveBlocker(s, placed.id, 'b says go')).status, 'resolved', 'the role it waits on');
  const again = as(s, 'human', () => tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'vendor', body: 'Human hold' }));
  expectCode(() => as(s, 'a', () => tasks.resolveBlocker(s, again.id, 'no')), 3);
  assert.equal(as(s, 'human', () => tasks.resolveBlocker(s, again.id, 'ok')).status, 'resolved', 'a human');
  const own = as(s, 'a', () => tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'vendor', body: 'My own hold' }));
  assert.equal(as(s, 'a', () => tasks.resolveBlocker(s, own.id, 'done')).status, 'resolved', 'its holder clears a hold an agent placed');
});

test('the role that made a blocker resolves it after the task went on; other roles and editing stay refused (T3124)', t => {
  const { s } = fixture(t);
  for (const next of [null, 'b']) {
    const task = as(s, 'human', () => tasks.addTask(s, { title: `Waits on a merge, then ${next ?? 'nobody'}` }));
    as(s, 'a', () => tasks.takeTask(s, task.id));
    const made = as(s, 'a', () => tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'a pull request', body: 'Until it is merged' }));
    as(s, 'a', () => tasks.releaseTask(s, task.id, 'Others may go on'));
    if (next) as(s, 'human', () => tasks.updateTask(s, task.id, { forRole: next, version: tasks.showTask(s, task.id).version }));
    assert.equal(tasks.showTask(s, task.id).owner, null);
    expectCode(() => as(s, 'c', () => tasks.resolveBlocker(s, made.id, 'not mine')), 3);
    const version = tasks.showTask(s, task.id).version;
    expectCode(() => as(s, 'a', () => tasks.updateTask(s, task.id, { title: 'Mine again', version })), 3);
    expectCode(() => as(s, 'a', () => tasks.blockTask(s, task.id, { kind: 'external', waitingOn: 'x', body: 'Another' })), 3);
    expectCode(() => as(s, 'a', () => tasks.resolveBlocker(s, made.id, ' ')), 2);
    assert.equal(as(s, 'a', () => tasks.resolveBlocker(s, made.id, 'The pull request is merged')).status, 'resolved');
    const after = tasks.showTask(s, task.id);
    assert.equal(after.status, 'open'); assert.equal(after.owner, null);
    expectCode(() => as(s, 'a', () => tasks.resolveBlocker(s, made.id, 'again')), 4);
  }
  // The asker made the blocker of its question too: only the answer clears that one.
  const asked = as(s, 'a', () => tasks.addTask(s, { title: 'Asks' }));
  const question = as(s, 'a', () => tasks.askHuman(s, asked.id, { question: 'Go on?' }));
  expectCode(() => as(s, 'a', () => tasks.resolveBlocker(s, question.blocker_id, 'my own yes')), 4);
});

test('resolve says where the task stands, a refused take names who clears the blocker, a handover clears the assigner\'s own (T4201)', t => {
  const { s } = fixture(t);
  // resolve: back in doing, held by the resolver, no take needed
  const mine = tasks.addTask(s, { title: 'Back in doing' }); tasks.takeTask(s, mine.id);
  const held = tasks.blockTask(s, mine.id, { kind: 'agent', waitingOn: 'b', body: 'wait for b' });
  const resolved = as(s, 'b', () => tasks.resolveBlocker(s, held.id, 'done'));
  assert.equal(resolved.task_status, 'doing'); assert.equal(resolved.task_owner, 'a'); assert.equal(resolved.held_by_you, false);
  assert.deepEqual(resolved.still_blocked_by, []);
  const own = tasks.addTask(s, { title: 'Own hold' }); tasks.takeTask(s, own.id);
  const ownHold = tasks.blockTask(s, own.id, { kind: 'agent', waitingOn: 'b', body: 'x' });
  const ownResolved = tasks.resolveBlocker(s, ownHold.id, 'no longer');
  assert.equal(ownResolved.held_by_you, true); assert.equal(ownResolved.task_status, 'doing');
  // another blocker left: said so
  const two = tasks.addTask(s, { title: 'Two holds' }); tasks.takeTask(s, two.id);
  const first = tasks.blockTask(s, two.id, { kind: 'agent', waitingOn: 'b', body: 'one' }), second = tasks.blockTask(s, two.id, { kind: 'agent', waitingOn: 'c', body: 'two' });
  assert.deepEqual(tasks.resolveBlocker(s, first.id, 'one done').still_blocked_by, [second.id]);
  // a refused take names who can resolve it
  const open = tasks.addTask(s, { title: 'Refused take' });
  const hold = tasks.blockTask(s, open.id, { kind: 'agent', waitingOn: 'b', body: 'x' });
  assert.throws(() => as(s, 'c', () => tasks.takeTask(s, open.id)), e => e.code === 4 && e.message.includes(`(resolved by ${hold.id}: b, a or a human)`));
  // a handover resolves the blocker the assigner made on it
  const given = tasks.addTask(s, { title: 'Handed over' }); tasks.takeTask(s, given.id);
  const assigners = tasks.blockTask(s, given.id, { kind: 'agent', waitingOn: 'a', body: 'parked by me' });
  const handed = tasks.handoffTask(s, given.id, 'c', 'Continue it');
  assert.equal(handed.status, 'open');
  assert.equal(s.get('SELECT status FROM blockers WHERE workspace_id=? AND id=?', s.ws, Number(assigners.id.slice(1))).status, 'resolved');
  as(s, 'c', () => assert.equal(tasks.takeTask(s, given.id).owner, 'c'));
  // a hold on something outside stays, though the assigner made it
  const outside = tasks.addTask(s, { title: 'Outside hold' }); tasks.takeTask(s, outside.id);
  tasks.blockTask(s, outside.id, { kind: 'external', waitingOn: 'vendor', body: 'wait for the vendor' });
  assert.equal(tasks.handoffTask(s, outside.id, 'c', 'Continue').status, 'blocked');
  // a blocker somebody else made stays
  const kept = tasks.addTask(s, { title: 'Not mine' }); tasks.takeTask(s, kept.id);
  as(s, 'human', () => tasks.blockTask(s, kept.id, { kind: 'agent', waitingOn: 'c', body: 'a human asked' }));
  assert.equal(tasks.handoffTask(s, kept.id, 'c', 'Continue').status, 'blocked');
});

test('handoff keeps an external hold even when the assigner is its contact; a take names the question to answer; resolve on a lapsed claim says open (T4201)', t => {
  const { s } = fixture(t);
  // external stays, though it waits on the assigner
  const ext = tasks.addTask(s, { title: 'External contact' }); tasks.takeTask(s, ext.id);
  const hold = tasks.blockTask(s, ext.id, { kind: 'external', waitingOn: 'a', body: 'the vendor has not answered' });
  assert.equal(tasks.handoffTask(s, ext.id, 'c', 'Continue').status, 'blocked');
  assert.equal(s.get('SELECT status FROM blockers WHERE workspace_id=? AND id=?', s.ws, Number(hold.id.slice(1))).status, 'open');
  // a pending question: the take names the question, not resolve
  const asked = tasks.addTask(s, { title: 'Needs an answer' }); tasks.takeTask(s, asked.id);
  const question = tasks.askHuman(s, asked.id, { question: 'Which region?', options: ['North', 'South'] });
  assert.throws(() => as(s, 'c', () => tasks.takeTask(s, asked.id)), e => e.code === 4 && e.message.includes(`answer H${String(question.id).replace(/^H/, '')}`) && e.message.includes('resolve refuses it until then') && !e.message.includes('REASON'));
  // resolve on a claim whose lease ran out: said to be open, and done then asks to take it first
  const lapsed = tasks.addTask(s, { title: 'Lapsed claim' }); tasks.takeTask(s, lapsed.id);
  const lh = tasks.blockTask(s, lapsed.id, { kind: 'agent', waitingOn: 'b', body: 'wait' });
  s.run('UPDATE tasks SET lease_until=? WHERE id=?', '2000-01-01T00:00:00.000Z', Number(lapsed.id.slice(1)));
  const back = as(s, 'b', () => tasks.resolveBlocker(s, lh.id, 'ok'));
  assert.equal(back.task_status, 'open'); assert.equal(back.task_owner, 'a'); assert.equal(back.held_by_you, false);
  assert.throws(() => tasks.doneTask(s, lapsed.id), e => e.code === 4 && /Claim the task before completing it/.test(e.message));
  // and the owner's take gives it back running
  assert.equal(tasks.takeTask(s, lapsed.id).status, 'doing');
});
