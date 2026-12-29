import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, updateTask } from '../dist/tasks.js';
import { addTopic } from '../dist/topics.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig } from './fixtures/team.mjs';

// T4181: the orchestrator may retarget any open, unowned task, also one a script made, and nothing else of it.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-retarget-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db');
  const init = new Store(db, 'human', { create: true }); initWorkspace(init, 'team', fixtureConfig); setWorkspaceSettings(init, { orchestrator: 'lead' }); init.close();
  return role => { const x = new Store(db, role); x.use('team'); t.after(() => { try { x.close(); } catch {} }); return x; };
}

test('the orchestrator retargets an open, unowned task made by another role for another; the history keeps who', t => {
  const as = fixture(t);
  const task = addTask(as('c'), { title: 'Made by c for a', forRole: 'a' });
  // Neither the maker's target's peer nor an ordinary role may.
  assert.throws(() => updateTask(as('b'), task.id, { version: task.version, forRole: 'b' }), /Only the owner, an unowned task's creator or target, or a human role may modify this task/);
  const lead = as('lead');
  // T6781: moving another's task takes a reason, and it is kept.
  assert.throws(() => updateTask(lead, task.id, { version: task.version, forRole: 'b' }), /Say why T\d+ moves: sassato reassign/);
  const moved = updateTask(lead, task.id, { version: task.version, forRole: 'b', placementReason: 'b has the context' });
  assert.equal(moved.for_role, 'b');
  const event = lead.all("SELECT actor, action FROM events WHERE entity='task' AND entity_id=? ORDER BY id DESC LIMIT 1", task.id)[0];
  assert.deepEqual({ actor: event.actor, action: event.action }, { actor: 'lead', action: 'updated' });
});

test('the orchestrator changes nothing else of another role\'s task, nor a held or a human-only one', t => {
  const as = fixture(t);
  const lead = as('lead');
  const task = addTask(as('c'), { title: 'Made by c for a', forRole: 'a' });
  const refused = /Only the owner, an unowned task's creator or target, or a human role may modify this task/;
  assert.throws(() => updateTask(lead, task.id, { version: task.version, title: 'Changed' }), refused);
  assert.throws(() => updateTask(lead, task.id, { version: task.version, forRole: 'b', priority: 5 }), refused);
  const held = addTask(as('a'), { title: 'Held by a' }); takeTask(as('a'), held.id);
  assert.throws(() => updateTask(lead, held.id, { version: 2, forRole: 'b' }), /Only a, who holds it, or a human may change its for/);
  const only = addTask(as('human'), { title: 'Human only', humanOnly: true, forRole: 'human' });
  assert.throws(() => updateTask(lead, only.id, { version: only.version, forRole: 'b' }), refused);
});

test('a topic\'s keeper is not retargeted by the orchestrator; a human\'s line run through a relay says it needs recorded approval', t => {
  const as = fixture(t);
  const lead = as('lead');
  const topic = addTopic(as('a'), { title: 'A\'s topic', keeper: 'a' });
  const before = as('a').task(topic.id);
  assert.throws(() => updateTask(lead, topic.id, { version: before.version, forRole: 'b' }), /Only the owner, an unowned task's creator or target, or a human role may modify this task/);
  assert.equal(as('a').task(topic.id).for_role, before.for_role);
  const task = addTask(as('c'), { title: 'Made by c for a', forRole: 'a' });
  const relayed = as('human'); relayed.relay = 'lead';
  assert.throws(() => updateTask(relayed, task.id, { version: task.version, forRole: 'b' }), /lead relays for human: this line runs in lead's session.*Add --approved-by-human with the said entry number/);
});
