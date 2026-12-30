// T6660: a work task made without a category gets one from the words a human gave each category.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/workers.mjs';
import { addSchedule, tickSchedules } from '../dist/schedules.js';
import { addTask, updateTask } from '../dist/tasks.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const SIGNS = [
  { category: 'sassato', title: ['sassato', 'waiter'], text: ['example/sassato'] },
  { category: 'service', title: ['gateway'], text: ['example/cloud'] },
  { category: 'studio', title: ['studio'], text: ['apps/studio'] },
  { category: 'engine', title: ['kit', 'date range'], text: ['example/engine'] },
];
const on = (t, value = SIGNS) => { const f = fixture(t); setWorkspaceSettings(f.s, { category_signs: value }); return f; };
const made = (f, title, more = {}) => { const { category, category_from } = addTask(f.s, { title, ...more }); return [category, category_from]; };

test('each repository, and each title, gives its category', (t) => {
  const f = on(t);
  for (const [repository, category] of [['example/sassato', 'sassato'], ['example/cloud', 'service'], ['example/engine', 'engine']])
    assert.deepEqual(made(f, 'A wait too long', { body: `See ${repository}#12.` }), [category, `text: ${repository}`]);
  assert.deepEqual(made(f, 'A wait too long', { body: 'In apps/studio/src/main.tsx' }), ['studio', 'text: apps/studio']);
  assert.deepEqual(made(f, 'The Waiter ends early'), ['sassato', 'title: waiter']);
  assert.deepEqual(made(f, 'Date range: an open side'), ['engine', 'title: date range']);
});

test('the title goes before the body, the order of the setting decides between two, and a word is whole', (t) => {
  const f = on(t);
  assert.deepEqual(made(f, 'Studio: a button', { body: 'Seen while reading example/sassato' }), ['studio', 'title: studio']);
  assert.deepEqual(made(f, 'Studio asks the gateway'), ['service', 'title: gateway']);
  for (const title of ['The waiters', 'A kitchen', 'Studios', 'A wait']) assert.deepEqual(made(f, title), [null, undefined], title);
  assert.deepEqual(made(on(t, [{ category: 'docs', title: ['a.b'] }]), 'About axb'), [null, undefined]);
});

test('one given by hand is kept, nothing fits is left empty, and what is no work of an agent is left alone', (t) => {
  const f = on(t);
  assert.deepEqual(made(f, 'The waiter ends early', { category: 'docs' }), ['docs', undefined]);
  assert.deepEqual(made(f, 'Something else'), [null, undefined]);
  assert.deepEqual(made(f, 'Feedback (issue): the waiter ended'), [null, undefined]);
  assert.deepEqual(made(f, 'Restart the waiter', { humanOnly: true, forRole: 'human' }), [null, undefined]);
  assert.deepEqual(made(on(t, []), 'The waiter ends early'), [null, undefined], 'a workspace without words');
});

test('the history says what was filled in; it can be corrected, and a new title does not fill it again', (t) => {
  const f = on(t), id = addTask(f.s, { title: 'The waiter ends early' }).id;
  const created = JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='created'", id).detail);
  assert.deepEqual([created.category, created.category_from], ['sassato', 'title: waiter']);
  updateTask(f.s, id, { version: 1, category: null }); updateTask(f.s, id, { version: 2, title: 'The waiter ends too early' });
  assert.equal(f.s.task(id).category, null);
});

test('a task a schedule makes gets one too', (t) => {
  const f = on(t); addSchedule(f.s, { title: 'Look at the gateway', daily: true, at: '08:00', tz: 'UTC', forRole: 'lead' });
  f.s.run('UPDATE schedules SET next_due=?', new Date(Date.now() - 60_000).toISOString());
  const { issued } = tickSchedules(f.s); assert.equal(issued.length, 1);
  assert.equal(f.s.get("SELECT category FROM tasks WHERE title LIKE 'Look at the gateway%'").category, 'service');
});

test('the level of a category that was filled in holds at once, and the refusal says where it came from', (t) => {
  const f = on(t); setWorkspaceSettings(f.s, { category_levels: { levels: { sassato: 'tier-1/high' }, except: [] } });
  const add = (...more) => f.run(['add', 'The waiter ends early', '--body', 'x', '--needs', 'tier-2', ...more], 'lead');
  const no = add('--for', 'sol-1'); assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /asks it of category sassato, filled in from its title: waiter; --category NAME gives it another\)/);
  assert.equal(add('--for', 'sol-1', '--category', 'docs').status, 0);
});

test('add says it in one line, and says nothing when it filled nothing in', (t) => {
  const f = on(t), add = (...args) => f.run(['add', ...args, '--body', 'x', '--json'], 'lead');
  const filled = add('The waiter ends early'), { id } = JSON.parse(filled.stdout);
  assert.match(filled.stderr, new RegExp(`${id} got category sassato from its title: waiter; if that is wrong: sassato update ${id} --category NAME --expect 1`));
  assert.doesNotMatch(add('Something else').stderr, /category/); assert.doesNotMatch(add('A waiter', '--category', 'docs').stderr, /category/);
});

test('the words are a human\'s to give, and what they cannot mean is refused', (t) => {
  const f = fixture(t), set = (value, as = 'human') => f.run(['workspace', 'set', '--category-signs', typeof value === 'string' ? value : JSON.stringify(value)], as);
  assert.equal(set(SIGNS, 'lead').status, 3);
  for (const bad of [[{ category: 'kitchen', title: ['x'] }], [{ category: 'docs' }], [{ category: 'docs', title: [] }], [{ category: 'docs', title: [' '] }], [{ category: 'docs', title: [3] }], [{ category: 'docs', words: ['x'] }],
    [{ category: 'docs', title: ['x'] }, { category: 'docs', title: ['y'] }], { docs: ['x'] }, 'x']) assert.notEqual(set(bad).status, 0, JSON.stringify(bad));
  assert.equal(workspaceSettings(f.s).category_signs, undefined);
  const done = set(SIGNS); assert.equal(done.status, 0, done.stderr); assert.deepEqual(workspaceSettings(f.s).category_signs, SIGNS);
  assert.equal(set('none').status, 0); assert.equal(workspaceSettings(f.s).category_signs, undefined);
});
