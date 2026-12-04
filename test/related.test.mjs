import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setFact } from '../dist/coordination.js';
import { addTask, answerQuestion, askHuman, askHumanNew, dropTask, noteTask, showTask } from '../dist/tasks.js';
import { addTopic, showTopic } from '../dist/topics.js';
import { addRelated, askRelated, factRelated, suggest, topicWork } from '../dist/related.js';

const cli = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-related-')), db = join(dir, 'state.db'), s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, db };
}
const targets = (s, topic) => showTopic(s, topic).links.map((l) => l.target);

test('a new task names the topics and loose tasks that share its words, and links nothing by itself', (t) => {
  const { s } = fixture(t);
  const cutouts = addTask(s, { title: 'Cut-out portraits', body: 'Remove the background behind portraits before placing them.' });
  const topic = addTopic(s, { title: 'Media library', links: [cutouts.id] });
  const hero = addTask(s, { title: 'Hero video on the landing page', body: 'Autoplay muted video behind the landing headline.' });
  addTask(s, { title: 'Invoice export', body: 'Spreadsheet download for accountants.' });
  const made = addRelated(s, { title: 'Landing page hero video should loop', body: 'The muted video behind the headline loops; portraits keep their background removed before placing.' });
  assert.equal(made.related.length, 2, made.related.join('\n'));
  const near = made.related.join('\n');
  assert.match(near, new RegExp(`${hero.id} Hero video.*shares .*→ in no topic: sassato topic add "TITLE" --link ${hero.id},${made.id}`));
  assert.match(near, new RegExp(`${topic.id} \\(topic\\) Media library.*→ sassato topic link ${topic.id} ${made.id}`), 'a topic is found by what is linked to it');
  assert.deepEqual(targets(s, topic.id), [cutouts.id]);
  assert.equal(addRelated(s, { title: 'Quarterly tax filing' }).related, undefined);
  const placed = addRelated(s, { title: 'Landing page hero video poster' }, { topic: topic.id });
  assert.equal(placed.related, undefined); assert.ok(targets(s, topic.id).includes(placed.id));
  assert.equal(addRelated(s, { title: 'Landing page hero video captions behind headline' }, { topic: 'none' }).related, undefined);
  assert.throws(() => addRelated(s, { title: 'Nowhere' }, { topic: hero.id }), /is not a topic/);
  assert.ok(!s.get("SELECT 1 FROM tasks WHERE title='Nowhere'"), 'a refused link leaves no task');
});

test('words a human said are not recorded without a place, and are linked with it', (t) => {
  const { s } = fixture(t);
  const topic = addTopic(s, { title: 'Hero video on the landing page' });
  const set = () => setFact(s, 'decisions.hero', { body: 'The landing page hero is a muted video.', source: 'chat' });
  assert.throws(() => factRelated(s, { words: true }, set), (e) => e.code === 4 && /--topic T…, or --topic none/.test(e.message) && e.message.includes(topic.id));
  assert.ok(!s.get("SELECT 1 FROM facts WHERE key='decisions.hero'"), 'nothing was recorded');
  assert.equal(factRelated(s, { words: true, topic: 'none' }, set).related, undefined);
  const fact = s.get("SELECT id FROM facts WHERE key='decisions.hero'"), words = `F${fact.id}`;
  assert.throws(() => addRelated(s, { title: 'Build it' }, { fromWords: words }), (e) => e.code === 4);
  assert.throws(() => addRelated(s, { title: 'Build it' }, { fromWords: 'F999', topic: topic.id }), /F999 not found/);
  const task = addRelated(s, { title: 'Build it' }, { fromWords: words, topic: topic.id });
  assert.deepEqual(targets(s, topic.id), ['fact:decisions.hero', task.id]);
  const corrected = () => setFact(s, 'decisions.hero', { body: 'The landing page hero is a muted looping video.', source: 'chat', expected_version: 1 });
  assert.equal(factRelated(s, { words: true }, corrected).related, undefined, 'a fact already placed is not asked again');
  addRelated(s, { title: 'Build more of it' }, { fromWords: words, topic: topic.id });
  assert.equal(targets(s, topic.id).filter((x) => x.startsWith('fact:')).length, 1, 'the words are linked once');
});

test('a question links its task to the topic named; suggest lists loose work and writes nothing', (t) => {
  const { s, db } = fixture(t);
  const topic = addTopic(s, { title: 'Hosting region', body: 'Which region hosts the beta database.' });
  const asked = askRelated(s, 'Which region hosts the beta database?', topic.id, () => askHumanNew(s, 'Region choice', { question: 'Which region hosts the beta database?', forRole: 'alice' }));
  assert.ok(targets(s, topic.id).includes(asked.task_id));
  assert.equal(showTask(s, asked.task_id).id, asked.task_id);
  const loose = addTask(s, { title: 'Move the beta database', body: 'Into the hosting region chosen.' });
  const events = () => s.get('SELECT count(*) AS n FROM events').n, before = events();
  const found = suggest(s);
  assert.equal(events(), before);
  assert.deepEqual(found.items.map((r) => r.id), [loose.id]);
  assert.match(found.items[0].related[0], new RegExp(`sassato topic link ${topic.id} ${loose.id}`));
  assert.deepEqual(suggest(s, { tasks: [topic.id] }).items, [], 'only open work is listed');
  const onTopic = askRelated(s, 'Which beta database region?', topic.id, () => askHuman(s, topic.id, { question: 'Which beta database region?', forRole: 'alice' }));
  assert.equal(onTopic.related, undefined);
  assert.throws(() => askRelated(s, 'Where?', loose.id, () => askHumanNew(s, 'Never asked', { question: 'Where?', forRole: 'alice' })), /is not a topic/);
  assert.ok(!s.get("SELECT 1 FROM tasks WHERE title='Never asked'"), 'a refused link asks nothing');
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', ...args], { encoding: 'utf8', timeout: 5000, env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  const listed = run('topic', 'suggest', loose.id);
  assert.equal(listed.status, 0, listed.stderr); assert.match(listed.stdout, new RegExp(loose.id));
  const refused = run('fact', 'set', 'decisions.region', 'The beta database region is chosen', '--source', 'chat', '--words');
  assert.equal(refused.status, 4, refused.stderr); assert.match(refused.stderr, /--topic T/);
  const linked = run('fact', 'set', 'decisions.region', 'The beta database region is chosen', '--source', 'chat', '--words', '--topic', topic.id);
  assert.equal(linked.status, 0, linked.stderr); assert.ok(targets(s, topic.id).includes('fact:decisions.region'));
  const asked_ = addTask(s, { title: 'Decide the backup window', humanOnly: true });
  const bad = run('fact', 'set', 'decisions.window', 'Backups run at night', '--source', 'chat', '--answers', asked_.id, '--topic', loose.id);
  assert.equal(bad.status, 4, bad.stderr); assert.match(bad.stderr, /is not a topic/);
  assert.ok(!s.get("SELECT 1 FROM facts WHERE key='decisions.window'"), 'no fact');
  const good = run('fact', 'set', 'decisions.window', 'Backups run at night', '--source', 'chat', '--answers', asked_.id, '--topic', 'none');
  assert.equal(good.status, 0, 'the mark was rolled back too: ' + good.stderr);
  const added = run('add', 'Report on the hosting region of the beta database');
  assert.equal(added.status, 0, added.stderr); assert.match(added.stdout, /sassato topic link/);
});

test('take and show print what the rest of the topic says, bounded', (t) => {
  const { s, db } = fixture(t);
  const mine = addTask(s, { title: 'Media chooser' });
  const others = Array.from({ length: 7 }, (_, i) => addTask(s, { title: `Media part ${i}` }));
  const gone = addTask(s, { title: 'Dropped part' });
  noteTask(s, others[0].id, 'The list shows every picture. ' + 'x'.repeat(300));
  for (let i = 0; i < 4; i += 1) setFact(s, `decisions.media-${i}`, { body: `Said ${i}`, source: 'chat' });
  const topic = addTopic(s, { title: 'Media library', links: [mine.id, ...others.map((o) => o.id), gone.id, 'fact:decisions.media-0', 'fact:decisions.media-1', 'fact:decisions.media-2', 'fact:decisions.media-3'] });
  dropTask(s, gone.id, 'not needed');
  assert.equal(addTask(s, { title: 'Loose' }) && topicWork(s, others[0].id).length > 0, true);
  const lines = topicWork(s, mine.id), text = lines.join('\n');
  assert.match(lines[0], new RegExp(`^${topic.id} \\(topic\\) Media library`));
  assert.equal(lines.filter((l) => /^  T\d/.test(l)).length, 5);
  assert.equal(lines.filter((l) => l.startsWith('  fact:')).length, 3);
  assert.match(lines.at(-1), new RegExp(`3 more: sassato show ${topic.id}`));
  assert.ok(lines.find((l) => l.startsWith(`  ${others[0].id} open`)).includes('last note: The list shows every picture.'), text);
  assert.ok(lines.every((l) => l.length < 320)); assert.doesNotMatch(text, new RegExp(`${mine.id} |Dropped part`));
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', '--json', ...args], { encoding: 'utf8', timeout: 5000, env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  for (const command of ['show', 'take']) {
    const ran = run(command, mine.id);
    assert.equal(ran.status, 0, ran.stderr); assert.equal(JSON.parse(ran.stdout).topic_work[0], lines[0]);
  }
  assert.equal(JSON.parse(run('show', topic.id).stdout).topic_work, undefined);
});

test('an answer on another task of the topic is shown, the task\'s own is not', (t) => {
  const { s } = fixture(t);
  const mine = addTask(s, { title: 'Chooser' }), other = addTask(s, { title: 'List' });
  addTopic(s, { title: 'Media', links: [mine.id, other.id] });
  const q = askHuman(s, other.id, { question: 'Grid or rows?', forRole: 'alice' });
  s.actor = 'alice'; answerQuestion(s, q.id, 'Rows'); s.actor = 'builder';
  assert.match(topicWork(s, mine.id).join('\n'), new RegExp(`${q.id} on ${other.id} .* · Rows`));
  assert.doesNotMatch(topicWork(s, other.id).join('\n'), /Rows/);
});
