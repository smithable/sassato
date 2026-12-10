import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, askHuman, answerQuestion, dropTask, takeTask } from '../dist/tasks.js';
import { facts, setFact } from '../dist/coordination.js';
import { addTopic, showTopic } from '../dist/topics.js';
import { suggest, topicWork } from '../dist/related.js';
import { newerWords } from '../dist/words.js';
import { supersede, supersededBy, supersededIn } from '../dist/supersede.js';

const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
const bare = () => ({ ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supersede-')), db = join(dir, 'db.sqlite');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, db };
}
const fact = (s, key, body, more = {}) => setFact(s, key, { body, source: 'chat', ...more });

test('superseded work and facts say so and leave the bounded lines until undone or written again', (t) => {
  const { s } = fixture(t);
  const mine = addTask(s, { title: 'Chooser' }), old = addTask(s, { title: 'Grid chooser' }), next = addTask(s, { title: 'Rows chooser' });
  fact(s, 'decisions.grid', 'A grid'); fact(s, 'decisions.rows', 'Rows');
  const topic = addTopic(s, { title: 'Media', links: [mine.id, old.id, 'fact:decisions.grid'] });
  const lines = () => topicWork(s, mine.id).join('\n');
  assert.match(lines(), /Grid chooser[\s\S]*A grid/);
  supersede(s, old.id, { by: next.id });
  supersede(s, 'fact:decisions.grid', { by: 'fact:decisions.rows' });
  assert.equal(lines(), '');
  assert.deepEqual(showTopic(s, topic.id).links.map(l => l.superseded_by), [undefined, next.id, 'fact:decisions.rows']);
  assert.equal(facts(s, { key: 'decisions.grid' })[0].superseded_by, 'fact:decisions.rows');
  supersede(s, old.id, { undo: true });
  assert.match(lines(), /Grid chooser/);
  fact(s, 'decisions.grid', 'A grid after all', { expected_version: 1 });
  assert.equal(supersededBy(s, 'fact:decisions.grid'), undefined);
  assert.match(lines(), /A grid after all/);
});

test('a superseded fact marks nothing when linked, and a mark it set before stays and says so', (t) => {
  const { s } = fixture(t);
  const a = addTask(s, { title: 'One' }), b = addTask(s, { title: 'Two' });
  fact(s, 'decisions.old', 'Cards', { words: true }); fact(s, 'decisions.new', 'Rows');
  addTopic(s, { title: 'First', links: [a.id, 'fact:decisions.old'] });
  takeTask(s, a.id);
  supersede(s, 'fact:decisions.old', { by: 'fact:decisions.new' });
  assert.match(newerWords(s, a.id)[0], /fact:decisions.old \(superseded by fact:decisions.new\) · Cards/);
  addTopic(s, { title: 'Second', links: [b.id, 'fact:decisions.old'] });
  assert.deepEqual(newerWords(s, b.id), []);
});

test('who may supersede, what is refused, and the command', (t) => {
  const { s, db } = fixture(t);
  const a = addTask(s, { title: 'One' }), b = addTask(s, { title: 'Two' }), c = addTask(s, { title: 'Three' }), gone = addTask(s, { title: 'Gone' });
  dropTask(s, gone.id, 'no');
  fact(s, 'decisions.a', 'A');
  const topic = addTopic(s, { title: 'Kept', keeper: 'reviewer', links: [b.id] });
  s.actor = 'reviewer';
  assert.throws(() => supersede(s, a.id, { by: c.id }), /Only the creator of T\d+ \(builder\)/);
  assert.throws(() => supersede(s, 'fact:decisions.a', { by: c.id }), /Only the creator of fact:decisions.a \(builder\)/);
  assert.equal(supersede(s, b.id, { by: c.id }).superseded_by, c.id);
  s.actor = 'alice';
  assert.throws(() => supersede(s, a.id, { by: a.id }), /itself/);
  assert.throws(() => supersede(s, a.id, { by: b.id }), /itself superseded by/);
  assert.throws(() => supersede(s, b.id, { by: a.id }), /already superseded/);
  assert.throws(() => supersede(s, a.id, { by: gone.id }), /dropped/);
  assert.throws(() => supersede(s, topic.id, { by: a.id }), /not a work task/);
  assert.throws(() => supersede(s, a.id, { undo: true }), /not superseded/);
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', '--json', ...args], { encoding: 'utf8', timeout: 5000, env: bare() });
  const done = run('supersede', a.id, '--by', 'fact:decisions.a');
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(run('show', a.id).stdout).superseded_by, 'fact:decisions.a');
  assert.deepEqual(suggest(s, { tasks: [a.id] }).items, []);
  assert.equal(run('supersede', a.id, '--undo').status, 0);
  assert.equal(JSON.parse(run('show', a.id).stdout).superseded_by, undefined);
});

test("a human's words give way only to a newer source, said by their writer, the relaying role or a human", (t) => {
  const { s, db } = fixture(t);
  const a = addTask(s, { title: 'One' }), b = addTask(s, { title: 'Two' });
  fact(s, 'decisions.before', 'Before');
  fact(s, 'decisions.word', 'Cards', { words: true });
  const first = askHuman(s, a.id, { question: 'Which?' }).id, second = askHuman(s, b.id, { question: 'And now?' }).id;
  s.actor = 'alice';
  answerQuestion(s, first, 'Cards', { relayedBy: 'reviewer' });
  const topic = addTopic(s, { title: 'Kept', keeper: 'reviewer', links: [a.id, b.id, 'fact:decisions.word', first] });
  answerQuestion(s, second, 'Rows', { relayedBy: 'reviewer' });
  s.actor = 'reviewer';
  assert.throws(() => supersede(s, 'fact:decisions.word', { by: second }), /Only the creator of fact:decisions.word \(builder\) or a human/);
  s.actor = 'builder';
  assert.throws(() => supersede(s, first, { by: second }), /Only the role that relayed H\d+ \(reviewer\)/);
  assert.throws(() => supersede(s, 'fact:decisions.word', { by: 'fact:decisions.before' }), /newer source/);
  assert.throws(() => supersede(s, 'fact:decisions.word', { by: b.id }), /newer source/);
  supersede(s, 'fact:decisions.word', { by: second });
  assert.match(topicWork(s, b.id).join('\n'), new RegExp(first + ' on'));
  s.actor = 'reviewer';
  assert.throws(() => supersede(s, second, { by: first }), /newer source/);
  supersede(s, first, { by: second });
  assert.doesNotMatch(topicWork(s, b.id).join('\n'), new RegExp(first + ' on|Cards'));
  assert.equal(showTopic(s, topic.id).links.find(l => l.target === first).superseded_by, second);
  const shown = spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', '--json', 'show', a.id], { encoding: 'utf8', timeout: 5000, env: bare() });
  assert.equal(JSON.parse(shown.stdout).questions[0].superseded_by, second, shown.stderr);
});

test('one read of the workspace says the same as a lookup for each target', (t) => {
  const { s } = fixture(t);
  const a = addTask(s, { title: 'A' }), b = addTask(s, { title: 'B' }), c = addTask(s, { title: 'C' });
  fact(s, 'decisions.old', 'Old'); fact(s, 'decisions.new', 'New'); fact(s, 'decisions.rewritten', 'First');
  supersede(s, a.id, { by: c.id });
  supersede(s, b.id, { by: c.id }); supersede(s, b.id, { undo: true });
  supersede(s, 'fact:decisions.old', { by: 'fact:decisions.new' });
  supersede(s, 'fact:decisions.rewritten', { by: 'fact:decisions.new' });
  fact(s, 'decisions.rewritten', 'Second', { expected_version: 1 });
  const over = supersededIn(s);
  const targets = [a.id, b.id, c.id, 'fact:decisions.old', 'fact:decisions.new', 'fact:decisions.rewritten', 'fact:none', 'chat'];
  assert.deepEqual(targets.map(over), targets.map(v => supersededBy(s, v)));
  assert.deepEqual(targets.map(over), [c.id, undefined, undefined, 'fact:decisions.new', undefined, undefined, undefined, undefined]);
  assert.ok(!suggest(s).items.some(i => i.id === a.id), 'superseded work is not suggested for');
});

test('a topic the actor made itself is no keeping of another role\'s work (T2967 L5)', (t) => {
  const { s } = fixture(t);
  const a = addTask(s, { title: 'One' }), c = addTask(s, { title: 'Three' });
  s.actor = 'reviewer';
  addTopic(s, { title: 'Mine', links: [a.id] });
  assert.throws(() => supersede(s, a.id, { by: c.id }), /Only the creator of T\d+ \(builder\)/, 'a link the reviewer made itself does not count');
  s.actor = 'alice';
  addTopic(s, { title: 'Kept by a human', keeper: 'reviewer', links: [a.id] });
  s.actor = 'reviewer';
  assert.equal(supersede(s, a.id, { by: c.id }).superseded_by, c.id, "a human's link keeps it");
});
