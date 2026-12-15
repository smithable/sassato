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
  const fill = (args, as = 'b', role = 'b') => raw(['said', 'replies', '--from-transcript', file, '--json', '--as', as, ...args], { role });
  const dry = JSON.parse(fill(['--dry-run']).stdout);
  assert.deepEqual(dry, { role: 'b', dry_run: true, matched: [...id('Asked alone'), ...id('First of two'), ...id('Typed meanwhile')], withheld: id('Which key?'), ambiguous: id('Twice the same').sort(), no_answer: id('Cut short'), not_found: 3 });
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 0);
  for (const [args, as, role] of [[['--role', 'b'], 'a', 'a'], [['--role', 'b'], 'human', 'a'], [['--role', 'a'], 'b', 'b'], [[], 'a', 'a']]) for (const dry of [[], ['--dry-run']]) assert.notEqual(fill([...args, ...dry], as, role).status, 0, `${as} ${role} ${dry}`);
  const done = fill([]);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(!/answered|sk-/.test(done.stdout + raw(['said', 'replies', '--from-transcript', file, '--dry-run', '--as', 'b'], { role: 'b' }).stdout));
  const got = (text) => page(['--limit', '200']).items.find((one) => one.text === text).replies.map((r) => [r.state, r.text]);
  assert.deepEqual([got('Asked alone'), got('First of two'), got('Typed meanwhile'), got('Which key?'), got('Cut short')], [[['kept', 'Alone answered.']], [['kept', 'Both answered.']], [['kept', 'Both answered.']], [['withheld', null]], []]);
  // Again, by the human this time: nothing is added twice.
  assert.deepEqual(run(['said', 'replies', '--from-transcript', file, '--role', 'b', '--as', 'human']).matched, []);
  assert.equal(direct((d) => d.prepare('SELECT count(*) n FROM said_replies').get().n), 3);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('what looks like a secret, and what does not', () => {
  const j = (...parts) => parts.join('');
  for (const words of [KEY, j('gh', 'p_', 'a1B2'.repeat(9)), j('AI', 'za', 'Sy0'.repeat(12)), j('xo', 'xb-', '123456789012-abc'), j('AK', 'IA', 'ABCDEFGHIJKLMNOP'), 'postgres://me:pa55@db.example/x', j('ey', 'JhbGciOiJI.', 'eyJzdWIiOiIx.abc'),
    'password: abc1', 'Lösenord: hemligt99', 'the token is abcd1234', '**API key**: `abc-123-def`', j('aB3'.repeat(11), ' alone'), j('wJalrXUtnFEMI/K7MDENG/', 'bPxRfiCYEXAMPLEKEY'), 'Authorization: Bearer abcdef.ghijkl.mnopqrstu', '-----BEGIN PRIVATE KEY-----'])
    assert.equal(mayHoldSecret(words), true, words);
  for (const words of ['Why does it ask for a password?', 'The token is kept in the vault.', 'merged as 12986c6e64f366af20329c527bc1eba381399be6', 'https://smithable.ai/apps?x=1', 'node 24.21.0 uses 272K tokens', 'aaaaaaaa-0000-4000-8000-000000000001',
    '/mnt/c/Users/someone/Pictures/claude/ask-icon/2026-12-15-2329-live/ask-icon-1.html', 'http://127.0.0.1:8300/said?page=2'])
    assert.equal(mayHoldSecret(words), false, words);
  const started = performance.now();
  for (const run of ['a', 'password ', 'a:', ' ', '-', 'eyJa.', '://', '"']) mayHoldSecret(run.repeat(400_000 / run.length));
  assert.ok(performance.now() - started < 2000, 'no pattern runs away on long input');
  assert.deepEqual(['Is it?', 'see https://x.example/?a=b', '```\nwhat?\n```', '> quoted?', 'Hm? No.', 'Plain.'].map(asks), [true, false, false, false, true, false]);
});
