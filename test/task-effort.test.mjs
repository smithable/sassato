// T3133: a supervised start uses the task's effort when it has one, else the role's, never below medium.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import * as tasks from '../dist/tasks.js';
import { launchEffort, recordEffort, startEffort, withEffort } from '../dist/task-effort.js';

function fixture(t, provider = 'claude', effort = 'medium') {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-effort-'));
  const s = new Store(join(dir, 'state.db'), undefined, { create: true });
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'work', new Date().toISOString());
  s.run('INSERT INTO roles(workspace_id,name,kind,provider,reasoning_effort) VALUES(1,?,?,?,?)', 'w', 'agent', provider, effort);
  s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(1,'human','human')");
  s.use('work'); s.actor = 'w';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return s;
}
const task = (s, effort) => tasks.addTask(s, { title: `Effort ${effort ?? 'unset'}`, ...(effort ? { effort } : {}) }).id;
const claudeArgs = ['--model', 'opus', '--name', 'w', '--effort', 'medium', '--permission-mode', 'auto'];

test('a task effort high on a role at medium passes high, from the task', (t) => {
  const s = fixture(t), id = task(s, 'high'), e = startEffort(s, 'w', id);
  assert.deepEqual(e, { effort: 'high', source: `task ${id}` });
  assert.deepEqual(withEffort('claude', claudeArgs, e.effort), ['--model', 'opus', '--name', 'w', '--effort', 'high', '--permission-mode', 'auto']);
});

test('no task effort passes the role\'s medium, from the role', (t) => {
  const s = fixture(t), e = startEffort(s, 'w', task(s));
  assert.deepEqual(e, { effort: 'medium', source: 'role' });
  assert.deepEqual(withEffort('claude', claudeArgs, e.effort), claudeArgs);
});

test('a task effort low passes the role\'s medium, and says why', (t) => {
  const s = fixture(t), id = task(s, 'low');
  assert.deepEqual(startEffort(s, 'w', id), { effort: 'medium', source: `role (${id}'s low is below medium)` });
});

test('no effort on either passes nothing, as before; a task effort high on a role with none passes high', (t) => {
  const s = fixture(t, 'claude', null);
  assert.deepEqual(startEffort(s, 'w', task(s)), { effort: null, source: 'none' });
  assert.deepEqual(withEffort('claude', ['--model', 'opus'], null), ['--model', 'opus']);
  const id = task(s, 'low');
  assert.deepEqual(startEffort(s, 'w', id), { effort: null, source: `none (${id}'s low is below medium)` });
  assert.deepEqual(withEffort('claude', ['--model', 'opus'], startEffort(s, 'w', task(s, 'xhigh')).effort), ['--model', 'opus', '--effort', 'xhigh']);
});

test('a Codex start puts the task\'s effort in its own config form, in place of the role\'s', (t) => {
  const s = fixture(t, 'codex', 'medium'), id = task(s, 'max');
  const args = ['-c', 'model="gpt"', '-c', 'model_reasoning_effort="medium"', '-c', 'approval_policy="never"'];
  assert.deepEqual(withEffort('codex', args, startEffort(s, 'w', id).effort), ['-c', 'model="gpt"', '-c', 'model_reasoning_effort="max"', '-c', 'approval_policy="never"']);
  assert.deepEqual(withEffort('codex', ['-c', 'model="gpt"'], 'high'), ['-c', 'model="gpt"', '-c', 'model_reasoning_effort="high"']);
});

test('an effort the provider does not know is refused at the start with a plain message, not passed on', (t) => {
  // The tasks table holds only efforts both providers know, so it is a role with no known provider that meets it.
  const s = fixture(t, null), id = task(s, 'high');
  assert.throws(() => startEffort(s, 'w', id), new RegExp(`${id}'s effort high is not one this provider knows \\(none\\): nothing was started; set the task's effort again \\(sassato update ${id} --effort LEVEL\\)`));
  // Without a task effort nothing is checked: the role's own setting stands, as before.
  assert.deepEqual(startEffort(s, 'w', task(s)), { effort: 'medium', source: 'role' });
});

test('the bootstrap launches with the effort kept for its generation, not one the task was given after the signal', (t) => {
  const s = fixture(t), id = task(s, 'high'), gen = { worker_id: 'w1', generation: 2 };
  recordEffort(s, 'w', gen, startEffort(s, 'w', id));
  s.run("UPDATE tasks SET effort='xhigh' WHERE id=?", Number(id.slice(1)));
  assert.deepEqual(launchEffort(s, 'w', gen, id), { effort: 'high', source: `task ${id}` });
  // Another generation has nothing kept: decided now, and the source says so.
  assert.deepEqual(launchEffort(s, 'w', { worker_id: 'w1', generation: 3 }, id), { effort: 'xhigh', source: `task ${id}, decided at the bootstrap` });
});

test('a critical Opus reader cannot infer high effort from its role or from an earlier generation', t => {
  const s = fixture(t, 'claude', 'high'), first = { worker_id: 'reader', generation: 1 };
  s.run("UPDATE roles SET model='claude-opus-5-6' WHERE name='w'");
  const review = tasks.addTask(s, { title: 'Critical fixture review', critical: true }).id;
  assert.throws(() => launchEffort(s, 'w', first, review, true), /No recorded high or xhigh launch effort/);
  recordEffort(s, 'w', first, { effort: 'high', source: 'fixture' });
  assert.equal(launchEffort(s, 'w', first, review, true).effort, 'high');
  assert.throws(() => launchEffort(s, 'w', { ...first, generation: 2 }, review, true), /No recorded high or xhigh launch effort/);
  const tierOne = tasks.addTask(s, { title: 'Tier-one fixture', needs: 'tier-1' }).id;
  assert.throws(() => launchEffort(s, 'w', { ...first, generation: 2 }, tierOne), /No recorded high launch effort/);
});

test('a critical Astra read always launches at exactly its generation’s recorded high effort', t => {
  const s = fixture(t, 'codex', 'xhigh'), generation = { worker_id: 'astra-reader', generation: 2 };
  s.run("UPDATE roles SET model='gpt-6.3-astra' WHERE name='w'");
  const review = tasks.addTask(s, { title: 'Critical fixture review', critical: true, effort: 'medium' }).id;
  assert.equal(startEffort(s, 'w', review, s.role('w'), true).effort, 'high');
  recordEffort(s, 'w', { ...generation, generation: 1 }, { effort: 'high', source: 'fixture' });
  assert.throws(() => launchEffort(s, 'w', generation, review, true), /critical Astra reviewer/);
  for (const effort of ['medium', 'xhigh']) {
    recordEffort(s, 'w', generation, { effort, source: 'fixture' });
    assert.throws(() => launchEffort(s, 'w', generation, review, true), /critical Astra reviewer/);
  }
  recordEffort(s, 'w', generation, { effort: 'high', source: 'fixture' });
  assert.equal(launchEffort(s, 'w', generation, review, true).effort, 'high');
});
