import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, blockTask, doneTask, dropTask, listBlockers } from '../dist/tasks.js';
import { openBlocks } from '../dist/wake.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-stale-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  return { s, as };
}

test('a block on a done or dropped task names no wait and is flagged for triage; active targets and other labels stay (T3482)', (t) => {
  const { s, as } = fixture(t);
  const add = (title) => addTask(s, { title }).id;
  const finished = add('Finished prerequisite'), dropped = add('Dropped prerequisite'), open = add('Open prerequisite');
  as('human', () => { takeTask(s, finished); doneTask(s, finished, { evidence: false }); dropTask(s, dropped, 'not needed'); });
  const held = as('b', () => takeTask(s, addTask(s, { title: 'Held', forRole: 'b' }).id)).id;
  const block = (waitingOn) => as('b', () => blockTask(s, held, { kind: 'external', waitingOn, body: `waits on ${waitingOn}` }));
  const stale1 = block(finished), active = block(open), label = block('the gate'), stale2 = block(dropped), partial = block(`${finished} and more`);
  // Only the targets that are exactly one finished task drop out; the rest are named, newest first.
  assert.equal(openBlocks(s, 'b'), `${held} on ${`${finished} and more`}, ${held} on the gate, ${held} on ${open}`);
  const listed = Object.fromEntries(listBlockers(s, { task: held }).map((b) => [b.id, b]));
  assert.equal(listed[stale1.id].stale, `${finished} is done`);
  assert.equal(listed[stale2.id].stale, `${dropped} is dropped`);
  assert.equal(listed[stale1.id].triage, 'b');
  for (const b of [active, label, partial]) assert.equal('stale' in listed[b.id], false, b.id);
  // Nothing is resolved by the flag.
  assert.ok([stale1, stale2].every((b) => listed[b.id].status === 'open'));
  assert.equal(listBlockers(s).filter((b) => 'stale' in b).length, 2);
});
