import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, updateTask, addDependency, removeDependency } from '../dist/tasks.js';

// T4316 (from T4313: T4254, T4272, T4300, T4306): a refused edit says who may do it and the exact command.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-refusal-hints-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = new Store(join(dir, 'state.db'), 'builder', { create: true }); initWorkspace(s, 'demo'); t.after(() => s.close());
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  return { s, as };
}
const refused = (fn, pattern) => assert.throws(fn, e => e.code === 3 && pattern.test(e.message) || assert.fail(`${e.code}: ${e.message}`));

test('a dependency edit of a held task names the holder and the command to ask for (T4254)', t => {
  const { s, as } = fixture(t);
  const held = addTask(s, { title: 'Held' }), other = addTask(s, { title: 'Other' }); takeTask(s, held.id);
  refused(() => as('reviewer', () => addDependency(s, held.id, other.id)),
    new RegExp(`Only builder, who holds it, or a human may change its dependencies: ask builder to run \`sassato after ${held.id} ${other.id}\`, or to hand it over \\(sassato handoff ${held.id} reviewer SUMMARY\\)`));
  refused(() => as('reviewer', () => removeDependency(s, held.id, other.id)), new RegExp(`run \`sassato unafter ${held.id} ${other.id}\``));
});

test('an update of an unowned task by a role that is not its creator names the creator and the update to run (T4272)', t => {
  const { s, as } = fixture(t);
  const task = addTask(s, { title: 'Unowned' });
  refused(() => as('reviewer', () => updateTask(s, task.id, { version: task.version, forRole: 'builder', body: 'new text' })),
    new RegExp(`${task.id} has no owner: only its creator or target \\(builder\\) or a human may change its for, body\\. Ask builder to run \`sassato update ${task.id} --expect ${task.version} --for … --body …\`, or to retarget it to you \\(sassato update ${task.id} --for reviewer --expect ${task.version}\\) and then take it`));
});

test('linking a dependency on an unowned task names its creator and the command (T4300)', t => {
  const { s, as } = fixture(t);
  const task = addTask(s, { title: 'Unowned' }), before = addTask(s, { title: 'Before' });
  refused(() => as('reviewer', () => addDependency(s, task.id, before.id)),
    new RegExp(`has no owner: only its creator or target \\(builder\\) or a human may change its dependencies\\. Ask builder to run \`sassato after ${task.id} ${before.id}\``));
});

test('a text edit of a held task names the holder and the update they run (T4306)', t => {
  const { s, as } = fixture(t);
  const held = addTask(s, { title: 'Held text' }); const taken = takeTask(s, held.id);
  refused(() => as('reviewer', () => updateTask(s, held.id, { version: taken.version, title: 'New title' })),
    new RegExp(`Only builder, who holds it, or a human may change its title: ask builder to run \`sassato update ${held.id} --expect ${taken.version} --title …\`, or to hand it over \\(sassato handoff ${held.id} reviewer SUMMARY\\) and do it yourself`));
});
