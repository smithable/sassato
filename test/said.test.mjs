import { fixtureConfig, stripRemovalsSql } from './fixtures/team.mjs';
import { SCHEMA_VERSION } from '../dist/storage.js';
import { withoutAnswer } from '../dist/remove-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const bin = resolve('bin/sassato.js');
function fixture(t, { relays = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-said-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // role: the session's own role, as sassato sets it for a session it starts.
  function raw(args, { role = '', input } = {}) {
    if (args[0] === 'init') args = [...args, '--config', fixtureConfig];
    return spawnSync(process.execPath, [bin, '--db', db, '--workspace', 'team', ...args], { encoding: 'utf8', input, env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '' } });
  }
  function run(args, options) { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); }
  /** `said` must be silent and succeed, whatever happens inside it. */
  function say(text, role = 'b', args = []) {
    const r = raw(['said', '--as', 'human', ...args], { role, input: text });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  }
  const list = (args = []) => run(['said', 'list', '--as', 'human', ...args]);
  const texts = () => list().items.map((row) => row.text);
  const log = () => existsSync(`${db}-said.log`) ? readFileSync(`${db}-said.log`, 'utf8') : '';
  const spooled = () => existsSync(`${db}-said`) ? readdirSync(`${db}-said`) : [];
  run(['init']);
  if (relays) run(['workspace', 'set', '--said-relays', 'b', '--as', 'human']);
  return { dir, db, raw, run, say, list, texts, log, spooled };
}

test('a message is kept word for word, with its time, its chat and its task', (t) => {
  const { run, say, list, db } = fixture(t);
  const task = run(['add', 'Pick a colour', '--as', 'a']);
  const words = 'Also — "blue", please.\n\n  $HOME `x` \'y\'\n';
  say(words, 'b', ['--re', task.id, '--at', '2026-03-04T05:06:07+02:00']);
  const [row] = list().items;
  assert.equal(row.text, words);
  assert.deepEqual([row.human, row.relayed_by, row.task_id, row.said_at], ['human', 'b', task.id, '2026-03-04T03:06:07.000Z']);
  assert.equal(statSync(`${db}-said.log`, { throwIfNoEntry: false }), undefined);
});

test('the start text of a recorded role names the record; another role\'s does not', (t) => {
  const { run, dir } = fixture(t);
  for (const role of ['a', 'b']) run(['role', 'set', role, '--dir', dir, '--as', 'human']);
  const prompt = (role) => run(['launch', role, '--fresh', '--dry-run'])[0].args.join(' ');
  assert.match(prompt('b'), /sassato said list --limit 5 --as b --workspace team \(a higher limit when their words are further back\) and name the entries: --said N/);
  assert.match(prompt('b'), /sassato said link N --nothing REASON/);
  assert.doesNotMatch(prompt('a'), /said list/);
});

test('only a recorded role records, for itself and for a human', (t) => {
  const { raw, say, texts, log, spooled } = fixture(t);
  say('from a role whose chat is not recorded', 'a');
  say('relayed as another role', 'a', ['--relayed-by', 'b']);
  const r = raw(['said', '--as', 'a'], { role: 'b', input: 'as an agent' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  say('from no session at all', '');
  assert.deepEqual(texts(), []);
  assert.deepEqual(spooled(), []);
  assert.match(log(), /a is not a role whose chat is recorded/);
  assert.match(log(), /a session of a does not record for b/);
  assert.match(log(), /--as does not name a human/);
  assert.doesNotMatch(log(), /relayed as|as an agent|from a role/);
});

test('what is not to be kept never reaches the disk, and a broken spool file is not retried', (t) => {
  const { db, raw, say, texts, list, spooled, log } = fixture(t);
  const other = new DatabaseSync(db);
  other.exec('BEGIN IMMEDIATE');
  say('from a role whose chat is not recorded', 'a');
  say('from a role that does not exist', 'nosuchrole');
  say('from a name that is no role name', 'No Such');
  const r = raw(['--workspace', 'elsewhere', 'said', '--as', 'human'], { role: 'b', input: 'for a workspace that is not here' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.equal(existsSync(`${db}-said`), false);
  other.exec('ROLLBACK');
  other.close();
  mkdirSync(`${db}-said`);
  writeFileSync(join(`${db}-said`, '000000000000000-broken.json'), '{"text": "cut off');
  say('kept');
  // Left by a call that could not ask the database: the next call removes it, whoever makes it.
  writeFileSync(join(`${db}-said`, '000000000000001-waiting.json'), JSON.stringify({ text: 'unjudged', as: 'human', relay: 'a', workspace: 'team', cwd: '/', at: '2026-01-01T00:00:00.000Z' }));
  say('from a role whose chat is not recorded', 'a');
  assert.deepEqual(spooled(), ['000000000000000-broken.refused']);
  assert.equal(list().pending, 0);
  assert.deepEqual(texts(), ['kept']);
  assert.doesNotMatch(log(), /cut off|does not exist or|from a|for a workspace that/);
});

test('a role in --guard-relays is recorded too; only a human names the roles', (t) => {
  const { raw, run, say, texts } = fixture(t, { relays: false });
  say('before');
  assert.notEqual(raw(['workspace', 'set', '--said-relays', 'a', '--as', 'a']).status, 0);
  run(['workspace', 'set', '--guard-relays', 'b', '--as', 'human']);
  say('after');
  assert.deepEqual(texts(), ['after']);
});

test('--from-hook keeps the prompt, and nothing a harness or sassato submitted by itself', (t) => {
  const { raw, texts, log } = fixture(t);
  const hook = (input) => {
    const r = raw(['said', '--from-hook', '--as', 'human'], { role: 'b', input });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  };
  const prompt = (text) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'made-up', prompt: text });
  hook(prompt('yes, the second one'));
  hook(prompt('<task-notification>\n<task-id>x</task-id>\n</task-notification>'));
  hook(prompt('[SYSTEM NOTIFICATION - NOT USER INPUT]\ndone'));
  hook(prompt('Another Claude session sent a message: hello'));
  hook(prompt('This session is being continued from a previous conversation that ran out of context.'));
  hook(prompt("The user hasn't heard from you in a while."));
  hook(prompt('You are the team worker role b.\nFirst run sassato context.'));
  hook(prompt('/model'));
  hook(prompt('<pasted_content id="1">\nan error I saw\n</pasted_content>'));
  hook('{"prompt": "secret-word');
  hook('{"hook_event_name":"UserPromptSubmit"}');
  assert.deepEqual(texts(), ['yes, the second one', '/model', '<pasted_content id="1">\nan error I saw\n</pasted_content>']);
  assert.match(log(), /bad JSON/);
  assert.match(log(), /holds no prompt/);
  assert.doesNotMatch(log(), /secret-word/);
});

test('a busy database delays a message and does not lose it', (t) => {
  const { db, say, texts, list, spooled, log } = fixture(t);
  const other = new DatabaseSync(db);
  other.exec('BEGIN IMMEDIATE');
  const started = Date.now();
  say('while busy');
  assert.ok(Date.now() - started < 10_000, 'the caller waits briefly, not the usual 30 s');
  assert.equal(spooled().length, 1);
  assert.equal(statSync(join(`${db}-said`, spooled()[0])).mode & 0o777, 0o600);
  assert.equal(list().pending, 1);
  assert.match(log(), /kept in the spool/);
  assert.doesNotMatch(log(), /while busy/);
  other.exec('ROLLBACK');
  other.close();
  say('afterwards');
  assert.deepEqual(texts(), ['while busy', 'afterwards']);
  assert.deepEqual(spooled(), []);
});

test('a filtered hook still drains a message delayed by a writer (T3514)', (t) => {
  const { db, say, texts, spooled } = fixture(t);
  const writer = new DatabaseSync(db);
  try {
    writer.exec('BEGIN IMMEDIATE');
    say('kept while locked');
    assert.equal(spooled().length, 1);
  } finally { writer.close(); }
  say(JSON.stringify({ prompt: '<system-reminder>not typed' }), 'b', ['--from-hook']);
  assert.deepEqual(spooled(), []);
  assert.deepEqual(texts(), ['kept while locked']);
});

test('without a database nothing is created but the spool, and the caller is not failed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-said-none-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'none.db');
  const r = spawnSync(process.execPath, [bin, '--db', db, 'said', '--as', 'human'], { encoding: 'utf8', input: 'x', env: { ...process.env, SASSATO_ROLE: 'b' } });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.equal(existsSync(db), false);
  const log = `${db}-said.log`, before = readFileSync(log, 'utf8');
  assert.match(before, /kept in the spool: there is no database/);
  for (let i = 0; i < 3; i++) {
    const filtered = spawnSync(process.execPath, [bin, '--db', db, 'said', '--as', 'human', '--from-hook'],
      { encoding: 'utf8', input: JSON.stringify({ prompt: '<system-reminder>filtered' }), env: { ...process.env, SASSATO_ROLE: 'b' } });
    assert.deepEqual([filtered.status, filtered.stdout, filtered.stderr], [0, '', '']);
  }
  assert.equal(readFileSync(log, 'utf8'), before);
  assert.equal(readdirSync(`${db}-said`).filter(name => name.endsWith('.json')).length, 1);
});

test('what was said shows in no other output, and the record cannot be changed', (t) => {
  const { db, raw, run, say } = fixture(t);
  const cursor = String(run(['context', '--as', 'b']).snapshot_cursor);
  say('a quite unmistakable phrase, xyzzy');
  for (const args of [['context', '--as', 'b', '--json'], ['context', '--as', 'human', '--since', cursor, '--json'], ['inbox', '--as', 'b', '--peek', '--json'], ['search', 'xyzzy', '--as', 'b', '--json']]) {
    assert.doesNotMatch(raw(args).stdout, /unmistakable/, args.join(' '));
  }
  assert.equal(raw(['wait', '--since', cursor, '--settle', '0', '--as', 'b', '--timeout', '1', '--stop-file', `${db}.no-stop`]).status, 5);
  const direct = new DatabaseSync(db);
  assert.throws(() => direct.exec("UPDATE said SET text='other'"), /append-only/);
  assert.throws(() => direct.exec('DELETE FROM said'), /append-only/);
  direct.close();
});

test('said list: since, search and limit; read by a human or a recorded role', (t) => {
  const { raw, run, say, list } = fixture(t);
  say('old Blåbär jam', 'b', ['--at', '2026-01-01T10:00:00Z']);
  say('new jam', 'b', ['--at', '2026-02-01T10:00:00Z']);
  say('new bread', 'b', ['--at', '2026-02-02T10:00:00Z', '--re', 'T999']);
  assert.deepEqual(list(['--since', '2026-02-01']).items.map((r) => r.text), ['new jam', 'new bread']);
  assert.deepEqual(list(['--search', 'BLÅBÄR jam']).items.map((r) => r.text), ['old Blåbär jam']);
  const last = list(['--limit', '1']);
  assert.deepEqual([last.items.map((r) => r.text), last.items[0].task_id, last.has_more], [['new bread'], null, true]);
  assert.equal(run(['said', 'list'], { role: 'b' }).items.length, 3);
  // A session of a role that is not recorded reads nothing, whatever it passes to --as.
  for (const as of ['a', 'human']) assert.equal(raw(['said', 'list', '--as', as], { role: 'a' }).status, 3);
  assert.equal(raw(['said', 'list', '--since', 'yesterday', '--as', 'human']).status, 2);
  assert.match(raw(['said', 'list', '--as', 'human']).stdout, /human to b:\n {2}new bread/);
});

test('only a human removes a text, once, and it is gone from the database file', (t) => {
  const { raw, run, say, list, db, dir } = fixture(t);
  const secret = 'pasted-by-mistake-' + 'q7'.repeat(40);
  say(secret);
  say('keep me');
  const [first] = list().items;
  assert.match(raw(['said', 'list', '--as', 'human']).stdout, new RegExp(`^#${first.id} `));
  for (const role of ['a', 'b', 'nobody']) {
    const r = raw(['said', 'remove', String(first.id), '--as', 'human'], { role });
    assert.notEqual(r.status, 0, role);
  }
  assert.equal(raw(['said', 'remove', String(first.id), '--as', 'b']).status, 3);
  assert.equal(list().items[0].text, secret);

  const removed = run(['said', 'remove', String(first.id), '--as', 'human']);
  assert.equal(removed.log_emptied, true);
  const [gone, kept] = list().items;
  assert.match(gone.text, /^Removed by human at \d{4}-\d\d-\d\dT/);
  assert.equal(gone.text, `Removed by human at ${gone.removed_at}`);
  assert.deepEqual([gone.id, gone.said_at, gone.relayed_by, kept.text, kept.removed_at], [first.id, first.said_at, 'b', 'keep me', null]);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isFile()) assert.equal(readFileSync(path).includes(secret), false, name);
  }
  assert.deepEqual(run(['said', 'remove', String(first.id), '--as', 'human']), removed);
  assert.match(raw(['said', 'remove', '999', '--as', 'human']).stderr, /No entry 999/);
  assert.equal(raw(['said', 'remove', 'x', '--as', 'human']).status, 2);

  // The database itself refuses every other change, on a row without a task too.
  const direct = new DatabaseSync(db);
  t.after(() => direct.close());
  for (const sql of [
    "UPDATE said SET human='a'",
    "UPDATE said SET text='other'",
    "UPDATE said SET text='Removed by a at now', removed_by='a', removed_at='now', human='a'",
    "UPDATE said SET text='Removed by a at now', removed_by='a', removed_at='now', task_id=1",
    "UPDATE said SET text='something else', removed_by='a', removed_at='now'",
    'DELETE FROM said',
  ]) assert.throws(() => direct.exec(`${sql}${sql.startsWith('DELETE') ? '' : ' WHERE removed_at IS NULL'}`), /append-only/, sql);
  assert.throws(() => direct.exec(`UPDATE said SET text='Removed by a at later', removed_by='a', removed_at='later' WHERE id=${first.id}`), /append-only/);
});

test('what an entry led to is what a session stated, read back with the state of each now', (t) => {
  const { run, raw, say, list } = fixture(t);
  for (const words of ['make it Swedish', 'thanks', 'ask me first', 'nothing yet']) say(words);
  const ids = Object.fromEntries(list().items.map((row) => [row.text, row.id]));
  const task = run(['add', 'Swedish labels', '--said', String(ids['make it Swedish']), '--as', 'b'], { role: 'b' });
  const asked = run(['ask-human', task.id, 'Which words?', '--for', 'human', '--said', String(ids['ask me first']), '--as', 'b'], { role: 'b' });
  run(['workspace', 'set', '--human-relays', '{"human":["b"]}', '--as', 'human'], { role: '' }); // b relays for the human (T2950)
  run(['answer', asked.id, 'Those', '--relayed-by', 'b', '--said', String(ids['ask me first']), '--as', 'human'], { role: 'b' });
  const fact = run(['fact', 'set', 'words.swedish', 'Wanted', '--source', 'chat', '--said', `${ids['make it Swedish']},${ids['ask me first']}`, '--as', 'b'], { role: 'b' });
  const show = (n) => run(['said', 'show', String(n), '--as', 'b'], { role: 'b' });
  let led = show(ids['make it Swedish']).led_to.join('\n');
  assert.match(led, new RegExp(`${fact.id} words\\.swedish · unchanged since`));
  assert.match(led, new RegExp(`${task.id} \\w+.*: Swedish labels`));
  run(['fact', 'set', 'words.swedish', 'Done', '--source', 'chat', '--expect', '1', '--as', 'b'], { role: 'b' });
  led = show(ids['make it Swedish']).led_to.join('\n');
  assert.match(led, /changed since \(version 1, now 2\)/);
  const answered = show(ids['ask me first']).led_to;
  assert.equal(answered.filter((item) => item.startsWith(`${asked.id} answered`)).length, 1);
  assert.equal(answered.filter((item) => item.startsWith(`${task.id} `)).length, 1);
  run(['said', 'link', String(ids.thanks), '--nothing', 'only thanks', '--as', 'b'], { role: 'b' });
  assert.deepEqual(show(ids.thanks).led_to, ['needs nothing: only thanks']);
  const unlinked = () => run(['said', 'list', '--unlinked', '--as', 'b'], { role: 'b' }).items.map((row) => row.text);
  assert.deepEqual(unlinked(), ['nothing yet']);
  assert.match(raw(['said', 'show', String(ids['nothing yet']), '--as', 'b'], { role: 'b' }).stdout, /Nothing recorded from this yet\./);
  run(['said', 'link', String(ids['nothing yet']), task.id, task.id, '--as', 'b'], { role: 'b' });
  assert.deepEqual(unlinked(), []);
});

test('a wrong number or target refuses the whole command, and other roles neither link nor read', (t) => {
  const { run, raw, say, list, db } = fixture(t);
  say('one');
  const [row] = list().items;
  const refused = (args, role, pattern) => { const r = raw(args, { role }); assert.notEqual(r.status, 0); assert.match(r.stderr, pattern); };
  refused(['add', 'Never made', '--said', `${row.id},999`, '--as', 'b'], 'b', /No entry 999/);
  refused(['said', 'link', String(row.id), 'T999', '--as', 'b'], 'b', /not found/i);
  refused(['said', 'link', String(row.id), '--as', 'b'], 'b', /--nothing/);
  refused(['said', 'link', String(row.id), '--nothing', 'x', '--as', 'a'], 'a', /recorded/);
  refused(['said', 'show', String(row.id), '--as', 'human'], 'a', /recorded/);
  refused(['add', 'Never made', '--said', String(row.id), '--as', 'a'], 'a', /recorded/);
  assert.deepEqual(run(['tasks', '--as', 'human']).items, []);
  run(['said', 'link', String(row.id), '--nothing', 'x', '--as', 'b'], { role: 'b' });
  const direct = new DatabaseSync(db);
  t.after(() => direct.close());
  assert.throws(() => direct.exec('DELETE FROM said_links'), /append-only/);
  assert.throws(() => direct.exec("UPDATE said_links SET ref='y'"), /append-only/);
});

test('a removed text takes the reasons given for needing nothing with it, and a failed link undoes the write', (t) => {
  const { run, raw, say, list, db } = fixture(t);
  say('secret-word-31337');
  const [row] = list().items;
  for (const reason of ['only secret-word-31337', 'again secret-word-31337']) run(['said', 'link', String(row.id), '--nothing', reason, '--as', 'b'], { role: 'b' });
  const direct = new DatabaseSync(db);
  t.after(() => direct.close());
  assert.throws(() => direct.exec("UPDATE said_links SET ref='removed ' || id"), /append-only/);
  run(['said', 'remove', String(row.id), '--as', 'human']);
  const shown = run(['said', 'show', String(row.id), '--as', 'human']).led_to;
  assert.deepEqual(shown, Array(2).fill('needs nothing (the reason was removed with the text)'));
  assert.equal(readFileSync(db).includes('secret-word-31337'), false);
  direct.exec("CREATE TRIGGER no_link BEFORE INSERT ON said_links BEGIN SELECT RAISE(ABORT,'no link today'); END");
  assert.match(raw(['add', 'Never made', '--said', String(row.id), '--as', 'b'], { role: 'b' }).stderr, /no link today/);
  assert.deepEqual(run(['tasks', '--as', 'human']).items, []);
});

test('answers a human gave with no relay, and notes said to carry words, are listed beside what was said', (t) => {
  const { run, say, list, raw } = fixture(t);
  const task = run(['add', 'Pick a colour', '--as', 'a']);
  say('first words', 'b');
  const own = run(['ask-human', task.id, 'Which colour?', '--for', 'human', '--as', 'a']);
  run(['answer', own.id, 'the blue one', '--as', 'human']);
  const relayed = run(['ask-human', task.id, 'Which size?', '--for', 'human', '--seen-notes', '--as', 'a']);
  run(['answer', relayed.id, 'the small one', '--as', 'human', '--relayed-by', 'b']);
  run(['note', task.id, 'under the second picture: rounder', '--words', '--as', 'a']);
  run(['note', task.id, 'an ordinary note', '--as', 'a']);
  // A note on closed work leaves no mark behind, only what the event itself says.
  const closed = run(['add', 'Old work', '--as', 'a']);
  run(['drop', closed.id, 'not needed', '--as', 'a']);
  run(['note', closed.id, 'late words', '--words', '--as', 'a']);
  const rows = list().items;
  assert.deepEqual(rows.map((row) => row.text), ['first words', 'the blue one', 'under the second picture: rounder', 'late words']);
  assert.deepEqual(rows.slice(1).map((row) => [row.source, row.id, row.task_id]), [['answer', undefined, task.id], ['note', undefined, task.id], ['note', undefined, closed.id]]);
  assert.deepEqual(list(['--unlinked']).items.map((row) => row.text), ['first words']);
  assert.deepEqual(list(['--search', 'blue']).items.map((row) => row.ref), [own.id]);
  // The limit counts each kind by itself.
  const limited = list(['--limit', '1']);
  assert.deepEqual(limited.items.map((row) => row.text), ['first words', 'late words']);
  assert.equal(limited.has_more, true);
  const shown = raw(['said', 'list', '--as', 'human']).stdout;
  assert.ok(shown.includes(`answered ${own.id} (${task.id}), not through a chat:\n  the blue one`), shown);
  assert.ok(shown.includes(`words noted by a on ${task.id}:\n  under the second picture: rounder`), shown);
});

test("'said browse' needs a terminal and says what to use without one", (t) => {
  const { raw, spooled, list } = fixture(t);
  const r = raw(['said', 'browse', '--as', 'human'], { input: 'not a message' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /needs a terminal.*said list.*said show/);
  assert.deepEqual([spooled(), list().items], [[], []]);
});

test('the browsing view walks, filters and opens, and prints nothing that moves the cursor', async (t) => {
  const { run, say, db } = fixture(t);
  const task = run(['add', 'Pick a colour', '--body', 'smithable/example#12', '--as', 'a']);
  say('older words about colour', 'b', ['--re', task.id]);
  say('newer \u001b[2Jwords​ about size\nsecond line', 'b');
  run(['said', 'link', '2', '--nothing', 'thanks only', '--as', 'human']);
  const { Store } = await import('../dist/storage.js');
  const { browseItems, detailOf, firstView, matching, press, screen } = await import('../dist/said-browse.js');
  const store = new Store(db, 'human', { readonly: true });
  t.after(() => store.close());
  store.use('team');
  const items = browseItems(store);
  assert.deepEqual(items.map((item) => [item.ref, item.who, item.summary]), [['#2', 'b', 'needs nothing'], ['#1', 'b', '1 link']]);
  const key = (view, name, input, count = items.length) => press(view, input, { name }, count, 5);
  let view = key(firstView(), 'down');
  assert.equal(view.selected, 1);
  assert.equal(key(view, 'down').selected, 1);
  const first = screen(view, items, detailOf(store, items[1]), () => '…', 100, 30);
  assert.match(first.lines.join('\n'), /> #1 /);
  assert.match(first.lines.join('\n'), /Led to:\n {2}T\d+ open.*Pick a colour\n {4}smithable\/example#12 …/);
  const newest = screen(firstView(), items, detailOf(store, items[0]), () => '…', 60, 20).lines;
  assert.ok(newest.every((line) => !/[\p{Cc}\p{Cf}]/u.test(line) && [...line].length <= 60), JSON.stringify(newest));
  assert.match(newest.join('\n'), /needs nothing: thanks only/);
  view = key(firstView(), undefined, 's');
  for (const char of 'ize') view = key(view, undefined, char);
  assert.deepEqual(matching(items, view.filter).map((item) => item.ref), ['#2']);
  view = key(view, 'return', '\r', 1);
  assert.equal(view.open, true);
  const open = screen({ ...view, scroll: 99 }, items.slice(0, 1), detailOf(store, items[0]), () => 'unknown', 60, 4);
  assert.equal(open.lines.length, 4);
  assert.ok(open.view.scroll < 99);
  view = key(open.view, 'escape', undefined, 1);
  assert.deepEqual([view.open, view.quit, view.filter], [false, false, 'size']);
  view = key(view, 'escape', undefined, 1);
  assert.deepEqual([view.filter, view.quit], ['', false]);
  assert.equal(key(view, 'escape').quit, true);
  assert.equal(press(view, '\u0003', { name: 'c', ctrl: true }, 2, 5).quit, true);
  // One very long line wraps in time that grows with its length, not its square.
  const long = { title: 'long', text: 'word '.repeat(200_000), pulls: [], led: () => [] };
  const began = Date.now();
  assert.equal(screen({ ...firstView(), open: true }, items, long, () => '', 60, 5).lines.length, 5);
  assert.ok(Date.now() - began < 3000);
});

test('inputs of one time are cut by the limit in the order their events were written', (t) => {
  const { run, list, db } = fixture(t);
  const task = run(['add', 'Pick a colour', '--as', 'a']);
  for (const text of ['written first', 'written second', 'written third']) run(['note', task.id, text, '--words', '--as', 'a']);
  const store = new DatabaseSync(db);
  // Events are append-only; this scratch database lifts that to set the times.
  store.exec('DROP TRIGGER immutable_events_update');
  store.exec("UPDATE events SET created_at='2026-01-01T00:00:00.000Z' WHERE entity='task' AND action='note'");
  store.close();
  assert.deepEqual(list(['--limit', '2']).items.map((row) => row.text), ['written second', 'written third']);
});

test("'said browse' lets an entry rest before asking about it, also after a lookup for another one", { timeout: 60_000 }, async (t) => {
  const { dir, db, run, say } = fixture(t);
  for (const n of [11, 12]) say(`words about smithable/example#${n}`, 'b', ['--re', run(['add', `Look at smithable/example#${n}`, '--as', 'a']).id]);
  // A gh that records each question and answers when the test lets it.
  const asked = join(dir, 'asked'), answer = join(dir, 'answer');
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$(date +%s%3N) $*" >> '${asked}'\nwhile [ ! -e '${answer}' ]; do sleep 0.02; done\necho '{"state":"OPEN"}'\n`, { mode: 0o755 });
  const input = new PassThrough(), output = new PassThrough();
  Object.assign(input, { isTTY: true, isRaw: false, setRawMode() {} });
  Object.assign(output, { isTTY: true, columns: 100, rows: 30 });
  output.resume();
  const before = { PATH: process.env.PATH, stdin: Object.getOwnPropertyDescriptor(process, 'stdin'), stdout: Object.getOwnPropertyDescriptor(process, 'stdout') };
  const { Store } = await import('../dist/storage.js');
  const { browseSaid } = await import('../dist/said-browse.js');
  const store = new Store(db, 'human', { readonly: true });
  t.after(() => store.close());
  store.use('team');
  const questions = () => existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n') : [];
  const until = async (done) => { for (let i = 0; i < 1000 && !done(); i++) await delay(10); assert.ok(done(), questions().join(' | ')); };
  let browsing;
  try {
    process.env.PATH = `${dir}:${before.PATH}`;
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    Object.defineProperty(process, 'stdout', { value: output, configurable: true });
    browsing = browseSaid(store);
    await until(() => questions().length === 1);
    const moved = Date.now();
    input.write('\u001b[B');
    await delay(20);
    writeFileSync(answer, '');
    await until(() => questions().length === 2);
    const waited = Number(questions()[1].split(' ')[0]) - moved;
    assert.ok(waited >= 240, `asked ${waited} ms after the cursor moved`);
    assert.match(questions()[1], /\b11\b/);
  } finally {
    input.end();
    await browsing;
    process.env.PATH = before.PATH;
    Object.defineProperty(process, 'stdin', before.stdin);
    Object.defineProperty(process, 'stdout', before.stdout);
  }
});

/** Every file beside the database, searched for a text. */
function filesWithout(dir, secret) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isFile()) assert.equal(readFileSync(path).includes(secret), false, name);
  }
}

test('a human removes an answer: from every place sassato wrote it, and nowhere else', (t) => {
  const { raw, run, db, dir } = fixture(t);
  const secret = 'zebrapassword' + 'k4'.repeat(30);
  const task = run(['add', 'a task', '--as', 'a']).id;
  const asked = run(['ask-human', task, 'Which value?', '--for', 'human', '--as', 'a']).id;
  run(['answer', asked, `use "${secret}"\nplease`, '--as', 'human', '--relayed-by', 'b']);
  run(['note', task, `copied by hand: use "${secret}"\nplease`, '--as', 'a']);
  const events = () => { const d = new DatabaseSync(db, { readOnly: true }); try { return d.prepare('SELECT id,entity,action,detail FROM events ORDER BY id').all(); } finally { d.close(); } };
  const before = events(), copy = before.find((e) => e.action === 'note');
  for (const role of ['a', 'b']) assert.notEqual(raw(['said', 'remove', asked, '--as', 'human'], { role }).status, 0, role);
  assert.equal(raw(['said', 'remove', asked, '--as', 'b']).status, 3);

  const removed = run(['said', 'remove', asked, '--as', 'human']);
  assert.match(removed.text, /^Removed by human at \d{4}-/);
  assert.equal(removed.file_cleared, true);
  assert.deepEqual(removed.copies, [`E${copy.id}`]);
  const after = events();
  const changed = before.filter((e, i) => e.detail !== after[i].detail);
  assert.deepEqual(changed.map((e) => `${e.entity} ${e.action}`).sort(), ['message sent', 'question answered', 'task blocker-resolved', 'task human-answered']);
  assert.deepEqual(after.filter((e) => e.detail.includes(secret)).map((e) => e.id), [copy.id]);
  assert.equal(after.at(-1).action, 'text-removed');
  assert.deepEqual(JSON.parse(after.at(-1).detail), { ref: asked });
  assert.equal(run(['show', task]).questions[0].answer, removed.text);
  assert.equal(run(['said', 'list', '--as', 'human']).items.length, 0);
  assert.equal(raw(['inbox', '--as', 'a']).stdout.includes(secret), false);

  const count = events().length;
  const again = run(['said', 'remove', asked, '--as', 'human']);
  assert.deepEqual([again.text, events().length], [removed.text, count]);
  const noted = run(['said', 'remove', `E${copy.id}`, '--as', 'human']);
  assert.deepEqual(noted.copies, []);
  filesWithout(dir, secret);
  assert.equal(raw(['search', 'zebrapassword*', '--prefix']).stdout.includes(secret.slice(0, 20)), false);
  const text = raw(['said', 'remove', asked, '--as', 'human']).stdout;
  assert.match(text, /decision itself is gone/);
  assert.match(text, /Not reached: facts/);
});

test('what said list showed shows the line; a rule answer is replaced too; one removal opens no other question', (t) => {
  const { raw, run, list, db, dir } = fixture(t);
  const secret = 'okapipassword' + 'm3'.repeat(30);
  const task = run(['add', 'a task', '--as', 'a']).id;
  const other = run(['ask-human', task, 'Another value?', '--for', 'human', '--as', 'a']).id;
  run(['answer', other, 'the green one', '--as', 'human']);
  const proposal = run(['rule', 'propose', 'decisions.test', 'Say little.', '--for', 'human', '--as', 'a']);
  run(['answer', proposal.question_id, `reject: it held ${secret}`, '--as', 'human']);
  run(['note', task, `under the picture: ${secret}`, '--words', '--as', 'a']);
  const note = list().items.find((row) => row.source === 'note').ref;

  const removed = run(['said', 'remove', proposal.question_id, '--as', 'human']);
  assert.equal(removed.rule, proposal.id);
  assert.match(raw(['said', 'remove', proposal.question_id, '--as', 'human']).stdout, new RegExp(`Exported rule text \\(${proposal.id}\\) is not changed`));
  run(['said', 'remove', note, '--as', 'human']);
  assert.deepEqual(list().items.map((row) => row.text.replace(/ at .*/, '')), ['the green one', 'Removed by human', 'Removed by human']);
  filesWithout(dir, secret);

  const direct = new DatabaseSync(db);
  t.after(() => direct.close());
  assert.equal(direct.prepare('SELECT decision FROM rule_proposals').get().decision, removed.text);
  assert.equal(JSON.parse(direct.prepare("SELECT detail FROM events WHERE entity='rule-proposal' AND action='rejected'").get().detail).decision, removed.text);
  for (const [path, where] of [
    ['$.answer', `entity='question' AND action='answered' AND entity_id='${other}'`],
    ['$.body', `entity='message' AND json_extract(detail,'$.answer')='${other}'`],
    ['$.decision', "entity='rule-proposal' AND action='proposed'"],
    ['$.key', "entity='rule-proposal' AND action='rejected'"],
  ]) assert.throws(() => direct.exec(`UPDATE events SET detail=json_replace(detail,'${path}','${removed.text}') WHERE ${where}`), /append-only/, path);
  // A decision of the same proposal that is not the removed answer stays.
  direct.exec("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) SELECT workspace_id,entity,entity_id,actor,action,json_set(detail,'$.decision','another decision'),created_at FROM events WHERE entity='rule-proposal' AND action='rejected'");
  assert.throws(() => direct.exec(`UPDATE events SET detail=json_replace(detail,'$.decision','${removed.text}') WHERE json_extract(detail,'$.decision')='another decision'`), /append-only/);
  // Nor does another note on the question's blocker.
  direct.exec("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) SELECT workspace_id,entity,entity_id,actor,action,json_set(detail,'$.note','another note'),created_at FROM events WHERE action='blocker-resolved' ORDER BY id DESC LIMIT 1");
  const note2 = direct.prepare("SELECT detail FROM events WHERE json_extract(detail,'$.note')='another note'").get();
  const asked2 = direct.prepare('SELECT q.id FROM questions q WHERE ? = \'B\' || q.blocker_id').get(JSON.parse(note2.detail).blocker).id;
  assert.equal(`H${asked2}`, proposal.question_id);
  assert.throws(() => direct.exec(`UPDATE events SET detail=json_replace(detail,'$.note','${proposal.question_id}: ${removed.text}') WHERE json_extract(detail,'$.note')='another note'`), /append-only/);
});

test('only a removal opens the history, and only for the removed text', (t) => {
  const { raw, run, db } = fixture(t);
  const task = run(['add', 'a task', '--as', 'a']).id;
  run(['note', task, 'first note', '--as', 'a']);
  run(['note', task, 'second note', '--as', 'a']);
  const asked = run(['ask-human', task, 'Which value?', '--for', 'human', '--as', 'a']).id;
  run(['answer', asked, 'the blue one', '--as', 'human']);
  assert.equal(raw(['said', 'remove', 'E1', '--as', 'human']).status, 3);
  assert.equal(raw(['said', 'remove', 'H99', '--as', 'human']).status, 3);
  const direct = new DatabaseSync(db);
  t.after(() => direct.close());
  const [first, second] = direct.prepare("SELECT id FROM events WHERE action='note' ORDER BY id").all().map((e) => e.id);
  const line = "'Removed by human at now'";
  const replace = (path, where) => `UPDATE events SET detail=json_replace(detail,'${path}',${line}) WHERE ${where}`;
  assert.throws(() => direct.exec(replace('$.note', `id=${first}`)), /append-only/, 'without a removal');
  direct.exec(`INSERT INTO removals(workspace_id,ref,removed_by,removed_at) VALUES(1,'E${first}','human','now')`);
  for (const sql of [
    replace('$.note', `id=${second}`),
    replace('$.answer', "action='answered'"),
    replace('$.note', "action='blocker-resolved'"),
    `UPDATE events SET detail=json_replace(detail,'$.note','other words') WHERE id=${first}`,
    `UPDATE events SET detail=json_replace(detail,'$.note',${line}), actor='b' WHERE id=${first}`,
    `DELETE FROM events WHERE id=${first}`,
    "UPDATE removals SET ref='H1'",
    'DELETE FROM removals',
  ]) assert.throws(() => direct.exec(sql), /append-only/, sql);
  direct.exec(`INSERT INTO removals(workspace_id,ref,removed_by,removed_at) VALUES(1,'${asked}','human','now')`);
  assert.throws(() => direct.exec(replace('$.note', `id=${second}`)), /append-only/, 'a question opens no note');
  direct.exec(replace('$.note', `id=${first}`));
  // A removal's row that something else wrote does not count as done while the text is there.
  assert.equal(run(['said', 'remove', asked, '--as', 'human']).text, 'Removed by human at now');
  assert.equal(direct.prepare('SELECT answer FROM questions').get().answer, 'Removed by human at now');
  // The note's search document, left behind by the direct update above, is written anew by a removal.
  run(['said', 'remove', `E${first}`, '--as', 'human']);
  assert.equal(direct.prepare("SELECT count(*) AS n FROM documents WHERE body LIKE '%first note%' AND type='event'").get().n, 0);
});

test('a backup made before removals restores, migrates, and its answer can then be removed', (t) => {
  const { run, raw, db, dir } = fixture(t);
  const task = run(['add', 'a task', '--as', 'a']).id;
  const asked = run(['ask-human', task, 'Which value?', '--for', 'human', '--as', 'a']).id;
  run(['answer', asked, 'the yellow submarine', '--as', 'human']);
  const backup = join(dir, 'backup.db'), restored = join(dir, 'restored.db');
  run(['backup', backup, '--as', 'human']);
  const old = new DatabaseSync(backup);
  old.exec(`${stripRemovalsSql}PRAGMA user_version=25;`);
  old.close();
  const sassato = (file, args) => spawnSync(process.execPath, [bin, '--db', file, '--workspace', 'team', ...args], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '' } });
  const made = sassato(restored, ['restore', backup, '--as', 'human']);
  assert.equal(made.status, 0, made.stderr);
  const removed = sassato(restored, ['said', 'remove', asked, '--as', 'human']);
  assert.equal(removed.status, 0, removed.stderr);
  const check = new DatabaseSync(restored, { readOnly: true });
  t.after(() => check.close());
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.match(check.prepare('SELECT answer FROM questions').get().answer, /^Removed by human at /);
  assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(raw(['show', task]).stdout.includes('yellow submarine'), true);
});

test('a question document keeps its question when the answer goes, asked here or imported', () => {
  assert.equal(withoutAnswer('{"options":[],"answer":"yes"}', 'yes', 'gone'), '{"options":[],"answer":"gone"}');
  assert.equal(withoutAnswer('Say yes or no?\nyes', 'yes', 'gone'), 'Say yes or no?\ngone');
  assert.equal(withoutAnswer('{"answer":"a","more":"b"}', '{"answer":"a","more":"b"}', 'gone'), 'gone');
  assert.equal(withoutAnswer('{"answer":"a","more":"b"}\n', '{"answer":"a","more":"b"}', 'gone'), 'gone');
  assert.equal(withoutAnswer('yes, then more', 'yes', 'gone'), 'gone, then more');
  assert.equal(withoutAnswer('Say yes or no?\nyes\n', 'yes', 'gone'), 'Say yes or no?\ngone\n');
});

test('a reason that quotes a removed answer is named among its copies', (t) => {
  const { run, say } = fixture(t);
  const task = run(['add', 'a task', '--as', 'a']).id;
  const asked = run(['ask-human', task, 'Which value?', '--for', 'human', '--as', 'a']).id;
  run(['answer', asked, 'the quite long answer', '--as', 'human']);
  say('words that need nothing');
  run(['said', 'link', '1', '--nothing', 'it repeats the quite long answer', '--as', 'human']);
  assert.deepEqual(run(['said', 'remove', asked, '--as', 'human']).copies, ['the reason on said 1']);
});
