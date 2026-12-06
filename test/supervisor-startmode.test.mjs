import test from 'node:test';
import assert from 'node:assert/strict';
import { decideStartMode } from '../dist/supervisor-startmode.js';

const base = { previous_task: 'T1', previous_status: 'done', previous_owner: 'b', task: 'T2', checkpoint: 'current', in_flight: [] };
const mode = (over) => decideStartMode({ ...base, ...over }, 'b');

test('startMode: clean only when the earlier task is settled, this one is another and the checkpoint is current (F531)', () => {
  assert.equal(mode({}).mode, 'clean');
  assert.equal(mode({ previous_status: 'doing', previous_owner: 'c' }).mode, 'clean', 'handed over to someone else');
  assert.equal(mode({ previous_status: 'dropped' }).mode, 'clean', 'dropped is settled too');
});

test('startMode: resume for the same deliverable, an earlier task still the role\'s, a stale or missing checkpoint, anything in flight, anything unreadable', () => {
  assert.match(mode({ task: 'T1' }).reason, /same deliverable/);
  assert.match(mode({ previous_status: 'doing' }).reason, /not accepted or handed over/);
  assert.match(mode({ previous_status: 'review' }).reason, /not accepted/);
  assert.match(mode({ checkpoint: 'stale' }).reason, /resume and repair/);
  assert.equal(mode({ checkpoint: 'none' }).mode, 'resume');
  assert.match(mode({ in_flight: ['a merge'] }).reason, /reconcile first/);
  assert.equal(mode({ in_flight: ['a gate'], previous_task: null }).mode, 'resume', 'in flight beats everything');
  assert.equal(mode({ previous_status: null, previous_owner: null }).mode, 'resume', 'unreadable earlier task');
});

test('startMode: no earlier session is clean; every answer carries its conditions', () => {
  const choice = mode({ previous_task: null, previous_status: null, previous_owner: null });
  assert.equal(choice.mode, 'clean');
  assert.equal(choice.conditions.task, 'T2');
  assert.equal(choice.conditions.checkpoint, 'current');
});
