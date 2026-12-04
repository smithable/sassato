import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, answerQuestion, askHuman, doneTask, dropTask, noteTask, submitTask, takeTask } from '../dist/tasks.js';
import { context, setFact, facts } from '../dist/coordination.js';
import { addTopic, linkTopic } from '../dist/topics.js';
import { forgotten } from '../dist/forgotten.js';
import { clearWords, newerWords } from '../dist/words.js';

const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
const bare = () => ({ ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-words-')), db = join(dir, 'db.sqlite');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, db };
}
const marks = (s, task) => newerWords(s, task).join('\n');

test('an answer marks the open work of the topic; submit and done wait for the holder', (t) => {
  const { s } = fixture(t);
  const mine = addTask(s, { title: 'Chooser' }), asked = addTask(s, { title: 'List' }), loose = addTask(s, { title: 'Loose' }), gone = addTask(s, { title: 'Gone' });
  addTopic(s, { title: 'Media', links: [mine.id, asked.id, gone.id] });
  dropTask(s, gone.id, 'no');
  takeTask(s, mine.id);
  const q = askHuman(s, asked.id, { question: 'Grid or rows?', forRole: 'alice' });
  s.actor = 'alice'; answerQuestion(s, q.id, 'Rows'); s.actor = 'builder';
  assert.match(marks(s, mine.id), new RegExp(`^${q.id} answer on ${asked.id} · Rows\n.*words clear ${mine.id} ${q.id} `));
  assert.match(marks(s, asked.id), new RegExp(q.id));
  assert.equal(marks(s, loose.id), ''); assert.equal(marks(s, gone.id), '');
  assert.throws(() => doneTask(s, mine.id), (e) => e.code === 4 && e.message.includes(`sassato words clear ${mine.id} ${q.id} --note`));
  assert.throws(() => submitTask(s, mine.id, 'ready'), /newer words/);
  s.actor = 'reviewer'; assert.throws(() => clearWords(s, mine.id, [q.id], 'seen'), /Only the holder/); s.actor = 'builder';
  assert.throws(() => clearWords(s, asked.id, [q.id], 'seen'), /take it first/);
  assert.throws(() => clearWords(s, mine.id, [q.id], undefined), /--note/);
  assert.throws(() => clearWords(s, mine.id, [q.id, 'F999'], 'seen'), /no uncleared mark/);
  assert.match(marks(s, mine.id), new RegExp(q.id));
  assert.equal(context(s, { brief: true }).sections.words[0].newer, q.id);
  assert.deepEqual(clearWords(s, mine.id, [q.id], 'built with rows').uncleared, []);
  assert.equal(context(s, { brief: true }).sections.words, undefined);
  assert.equal(doneTask(s, mine.id).status, 'done');
});

test('a words fact marks when it is linked and when its text changes; a human may always close', (t) => {
  const { s, db } = fixture(t);
  const task = addTask(s, { title: 'Chooser' }), topic = addTopic(s, { title: 'Media', links: [task.id] });
  takeTask(s, task.id);
  const plain = setFact(s, 'media.plain', { body: 'A note', source: 'x' });
  linkTopic(s, topic.id, 'fact:media.plain');
  assert.equal(marks(s, task.id), ''); assert.equal(plain.words, undefined);
  const fact = setFact(s, 'decisions.media', { body: 'Rows', source: 'chat', words: true });
  assert.equal(fact.words, true); assert.equal(marks(s, task.id), '');
  linkTopic(s, topic.id, 'fact:decisions.media');
  assert.match(marks(s, task.id), new RegExp(`${fact.id} fact:decisions.media · Rows`));
  clearWords(s, task.id, [fact.id], 'rows');
  const same = setFact(s, 'decisions.media', { body: 'Rows', source: 'chat again', expected_version: 1 });
  assert.equal(marks(s, task.id), ''); assert.equal(same.words, true);
  setFact(s, 'decisions.media', { body: 'A grid after all', source: 'chat', expected_version: 2 });
  assert.match(marks(s, task.id), /A grid after all/);
  assert.equal(facts(s, { key: 'media.plain' })[0].words, undefined);
  const other = addTask(s, { title: 'Rows view' }), next = addTopic(s, { title: 'Next', links: [other.id] });
  const run = spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', '--json', 'fact', 'set', 'decisions.next', 'Cards', '--source', 'chat', '--words', '--topic', next.id], { encoding: 'utf8', timeout: 5000, env: bare() });
  assert.equal(run.status, 0, run.stderr);
  assert.match(marks(s, other.id), /fact:decisions.next · Cards/);
  s.actor = 'alice';
  assert.equal(doneTask(s, task.id).status, 'done');
  assert.deepEqual(newerWords(s, task.id), []);
});

test('note --words reaches its own task and the topic; take, show and forgotten name it', (t) => {
  const { s, db } = fixture(t);
  const alone = addTask(s, { title: 'Viewer', priority: 0 }), a = addTask(s, { title: 'One' }), b = addTask(s, { title: 'Two' });
  addTopic(s, { title: 'Pair', links: [a.id, b.id] });
  noteTask(s, alone.id, 'plain'); assert.equal(marks(s, alone.id), '');
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', '--json', ...args], { encoding: 'utf8', timeout: 5000, env: bare() });
  assert.equal(run('note', alone.id, 'Bigger buttons', '--words').status, 0);
  assert.match(marks(s, alone.id), /^E\d+ note on T\d+ by builder · Bigger buttons/);
  assert.match(forgotten(s, { sections: 'parked-words' }).sections['parked-words'][0].rule, /E\d+ marked newer words/);
  noteTask(s, a.id, 'Smaller ones', { words: true });
  assert.match(marks(s, b.id), /Smaller ones/);
  const taken = JSON.parse(run('take', b.id).stdout);
  assert.match(taken.newer_words[0], /Smaller ones/);
  const source = taken.newer_words[0].split(' ')[0];
  const refused = run('done', b.id);
  assert.equal(refused.status, 4); assert.match(refused.stderr, /words clear/);
  const cleared = run('words', 'clear', b.id, source, '--note', 'done so');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(run('show', b.id).stdout).newer_words, undefined);
  assert.equal(run('done', b.id).status, 0);
});
