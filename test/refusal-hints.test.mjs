import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixtureConfig } from './fixtures/team.mjs';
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

// The hint is the command that carries out the refused request: a yes/no option keeps the way it was asked, at the command line (review of #392).
test('the update hint at the CLI repeats the switch that was asked for, in both directions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-refusal-cli-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = ['--db', join(dir, 'state.db'), '--workspace', 'team'];
  const raw = args => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...base, ...(args[0] === 'init' ? [...args, '--config', fixtureConfig] : args)], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '' } });
  assert.equal(raw(['init']).status, 0);
  const made = JSON.parse(raw(['add', 'Held', '--as', 'a', '--json']).stdout);
  assert.equal(raw(['take', made.id, '--as', 'a']).status, 0);
  const ask = (flags) => raw(['update', made.id, '--expect', '2', ...flags, '--as', 'b']);
  const hint = (flags, expected, unexpected) => { const r = ask(flags); assert.equal(r.status, 3, r.stderr); assert.ok(r.stderr.includes(`\`sassato update ${made.id} --expect 2 ${expected}\``), r.stderr); if (unexpected) assert.ok(!r.stderr.includes(unexpected), r.stderr); };
  hint(['--no-heavy'], '--no-heavy', '--heavy …');
  hint(['--heavy'], '--heavy');
  hint(['--no-spare'], '--no-spare');
  hint(['--agent-allowed'], '--agent-allowed');
  hint(['--human-only'], '--human-only');
  hint(['--no-review'], '--no-review');
  hint(['--no-critical'], '--no-critical');
  hint(['--no-human-feedback'], '--no-human-feedback');
  hint(['--no-johan-feedback'], '--no-human-feedback');
  hint(['--for', 'none'], '--for none');
  const own = raw(['update', made.id, '--expect', '2', '--heavy', '--as', 'a']); assert.equal(own.status, 0, own.stderr);
});
