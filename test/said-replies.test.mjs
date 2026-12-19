import { fixtureConfig, stripRepliesSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mayHoldSecret } from '../dist/withhold.js';
import { asks, namedEntries } from '../dist/said-replies.js';
import { SCHEMA_VERSION } from '../dist/storage.js';

// Every text and key here is made up. The keys are put together here so that no scanner takes the file for a leak.
const KEY = ['sk', 'ant', 'api03', 'Zz9'.repeat(12)].join('-');
const bin = resolve('bin/sassato.js'), SESSION = 'aaaaaaaa-0000-4000-8000-000000000001';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replies-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function raw(args, { role = '', input } = {}) {
    if (args[0] === 'init') args = [...args, '--config', fixtureConfig];
    return spawnSync(process.execPath, [bin, '--db', db, '--workspace', 'team', ...args], { encoding: 'utf8', input, env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '' } });
  }
  function run(args, options) { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); }
  function quiet(args, role, input) { const r = raw(args, { role, input: typeof input === 'string' ? input : JSON.stringify(input) }); assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']); }
  const say = (prompt, turn, { role = 'b', session = SESSION } = {}) => quiet(['said', '--from-hook', '--as', 'human'], role, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: turn, prompt });
  const reply = (words, turn, { role = 'b', session = SESSION } = {}) => quiet(['said', 'reply', '--from-hook'], role, { hook_event_name: 'Stop', session_id: session, prompt_id: turn, last_assistant_message: words });
  const page = (args = []) => run(['said', 'page', '--as', 'human', ...args]);
  const item = (words) => page().items.find((one) => one.text === words);
  /** Every byte sassato wrote beside and in the database. */
  const disk = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'latin1')).join('\n');
  const direct = (fn) => { const open = new DatabaseSync(db); try { return fn(open); } finally { open.close(); } };
  run(['init']);
  run(['workspace', 'set', '--said-relays', 'b', '--as', 'human']);
  return { dir, db, raw, run, say, reply, page, item, disk, direct };
}
const turn = (n) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('Said labels scheduled captures and exact prompt matches while preserving human quotations', t => {
  const { raw, run, say, page } = fixture(t);
  const words = 'What colour should the test door be?';
  run(['schedule', 'add', 'Fixture reminder', '--daily', '--at', '12:00', '--tz', 'UTC', '--body', words, '--for', 'b', '--as', 'human']);
  say(words, turn(1));
  say(`The reminder asked: "${words}" My answer is blue.`, turn(2));
  assert.equal(raw(['said', '--as', 'human'], { role: 'b', input: words }).status, 0);
  assert.equal(raw(['said', '--as', 'human', '--from-hook'], {
    role: 'b', input: JSON.stringify({ prompt: words, origin: { kind: 'schedule' } }),
  }).status, 0);

  const items = page().items;
  assert.deepEqual(items.map(row => [row.source_label, row.by]), [
    ['Scheduled input', null], [null, 'human'], [null, 'human'], ['Possible schedule', null],
  ]);
  assert.equal(page(['--questions']).items.some(row => row.source_label), false);
  const audited = run(['said', 'show', String(items[0].id), '--as', 'human']);
  assert.equal(audited.source_label, 'Scheduled input');
  assert.equal(audited.text, words);
  const listed = run(['said', 'list', '--as', 'human']).items;
  assert.equal(listed.find(row => row.id === items[0].id).human, null);
  assert.equal(listed.find(row => row.id === items[3].id).source_label, 'Possible schedule');
});

test('nonhuman captures keep their text without attaching the requested task', t => {
  const { direct, raw, run, page } = fixture(t);
  const task = run(['add', 'Fixture paint choice', '--as', 'a']);
  for (const [words, metadata] of [
    ['Scheduled reminder', { origin: { kind: 'schedule' } }],
    ['Automated update', { isMeta: true }],
  ]) {
    const capture = raw(['said', '--as', 'human', '--from-hook', '--re', task.id], {
      role: 'b', input: JSON.stringify({ prompt: words, ...metadata }),
    });
    assert.equal(capture.status, 0, capture.stderr);
  }
  const manual = raw(['said', '--as', 'human', '--re', task.id], { role: 'b', input: 'Human chose blue' });
  assert.equal(manual.status, 0, manual.stderr);

  const entries = direct(db => db.prepare('SELECT text,task_id FROM said ORDER BY id').all());
  assert.deepEqual(entries.map(row => [row.text, row.task_id]), [
    ['Scheduled reminder', null], ['Automated update', null], ['Human chose blue', Number(task.id.slice(1))],
  ]);
  assert.deepEqual(page().items.map(row => [row.text, row.led_to.map(link => link.ref)]), [
    ['Human chose blue', [task.id]], ['Automated update', []], ['Scheduled reminder', []],
  ]);
});

test('a reply finds its message by session and turn; one typed while the turn ran shares the reply', (t) => {
  const { say, reply, page, item } = fixture(t);
  say('Is the door blue?', turn(1));
  say('And the roof?', turn(1));
  say('Third thing', turn(2));
  assert.equal(item('Third thing').reply, 'none');
  reply('Blue door, red roof.', turn(1));
  for (const words of ['Is the door blue?', 'And the roof?']) assert.deepEqual(item(words).replies.map((r) => [r.text, r.by, r.state]), [['Blue door, red roof.', 'b', 'kept']]);
  assert.deepEqual([item('Third thing').reply, item('Third thing').replies], ['none', []]);
  assert.equal(page().total, 3);
  // A turn can end twice: a replay adds nothing, another last message is kept beside the first.
  reply('Blue door, red roof.', turn(1));
  assert.equal(item('And the roof?').replies.length, 1);
  reply('Blue door, and the roof is now green.', turn(1));
  reply('Blue door, red roof.', turn(1));
  assert.deepEqual(item('And the roof?').replies.map((r) => r.text), ['Blue door, red roof.', 'Blue door, and the roof is now green.']);
});

test('a turn the human did not start is not attached to anything, and not written', (t) => {
  const { say, reply, page, disk, direct, db } = fixture(t);
  say('Please look into it', turn(1));
  reply('Looking.', turn(1));
  reply('A background job ended: unrelatedwords.', turn(2));
  reply('Same turn id, other session: unrelatedwords.', turn(1), { session: 'cccccccc-0000-4000-8000-000000000009' });
  assert.deepEqual(page().items[0].replies.map((r) => r.text), ['Looking.']);
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 1);
  assert.ok(!disk().includes('unrelatedwords'));
  assert.ok(!existsSync(`${db}-said.log`), 'a turn that answers nothing leaves no line in the log');
});

test('a later reply counts only when it names the entry, in the role\'s own chat', (t) => {
  const { run, say, reply, item, raw } = fixture(t);
  run(['workspace', 'set', '--said-relays', 'a,b', '--as', 'human']);
  say('Which is faster?', turn(1));
  say('Said to another', turn(5), { role: 'a' });
  const id = item('Which is faster?').id, other = item('Said to another').id;
  reply('I will measure.', turn(1));
  reply(`Measured.\n\nRe: said ${id}, ${other}\nThe first is faster.`, turn(2));
  assert.equal(item('Which is faster?').replies.length, 2);
  assert.equal(item('Said to another').replies.length, 0, 'an entry of another role\'s chat is not answered from here');
  reply(`In passing: see Re: said ${id}`, turn(3));
  reply('Re: said 99999', turn(4));
  assert.equal(item('Which is faster?').replies.length, 2);
  // Stated afterwards.
  say('Same question again', turn(6));
  const again = item('Same question again').id;
  assert.equal(raw(['said', 'reply', String(again), '--with', String(other), '--as', 'b'], { role: 'b' }).status, 3);
  run(['said', 'reply', String(again), '--with', String(id), '--as', 'b'], { role: 'b' });
  assert.equal(item('Same question again').replies.length, 2);
  assert.deepEqual(namedEntries('**Re: said #3, 4**\n> Re: said 5\nnot Re: said 6'), [3, 4, 5]);
});

test('a reply that may hold a secret is written nowhere, and reads as withheld, not as missing', (t) => {
  const { say, reply, item, page, disk, db, raw } = fixture(t);
  say('What is the key?', turn(1));
  reply(`It is ${KEY}, keep it.`, turn(1));
  reply(`It is ${KEY}, keep it.`, turn(1));
  const got = item('What is the key?');
  assert.deepEqual([got.reply, got.replies.map((r) => [r.state, r.text])], ['kept', [['withheld', null]]]);
  assert.ok(!disk().includes(KEY.slice(0, 24)));
  // The same while the database is locked, when the reply goes to the spool.
  say('And the other one?', turn(2));
  const lock = new DatabaseSync(db); lock.exec('BEGIN EXCLUSIVE');
  reply(`password: hunter2hunter2 and ${KEY}`, turn(2));
  assert.equal(readdirSync(`${db}-said`).length, 1);
  assert.ok(!disk().includes(KEY.slice(0, 24)) && !disk().includes('hunter2'));
  lock.exec('COMMIT'); lock.close();
  reply('unrelated', turn(9));
  say('Next', turn(3));
  assert.equal(item('And the other one?').replies[0].state, 'withheld');
  // A bad input leaves a reason in the log, never its words.
  assert.equal(raw(['said', 'reply', '--from-hook'], { role: 'b', input: `{"last_assistant_message": ${KEY}` }).status, 0);
  assert.ok(!disk().includes(KEY.slice(0, 24)));
  assert.equal(page().total, 3);
});

test('the page withholds a message, a title and a stated part alike, and a search cannot find what is withheld', (t) => {
  const { run, say, reply, page, raw, direct } = fixture(t);
  say(`My password is tulip4455, why does it fail?`, turn(1));
  reply('It has expired.', turn(1));
  const task = run(['add', 'Look at the token: tulip9911', '--as', 'a']);
  const [entry] = page().items;
  run(['said', 'link', String(entry.id), task.id, '--as', 'b'], { role: 'b' });
  const [item] = page().items;
  assert.deepEqual([item.state, item.text, item.question, item.reply], ['withheld', null, false, 'kept']);
  assert.deepEqual(item.led_to, [{ ref: task.id, title: null, withheld: true, state: 'open', open: true }]);
  assert.equal(page(['--search', 'tulip']).total, 0);
  assert.equal(page(['--search', 'expired']).total, 1);
  assert.equal(raw(['said', 'reply', String(entry.id), '--unanswered', 'the password: tulip4455', '--as', 'b'], { role: 'b' }).status, 2);
  const all = JSON.stringify(page()) + raw(['said', 'page', '--as', 'human']).stdout;
  assert.ok(!/tulip/.test(all));
  for (const hidden of [SESSION, turn(1), '/tmp']) assert.ok(!all.includes(hidden), hidden);
  // A text kept before the patterns knew it is withheld on the way out.
  direct((d) => d.exec("INSERT INTO said_replies(workspace_id,role,session,prompt,replied_at,recorded_at,source,state,text) VALUES(1,'b','s','p','2026-01-01','2026-01-01','hook','kept','api_key = tulip7788'); INSERT INTO said_reply_links VALUES(1,last_insert_rowid(),1,'b','2026-01-01')"));
  assert.deepEqual(page().items[0].replies.map((r) => r.state), ['withheld', 'kept']);
});

test('removing a message takes its replies, and nothing brings them back', (t) => {
  const { run, say, reply, page, disk, raw, direct } = fixture(t);
  say('removablewords one', turn(1));
  reply('You wrote removablewords one.', turn(1));
  const { id } = page().items[0];
  run(['said', 'reply', String(id), '--unanswered', 'the removablewords part', '--as', 'b'], { role: 'b' });
  for (const role of ['a', 'b']) assert.notEqual(raw(['said', 'remove', String(id), '--as', 'human'], { role }).status, 0);
  assert.equal(run(['said', 'remove', String(id), '--as', 'human']).replies, 1);
  const [item] = page().items;
  assert.deepEqual([item.state, item.text, item.replies.map((r) => [r.state, r.text]), item.unanswered], ['removed', null, [['removed', null]], 'removed']);
  assert.ok(!disk().includes('removablewords'));
  reply('You wrote removablewords one.', turn(1));
  reply(`Re: said ${id}\nremovablewords`, turn(2));
  assert.equal(page().items[0].replies.length, 1);
  assert.ok(!disk().includes('removablewords'));
  direct((d) => {
    for (const sql of ["UPDATE said_replies SET text='x',state='kept'", 'DELETE FROM said_replies', "UPDATE said_reply_links SET linked_by='a'", 'DELETE FROM said_reply_links', "UPDATE said_unanswered SET part='x'", 'DELETE FROM said_unanswered', "UPDATE said SET prompt='x'"])
      assert.throws(() => d.exec(sql), /append-only/, sql);
  });
});

test('only a recorded role keeps replies, and only those allowed read the page', (t) => {
  const { run, raw, say, reply, page, disk } = fixture(t);
  say('Hello?', turn(1));
  reply('From a role that is not recorded: otherwords.', turn(1), { role: 'a' });
  assert.equal(page().items[0].replies.length, 0);
  assert.ok(!disk().includes('otherwords'));
  run(['role', 'set', 'eye', '--viewer', '--as', 'human']);
  const read = (as, role = '') => raw(['said', 'page', '--json', '--as', as], { role });
  assert.equal(read('eye').status, 3, 'off until a human allows it');
  assert.notEqual(raw(['workspace', 'set', '--said-viewers', 'eye', '--as', 'b'], { role: 'b' }).status, 0);
  assert.notEqual(raw(['workspace', 'set', '--said-viewers', 'a', '--as', 'human']).status, 0, 'only a viewer role');
  run(['workspace', 'set', '--said-viewers', 'eye', '--as', 'human']);
  assert.equal(read('eye').status, 0);
  assert.equal(read('b', 'b').status, 0);
  for (const as of ['a', 'eye', 'human']) assert.equal(read(as, 'a').status, 3, `a session of a as ${as}`);
  for (const args of [['said', 'list'], ['said', 'show', '1'], ['said', 'browse'], ['said', 'remove', '1'], ['said', 'link', '1', '--nothing', 'x'], ['said', 'reply', '1', '--answered']])
    assert.match(raw([...args, '--as', 'eye']).stderr, /viewer role may only run/, args.join(' '));
  run(['workspace', 'set', '--said-viewers', 'none', '--as', 'human']);
  assert.equal(read('eye').status, 3);
});

test('a reply waits in the spool with its message while the database is busy', (t) => {
  const { db, say, reply, page, item } = fixture(t);
  say('First', turn(1));
  const lock = new DatabaseSync(db); lock.exec('BEGIN EXCLUSIVE');
  say('Written while busy', turn(2));
  reply('Answered while busy', turn(2));
  reply('Nothing asked this', turn(3));
  assert.equal(readdirSync(`${db}-said`).length, 2, 'a turn that answers nothing is not written while busy either');
  lock.exec('COMMIT'); lock.close();
  say('Last', turn(4));
  assert.deepEqual(item('Written while busy').replies.map((r) => r.text), ['Answered while busy']);
  assert.deepEqual([page().total, readdirSync(`${db}-said`)], [3, []]);
});

test('questions, open work, pages, the unanswered part and entries from before', (t) => {
  const { run, say, page, db, raw } = fixture(t);
  for (let n = 1; n <= 5; n++) say(n % 2 ? `Number ${n}?` : `Number ${n}.`, turn(n));
  assert.deepEqual(page(['--limit', '2', '--page', '2']).items.map((one) => one.text), ['Number 3?', 'Number 2.']);
  assert.deepEqual([page(['--limit', '2']).pages, page(['--limit', '2', '--page', '99']).page, page(['--questions']).total], [3, 3, 3]);
  const id = page(['--search', 'number 1']).items[0].id, task = run(['add', 'Paint it', '--as', 'b', '--said', String(id)], { role: 'b' });
  const first = () => page(['--search', `#${id}`]).items.find((one) => one.id === id);
  assert.equal(first().open, true);
  run(['drop', task.id, 'not wanted', '--as', 'b'], { role: 'b' });
  assert.deepEqual([first().open, first().led_to[0].state], [false, 'dropped']);
  run(['said', 'reply', String(id), '--unanswered', 'the price', '--as', 'b'], { role: 'b' });
  assert.equal(first().unanswered, 'the price');
  run(['said', 'reply', String(id), '--answered', '--as', 'b'], { role: 'b' });
  assert.equal(first().unanswered, null);
  assert.equal(raw(['said', 'reply', String(id), '--as', 'b'], { role: 'b' }).status, 2);
  // A schedule's prompt cannot be told from a typed one by the hook; it is the same each time.
  const before = page().total;
  for (let n = 10; n < 13; n++) { say('Look at the open work and answer the oldest question.', turn(n)); say('continue', turn(n + 10)); }
  assert.deepEqual([page().total, page().repeated, page(['--repeated']).total], [before + 3, 3, before + 6]);
  // An older database: its entries say that no reply is known, not that none came.
  const old = new DatabaseSync(db); old.exec(`${stripRepliesSql}PRAGMA user_version=39;`); old.close();
  run(['migrate']);
  assert.deepEqual([...new Set(page().items.map((one) => one.reply))], ['unknown']);
  assert.equal(new DatabaseSync(db, { readOnly: true }).prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
});

test('replies from before the hook come from a transcript only where the match is exact', (t) => {
  const { dir, run, raw, page, direct } = fixture(t);
  const at = (minute, second = 0) => new Date(Date.UTC(2026, 0, 2, 10, minute, second)).toISOString();
  const old = (text, minute) => raw(['said', '--as', 'human', '--at', at(minute)], { role: 'b', input: text });
  const words = ['Asked alone', 'First of two', 'Typed meanwhile', 'Cut short', 'Twice the same', 'Twice the same', 'Hours apart', 'Never there', 'Which key?', 'Scheduled words'];
  words.forEach((text, n) => old(text, n === 2 ? 2 : n === 5 ? 5 : n === 4 ? 5 : n + 1));
  const base = { sessionId: SESSION, isSidechain: false };
  const user = (text, n, minute, more = {}) => ({ ...base, type: 'user', promptId: turn(n), timestamp: at(minute, 1), message: { role: 'user', content: text }, ...more });
  const answer = (text, minute, stop = 'end_turn', more = {}) => ({ ...base, type: 'assistant', timestamp: at(minute, 30), message: { id: `m${minute}${stop}`, stop_reason: stop, content: [{ type: 'text', text }] }, ...more });
  const file = join(dir, 'made-up.jsonl');
  writeFileSync(file, ['not json', ...[
    user('Asked alone', 1, 1), answer('Let me look.', 1, 'tool_use'), user([{ type: 'tool_result', content: 'tool words' }], 1, 1), answer('Side words', 1, 'end_turn', { isSidechain: true }), answer('Alone answered.', 1),
    user('<task-notification>', 2, 1, { origin: { kind: 'task-notification' } }), answer('Background words.', 1),
    user('First of two', 3, 2), { ...base, type: 'attachment', timestamp: at(2, 5), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Typed meanwhile', timestamp: at(2, 4) } }, answer('Both answered.', 2),
    user('Cut short', 4, 4), answer('I begin', 4, 'tool_use'),
    user('Twice the same', 5, 5), answer('One of them.', 5),
    user('Hours apart', 6, 50), answer('Too late to be it.', 50),
    user([{ type: 'text', text: 'Which key?' }], 7, 9), answer(`This: ${KEY}`, 9),
    user('Scheduled words', 8, 10, { isMeta: true }), answer('On schedule.', 10),
  ].map((row) => JSON.stringify(row))].join('\n'));
  chmodSync(file, 0o400);
  const before = readFileSync(file, 'utf8'), id = (text) => page(['--limit', '200']).items.filter((one) => one.text === text).map((one) => one.id);
  run(['workspace', 'set', '--said-importers', 'a', '--as', 'human']);
  const fill = (args, as = 'a', role = 'a') => raw(['said', 'replies', '--from-transcript', file, '--json', '--as', as, ...args], { role });
  const dry = JSON.parse(fill(['--role', 'b', '--dry-run']).stdout);
  assert.deepEqual(dry, { role: 'b', dry_run: true, matched: [...id('Asked alone'), ...id('First of two'), ...id('Typed meanwhile')], withheld: id('Which key?'), uncertain: id('Twice the same').sort(), no_answer: id('Cut short'), not_found: 3 });
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 0);
  // Being recorded, or a relay for the human, is not enough; nor is a role whose chat is not recorded a chat to fill.
  run(['workspace', 'set', '--human-relays', '{"human":["b"]}', '--as', 'human']);
  for (const [args, as, role] of [[[], 'b', 'b'], [['--role', 'b'], 'human', 'b'], [['--role', 'a'], 'a', 'a']]) for (const dry of [[], ['--dry-run']]) assert.notEqual(fill([...args, ...dry], as, role).status, 0, `${as} ${role} ${dry}`);
  const done = fill(['--role', 'b']);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(!/answered|sk-/.test(done.stdout + raw(['said', 'replies', '--from-transcript', file, '--role', 'b', '--dry-run', '--as', 'a'], { role: 'a' }).stdout));
  const got = (text) => page(['--limit', '200']).items.find((one) => one.text === text).replies.map((r) => [r.state, r.text]);
  assert.deepEqual([got('Asked alone'), got('First of two'), got('Typed meanwhile'), got('Which key?'), got('Cut short')], [[['kept', 'Alone answered.']], [['kept', 'Both answered.']], [['kept', 'Both answered.']], [['withheld', null]], []]);
  // Again, by the human this time: nothing is added twice.
  assert.deepEqual(run(['said', 'replies', '--from-transcript', file, '--role', 'b', '--as', 'human']).matched, []);
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 3);
  assert.equal(readFileSync(file, 'utf8'), before);
});

/** A transcript of turns: [entry words, turn number or null for none, minute, answer]. */
function transcript(dir, rows) {
  const file = join(dir, 'turns.jsonl');
  writeFileSync(file, rows.map((row) => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  return file;
}
const stamp = (minute, second = 0) => new Date(Date.UTC(2026, 0, 2, 10, minute, second)).toISOString();
const typed = (content, n, minute, more = {}) => ({ type: 'user', sessionId: SESSION, ...(n === null ? {} : { promptId: turn(n) }), timestamp: stamp(minute, 1), message: { role: 'user', content }, ...more });
const final = (text, minute, stop = 'end_turn') => ({ type: 'assistant', sessionId: SESSION, timestamp: stamp(minute, 30), message: { id: `m${minute}-${stop}`, stop_reason: stop, content: [{ type: 'text', text }] } });

test('an uncertain line in a transcript ends what is known of a turn, and never gives a message another\'s answer', (t) => {
  const { dir, run, raw, page } = fixture(t);
  ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].forEach((text, n) => raw(['said', '--as', 'human', '--at', stamp(n * 5)], { role: 'b', input: text }));
  const spaced = (row) => JSON.stringify(row, null, 1).replace(/\n/g, '');
  const file = transcript(dir, [
    typed('One', 1, 0), final('Answer one.', 0),
    // A message that names no turn, then its answer: neither is the first one's.
    typed('Two', null, 5), final('Answer two.', 5),
    // Valid JSON, written with other spacing.
    spaced(typed('Three', 3, 10)), spaced(final('Answer three.', 10)),
    // A line cut off may have been a message.
    typed('Four', 4, 15), '{"type":"user","message":{"content":"Lost', final('Answer to what was lost.', 15),
    // A tool's result without an id stays in its turn; the turn named again after a gap is the same turn.
    typed('Five', 5, 20), final('Looking.', 20, 'tool_use'), typed([{ type: 'tool_result', content: 'x' }], null, 20), final('Answer five.', 20),
    typed('Six', 6, 25), '[]', typed([{ type: 'tool_result', content: 'x' }], 6, 25), final('Answer six.', 25),
  ]);
  const result = run(['said', 'replies', '--from-transcript', file, '--role', 'b', '--as', 'human']);
  const got = Object.fromEntries(page().items.map((one) => [one.text, one.replies.map((r) => r.text)]));
  assert.deepEqual(got, { One: ['Answer one.'], Two: [], Three: ['Answer three.'], Four: [], Five: ['Answer five.'], Six: ['Answer six.'] });
  assert.deepEqual([result.not_found, result.no_answer.length], [1, 1]);
});

test('ids win over words and time, and a turn used or removed before is not used again', (t) => {
  const { dir, run, raw, say, page, direct, disk } = fixture(t);
  const fill = (rows) => run(['said', 'replies', '--from-transcript', transcript(dir, rows), '--role', 'b', '--as', 'human']);
  const item = (id) => page(['--limit', '200']).items.find((one) => one.id === id), newest = () => direct((d) => d.prepare('SELECT max(id) id FROM said').get().id);
  // An entry with ids: the same words at the same time in another turn are not its turn.
  say('Known by ids', turn(1)); const known = newest(), at = direct((d) => d.prepare('SELECT said_at FROM said WHERE id=?').get(known).said_at);
  const here = (row) => ({ ...row, timestamp: at });
  assert.equal(fill([here(typed('Known by ids', 2, 0)), here(final('Another turn.', 0))]).not_found, 1);
  assert.deepEqual(item(known).replies, []);
  fill([here(typed('changed by a tool', 1, 0)), here(final('Its own turn.', 0))]);
  assert.deepEqual(item(known).replies.map((r) => r.text), ['Its own turn.']);
  // Two older entries with the same words: the first is imported and removed; the second does not get that answer.
  const older = (text, minute) => { raw(['said', '--as', 'human', '--at', stamp(minute)], { role: 'b', input: text }); return newest(); };
  const rows = [typed('Same words', 5, 10), final('Answer with sensitivewords.', 10)];
  const first = older('Same words', 10);
  assert.deepEqual(fill(rows).matched, [first]);
  const second = older('Same words', 11);
  assert.deepEqual([fill(rows).matched, fill(rows).uncertain], [[], [second]], 'claimed by the first, which has its reply');
  run(['said', 'remove', String(first), '--as', 'human']);
  rmSync(join(dir, 'turns.jsonl'));
  assert.ok(!disk().includes('sensitivewords'));
  assert.deepEqual([fill(rows).matched, fill(rows).uncertain], [[], [second]], 'that turn was removed');
  // Removed before any import: the turn may be the one whose text is gone.
  const gone = older('Gone words', 30), beside = older('Typed beside it', 30);
  run(['said', 'remove', String(gone), '--as', 'human']);
  const queued = { type: 'attachment', sessionId: SESSION, timestamp: stamp(30, 9), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Typed beside it', timestamp: stamp(30, 8) } };
  assert.deepEqual(fill([typed('Gone words', 7, 30), queued, final('You wrote Gone words.', 30)]).uncertain, [second, beside].filter((id) => id === beside));
  assert.deepEqual(item(beside).replies, []);
});

test('a live entry does not take the answer to a removed one with the same words from a partial transcript', (t) => {
  const { dir, run, raw, say, page, direct, disk } = fixture(t);
  for (const minute of [0, 1]) raw(['said', '--as', 'human', '--at', stamp(minute)], { role: 'b', input: 'Same words' });
  const [first, second] = direct((d) => d.prepare('SELECT id FROM said ORDER BY said_at').all()).map((row) => row.id);
  run(['said', 'remove', String(first), '--as', 'human']);
  // Only the removed one's turn is in the file.
  const fill = (rows, args = []) => { const file = transcript(dir, rows), out = run(['said', 'replies', '--from-transcript', file, '--role', 'b', '--as', 'human', ...args]); rmSync(file); return out; };
  const rows = [typed('Same words', 1, 0), final('Answer with sensitivewords.', 0)];
  for (const args of [['--dry-run'], []]) { const out = fill(rows, args); assert.deepEqual([out.matched, out.uncertain], [[], [second]]); }
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 0);
  assert.ok(page().items.every((one) => !one.replies.length) && !disk().includes('sensitivewords'));
  // An entry known by its turn's ids is not held back by a removed older one beside it.
  say('With ids', turn(9));
  const at = direct((d) => d.prepare('SELECT said_at FROM said WHERE prompt=?').get(turn(9)).said_at);
  raw(['said', '--as', 'human', '--at', at], { role: 'b', input: 'Older, beside it' });
  run(['said', 'remove', String(direct((d) => d.prepare('SELECT max(id) id FROM said').get().id)), '--as', 'human']);
  assert.equal(fill([{ ...typed('With ids', 9, 0), timestamp: at }, final('Its own answer.', 0)]).matched.length, 1);
});

test('a reply that names an older entry waits for its own message, and what waits is judged again', (t) => {
  const { db, say, reply, item, disk } = fixture(t);
  say('Older', turn(1));
  const { id } = item('Older'), lock = new DatabaseSync(db);
  lock.exec('BEGIN EXCLUSIVE');
  say('Newer', turn(2));
  reply(`Re: said ${id}\nBoth answered.`, turn(2));
  lock.exec('COMMIT'); lock.close();
  // The reply's file comes to its turn while the message is held back: put it first in the order.
  const spool = `${db}-said`, files = readdirSync(spool).sort(), moved = join(spool, files[1].replace(/^\d+/, '000000000000001'));
  writeFileSync(moved, readFileSync(join(spool, files[1]))); rmSync(join(spool, files[1]));
  // And one an older build left there, unjudged.
  say('Judged late', turn(3));
  writeFileSync(join(spool, '000000000000002-old.json'), JSON.stringify({ reply: true, text: 'password: tulip', relay: 'b', session: SESSION, prompt: turn(3), named: [], workspace: 'team', cwd: '/', at: stamp(0) }));
  say('Last', turn(4));
  for (const words of ['Older', 'Newer']) assert.deepEqual(item(words).replies.map((r) => r.text), [`Re: said ${id}\nBoth answered.`], words);
  assert.deepEqual(item('Judged late').replies.map((r) => [r.state, r.text]), [['withheld', null]]);
  assert.deepEqual(readdirSync(spool), []);
  assert.ok(!disk().includes('tulip'));
});

test('what looks like a secret, and what does not', () => {
  const j = (...parts) => parts.join('');
  for (const words of [KEY, j('gh', 'p_', 'a1B2'.repeat(9)), j('AI', 'za', 'Sy0'.repeat(12)), j('xo', 'xb-', '123456789012-abc'), j('AK', 'IA', 'ABCDEFGHIJKLMNOP'), 'postgres://me:pa55@db.example/x', j('ey', 'JhbGciOiJI.', 'eyJzdWIiOiIx.abc'),
    'password: abc1', 'Password: tulip', 'password = x', 'password for the beta: tulip', '**Password:** tulip', '| Password | tulip |', 'DB_PASS=tulip', 'pwd:tulip', 'PIN: 1234', 'client_secret=tulip', 'Token: tulip', 'the password is tulip', 'Lösenordet är tulpan', 'password:\n  tulip', 'pass\u200bword: tulip', 'pass\u00adword: tulip', '\uff50assword: tulip', `${KEY.slice(0, 20)}\u200b${KEY.slice(20)}`, 'Lösenord: hemligt99', 'the token is abcd1234', '**API key**: `abc-123-def`', j('aB3'.repeat(11), ' alone'), j('wJalrXUtnFEMI/K7MDENG/', 'bPxRfiCYEXAMPLEKEY'), 'Authorization: Bearer abcdef.ghijkl.mnopqrstu', '-----BEGIN PRIVATE KEY-----'])
    assert.equal(mayHoldSecret(words), true, words);
  for (const words of ['Why does it ask for a password?', 'The token is kept in the vault.', 'tokens: 5000 used', 'The password is still wrong.', 'The secret is the soil.', 'merged as 12986c6e64f366af20329c527bc1eba381399be6', 'https://smithable.ai/apps?x=1', 'node 24.21.0 uses 272K tokens', 'aaaaaaaa-0000-4000-8000-000000000001',
    '/mnt/c/Users/someone/Pictures/claude/ask-icon/2026-12-15-2329-live/ask-icon-1.html', 'http://127.0.0.1:8300/said?page=2'])
    assert.equal(mayHoldSecret(words), false, words);
  const started = performance.now();
  for (const run of ['a', 'password ', 'a:', ' ', '-', 'eyJa.', '://', '"']) mayHoldSecret(run.repeat(400_000 / run.length));
  assert.ok(performance.now() - started < 2000, 'no pattern runs away on long input');
  assert.deepEqual(['Is it?', 'see https://x.example/?a=b', '```\nwhat?\n```', '> quoted?', 'Hm? No.', 'Plain.'].map(asks), [true, false, false, false, true, false]);
});

test('a search also finds an entry by the tasks it led to and their notes, and shows the matching notes (T4148)', (t) => {
  const { run, say, page } = fixture(t);
  say('I liked the reference site. What did you think of it?', turn(1));
  const task = run(['add', 'Award site rebuild, day one', '--as', 'a']);
  const [entry] = page().items;
  run(['said', 'link', String(entry.id), task.id, '--as', 'b'], { role: 'b' });
  run(['note', task.id, 'The backdrop is a slow two-colour gradient; kept for the next round', '--as', 'a']);
  run(['note', task.id, 'Pictures waited on the image budget; see the evening sheet', '--as', 'a']);
  run(['note', task.id, 'Token for the image host: tulip5566', '--as', 'a']);
  // Not in the message and no reply: found by the task's title, and by a note on the task.
  assert.equal(page(['--search', 'rebuild']).total, 1);
  const byNote = page(['--search', 'gradient']);
  assert.equal(byNote.total, 1);
  assert.deepEqual(byNote.items[0].notes.map((n) => [n.ref, n.by, n.withheld]), [[task.id, 'a', false]]);
  assert.match(byNote.items[0].notes[0].text, /gradient/);
  assert.deepEqual(byNote.items[0].matched, [`${task.id} note`]);
  assert.deepEqual(page(['--search', 'reference rebuild']).items[0].matched, ['message', `${task.id} title`]);
  // All words, across the message, the task and its notes.
  assert.equal(page(['--search', 'reference gradient']).total, 1);
  assert.equal(page(['--search', 'reference nowhere']).total, 0);
  // A withheld note is not searched or shown.
  assert.equal(page(['--search', 'tulip5566']).total, 0);
  assert.ok(!JSON.stringify(page(['--search', 'image'])).includes('tulip'));
  // Without a search, no notes are listed.
  assert.equal(page().items[0].notes, undefined);
});

test('a word found only in an old note is found, and the note holding it is shown however many newer notes match (T4148)', (t) => {
  const { run, say, page } = fixture(t);
  say('About the colours we spoke of.', turn(1));
  const task = run(['add', 'Colour work', '--as', 'a']);
  const [entry] = page().items;
  run(['said', 'link', String(entry.id), task.id, '--as', 'b'], { role: 'b' });
  run(['note', task.id, 'The lagoon shade was chosen', '--as', 'a']);
  for (let n = 0; n < 7; n++) run(['note', task.id, `Colour round ${n} done`, '--as', 'a']);
  const [hit] = page(['--search', 'lagoon round']).items;
  assert.ok(hit, 'found across an old and a new note');
  assert.ok(hit.notes.some((n) => /lagoon/.test(n.text)), 'the only note with lagoon is shown');
  assert.ok(hit.notes.some((n) => /round/.test(n.text)));
  assert.equal(hit.notes.length, 5);
  assert.equal(page(['--search', 'round']).items[0].notes.length, 5);
});
