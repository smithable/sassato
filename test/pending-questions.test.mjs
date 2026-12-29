import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Every text and key here is made up; the key is put together so that no scanner takes the file for a leak.
const KEY = ['sk', 'ant', 'api03', 'Zz9'.repeat(12)].join('-');
const bin = resolve('bin/sassato.js');

/** Two workspaces, two humans and two viewers: a question for each human, and a task for the first. */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-pending-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '' } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const ask = (title, priority, question, args, options) => {
    const task = run(['add', title, '--priority', String(priority), '--as', 'b'], { role: 'b', ...options });
    return run(['ask-human', task.id, question, ...args, '--as', 'b'], { role: 'b', ...options });
  };
  const grant = (value, args = ['--as', 'human'], options) => raw(['workspace', 'set', '--question-viewers', typeof value === 'string' ? value : JSON.stringify(value), ...args], options);
  const read = (as, who, options) => raw(['pending-questions', ...(who ? ['--for', who] : []), '--json', '--as', as], options);
  for (const workspace of ['team', 'other']) {
    run(['init'], { workspace });
    run(['role', 'set', 'second', '--kind', 'human', '--as', 'human'], { workspace });
    for (const viewer of ['eye', 'ear']) run(['role', 'set', viewer, '--viewer', '--as', 'human'], { workspace });
  }
  return { db, raw, run, ask, grant, read };
}
const refused = (r, text) => { assert.equal(r.status, 3, r.stdout + r.stderr); assert.equal(r.stdout, '', text); };

test('refused by default, and only a human gives the grant, to a viewer, for a human', (t) => {
  const { run, ask, grant, read } = fixture(t);
  ask('Paint the shed', 10, 'Which colour?', ['--for', 'human']);
  for (const as of ['eye', 'ear', 'a', 'b', 'human']) refused(read(as, 'human'), as);
  for (const options of [{ role: 'b' }, { role: 'eye' }]) {
    assert.notEqual(grant({ eye: ['human'] }, ['--as', 'b'], options).status, 0);
    assert.notEqual(grant({ eye: ['human'] }, ['--as', 'human'], options).status, 0);
    assert.notEqual(grant({ eye: ['human'] }, ['--as', 'eye'], options).status, 0);
  }
  for (const wrong of [{ a: ['human'] }, { human: ['human'] }, { eye: ['a'] }, { eye: ['eye'] }, { eye: ['nobody'] }, { eye: [] }, { eye: 'human' }, { eye: ['human', 'human'] }, { eye: ['*'] }, { '*': ['human'] }, ['eye'], 'eye', 'all'])
    assert.notEqual(grant(wrong).status, 0, JSON.stringify(wrong));
  assert.equal(run(['workspace', 'settings', '--as', 'human']).question_viewers, undefined);
  refused(read('eye', 'human'), 'a refused grant gives nothing');
});

test('a grant holds for one viewer, one human and one workspace, and ends when it is taken back', (t) => {
  const { ask, grant, read, raw } = fixture(t);
  ask('Paint the shed', 10, 'Which colour?', ['--for', 'human']);
  ask('Plant a tree', 10, 'Where should it stand?', ['--for', 'second']);
  ask('Elsewhere', 10, 'A question of the other workspace?', ['--for', 'human'], { workspace: 'other' });
  assert.equal(grant({ eye: ['human'] }).status, 0);
  const seen = JSON.parse(read('eye', 'human').stdout);
  assert.deepEqual(seen.questions.map((q) => q.question), ['Which colour?']);
  refused(read('ear', 'human'), 'another viewer');
  refused(read('eye', 'human', { workspace: 'other' }), 'another workspace');
  // Another human, an agent and a name nobody has are refused in the same words.
  const words = ['second', 'a', 'nobody', 'human,second', '*', 'all', 'constructor'].map((who) => { const r = read('eye', who); refused(r, who); return r.stderr; });
  assert.equal(new Set(words).size, 1, words.join(''));
  for (const role of ['a', 'b']) refused(read('eye', 'human', { role }), `a session of ${role} as the viewer`);
  for (const as of ['a', 'b', 'human']) refused(read(as, 'human'), as);
  assert.equal(read('eye').status, 2, '--for is required');
  for (const more of [['--limit', '5'], ['--untouched'], ['--brief'], ['--all']]) assert.equal(raw(['pending-questions', '--for', 'human', ...more, '--as', 'eye']).status, 2, more[0]);
  // The grant opens nothing else.
  for (const args of [['humans'], ['humans', '--for', 'human'], ['show', 'T1'], ['show', 'H1'], ['answer', 'H1', 'Blue'], ['ask-human', 'T1', 'x'], ['add', 'x'], ['search', 'colour'], ['said', 'page'], ['workspace', 'settings'], ['workspace', 'set', '--question-viewers', 'none']])
    assert.equal(raw([...args, '--as', 'eye']).status, 3, args.join(' '));
  assert.equal(grant('none').status, 0);
  refused(read('eye', 'human'), 'taken back');
});

test('only pending questions, highest task priority first, with the fields a page needs', (t) => {
  const { run, ask, grant, read } = fixture(t);
  ask('Low task', 1, 'Low question?', ['--for', 'human']);
  const high = ask('High task', 80, 'High question?\nSee http://localhost:8765/x', ['--for', 'human', '--options', 'Yes|No', '--recommend', '1', '--command', 'sassato inbox --peek secretcommand']);
  const answered = ask('Answered task', 85, 'Answered question?', ['--for', 'human']);
  run(['answer', answered.id, 'theansweritself', '--as', 'human']);
  run(['add', 'A task that waits on the human', '--for', 'human', '--as', 'b'], { role: 'b' });
  const own = run(['add', 'Old task', '--as', 'human']);
  run(['ask-human', own.id, 'An old question?', '--for', 'human', '--as', 'human']);
  assert.equal(grant({ eye: ['human'] }).status, 0);
  const result = read('eye', 'human'), { for: who, questions } = JSON.parse(result.stdout);
  assert.deepEqual([who, questions.map((q) => [q.question.split('\n')[0], q.asked_by_self])], ['human', [['High question?', false], ['Low question?', false], ['An old question?', true]]]);
  assert.deepEqual(questions[0], { id: high.id, task_id: high.task_id, title: 'High task', withheld: false, question: 'High question?\nSee http://localhost:8765/x', options: ['Yes', 'No'], recommendation: '1', asked_by_self: false, commands: 1 });
  for (const hidden of ['secretcommand', 'theansweritself', 'Answered', 'waits on the human', '"b"']) assert.ok(!result.stdout.includes(hidden), hidden);
});

test('the combined queue stays ordered, scoped, and narrow as questions are withdrawn', (t) => {
  const { db, grant, raw, run } = fixture(t);
  const job = (title, who, priority) => run(['add', title, '--body', 'private task body', '--for', who, '--priority', String(priority), '--as', 'human']);
  const queued = job('Queued work', 'human', 60);
  const secondOnly = job('Second person work', 'second', 70);
  const mixed = job('Work with two questions', 'human', 60);
  const askOn = (task, recipient, question) => run(['ask-human', task.id, question, '--for', recipient, '--as', 'human']);
  const first = askOn(mixed, 'human', 'Which one?');
  const other = askOn(mixed, 'second', 'When?');
  const top = askOn(job('Higher priority', 'human', 80), 'human', 'Ready?');
  const connection = new DatabaseSync(db);
  connection.prepare('UPDATE tasks SET title=?,created_at=? WHERE id=?').run(KEY, '2026-01-01T00:00:00.000Z', Number(queued.id.slice(1)));
  connection.prepare('UPDATE questions SET created_at=? WHERE id=?').run('2026-01-01T00:00:00.000Z', Number(first.id.slice(1)));
  connection.close();
  assert.equal(grant({ eye: ['human'], ear: ['second'] }).status, 0);
  const read = (as, who) => raw(['pending-questions', '--for', who, '--include-tasks', '--json', '--as', as]);
  const items = (as, who) => {
    const r = read(as, who);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /private task body/);
    assert.ok(!r.stdout.includes(KEY));
    return JSON.parse(r.stdout).items;
  };
  assert.deepEqual(items('eye', 'human').map(({ id }) => id), [top.id, first.id, queued.id]);
  assert.deepEqual(items('eye', 'human').at(-1), { kind: 'task', id: queued.id, title: null });
  assert.deepEqual(items('ear', 'second').map(({ id }) => id), [secondOnly.id, other.id]);
  refused(read('eye', 'second'), 'recipient mismatch');
  run(['withdraw', first.id, 'No longer needed', '--as', 'human']);
  assert.deepEqual(items('eye', 'human').map(({ id }) => id), [top.id, queued.id]);
  run(['withdraw', other.id, 'No longer needed', '--as', 'human']);
  assert.deepEqual(items('eye', 'human').filter(({ id }) => id === mixed.id), [{ kind: 'task', id: mixed.id, title: mixed.title }]);
  assert.equal(grant('none').status, 0);
  refused(read('eye', 'human'), 'grant revoked');
});

test('a question that may hold a secret comes without its words', (t) => {
  const { db, ask, grant, read, raw } = fixture(t);
  const one = ask('Key task', 5, 'Is it the right key?', ['--for', 'human', '--options', 'Yes|No']);
  const two = ask('Option task', 4, 'Which one?', ['--for', 'human', '--options', 'This|No']);
  // Asking refuses such a text now; a row from before the patterns knew it is withheld on the way out.
  const open = new DatabaseSync(db);
  open.prepare('UPDATE questions SET question=? WHERE id=?').run(`Is ${KEY} the right key?`, Number(one.id.slice(1)));
  open.prepare('UPDATE questions SET options=? WHERE id=?').run(JSON.stringify([KEY, 'No']), Number(two.id.slice(1)));
  open.close();
  assert.equal(grant({ eye: ['human'] }).status, 0);
  const { questions } = JSON.parse(read('eye', 'human').stdout);
  assert.deepEqual(questions.map((q) => [q.title, q.withheld, q.question, q.options, q.recommendation]), [['Key task', true, null, [], null], ['Option task', true, null, [], null]]);
  assert.ok(!raw(['pending-questions', '--for', 'human', '--as', 'eye']).stdout.includes(KEY));
});

test('the line about how to answer is the workspace\'s own, only when a human sets one', (t) => {
  const { raw, run, ask, grant, read } = fixture(t);
  ask('Paint the shed', 10, 'Which colour?', ['--for', 'human']);
  assert.equal(grant({ eye: ['human'] }).status, 0);
  const line = () => JSON.parse(read('eye', 'human').stdout).answer_line;
  const set = (value, as = 'human') => raw(['workspace', 'set', '--answer-line', value, '--as', as]);
  assert.equal(line(), undefined);
  assert.notEqual(set('Ask an agent.', 'b').status, 0);
  for (const wrong of ['', '   ', 'two\nlines', 'x'.repeat(201)]) assert.notEqual(set(wrong).status, 0, JSON.stringify(wrong));
  assert.equal(line(), undefined);
  assert.equal(set('You answer in the assistant chat.').status, 0);
  assert.equal(line(), 'You answer in the assistant chat.');
  assert.equal(run(['workspace', 'settings', '--as', 'human']).answer_line, 'You answer in the assistant chat.');
  assert.equal(set('none').status, 0);
  assert.equal(line(), undefined);
});

test('a question that names commands says how many a yes may approve, and gives none of their words (T6226)', (t) => {
  const { ask, grant, read, raw } = fixture(t);
  ask('Two things', 10, 'May I do the first?', ['--for', 'human', '--command', "sassato drop T9 'not wanted'", '--command', 'tofu apply $PLAN']);
  assert.equal(grant({ eye: ['human'] }).status, 0);
  const r = read('eye', 'human'); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).questions[0].commands, 2); assert.doesNotMatch(r.stdout, /drop T9|tofu/);
  assert.match(raw(['pending-questions', '--for', 'human', '--as', 'eye']).stdout, /Commands a yes may approve, not shown here: 2\. Read them first: sassato show H\d+/);
});
