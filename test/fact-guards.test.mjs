import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, setFact } from '../dist/coordination.js';
import { addTask, askHuman } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-guards-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  return { s, as };
}

test('mail to a human or a relay and a question are held until the guarding fact is named', (t) => {
  const f = fixture(t);
  assert.doesNotThrow(() => f.as('b', () => send(f.s, ['lead'], 'Before any fact or relay.', { guard: true })));
  setWorkspaceSettings(f.s, { guard_relays: ['lead'] });
  f.as('b', () => setFact(f.s, 'decisions.hosting', { body: 'The mainframe stays.\nMore.', source: 'test', guard: 'Mainframe' }));
  assert.throws(() => f.as('b', () => send(f.s, ['lead'], 'Drop the mainframe?', { guard: true })), /decisions\.hosting .*The mainframe stays\.[\s\S]*--seen-facts decisions\.hosting/);
  assert.doesNotThrow(() => f.as('b', () => send(f.s, ['lead'], 'Drop the mainframe?', { guard: true, seenFacts: ['decisions.hosting'] })));
  assert.doesNotThrow(() => f.as('b', () => send(f.s, ['lead'], 'Drop the mainframes?', { guard: true })));
  assert.doesNotThrow(() => f.as('b', () => send(f.s, ['a'], 'Drop the mainframe?', { guard: true })));
  const task = f.as('b', () => addTask(f.s, { title: 'Hosting' }));
  assert.throws(() => f.as('b', () => askHuman(f.s, task.id, { guard: true, question: 'Keep what?', options: ['the mainframe', 'none'] })), /--seen-facts decisions\.hosting/);
  assert.doesNotThrow(() => f.as('b', () => askHuman(f.s, task.id, { guard: true, question: 'Keep the mainframe?', seenFacts: ['decisions.hosting'] })));
});

test('a correction keeps the words, none clears them', (t) => {
  const f = fixture(t);
  const set = (extra) => f.as('b', () => setFact(f.s, 'decisions.hosting', { body: 'Stays.', source: 'test', ...extra }));
  assert.deepEqual(set({ guard: 'mainframe, tape' }).guards, ['mainframe', 'tape']);
  assert.deepEqual(set({ expected_version: 1 }).guards, ['mainframe', 'tape']);
  assert.deepEqual(set({ expected_version: 2, guard: 'none' }).guards, []);
  assert.throws(() => set({ expected_version: 3, guard: 'a' }), /--guard takes/);
});

test('the reason, the command and an accented word are held too; a key with a comma takes no words', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { guard_relays: ['lead'] });
  f.as('b', () => setFact(f.s, 'decisions.menu', { body: 'Decided.', source: 'test', guard: 'café' }));
  assert.throws(() => f.as('b', () => send(f.s, ['lead'], 'Look.', { urgency: 6, reason: 'the café closes', guard: true })), /decisions\.menu/);
  assert.throws(() => f.as('b', () => send(f.s, ['lead'], 'The cafe\u0301 again?', { guard: true })), /decisions\.menu/);
  const task = f.as('b', () => addTask(f.s, { title: 'Run' }));
  assert.throws(() => f.as('b', () => askHuman(f.s, task.id, { guard: true, question: 'Run this?', command: 'open café' })), /--seen-facts decisions\.menu/);
  assert.throws(() => f.as('b', () => setFact(f.s, 'a,b', { body: 'No.', source: 'test', guard: 'tape' })), /without a comma/);
});
