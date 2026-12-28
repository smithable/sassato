import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Made up, and put together so that no scanner takes the file for a leak.
const KEY = ['sk', 'ant', 'api03', 'Zz9'.repeat(12)].join('-');
const bin = resolve('bin/sassato.js');

/** Two workspaces, two humans and two viewers in each. */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-waits-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '' } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout); };
  const as = (role, args, options) => run([...args, '--as', role], { role, ...options });
  /** A task of b's that is blocked with these words. */
  const stuck = (title, words, how = ['--kind', 'agent', '--waits-on', 'a'], more = [], options) => {
    const { id } = as('b', ['add', title, ...more], options); as('b', ['take', id], options); as('b', ['block', id, words, ...how], options); return id;
  };
  const set = (flag, value, by = 'human', options) => raw(['workspace', 'set', flag, value, '--as', by], options);
  const read = (role, options) => raw(['waits-page', '--json', '--as', role], options);
  const seen = (role = 'eye') => { const r = read(role); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  for (const workspace of ['team', 'other']) {
    run(['init'], { workspace });
    run(['role', 'set', 'second', '--kind', 'human', '--as', 'human'], { workspace });
    for (const viewer of ['eye', 'ear']) run(['role', 'set', viewer, '--viewer', '--as', 'human'], { workspace });
  }
  return { db, raw, run, as, stuck, set, read, seen };
}
const refused = (r, text) => { assert.equal(r.status, 3, `${text}: ${r.stdout}${r.stderr}`); assert.equal(r.stdout, '', text); };

test('refused until a human names the viewer, for that viewer and workspace only, and again once taken back', (t) => {
  const { run, stuck, set, read, raw } = fixture(t);
  stuck('Paint the shed', 'The key is missing');
  stuck('Elsewhere', 'Words of the other workspace', undefined, [], { workspace: 'other' });
  for (const role of ['eye', 'ear', 'a', 'b', 'human']) refused(read(role), role);
  for (const by of ['a', 'b', 'eye']) assert.notEqual(set('--waits-viewers', 'eye', by).status, 0, by);
  for (const wrong of ['a', 'human', 'nobody', 'eye,a']) assert.notEqual(set('--waits-viewers', wrong).status, 0, wrong);
  assert.equal(run(['workspace', 'settings', '--as', 'human']).waits_viewers, undefined);
  // The other permissions of a viewer do not give this one.
  assert.equal(set('--stats-viewers', 'eye').status, 0); assert.equal(set('--question-viewers', '{"eye":["human"]}').status, 0);
  refused(read('eye'), 'other permissions');
  assert.equal(set('--waits-viewers', 'eye').status, 0);
  const { stdout } = read('eye');
  assert.match(stdout, /The key is missing/); assert.doesNotMatch(stdout, /other workspace/);
  refused(read('ear'), 'another viewer'); refused(read('eye', { workspace: 'other' }), 'another workspace');
  for (const role of ['a', 'b', 'human']) refused(read(role), role);
  refused(read('eye', { role: 'a' }), 'a session of a as the viewer');
  // It opens nothing else.
  for (const args of [['show', 'T1'], ['blockers'], ['humans'], ['note', 'T1', 'x'], ['resolve', 'B1', 'x'], ['workspace', 'set', '--waits-viewers', 'none']]) assert.equal(raw([...args, '--as', 'eye']).status, 3, args.join(' '));
  for (const more of [['--limit', '5'], ['--for', 'human'], ['T1']]) assert.notEqual(raw(['waits-page', ...more, '--as', 'eye']).status, 0, more.join(' '));
  assert.equal(set('--waits-viewers', 'none').status, 0);
  refused(read('eye'), 'taken back');
});

test('each open blocker with its time, what it waits for and its reason; the finished parts are gone', (t) => {
  const { as, stuck, set, seen, raw } = fixture(t);
  assert.equal(set('--waits-viewers', 'eye').status, 0);
  assert.deepEqual(seen(), { tasks: [], more: false, questions: [] });
  const first = as('b', ['add', 'Buy paint']).id, done = as('b', ['add', 'Buy a brush']).id;
  const shed = stuck('Paint the shed', 'The key\nis missing');
  as('b', ['after', shed, first]); as('b', ['after', shed, done]); as('b', ['take', done]); as('b', ['done', done, '--result', 'Bought', '--no-evidence', 'A made-up task']);
  as('b', ['block', shed, 'Rain until Friday', '--kind', 'external', '--waits-on', 'the weather']);
  const long = stuck('Long story', 'word '.repeat(200));
  const free = stuck('Free again', 'Solved soon'); as('b', ['resolve', as('b', ['show', free]).blockers[0].id, 'Solved']);
  as('b', ['add', 'Only open']);
  const { tasks } = seen(), [one, two] = tasks;
  assert.deepEqual(tasks.map((task) => task.id), [shed, long]);
  assert.deepEqual(one.waits.map(({ since, ...rest }) => { assert.ok(Date.parse(since) > Date.now() - 600_000); return rest; }), [
    { role: 'a', question: null, on: null, reason: 'The key is missing', withheld: false },
    { role: null, question: null, on: 'the weather', reason: 'Rain until Friday', withheld: false }]);
  assert.deepEqual(one.after, [first]);
  assert.equal(two.waits[0].reason.length, 300); assert.ok(two.waits[0].reason.endsWith('…'));
  assert.match(raw(['waits-page', '--as', 'eye']).stdout, new RegExp(`${shed} since \\S+ waits for a: The key is missing\\n${shed} since \\S+ waits for the weather: Rain until Friday\\n${shed} waits for ${first}\\n`));
});

test('a question gives its number and no words, and times only of the people this viewer may read', (t) => {
  const { as, stuck, set, read, seen, raw } = fixture(t);
  const ask = (id, words, who) => as('b', ['ask-human', id, words, '--for', who, '--options', 'Redword|Blueword']);
  // The second task waits for both kinds: its question's time stays back, the other's is told.
  const mine = ask(as('b', ['add', 'Choose a colour']).id, 'Which colour?', 'human');
  const other = ask(stuck('Choose a place', 'Rain', ['--kind', 'external', '--waits-on', 'the weather']), 'Which place?', 'second');
  assert.equal(set('--waits-viewers', 'eye').status, 0);
  /** Whose times are told, as data and as text: of the question of human, the rain and the question of second. */
  const told = () => {
    const page = seen(), times = page.tasks.flatMap((task) => task.waits.map((wait) => wait.since !== null));
    const text = raw(['waits-page', '--as', 'eye']).stdout;
    assert.deepEqual([/^T1 since \S+ waits for human to answer/m, /^T2 since \S+ waits for the weather/m, /^T2 since \S+ waits for second to answer/m].map((line) => line.test(text)), times);
    assert.match(text, /^T1 .*waits for human to answer H1$/m); assert.match(text, /^T2 .*waits for second to answer H2$/m); assert.doesNotMatch(text, /null/);
    return [times, page.questions.map((q) => q.id)];
  };
  assert.deepEqual(told(), [[false, true, false], []], 'nobody named');
  assert.equal(set('--question-viewers', '{"eye":["human","second"]}').status, 0);
  assert.deepEqual(told(), [[true, true, true], [mine.id, other.id]], 'both named');
  assert.equal(set('--question-viewers', '{"ear":["human","second"]}').status, 0);
  assert.deepEqual(told(), [[false, true, false], []], 'taken back, and another viewer has them');
  assert.equal(set('--question-viewers', '{"eye":["human"],"ear":["second"]}').status, 0);
  assert.deepEqual(told(), [[true, true, false], [mine.id]], 'one named');
  const { tasks, questions } = seen();
  assert.deepEqual(questions.map((q) => q.id), [mine.id]); assert.ok(Date.parse(questions[0].since) > Date.now() - 600_000);
  assert.deepEqual(tasks.map((task) => task.waits.map(({ role, question, reason }) => [role, question, reason])), [[['human', mine.id, null]], [[null, null, 'Rain'], ['second', other.id, null]]]);
  assert.doesNotMatch(read('eye').stdout, /Which|colour|place|Redword/);
  as('human', ['answer', mine.id, 'Blueword']);
  assert.deepEqual(seen().questions, []);
});

test('the words of a security finding, and those that may hold a secret, are withheld', (t) => {
  const { db, as, stuck, set, read, seen } = fixture(t);
  const area = stuck('Fix the lock', 'The back door opens with any key', ['--kind', 'other', '--waits-on', 'the locksmith'], ['--area', 'security']);
  const marked = stuck('Fix the window', 'The window never closes'); as('b', ['disclose', marked, 'security', 'A way in']);
  // Safe again by a human, as the changes page takes it: here the words stay back all the same.
  as('human', ['disclose', marked, 'safe', 'Read it']);
  const secret = stuck('Key task', 'Placeholder'), named = stuck('Name task', 'Fine words', ['--kind', 'other', '--waits-on', 'somebody']);
  const open = new DatabaseSync(db);
  open.prepare('UPDATE blockers SET body=? WHERE task_id=?').run(`It needs ${KEY}`, Number(secret.slice(1)));
  open.prepare('UPDATE blockers SET waiting_on=? WHERE task_id=?').run(KEY, Number(named.slice(1)));
  open.close();
  assert.equal(set('--waits-viewers', 'eye').status, 0);
  assert.deepEqual(seen().tasks.map((task) => [task.id, ...task.waits.map(({ role, on, reason, withheld }) => [role, on, reason, withheld])]), [
    [area, [null, null, null, true]], [marked, ['a', null, null, true]], [secret, ['a', null, null, true]], [named, [null, null, null, true]]]);
  const { stdout } = read('eye');
  for (const hidden of ['back door', 'locksmith', 'never closes', KEY, 'Fine words']) assert.ok(!stdout.includes(hidden), hidden);
});
