import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { addSchedule } from '../dist/schedules.js';
import { shellCommands } from '../dist/relay-approval.js';
import { Store } from '../dist/storage.js';
import { addTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { stripRelayApprovalSql } from './fixtures/team.mjs';

const cli = resolve('bin/sassato.js');
const iso = offset => new Date(Date.now() + offset).toISOString();
const setModel = ['role', 'set', 'worker', '--model', 'fixture-model'];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-relay-approval-')), db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'team', { roles: [
    { name: 'human', kind: 'human' }, { name: 'other-human', kind: 'human' },
    { name: 'relay', kind: 'agent' }, { name: 'other-relay', kind: 'agent' }, { name: 'worker', kind: 'agent' },
  ] });
  setWorkspaceSettings(s, { human_relays: { human: ['relay', 'other-relay'] }, said_relays: ['relay', 'other-relay'] });
  let sequence = 0;
  const commands = (args, as) => [cli, '--db', db, '--workspace', 'team', '--as', as, '--json', ...args];
  const environment = role => ({ ...process.env, SASSATO_ROLE: role, SASSATO_WORKER_TOKEN: '', SASSATO_WORKER_GENERATION: '' });
  const run = (args, { role = 'relay', as = 'human', input } = {}) =>
    spawnSync(process.execPath, commands(args, as), { encoding: 'utf8', env: environment(role), input, timeout: 20000 });
  const approved = (args, entry, options) => run([...args, '--approved-by-human', String(entry)], options);
  const said = ({ human = 'human', relay = 'relay', words = 'Approved in this chat.', ago = 0, hook = 1 } = {}) =>
    Number(s.run('INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook) VALUES(?,?,?,?,?,?,?,?)',
      s.ws, `approval-${++sequence}`, human, relay, iso(-ago), iso(0), words, hook).lastInsertRowid);
  const audit = () => s.all('SELECT * FROM relay_actions ORDER BY id');
  return { s, dir, db, run, said, approved, audit, commands, environment };
}

test('only a same-relay, fresh, hook-written entry of the human can authorize a command', t => {
  const f = fixture(t);
  assert.equal(f.run(setModel).status, 3);
  for (const entry of [999, f.said({ hook: 0 }), f.said({ ago: 90_000_000 }), f.said({ ago: -60_000 }),
    f.said({ human: 'other-human' }), f.said({ relay: 'other-relay' })]) {
    const result = f.approved(setModel, entry);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /chat-hook entry/);
  }
  const removed = f.said();
  assert.equal(f.run(['said', 'remove', String(removed)], { role: 'human' }).status, 0);
  assert.equal(f.approved(setModel, removed).status, 3);
  assert.equal(f.approved(setModel, f.said(), { role: 'worker' }).status, 4);
  assert.equal(f.approved(setModel, f.said(), { role: 'human' }).status, 3);
  assert.equal(f.approved(['roles'], f.said()).status, 3);
  assert.equal(f.approved(setModel, 'I approve this in my chat.').status, 2);
  assert.deepEqual(f.audit(), []);
  assert.equal(f.s.role('worker').model, null);
});

test('a chat-hook entry permits one exact action and a human can read the command and words', t => {
  const f = fixture(t), words = 'Run the requested model change.';
  for (const [options, input, hook] of [[[], words, 0], [['--from-hook'], JSON.stringify({ prompt: words }), 1]]) {
    const recorded = f.run(['said', ...options], { input });
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.equal(f.s.get('SELECT from_hook FROM said ORDER BY id DESC LIMIT 1').from_hook, hook);
  }
  const entry = Number(f.s.get('SELECT max(id) AS id FROM said').id);
  const run = f.approved(setModel, `#${entry}`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(f.s.role('worker').model, 'fixture-model');
  assert.equal(f.approved([...setModel.slice(0, -1), 'different-model'], entry).status, 4);
  assert.equal(f.approved(setModel, entry).status, 4);
  assert.equal(f.run(['relay-actions']).status, 3);
  const list = JSON.parse(f.run(['relay-actions'], { role: 'human' }).stdout);
  assert.deepEqual(list.map(({ command, relay, words, entry, exit_code }) => ({ command, relay, words, entry, exit_code })), [{
    command: ['sassato', ...f.commands([...setModel, '--approved-by-human', `#${entry}`], 'human').slice(1)],
    relay: 'relay', words, entry, exit_code: 0,
  }]);
  const second = f.said();
  assert.equal(f.approved(['role', 'set'], second).status, 2);
  assert.equal(f.audit().at(-1).exit_code, 2);
  assert.equal(f.approved(setModel, second).status, 4);
  assert.deepEqual(JSON.parse(f.run(['relay-actions'], { role: 'human' }).stdout).map(row => row.entry), [second, entry]);
});

test('concurrent commands racing for an entry can execute only one', async t => {
  const f = fixture(t), entry = f.said();
  const execute = model => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, f.commands(['role', 'set', 'worker', '--model', model, '--approved-by-human', String(entry)], 'human'),
      { env: f.environment('relay'), stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.deepEqual((await Promise.all([execute('first'), execute('second')])).sort(), [0, 4]);
  const [action] = f.audit();
  assert.equal(f.audit().length, 1);
  assert.ok(JSON.parse(action.command).includes(f.s.role('worker').model));
});

test('a failed attempt can retry the same action and every outcome remains in the audit', t => {
  const f = fixture(t), entry = f.said();
  const { id } = addSchedule(f.s, { title: 'Scheduled work', every: 1440, anchor: iso(100_000) });
  const edit = version => ['schedule', 'edit', id, '--expect', version, '--title', 'Approved change'];
  const advance = f.run(['schedule', 'edit', id, '--expect', '1', '--title', 'Intermediate change'], { role: 'human' });
  assert.equal(advance.status, 0, advance.stderr);
  assert.equal(f.approved(edit('1'), entry).status, 4);
  assert.equal(f.approved([...edit('2').slice(0, -1), 'Different change'], entry).status, 4);
  const retry = f.approved(edit('2'), `#${entry}`);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(f.approved(edit('3'), entry).status, 4);
  assert.deepEqual(f.audit().map(row => [row.entry, row.exit_code]), [[entry, 4], [entry, 0]]);
  assert.deepEqual(JSON.parse(f.run(['relay-actions'], { role: 'human' }).stdout).map(row => row.exit_code), [0, 4]);
});

test('named schedules can have different current versions', t => {
  const f = fixture(t);
  const add = title => addSchedule(f.s, { title, every: 1440, anchor: iso(100_000) }).id;
  const first = add('First'), second = add('Second');
  const changed = f.run(['schedule', 'edit', second, '--expect', '1', '--title', 'Earlier update'], { role: 'human' });
  assert.equal(changed.status, 0, changed.stderr);
  const entry = f.said({ words: `Update both ${first} and ${second}.` });
  for (const [id, version] of [[first, '1'], [second, '2']]) {
    const result = f.approved(['schedule', 'edit', id, '--expect', version, '--title', 'Approved change'], entry);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(f.audit().map(row => row.target), [first, second]);
});

test('the same action can run once per target when all used targets appear as full names', t => {
  const f = fixture(t), modelFor = role => ['role', 'set', role, '--model', 'fixture-model'];
  const incomplete = f.said({ words: 'Approve the change on worker and other-worker.' });
  assert.equal(f.approved(modelFor('worker'), incomplete).status, 0);
  assert.equal(f.approved(modelFor('other-relay'), incomplete).status, 4);
  const entry = f.said({ words: 'Apply the model change on worker and other-relay.' });
  assert.equal(f.approved(modelFor('worker'), entry).status, 0);
  assert.equal(f.approved([...modelFor('other-relay').slice(0, -1), 'different-model'], entry).status, 4);
  assert.equal(f.approved(['supervise', 'unblock', 'other-relay', '--reason', 'Fixture'], entry).status, 4);
  const second = f.approved(modelFor('other-relay'), entry);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(f.approved(modelFor('relay'), entry).status, 4);
  assert.equal(f.approved(modelFor('worker'), entry).status, 4);
  assert.equal(f.approved(modelFor('other-relay'), entry).status, 4);
  assert.deepEqual(f.audit().filter(row => row.entry === entry).map(row => [row.target, row.exit_code]),
    [['worker', 0], ['other-relay', 0]]);
  const prefixOnly = f.said({ words: 'Approve other-relay and worker-backup.' });
  assert.equal(f.approved(modelFor('other-relay'), prefixOnly).status, 0);
  assert.equal(f.approved(modelFor('worker'), prefixOnly).status, 4);
});

test('an outcome left unrecorded refuses retries and other targets', t => {
  const f = fixture(t);
  const initial = f.said();
  assert.equal(f.approved(setModel, initial).status, 0);
  const entry = f.said({ words: 'Approve the same change for worker and other-relay.' });
  f.s.run(`INSERT INTO relay_actions(entry,workspace_id,human,relay,command,action,target,invoked_at)
    SELECT ?,workspace_id,human,relay,command,action,target,invoked_at FROM relay_actions WHERE entry=?`, entry, initial);
  assert.equal(f.approved(setModel, entry).status, 4);
  assert.equal(f.approved(['role', 'set', 'other-relay', '--model', 'fixture-model'], entry).status, 4);
  assert.deepEqual(f.audit().filter(row => row.entry === entry).map(row => row.exit_code), [null]);
});

test('a linked fact resolves to the same entry and cannot authorize a replay', t => {
  const f = fixture(t), entry = f.said();
  const linked = f.run(['fact', 'set', 'fixture.approval', 'Linked approval', '--source', 'Recorded chat', '--said', String(entry)], { as: 'relay' });
  assert.equal(linked.status, 0, linked.stderr);
  const key = String(JSON.parse(linked.stdout).id).replace(/^F/, '');
  const result = f.approved(setModel, `F${key}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.approved(setModel, entry).status, 4);
  assert.equal(f.audit()[0].entry, entry);
});

test('a linked answer resolves to its hook source', t => {
  const f = fixture(t), entry = f.said({ words: 'Approved the change.' });
  const asRelay = { role: 'relay', as: 'relay' };
  const task = f.run(['add', 'Fixture request'], asRelay);
  assert.equal(task.status, 0, task.stderr);
  const asked = f.run(['ask-human', JSON.parse(task.stdout).id, 'May the fixture model change?', '--for', 'human'], asRelay);
  assert.equal(asked.status, 0, asked.stderr);
  const answer = f.run(['answer', JSON.parse(asked.stdout).id, 'Approved the change.', '--said', String(entry)]);
  assert.equal(answer.status, 0, answer.stderr);
  const key = String(JSON.parse(answer.stdout).id).replace(/^H/, '');
  const result = f.approved(setModel, `H${key}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.audit()[0].entry, entry);
});

// T3751: one message, several questions, each with its own command.
const relayRole = { role: 'relay', as: 'relay' };
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
/** Asks and returns the H number. */
function ask(f, question, command, seen = []) {
  const task = ok(f.run(['add', `Task for ${question}`], relayRole)).id;
  return ok(f.run(['ask-human', task, question, '--for', 'human', ...(command ? ['--command', command] : []), ...seen], relayRole)).id;
}
const answering = (f, h, entry, words, approves, options) => f.run(['answer', h, words, '--said', String(entry), ...(approves ? ['--approves', approves] : [])], options);
const model = (role, value = 'fixture-model') => ['role', 'set', role, '--model', value];
const line = argv => `sassato ${argv.join(' ')} --as human`;
const status = (f, h) => f.s.get('SELECT status FROM questions WHERE id=?', Number(h.slice(1))).status;

test('a capture marked nonhuman retains audit text without supporting a decision or approval', t => {
  const f = fixture(t), words = 'Yes, use the requested fixture model.', command = line(setModel);
  const question = ask(f, 'Change the fixture model?', command);
  const task = f.s.get('SELECT task_id FROM questions WHERE id=?', Number(question.slice(1))).task_id;

  for (const [metadata, source] of [[{ origin: { kind: 'schedule' } }, 2], [{ isMeta: true }, 1]]) {
    const recorded = f.run(['said', '--from-hook', '--re', `T${task}`], { input: JSON.stringify({ prompt: words, ...metadata }) });
    assert.equal(recorded.status, 0, recorded.stderr);
    const entry = f.s.get('SELECT id, text, from_hook, nonhuman_input, task_id FROM said ORDER BY id DESC LIMIT 1');
    assert.deepEqual({ ...entry }, { id: entry.id, text: words, from_hook: 1, nonhuman_input: source, task_id: null });

    assert.equal(f.run(['said', 'link', String(entry.id), question], relayRole).status, 3);
    for (const approval of [undefined, command]) {
      const result = answering(f, question, entry.id, words, approval);
      assert.equal(result.status, 3, result.stderr);
      assert.equal(status(f, question), 'pending');
    }
    assert.equal(f.approved(setModel, entry.id).status, 3);
  }

  assert.deepEqual(f.s.all('SELECT * FROM said_links'), []);
  assert.deepEqual(f.audit(), []);
  assert.equal(f.s.role('worker').model, null);
});

test('a possible schedule match adds no authority and leaves the existing relay checks in place', t => {
  const f = fixture(t), words = 'Yes, use the fixture model.', command = line(setModel);
  const question = ask(f, 'May the fixture model change?', command);
  addSchedule(f.s, { title: 'Fixture reminder', body: words, every: 1440, anchor: iso(100_000), forRole: 'relay' });

  assert.equal(f.run(['said'], { input: words }).status, 0);
  const manual = f.s.get('SELECT id FROM said ORDER BY id DESC LIMIT 1').id;
  assert.equal(answering(f, question, manual, words, command).status, 3);
  assert.equal(f.approved(setModel, manual).status, 3);

  assert.equal(f.run(['said', '--from-hook'], { input: JSON.stringify({ prompt: words }) }).status, 0);
  const hook = f.s.get('SELECT id, nonhuman_input FROM said ORDER BY id DESC LIMIT 1');
  assert.equal(hook.nonhuman_input, 0);
  assert.equal(ok(f.run(['said', 'show', String(hook.id)], relayRole)).source_label, 'Possible schedule');

  const otherRelay = { role: 'other-relay' };
  assert.equal(answering(f, question, hook.id, words, command, otherRelay).status, 3);
  assert.equal(f.approved(setModel, hook.id, otherRelay).status, 3);
  assert.equal(status(f, question), 'pending');
  assert.deepEqual(f.audit(), []);

  assert.equal(ok(answering(f, question, hook.id, words, command)).answer, words);
  ok(f.approved(setModel, question));
  assert.equal(f.audit()[0].entry, hook.id);
  assert.equal(f.s.role('worker').model, 'fixture-model');
});

test('one message that answers two questions approves the command of each, once, and nothing else (T3751)', t => {
  const f = fixture(t), words = 'H1 yes, and H2 yes too. Also, how is the weather?';
  const first = ask(f, 'Change the worker?', line(model('worker'))), second = ask(f, 'Change the other relay?', line(model('other-relay')));
  const entry = f.said({ words });
  assert.equal(ok(answering(f, first, entry, words, line(model('worker')))).answer, words);
  assert.equal(ok(answering(f, second, entry, `${words} -- meaning: yes to H2`, `sas ${model('other-relay').join(' ')}`)).answer, `${words} -- meaning: yes to H2`);
  assert.equal(f.approved(model('worker', 'unnamed'), first).status, 4);
  ok(f.approved(model('worker'), first));
  ok(f.approved(model('other-relay'), second));
  const third = f.approved(model('relay'), second);
  assert.equal(third.status, 4);
  assert.match(third.stderr, /The answer to H2 approves another command/);
  assert.doesNotMatch(third.stderr, /fixture-model/);
  for (const reference of [first, second, entry, `${first}#${entry}`]) assert.equal(f.approved(model('worker'), reference).status, 4, String(reference));
  assert.match(f.approved(model('worker'), first).stderr, /already been run on his answer to H1/);
  assert.equal(f.approved(model('relay'), entry).status, 4);
  assert.equal(f.s.role('relay').model, null);
  const list = JSON.parse(f.run(['relay-actions'], { role: 'human' }).stdout);
  assert.deepEqual(list.map(row => [row.question, row.entry, row.exit_code]), [[second, entry, 0], [first, entry, 0]]);
  const shown = spawnSync(process.execPath, [cli, '--db', f.db, '--workspace', 'team', '--as', 'human', 'relay-actions'], { encoding: 'utf8', env: f.environment('human') });
  assert.match(shown.stdout, new RegExp(`#${entry} \\(${second}\\)`));
});

test('the same command is not run twice from another directory, through another question or after a plain approval (T3751)', t => {
  const f = fixture(t), command = line(model('worker'));
  const asked = [['Change the worker?', command], ['And the model?', command], ['One more?', line(model('relay'))]].map(([q, c]) => [ask(f, q, c), c]);
  const entry = f.said({ words: 'yes to all' });
  for (const [h, c] of asked) ok(answering(f, h, entry, 'yes to all', c));
  const [first, second, third] = asked.map(([h]) => h);
  ok(f.approved(model('worker'), first));
  const elsewhere = spawnSync(process.execPath, [...f.commands([...model('worker'), '--approved-by-human', first], 'human')], { cwd: f.dir, encoding: 'utf8', env: f.environment('relay') });
  assert.equal(elsewhere.status, 4, elsewhere.stderr);
  assert.equal(f.approved(model('worker'), second).status, 4);
  ok(f.approved(model('relay'), third));
  const other = fixture(t), h = ask(other, 'Change the worker?', command), plain = other.said({ words: 'yes' });
  ok(answering(other, h, plain, 'yes', command));
  ok(other.approved(model('worker'), plain));
  assert.equal(other.approved(model('worker'), h).status, 4);
});

test('unsupported command options are diagnosed before asking without revealing values (T3810)', t => {
  const f = fixture(t);
  const known = line(model('worker', 'private-value'));
  for (const command of [known + ' --future=private-option', known + ' --reason private-option',
    known + ' && sas workspace set --future private-option']) {
    const result = f.run(['ask-human', '--new', 'Synthetic ask', 'Apply changes?', '--for', 'human', '--command', command], relayRole);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /unsupported flags|does not apply/);
    assert.doesNotMatch(result.stderr + result.stdout, /private-value|private-option/);
  }
  for (const table of ['questions', 'tasks', 'blockers']) assert.equal(f.s.get('SELECT count(*) n FROM ' + table).n, 0);
});

test('unsupported recorded and supplied commands differ from a mismatch, with no partial approvals (T3810)', t => {
  const f = fixture(t), words = 'Approved in this chat.', known = line(model('worker', 'private-value'));
  const question = ask(f, 'Change the worker?', known), entry = f.said({ words });
  const unsupported = known + ' --future=private-option';
  const snapshot = () => [
    f.s.all('SELECT * FROM questions'), f.s.all('SELECT * FROM blockers'), f.s.all('SELECT * FROM said_links'),
    f.s.all("SELECT * FROM events WHERE entity='question' AND action IN ('answered','approves')"), f.audit(),
  ];
  for (const [recorded, supplied, why] of [
    [unsupported, unsupported, /this build cannot read.*recorded on H1/i],
    [known + ' && ' + unsupported, known, /recorded on H1/],
    [known + ' --reason private-option', known, /recorded on H1/],
    [known, known + ' && ' + unsupported, /given with --approves/],
    [known, known + ' && sas role set worker --model "$VALUE"', /only commands that H1 named/],
    [known, line(model('worker', 'private-other')), /only commands that H1 named/],
  ]) {
    // Older versions accepted commands without checking them. Seed their stored text directly.
    f.s.run('UPDATE questions SET command=? WHERE id=1', recorded);
    const before = snapshot(), result = answering(f, question, entry, words, supplied);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, why);
    assert.doesNotMatch(result.stderr + result.stdout, /private-value|private-option|private-other/);
    assert.deepEqual(snapshot(), before);
  }
  // An old question recognizable by the current parser needs no stored parser version.
  ok(answering(f, question, entry, words, known));
  assert.equal(status(f, question), 'answered');
});

test('one yes approves each command given with its own --command and --approves, once, and no other (T6226)', t => {
  const f = fixture(t), both = [line(model('worker')), line(model('other-relay'))], each = (flag, lines) => lines.flatMap(l => [flag, l]);
  const asked = ok(f.run(['ask-human', '--new', 'Two models', 'Change both?', '--for', 'human', ...each('--command', both)], { as: 'relay' }));
  const shown = spawnSync(process.execPath, [cli, '--db', f.db, '--workspace', 'team', '--as', 'human', 'humans', '--for', 'human'], { encoding: 'utf8', env: f.environment('human') }).stdout;
  assert.ok(shown.includes(`  Command:\n${both.join('\n')}\n`), 'each on its line, as recorded, so that a copy is the same command');
  const entry = f.said({ words: 'yes' }), answered = ok(f.run(['answer', asked.id, 'yes', '--said', String(entry), ...each('--approves', both)]));
  assert.equal(answered.warnings, undefined);
  for (const role of ['worker', 'other-relay']) { ok(f.approved(model(role), asked.id)); assert.match(f.approved(model(role), asked.id).stderr, /already been run/); }
  assert.match(f.approved(model('relay'), asked.id).stderr, /approves another command/);
  assert.equal(f.s.role('relay').model, null);
  const open = f.run(['ask-human', '--new', 'Open quote', 'Change both again?', '--for', 'human', '--command', "sassato role set worker --model 'x", '--command', both[1]], { as: 'relay' });
  assert.equal(open.status, 2); assert.match(open.stderr, /must be a whole command/);
});

test('a relay is told which commands of the question its recorded answer does not approve (T6226)', t => {
  const f = fixture(t), both = [line(model('worker')), line(model('other-relay'))], h = ask(f, 'Change these two?', both.join('\n')), entry = f.said({ words: 'yes' });
  const answered = ok(answering(f, h, entry, 'yes', both[0]));
  assert.match(answered.warnings.join(), /H1 named a command this answer does not approve \(command 2 of 2, role set other-relay\)/);
  assert.match(f.approved(model('other-relay'), h).stderr, /approves another command/);
});

test('two commands on one role are told apart by their place in the question, without their values (T6279)', t => {
  const f = fixture(t), both = [line(model('worker', 'first-model')), line(['role', 'set', 'worker', '--effort', 'high'])];
  const h = ask(f, 'Change these two?', both.join('\n')), entry = f.said({ words: 'the first' });
  const warnings = ok(answering(f, h, entry, 'the first', both[0])).warnings.join();
  assert.match(warnings, /\(command 2 of 2, role set worker\)/);
  assert.doesNotMatch(warnings, /high|first-model/);
  // Another program with the same words is not taken for it.
  const other = ask(f, 'And these?', [`echo ${both[1].replace(/^sassato /, '')}`, ...both].join('\n')), yes = f.said({ words: 'the first again' });
  assert.match(ok(answering(f, other, yes, 'the first again', both[0])).warnings.join(), /\(command 3 of 3, role set worker\)/);
});

test('an answer approves some of several commands, and a failed one may be tried again (T3751)', t => {
  const f = fixture(t), add = title => addSchedule(f.s, { title, every: 1440, anchor: iso(100_000) }).id;
  const ids = [add('First'), add('Second'), add('Third')], edit = (id, version) => ['schedule', 'edit', id, '--expect', version, '--title', 'Taken over'];
  const all = ids.map(id => `sassato schedule edit ${id} --expect 1 --title 'Taken over'`);
  const h = ask(f, 'Take over these?', all.join(' && ')), entry = f.said({ words: 'the first two' });
  ok(answering(f, h, entry, 'the first two', all.slice(0, 2).join('\n')));
  assert.equal(f.approved(edit(ids[0], '7'), h).status, 4);
  ok(f.approved(edit(ids[0], '1'), h));
  ok(f.approved(edit(ids[1], '1'), h));
  assert.match(f.approved(edit(ids[2], '1'), h).stderr, /approves another command/);
  assert.deepEqual(f.audit().map(row => row.exit_code), [4, 0, 0]);
});

test('a Gemini reconciliation approval binds the claim version on the question, answer and invocation', t => {
  const f = fixture(t), words = 'Approve the fixture claim reconciliation.';
  const reconcile = version => ['gemini-review', 'reconcile', 'worker', 'T81', 'E91', '--expect', version, '--ref', 'T82'];
  const exact = line(reconcile('3')), other = reconcile('4');
  const question = ask(f, 'Reconcile the synthetic claim?', exact), entry = f.said({ words });
  const answer = answering(f, question, entry, words, line(other));
  assert.equal(answer.status, 4);
  assert.match(answer.stderr, /only commands that H1 named/);
  assert.equal(status(f, question), 'pending');
  assert.deepEqual(f.s.all('SELECT * FROM said_links'), []);
  ok(answering(f, question, entry, words, exact));
  const action = f.approved(other, question);
  assert.equal(action.status, 4);
  assert.match(action.stderr, /requires the exact command approved/);
  assert.deepEqual(f.audit(), []);
});

test('an answer that says nothing of approval, or a message linked later, approves no more than the entry (T3751)', t => {
  const f = fixture(t), roles = ['worker', 'other-relay', 'relay'];
  const [no, silent, old] = roles.map(role => ask(f, `Change ${role}?`, line(model(role)))), entry = f.said({ words: 'no to the first, the second maybe' });
  for (const h of [no, silent]) ok(answering(f, h, entry, 'no to the first, the second maybe'));
  ok(f.approved(model('worker', 'own-limit'), entry));
  assert.equal(f.approved(model('worker'), no).status, 4);
  assert.equal(f.approved(model('other-relay'), silent).status, 4);
  // Answered and approved through one message, the question gives nothing through another.
  const then = f.said({ words: 'yes' });
  ok(answering(f, old, then, 'yes', line(model('relay'))));
  const newer = f.said({ words: 'ok' });
  ok(f.run(['said', 'link', String(newer), old], relayRole));
  ok(f.approved(model('worker', 'other'), newer));
  assert.equal(f.approved(model('relay'), `${old}#${newer}`).status, 4);
  ok(f.approved(model('relay'), `${old}#${then}`));
});

test('an approval of a plain role set does not cover the one for the next start, nor the other way round (T4672)', t => {
  const f = fixture(t), plain = model('worker'), later = [...plain, '--at-next-start'], words = 'Yes, that one.';
  for (const [asked, other] of [[plain, later], [later, plain]]) {
    const h = ask(f, `Run it (${asked.length})?`, line(asked)), entry = f.said({ words });
    ok(answering(f, h, entry, words, line(asked)));
    const result = f.approved(other, h);
    assert.notEqual(result.status, 0, result.stdout);
    assert.doesNotMatch(result.stderr, /no supervised generation/);
    assert.equal(f.s.role('worker').model, null);
    if (asked === later) assert.match(f.approved(later, h).stderr, /no supervised generation/, 'the approval is taken, the command then finds nothing to wait for');
  }
});

test('--approves is refused, and the question stays open, when anything about it is unclear (T3751)', t => {
  const f = fixture(t), command = line(model('worker')), h = ask(f, 'Change the worker? Not `sassato role set relay --model x`.', command);
  const prose = ask(f, `Permission for tonight, please:\n${line(model('relay'))}`, undefined, ['--no-command', '--seen', h]), entry = f.said({ words: 'yes to both' }), say = 'yes to both';
  const late = ask(f, 'Asked after the message?', line(model('other-relay')), ['--seen', `${h},${prose}`]);
  for (const [question, number, words, approves, options, reason] of [
    [h, entry, 'yes', command, {}, /whole message/],
    [h, entry, `${say} and more`, command, {}, /whole message/],
    [h, entry, say, 'sassato role set relay --model x', {}, /only commands that H1 named/],
    [h, entry, say, `${command} && sassato role set relay --model x`, {}, /only commands that H1 named/],
    [h, entry, say, `${command} | cat`, {}, /only commands that H1 named/],
    [prose, entry, say, command, {}, /asked without --command/],
    [late, entry, say, command, {}, /asked after entry/],
    [h, `${entry},${f.said()}`, say, command, {}, /the one message/],
    [h, f.said({ words: say, relay: 'other-relay' }), say, command, {}, /this relay/],
    [h, f.said({ words: say, hook: 0 }), say, command, {}, /this relay/],
    [h, entry, say, command, { role: 'human' }, /Only a named relay/],
  ]) {
    const result = answering(f, question, number, words, approves, options);
    assert.notEqual(result.status, 0, String(reason));
    assert.match(result.stderr, reason);
    assert.equal(status(f, question), 'pending');
  }
  assert.notEqual(f.run(['answer', h, say, '--approves', command]).status, 0);
  assert.notEqual(f.run(['answer', '--asked', 'Change it?', '--new', 'Later', say, '--relayed-by', 'relay', '--said', String(entry), '--approves', command]).status, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE action='approves'").n, 0);
});

test('an approved answer gives nothing when its message is old, removed or another session\'s (T3751)', t => {
  const f = fixture(t), command = line(model('worker')), words = 'yes';
  const [first, second] = ['Change the worker?', 'And again?'].map(q => ask(f, q, command));
  f.s.run('UPDATE questions SET created_at=?', iso(-200_000_000));
  const old = f.said({ words, ago: 90_000_000 }), removed = f.said({ words });
  ok(answering(f, first, old, words, command));
  ok(answering(f, second, removed, words, command));
  assert.equal(f.approved(model('worker'), first).status, 3);
  assert.equal(f.approved(model('worker'), second, { role: 'other-relay' }).status, 3);
  assert.equal(f.approved(model('worker'), second, { role: 'worker' }).status, 4);
  ok(f.run(['said', 'remove', String(removed)], { role: 'human' }));
  assert.equal(f.approved(model('worker'), second).status, 3);
  assert.deepEqual(f.audit(), []);
});

test('commands are read from a text as a shell would, and one that needs more of a shell is left out (T3751)', () => {
  assert.deepEqual(shellCommands(`sas a "b c" 'd' e\\ f && sassato g; h\nsas i \\\n j`), [['sas', 'a', 'b c', 'd', 'e f'], ['sassato', 'g'], ['h'], ['sas', 'i', 'j']]);
  for (const text of ['sas a $(b)', 'sas a "$B"', 'sas a | b', 'sas a > b', 'sas a *', 'sas "a']) assert.deepEqual(shellCommands(text), [], text);
});

test('migration leaves earlier entries ineligible and their provenance cannot be edited', t => {
  const f = fixture(t), entry = f.said();
  f.s.db.exec(stripRelayApprovalSql + 'PRAGMA user_version=36;');
  const result = f.approved(setModel, entry);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(f.s.get('SELECT from_hook FROM said WHERE id=?', entry).from_hook, 0);
  assert.throws(() => f.s.run('UPDATE said SET from_hook=1 WHERE id=?', entry), /append-only/);
});

test('approved relays can unblock, edit schedules, pause or resume them and make a backup', t => {
  const f = fixture(t);
  const { id } = addSchedule(f.s, { title: 'Scheduled work', every: 1440, anchor: iso(100_000) });
  f.s.event('supervisor-replace', 'worker', 'blocked', { reason: 'fixture' });
  for (const command of [
    ['supervise', 'unblock', 'worker', '--reason', 'Inspected fixture'],
    ['schedule', 'edit', id, '--expect', '1', '--title', 'Approved change'],
    ['schedule', 'pause', id, '--expect', '2', '--reason', 'Pause requested'],
    ['schedule', 'resume', id, '--expect', '3'],
    ['backup', join(f.dir, 'backup.db')],
  ]) {
    if (command[0] === 'backup' || ['edit', 'resume'].includes(command[1])) assert.equal(f.run(command).status, 3);
    const result = f.approved(command, f.said());
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(f.audit().length, 5);
  assert.equal(f.run(['schedule', 'pause', id, '--expect', '4', '--reason', 'Direct agent pause'], { role: 'worker', as: 'worker' }).status, 0);
});

test('a human-ordered stop needs its exact request ID in that human’s approval', t => {
  const f = fixture(t);
  const [stop] = requestStop(f.s, ['worker']);
  const resume = ['resume-work', 'worker'];
  for (const result of [f.run(resume), f.approved(resume, f.said()), f.approved(resume, f.said({ words: `Resume ${stop.id}0` }))]) {
    assert.equal(result.status, 3, result.stderr);
  }
  assert.equal(f.s.get('SELECT cleared_at FROM stop_requests WHERE role=?', 'worker').cleared_at, null);
  const accepted = f.approved(resume, f.said({ words: `I approve clearing ${stop.id}.` }));
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(f.s.get('SELECT cleared_at FROM stop_requests WHERE role=?', 'worker').cleared_at);
});

test('two separately cleared human stops must both be named by request ID', t => {
  const f = fixture(t), stops = requestStop(f.s, ['worker', 'other-relay']);
  const entry = f.said({ words: `Clear ${stops.map(stop => stop.id).join(' and ')}.` });
  for (const stop of stops) {
    const result = f.approved(['resume-work', stop.role], entry);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(f.audit().map(row => row.target), stops.map(stop => stop.id));
});

test('a command written only in asker next steps cannot be approved by an answer', t => {
  const f = fixture(t), command = line(model('worker')), words = 'Yes to the fixture';
  const task = ok(f.run(['add', 'Fixture permission without command'], relayRole)).id;
  const h = ok(f.run(['ask-human', task, 'May it proceed?', '--for', 'human', '--then', command], relayRole)).id;
  const result = answering(f, h, f.said({ words }), words, command);
  assert.equal(result.status, 4);
  assert.match(result.stderr, /asked without --command/);
  assert.equal(status(f, h), 'pending');
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE action='approves'").n, 0);
});

test('a named relay can answer and close human-only work with linked, explicit approval (T4193)', t => {
  const f = fixture(t), words = 'Finished. Close the task.';
  const task = ok(f.run(['add', 'Human follow-up', '--human-only', '--for', 'human'], relayRole)).id;
  const h = ok(f.run(['ask-human', task, 'Finished?', '--for', 'human'], relayRole)).id;
  const entry = f.said({ words });
  const args = ['answer', h, words, '--relayed-by', 'relay', '--said', String(entry), '--close'];
  const linked = f.run(args);
  assert.equal(linked.status, 3);
  assert.equal(f.approved(args, entry, { role: 'other-relay' }).status, 3);
  assert.equal(status(f, h), 'pending');
  assert.equal(f.s.task(task).status, 'blocked');
  assert.equal(f.s.get('SELECT count(*) n FROM said_links').n, 0);
  assert.deepEqual(f.audit(), []);

  const result = ok(f.approved(args, entry));
  assert.equal(result.task_status, 'done');
  assert.equal(f.s.task(task).status, 'done');
  assert.equal(f.s.task(task).closed_by, 'human');
  assert.equal(status(f, h), 'answered');
  assert.equal(f.s.get("SELECT said_id FROM said_links WHERE kind='question' AND ref=?", h).said_id, entry);
  assert.deepEqual(f.audit().map(a => [a.entry, a.relay, a.exit_code]), [[entry, 'relay', 0]]);
  assert.match(linked.stderr, /--said N.*--approved-by-human N/);
});

// T4403. The approval is for a whole list, never a loop of separately approved updates.
const rows = ['T1@1:tier-2', 'T2@1:tier-1'];
const apply = ['tier-batch', '--apply', ...rows];
function batchFixture(t, approve = true) {
  const f = fixture(t);
  addTask(f.s, { title: 'First task', needs: 'opus' }, { creator: 'worker' });
  addTask(f.s, { title: 'Implicit legacy default' }, { creator: 'worker' });
  const preview = ok(f.run(['tier-batch', ...rows.toReversed()], relayRole));
  assert.equal(preview.workspace, 'team');
  assert.equal(preview.command, 'sassato tier-batch --apply --workspace team ' + rows.join(' '));
  assert.deepEqual(preview.rows, rows.map((word, i) => ({ task: 'T' + (i + 1), expected: 1, actual: 1,
    before: 'opus', after: word.split(':')[1], excluded: null })));
  const h = ask(f, 'Change these two task tiers?', preview.command);
  const words = 'Yes to the two listed changes.', entry = f.said({ words });
  ok(answering(f, h, entry, words, approve ? preview.command : undefined));
  return { ...f, h, entry };
}

test('tier-batch preview reports every exclusion without a partial command or writes', t => {
  const f = fixture(t);
  const changes = ["owner='worker'", "status='blocked'", "for_role='worker'", "for_kind='astra-*'",
    'human_only=1', "kind='topic'", "needs='core'", 'version=2'];
  for (const change of changes) {
    const task = addTask(f.s, { title: 'Ineligible' });
    f.s.run('UPDATE tasks SET ' + change + ' WHERE id=?', Number(task.id.slice(1)));
  }
  const input = Array.from({ length: 9 }, (_, i) => 'T' + (i + 1) + '@1:tier-3');
  const before = f.s.get('SELECT count(*) n FROM events').n;
  const preview = ok(f.run(['tier-batch', ...input], relayRole));
  assert.equal(preview.command, null);
  assert.deepEqual(preview.rows.map(r => r.excluded), ['not open and unowned', 'not open and unowned',
    'already routed', 'already routed', 'human-only', 'not a work task', 'not legacy opus', 'stale version', 'not found in this workspace']);
  assert.equal(preview.rows[7].actual, 2);
  assert.equal(preview.rows[8].before, null);
  for (const list of [[], ['*'], ['list.txt'], ['T1@1:opus'], ['T1@1:tier-4'], ['T1@0:tier-3'],
    [...rows, 'T1@2:tier-1'], [...rows, '--priority', '42']]) {
    assert.equal(f.run(['tier-batch', ...list], relayRole).status, 2);
  }
  assert.equal(f.s.get('SELECT count(*) n FROM events').n, before);
  assert.deepEqual(f.audit(), []);
});

test('tier-batch demands the exact approved list, actor and relay, and refuses stale versions', t => {
  const f = batchFixture(t);
  assert.equal(f.run(apply).status, 3);
  assert.equal(f.approved(apply, f.h, relayRole).status, 3);
  assert.equal(f.approved(apply, f.h, { role: 'other-relay' }).status, 3);
  assert.equal(f.approved(apply, f.h, { role: 'human' }).status, 3);
  assert.equal(f.approved(apply, f.entry).status, 4);
  assert.equal(f.approved(['tier-batch', ...rows], f.h).status, 3);
  for (const list of [[rows[0]], rows.toReversed(), [rows[0], 'T2@1:tier-3']]) {
    assert.match(f.approved(['tier-batch', '--apply', ...list], f.h).stderr, /exact preview command/);
  }
  assert.equal(f.approved([...apply, rows[1]], f.h).status, 2);
  assert.equal(f.run(['update', 'T2', '--expect', '1', '--needs', 'tier-3'], relayRole).status, 3);
  ok(f.run(['update', 'T2', '--expect', '1', '--title', 'Edited'], { role: 'worker', as: 'worker' }));
  assert.match(f.approved(apply, f.h).stderr, /T2: stale version/);
  assert.match(f.approved(['tier-batch', '--apply', rows[0], 'T2@2:tier-1'], f.h).stderr, /exact preview command/);
  assert.equal(f.s.task('T1').version, 1);
  assert.equal(f.s.task('T2').needs, null);
  assert.deepEqual(f.audit(), []);
});

test('tier-batch refuses a linked answer without explicit command approval', t => {
  const f = batchFixture(t, false);
  assert.match(f.approved(apply, f.h).stderr, /exact preview command/);
  assert.deepEqual(f.audit(), []);
});

test('tier-batch rechecks routing and relay stops without spending approval', t => {
  const f = batchFixture(t);
  f.s.run("UPDATE tasks SET for_role='worker' WHERE id=2");
  assert.match(f.approved(apply, f.h).stderr, /T2: already routed/);
  f.s.run('UPDATE tasks SET for_role=NULL WHERE id=2');
  requestStop(f.s, ['relay']);
  assert.match(f.approved(apply, f.h).stderr, /Stop requested for relay/);
  assert.deepEqual(f.audit(), []);
  assert.equal(f.s.task('T1').version, 1);
});

test('an entry already spent on an unrelated action cannot authorize a tier batch', t => {
  const f = batchFixture(t);
  ok(f.approved(setModel, f.entry));
  assert.match(f.approved(apply, f.h).stderr, /unused approval entry/);
  assert.equal(f.audit().length, 1);
  assert.equal(f.s.task('T1').version, 1);
});

test('a later audit failure rolls back the whole tier batch and the reservation', t => {
  const f = batchFixture(t);
  f.s.db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON events WHEN NEW.entity_id='T2' AND NEW.action='updated'
    BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END`);
  assert.match(f.approved(apply, f.h).stderr, /fixture audit failure/);
  assert.deepEqual(f.audit(), []);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE action='updated'").n, 0);
  assert.deepEqual(['T1', 'T2'].map(task => f.s.task(task).version), [1, 1]);
  f.s.db.exec('DROP TRIGGER fail_second');
  assert.equal(ok(f.approved(apply, f.h)).applied, 2);
});

test('two competing tier batches commit once with both individual task audits', async t => {
  const f = batchFixture(t);
  const execute = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, f.commands([...apply, '--approved-by-human', f.h], 'human'),
      { env: f.environment('relay'), stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.deepEqual((await Promise.all([execute(), execute()])).sort(), [0, 4]);
  assert.equal(f.approved(apply, f.h).status, 4);
  const [action] = f.audit();
  assert.equal(f.audit().length, 1);
  assert.equal(action.exit_code, 0);
  assert.equal(action.entry, f.entry);
  assert.ok(action.finished_at);
  const events = f.s.all("SELECT entity_id,actor,detail FROM events WHERE entity='task' AND action='updated' ORDER BY id");
  assert.deepEqual(events.map(e => e.entity_id), ['T1', 'T2']);
  for (const [i, event] of events.entries()) {
    const audit = JSON.parse(event.detail), task = f.s.task(event.entity_id);
    assert.equal(event.actor, 'human');
    assert.equal(audit.relayed_by, 'relay');
    assert.equal(audit.relay_action, action.id);
    assert.equal(audit.before.needs, i ? null : 'opus');
    assert.equal(audit.after.needs, rows[i].split(':')[1]);
    assert.equal(task.needs, audit.after.needs);
    assert.equal(task.version, 2);
  }
});
