import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { fixtureConfig } from './fixtures/team.mjs';
import { addTask, askHuman, dropTask, noteTask, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { setFact } from '../dist/coordination.js';
import { addTopic, closeTopic, topicFrom } from '../dist/topics.js';
import { closedSince } from '../dist/prune.js';
import { addSchedule, tickSchedules } from '../dist/schedules.js';

const coded = (n) => (e) => e.code === n;
function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-04T06:00:00Z') }); t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-guards-')), path = join(dir, 'state.db'), stores = [];
  const as = (role) => { const s = new Store(path, role, role === 'human' ? { create: true } : undefined); if (role !== 'human') s.use('team'); stores.push(s); return s; };
  const human = as('human'); initWorkspace(human, 'team', fixtureConfig); human.use('team');
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { as, human };
}

test('a human-feedback task does not become a topic, and a topic closed into work is in the closed-since list', (t) => {
  const { as, human } = fixture(t), a = as('a');
  const feedback = addTask(human, { title: 'His note', humanFeedback: true, forRole: 'a' });
  takeTask(a, feedback.id);
  assert.throws(() => topicFrom(a, feedback.id), coded(4));
  const plain = addTask(a, { title: 'Look into it' }), result = addTask(a, { title: 'The fix' });
  takeTask(a, plain.id);
  topicFrom(a, plain.id); closeTopic(a, plain.id, { into: [result.id] });
  assert.ok(closedSince(a, { since: '2000-01-01' }).items.some((i) => i.id === plain.id), 'the daily read lists it');
});

test('work with newer words not yet answered for does not become a topic', (t) => {
  const { as, human } = fixture(t), a = as('a');
  setFact(human, 'decisions.x', { body: 'one', source: 'chat', words: true });
  const work = addTask(a, { title: 'Follow it' });
  addTopic(a, { title: 'Holds it', links: [work.id, 'fact:decisions.x'] });
  takeTask(a, work.id);
  setFact(human, 'decisions.x', { body: 'two', source: 'chat', words: true, expected_version: 1 });
  assert.throws(() => topicFrom(a, work.id), /newer words/);
});

test('a fact that carries a human\'s words is corrected by a human, a relay or its writer, not by another agent', (t) => {
  const { as, human } = fixture(t), a = as('a'), b = as('b');
  setFact(a, 'decisions.said', { body: 'The human said A', source: 'chat', words: true });
  assert.throws(() => setFact(b, 'decisions.said', { body: 'B', source: 'chat', expected_version: 1 }), coded(3));
  assert.throws(() => setFact(b, 'decisions.said', { body: 'x', source: 'chat', expected_version: 1, expires: '2030-01-01' }), coded(3));
  assert.equal(setFact(a, 'decisions.said', { body: 'The human said A, and B', source: 'chat', expected_version: 1 }).version, 2, 'its writer');
  assert.throws(() => setFact(b, 'decisions.said', { body: 'C', source: 'chat', expected_version: 2 }), coded(3), 'still words after its writer corrected it');
  assert.equal(setFact(human, 'decisions.said', { body: 'A again', source: 'chat', expected_version: 2 }).version, 3, 'a human');
  setFact(b, 'decisions.plain', { body: 'plain', source: 'x' });
  assert.equal(setFact(a, 'decisions.plain', { body: 'plain 2', source: 'x', expected_version: 1 }).version, 2, 'a fact without words stays open to all');
});

test('a tick makes the schedule\'s maker the task\'s creator, and an agent creator may not edit a human-only task', (t) => {
  const { as, human } = fixture(t), a = as('a'), b = as('b');
  addSchedule(human, { title: 'His reminder', every: 60, forRole: 'human', humanOnly: true });
  mock.timers.setTime(Date.parse('2027-01-04T08:00:00Z'));
  const ticked = tickSchedules(b);
  assert.equal(ticked.issued.length, 1);
  const id = ticked.issued[0].task_id ?? ticked.issued[0].task;
  assert.equal(b.task(id).creator, 'human', 'the schedule\'s maker, not the ticking agent');
  assert.throws(() => dropTask(b, id, 'not mine'), coded(3));
  const made = addTask(a, { title: 'For him', humanOnly: true, forRole: 'human' });
  assert.throws(() => dropTask(a, made.id, 'changed my mind'), coded(3), 'its agent creator may not');
  assert.equal(askHuman(a, made.id, { question: 'Still wanted?' }).status, 'pending', 'but it may ask him a question on it');
  dropTask(human, made.id, 'he can');
});

test('a words note is written only by a human, the task\'s owner or creator, or a relay (T2990)', (t) => {
  const { as, human } = fixture(t), a = as('a'), b = as('b'), c = as('c');
  const task = addTask(a, { title: 'Held by a' }); takeTask(a, task.id);
  assert.throws(() => noteTask(b, task.id, 'The human said so', { words: true }), coded(3));
  noteTask(b, task.id, 'a plain note from anyone');
  noteTask(a, task.id, 'owner words', { words: true });
  noteTask(human, task.id, 'human words', { words: true });
  const other = addTask(b, { title: 'Made by b' });
  noteTask(b, other.id, 'creator words', { words: true });
  assert.throws(() => noteTask(c, other.id, 'not its own', { words: true }), coded(3));
  setWorkspaceSettings(human, { human_relays: { human: ['c'] } });
  noteTask(c, other.id, 'a relay records them', { words: true });
});
