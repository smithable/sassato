import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { addSchedule } from '../dist/schedules.js';
import { Store } from '../dist/storage.js';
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
