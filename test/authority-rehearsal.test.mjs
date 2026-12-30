// The rehearsal that docs/design/questions-and-actions.md asks for before one server may hold the only writable database
// (T6535). Everything is synthetic and disposable. A test named GAP shows something that is missing: it fails once that is
// mended, and docs/design/authority-rehearsal.md, which names the same gaps, is changed with it.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { backupDatabase, restoreDatabase } from '../dist/admin.js';
import { requestStop, resumeWork, stopStatus } from '../dist/control.js';
import { send, setRole, setWip } from '../dist/coordination.js';
import { startServer } from '../dist/server.js';
import { exchange } from '../dist/server-client.js';
import { addSchedule } from '../dist/schedules.js';
import { ServerState, serverStatePath } from '../dist/server-state.js';
import { extractSnapshot, takeSnapshot } from '../dist/snapshots.js';
import { Store } from '../dist/storage.js';
import { successorRound } from '../dist/supervisor-successor.js';
import { addTask, answerQuestion, askHuman, noteTask, submitTask, takeTask } from '../dist/tasks.js';
import { begin, differences, disposable, freePort, ledger, serving, until, WORKSPACE, writing } from './fixtures/authority.mjs';
import { json, successorKit } from './fixtures/successor.mjs';

const found = new Set();
const gap = (id, words, body) => test(`GAP ${id}: ${words}`, async (t) => { await body(t); found.add(id); });

/** Work in every state that a move could lose. */
function work(f) {
  const s = f.as('builder', f.old), ids = {};
  ids.doing = addTask(s, { title: 'Export the synthetic records' }).id; takeTask(s, ids.doing);
  ids.next = addTask(s, { title: 'Write the synthetic report', forRole: 'builder', priority: 5 }).id;
  ids.asked = addTask(s, { title: 'Choose the synthetic colour' }).id;
  ids.question = askHuman(s, ids.asked, { question: 'Which colour should the example use?', options: ['Blue', 'Green'], forRole: 'alice', recommendation: 'Blue' }).id;
  ids.settled = askHuman(s, ids.next, { question: 'Keep the example for a week?', options: ['Yes', 'No'], forRole: 'bob' }).id;
  ids.review = addTask(s, { title: 'Read the synthetic result' }).id; takeTask(s, ids.review); submitTask(s, ids.review, 'Ready to read');
  setWip(s, { current: 'Exporting', next: 'Check the counts', notes: 'Synthetic', expected_wip_version: 0 });
  send(s, ['reviewer'], 'Please read the synthetic result', { urgent: true });
  s.actor = 'bob'; answerQuestion(s, ids.settled, '1');
  s.actor = 'alice'; requestStop(s, ['reviewer']);
  s.close();
  return ids;
}
/** The documented move: a backup by a human, restored where the server will run. */
async function move(f, from, to) {
  const s = f.as('alice', from), backup = join(f.dir, `backup-${Date.now()}.db`);
  await backupDatabase(s, backup);
  s.close();
  await restoreDatabase(backup, to);
  return backup;
}
const refused = (r, code, words) => { assert.equal(r.status, code, r.stderr + r.stdout); assert.match(r.stderr, words); };

test('the move: a verified backup, restored elsewhere, is the same in every row, and the original is as it was', async (t) => {
  const f = disposable(t), ids = work(f), server = join(f.dir, 'server', 'state.db');
  const before = ledger(f.old);
  await move(f, f.old, server);
  assert.deepEqual(differences(before, ledger(server)), []);
  assert.deepEqual(differences(before, ledger(f.old)), []);
  assert.ok(before.tasks.length === 4 && before.stops.length === 1 && before.questions.includes(`${ids.question} pending -`), JSON.stringify(before));
  // A second restore never lands on a database that is there.
  await assert.rejects(move(f, f.old, server), /destination already exists/);
  // And the comparison sees one changed row.
  const s = f.as('builder', server); noteTask(s, ids.doing, 'Only here'); s.close();
  assert.ok(differences(before, ledger(server)).includes('rows.events'));
});

gap('old-copy-writable', 'nothing marks the database that was moved, so both copies take writes and give one number to two things', async (t) => {
  const f = disposable(t), server = join(f.dir, 'server', 'state.db');
  work(f);
  await move(f, f.old, server);
  const w = await serving(t, f, server), builder = w.agent('builder', w.state.addKey(WORKSPACE, 'builder', 'alice', { machine: 'laptop' }).secret, { SASSATO_OFFLINE: 'off' });
  const local = { HOME: f.home, SASSATO_DB: f.old, SASSATO_WORKSPACE: WORKSPACE, SASSATO_ROLE: 'builder' };
  const there = await builder.json('add', 'Written on the server');
  const here = await begin(['add', 'Written in the old copy', '--json'], local, f.dir).done;
  assert.equal(here.status, 0, here.stderr);
  assert.equal(JSON.parse(here.stdout).id, there.id, 'two different tasks have the same number');
  // Told to use the server, a command still writes to a file it is given.
  assert.equal((await builder.run('add', 'Past the server', '--db', f.old)).status, 0);
  const past = (path) => { const s = f.as('alice', path), n = s.all("SELECT 1 FROM tasks WHERE title='Past the server'").length; s.close(); return n; };
  assert.deepEqual([past(f.old), past(server)], [1, 0]);
  // A second server starts on the same database, and one on the old copy.
  for (const database of [server, f.old]) {
    const port = await freePort(), second = await startServer({ database, workspace: WORKSPACE, origin: `http://localhost:${port}`, port });
    await second.close();
  }
  // Taking away the right to write does not hold: the first command that is refused gives the file its right back, and then
  // only the side file that SQLite left behind is still in the way.
  chmodSync(f.old, 0o400);
  if (process.getuid() !== 0) {
    refused(await begin(['add', 'Refused'], local, f.dir).done, 1, /readonly/);
    assert.equal(statSync(f.old).mode & 0o777, 0o600);
  }
  for (const end of ['-wal', '-shm']) rmSync(f.old + end, { force: true });
  const again = await begin(['add', 'And taken again'], local, f.dir).done;
  assert.equal(again.status, 0, again.stderr);
  // What does hold today: the original is not where anything looks for it, and nothing makes a new one there.
  const kept = join(f.dir, 'kept');
  mkdirSync(kept);
  for (const end of ['', '-wal', '-shm']) if (existsSync(f.old + end)) renameSync(f.old + end, join(kept, `before.db${end}`));
  for (const r of [await begin(['add', 'No'], local, f.dir).done, await builder.run('add', 'No', '--db', f.old)]) refused(r, 3, /Database does not exist/);
  assert.equal(existsSync(f.old), false);
});

test('one server: a worker nobody supervises is assigned, works, saves its place and goes on after restarts on both sides', async (t) => {
  const f = disposable(t), server = join(f.dir, 'server', 'state.db');
  work(f);
  await move(f, f.old, server);
  const w = await serving(t, f, server), builder = w.agent('builder', w.state.addKey(WORKSPACE, 'builder', 'alice', { machine: 'laptop' }).secret, { SASSATO_OFFLINE: 'off' });
  const context = await builder.json('context'), cursor = context.cursor;
  await builder.json('progress', 'save', '--cursor', String(cursor), '--expect', '0');
  const human = f.as('alice', server);
  const given = addTask(human, { title: 'Given through the server', forRole: 'builder' }).id;
  await builder.json('take', given);
  const place = (await builder.json('wip', 'show')).version;
  await builder.json('checkpoint', 'save', '--current', given, '--next', 'Go on after the restart', '--notes', 'Synthetic', '--expect', String(place));
  // Both go: the worker's process ended with its last command, and the server stops and starts again.
  await w.down();
  refused(await builder.run('note', given, 'Nobody is there'), 1, /did not answer/);
  await w.up();
  send(human, ['builder'], 'Sent while you were away', { urgent: true });
  const again = await builder.json('checkpoint', 'show');
  assert.deepEqual([again.current, again.next], [given, 'Go on after the restart']);
  assert.equal((await builder.json('show', given)).owner, 'builder');
  const woken = await builder.run('wake', '--since', String(cursor), '--settle', '0', '--timeout', '20');
  assert.match(woken.stdout, /Sent while you were away/, woken.stderr);
  // Work that recurs is issued by the waiters, which run on the server: it needs no writer of its own.
  addSchedule(human, { title: 'Synthetic look every minute', every: 1, anchor: new Date(Date.now() - 58_000).toISOString() });
  const issued = () => human.all("SELECT 1 FROM tasks WHERE title LIKE 'Synthetic look every minute%'").length;
  // Armed again each time it ends, as a worker does.
  for (let i = 0; i < 10 && !issued(); i++) await builder.run('wake', '--since', String((await builder.json('progress', 'show')).cursor), '--settle', '0', '--timeout', '5');
  assert.equal(issued(), 1);
  // An older place does not overwrite the newer one.
  assert.notEqual((await builder.run('checkpoint', 'save', '--current', 'Old', '--next', 'Old', '--notes', 'Old', '--expect', String(place))).status, 0);
});

gap('supervised-workers', 'a supervised worker cannot work through the server, not even confirm a STOP', async (t) => {
  const kit = successorKit('builder'), run = await kit.successor(t), { f, fake } = run, state = new ServerState(f.db);
  const port = await freePort(), server = await startServer({ database: f.db, workspace: 'demo', origin: `http://localhost:${port}`, port });
  t.after(async () => { state.close(); await server.close(); });
  // The worker as its supervisor started it, with all it was given, and then the server's address and a key as well.
  const { env } = JSON.parse(readFileSync(fake.seen, 'utf8')), key = join(f.dir, 'builder.key');
  assert.equal(env.SASSATO_DB, f.db, 'the supervisor gives its workers the database itself');
  assert.equal(env.SASSATO_SERVER, undefined);
  writeFileSync(key, state.addKey('demo', 'builder', 'human', { machine: 'laptop' }).secret, { mode: 0o600 });
  const remote = (...args) => begin(args, { ...env, SASSATO_SERVER: `http://127.0.0.1:${port}`, SASSATO_API_KEY_FILE: key, SASSATO_OFFLINE: 'off' }, f.root).done;
  json(await fake.ask(2, 'supervise', 'assignment'));
  for (const args of [['assignment'], ['reconcile', '--session-id', 'c'], ['ack', 'n'], ['ready', '--file', 'file.txt', '--expect', '1']]) refused(await remote('supervise', ...args), 3, /does not run through a server/);
  for (const args of [['launch', 'builder'], ['job', 'list'], ['checkout', 'list']]) refused(await remote(...args), 3, /does not run through a server/);
  json(await fake.ask(2, 'supervise', 'reconcile', '--session-id', 'conversation-2'));
  const human = new Store(f.db, 'human'); human.use('demo'); t.after(() => human.close());
  const [stop] = requestStop(human, ['builder']);
  const read = await remote('show', f.task.id);
  assert.equal(read.status, 0, read.stderr);
  // Reconciled and running, it still writes nothing there: the server does not pass its generation and token on.
  for (const args of [['note', f.task.id, 'Through the server'], ['checkpoint', 'save', '--current', 'a', '--next', 'b', '--notes', 'c'], ['stopped', stop.id], ['wake', '--settle', '0', '--timeout', '5']])
    refused(await remote(...args), 4, /Managed worker generation is missing or stale/);
  assert.equal(stopStatus(human)[0].acknowledged_at, null);
  // On the database itself all of it works, which is what the design does not allow for a worker.
  json(await fake.ask(2, 'checkpoint', 'save', '--current', 'a', '--next', 'b', '--notes', 'c', '--expect', String(json(await fake.ask(2, 'wip', 'show')).version)));
  json(await fake.ask(2, 'stopped', stop.id));
  assert.notEqual(stopStatus(human)[0].acknowledged_at, null);
});

gap('supervisor-two-copies', 'after a move the supervisor of the original knows nothing of the copy: it takes the worker for dead and blocks its role', async (t) => {
  const kit = successorKit('builder'), { f } = await kit.drained(t), { io } = kit.service(t, f), copy = join(f.dir, 'server', 'state.db');
  const s = new Store(f.db, 'human'); s.use('demo');
  await backupDatabase(s, join(f.dir, 'moved.db')); s.close();
  await restoreDatabase(join(f.dir, 'moved.db'), copy);
  const moved = { ...f, db: copy, s: new Store(copy, 'reviewer') }; moved.s.use('demo');
  t.after(() => moved.s.close());
  // The good half: the restored copy holds enough to retire the old generation and to start the next, once.
  // In rounds, as the service does them: one may stand down while another process on the machine cannot be read.
  const log = [], round = (s) => successorRound(s, Date.now(), { ...io, log: (entry) => log.push(entry) });
  for (let i = 0; i < 20 && kit.worker(moved).state !== 'running'; i++) { await round(moved.s); await new Promise((r) => setTimeout(r, 500)); }
  assert.equal(kit.worker(moved).state, 'running', JSON.stringify(log));
  assert.equal(kit.worker(moved).generation, 2);
  await round(moved.s);
  assert.equal(kit.worker(moved).generation, 2, 'a restarted supervisor starts nothing twice');
  assert.equal(log.filter((entry) => entry.step === 'spawned').length, 1);
  // The gap: the original still has generation 1 as ready, with its task, and takes writes.
  assert.deepEqual([kit.worker(f).generation, kit.worker(f).state], [1, 'ready']);
  assert.equal(f.s.task(f.task.id).owner, 'builder');
  f.s.actor = 'reviewer'; noteTask(f.s, f.task.id, 'The original still takes writes');
  // Its own supervisor finds that worker's process gone, and stops the role there while the copy's worker is at work.
  log.length = 0;
  await round(f.s);
  assert.deepEqual([log.at(-1).step, log.at(-1).phase], ['blocked', 'found dead'], JSON.stringify(log));
  assert.equal(kit.worker(moved).state, 'running');
});

/** Two machines, and a person who has signed that the first may do nothing without the server before its key is used. */
async function twoMachines(t) {
  const f = disposable(t), ids = work(f), database = join(f.dir, 'server', 'state.db');
  await move(f, f.old, database);
  const w = await serving(t, f, database), alice = await w.person('alice');
  const key = async (role, machine) => { const made = await alice.write({ type: 'key-add', role, machine }); assert.equal(made.status, 200, made.text); return made.json().secret; };
  const secrets = { builder: await key('builder', 'laptop'), reviewer: await key('reviewer', 'desktop') };
  const hours = w.state.machine(WORKSPACE, 'laptop').offline_hours;
  for (const machine of ['laptop', 'desktop']) assert.equal((await alice.write({ type: 'machine-offline', machine, hours: 0 })).status, 200);
  const human = f.as('alice', database);
  resumeWork(human, ['reviewer']);
  return { f, ids, w, alice, human, hours, secrets, builder: w.agent('builder', secrets.builder), reviewer: w.agent('reviewer', secrets.reviewer) };
}
const events = (s, entity, action) => s.all('SELECT id,actor,entity_id FROM events_all WHERE workspace_id=? AND entity=? AND action=? ORDER BY id', s.ws, entity, action);

test('STOP during a save: each save is whole or refused, nothing starts after it, and an answer does not lift it', async (t) => {
  const { f, ids, w, alice, human, builder, reviewer } = await twoMachines(t);
  const tasks = Array.from({ length: 5 }, (_, i) => addTask(human, { title: `Synthetic job number ${i + 1}`, forRole: 'builder' }).id);
  const notes = Array.from({ length: 5 }, (_, i) => `Saved line ${i + 1}`);
  // The person has read their answer and not yet confirmed it when STOP comes.
  const answer = await alice.ask({ type: 'answer', question: ids.question, shown: await alice.shown(ids.question), choice: 1, close: false });
  assert.equal(answer.status, 200, answer.text);
  // Another process holds the database, so that all of these are under way, and STOP lands among them.
  const held = await writing(f, w.database, 1500), saves = notes.map((note) => builder.start('note', ids.doing, note)), takes = tasks.map((task) => builder.start('take', task));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok([...saves, ...takes].every((each) => each.status === undefined), 'all of it still under way');
  assert.equal((await alice.write({ type: 'machine-stop', machine: 'laptop' })).status, 200);
  await Promise.all([held.ended, ...saves.map((each) => each.done), ...takes.map((each) => each.done)]);
  const stop = events(human, 'stop', 'requested').at(-1), request = stopStatus(human)[0];
  // A note is a save and is let through; each is there once.
  for (const [i, each] of saves.entries()) { assert.equal(each.status, 0, each.stderr); assert.equal(human.all("SELECT 1 FROM events_all WHERE entity='task' AND action='note' AND detail LIKE ?", `%${notes[i]}%`).length, 1); }
  for (const [i, each] of takes.entries()) {
    const claimed = events(human, 'task', 'claimed').find((event) => event.entity_id === tasks[i]);
    if (each.status === 0) assert.ok(claimed.id < stop.id, 'a task taken after the STOP');
    else { refused(each, 4, /Stop requested/); assert.equal(claimed, undefined); assert.equal(human.task(tasks[i]).status, 'open'); }
  }
  assert.equal(human.get('PRAGMA integrity_check').integrity_check, 'ok');
  // The answer is the person's own and is saved; the STOP stays, and the work it answers does not start.
  assert.equal((await alice.sign(answer)).status, 200);
  assert.equal(human.get('SELECT status FROM questions WHERE id=?', Number(ids.question.slice(1))).status, 'answered');
  assert.equal(stopStatus(human).length, 1);
  refused(await builder.run('take', ids.asked), 4, /Stop requested/);
  // The stopped worker still saves where it is and confirms; the other machine goes on.
  await builder.json('checkpoint', 'save', '--current', 'Stopped', '--next', 'Wait', '--notes', 'Synthetic', '--expect', String((await builder.json('wip', 'show')).version));
  assert.equal(stopStatus(human)[0].acknowledged_at, null);
  await builder.json('stopped', request.id);
  assert.notEqual(stopStatus(human)[0].acknowledged_at, null);
  refused(await builder.run('take', ids.next), 4, /Stop requested/);
  await reviewer.json('add', 'Written by the machine that goes on');
  // Only the person lifts it.
  assert.equal((await alice.write({ type: 'machine-resume', machine: 'laptop' })).status, 200);
  assert.equal(stopStatus(human).length, 0);
});

test('disconnected with no work allowed offline: nothing is kept, done or lost on the machine, and STOP is the first thing it hears', async (t) => {
  const { f, w, human, builder, secrets } = await twoMachines(t);
  await builder.json('progress', 'save', '--cursor', String((await builder.json('context')).cursor), '--expect', '0');
  const before = await builder.json('add', 'Before the line went');
  await new Promise((r) => setTimeout(r, 1000)); // a copy, if one were made, comes from a process of its own
  assert.equal(builder.copies(), false);
  // A reply that is lost: the same request asked again is done once.
  const request = { id: crypto.randomUUID(), argv: ['add', 'Asked twice'], files: {} }, call = { url: new URL(w.origin), key: secrets.builder, request };
  const [one, two] = [await exchange(call, 10_000), await exchange(call, 10_000)];
  assert.deepEqual(one.created, two.created);
  const cursor = (await builder.json('progress', 'show')).cursor, wake = builder.start('wake', '--since', String(cursor), '--settle', '0', '--timeout', '120');
  await w.down();
  const kept = ledger(w.database);
  const away = [['add', 'While away'], ['note', before.id, 'While away'], ['take', before.id], ['tasks']].map((args) => builder.run(...args));
  for (const each of away) refused(await each, 1, /did not answer/);
  assert.equal(builder.copies(), false);
  assert.deepEqual(differences(kept, ledger(w.database)), []);
  // STOP is asked for on the server's own machine while nobody can hear it, and is shown as not confirmed.
  requestStop(human, ['builder']);
  assert.equal(stopStatus(human)[0].acknowledged_at, null);
  assert.equal(wake.status, undefined, 'the waiter goes on');
  await w.up();
  const heard = await wake.done;
  assert.match(heard.stdout, /STOP/, heard.stderr);
  refused(await builder.run('take', before.id), 4, /Stop requested/);
  assert.equal(human.all("SELECT 1 FROM tasks WHERE title='While away'").length, 0);
});

gap('offline-hours-default', 'a new key may work four hours without the server until a person sets it to zero', async (t) => {
  const { f, hours, w } = await twoMachines(t);
  assert.equal(hours, 4);
  const secret = w.state.addKey(WORKSPACE, (addRole(f, w), 'helper'), 'alice', { machine: 'tablet' }).secret, helper = w.agent('helper', secret);
  await helper.json('add', 'Its first command');
  await until(() => helper.copied(), 'a copy of the workspace on a machine nobody had decided about');
  // The machine can refuse it by itself too.
  const own = w.agent('builder', w.state.addKey(WORKSPACE, 'builder', 'alice', { machine: 'laptop' }).secret, { SASSATO_OFFLINE: 'off' });
  await own.json('add', 'With no copy');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(own.copies(), false);
});
const addRole = (f, w) => { const s = f.as('alice', w.database); setRole(s, 'helper', { kind: 'agent', provider: 'claude' }); s.close(); };

gap('jobs-unseen', 'the server cannot tell that a stopped machine has drained: its jobs and processes are not known there', async (t) => {
  const { human, builder } = await twoMachines(t);
  refused(await builder.run('job', 'run', '--kind', 'test', '--', 'true'), 3, /does not run through a server/);
  // At work, with a task in hand and no session registered, it counts as a role that is not there at all.
  await builder.json('take', addTask(human, { title: 'In the middle of this', forRole: 'builder' }).id);
  requestStop(human, ['builder']);
  assert.equal(stopStatus(human)[0].state, 'inactive');
  resumeWork(human, ['builder']);
  await builder.json('session', 'register', '--provider', 'claude', '--session-id', 'synthetic');
  refused(await builder.run('session', 'register', '--provider', 'claude', '--pid', String(process.pid)), 3, /which the server cannot check/);
  requestStop(human, ['builder']);
  const [stop] = stopStatus(human);
  assert.deepEqual([stop.session_state, stop.pid, stop.state], ['unknown', null, 'waiting']);
  // It confirms by its own word alone, and its process is as unknown as before.
  await builder.json('stopped', stop.id);
  assert.deepEqual([stopStatus(human)[0].state, stopStatus(human)[0].session_state], ['acknowledged', 'unknown']);
});

/** Writers stopped, then the server: what docs/server.md's snapshot folder gives back, in a folder of its own. */
async function freeze(f, w, human) {
  requestStop(human, [], { all: true });
  human.close();
  await w.down();
  w.state.close();
  return ledger(w.database);
}
async function backFrom(f, folder, to, at) {
  const out = join(f.dir, `extracted-${to}`), target = join(f.dir, to, 'state.db');
  extractSnapshot(folder, out, at);
  await restoreDatabase(join(out, 'state.db'), target);
  copyFileSync(join(out, 'state-server.db'), serverStatePath(target));
  return target;
}

test('going back: the newest snapshot, restored apart, holds every answer, STOP and proof made since the move', async (t) => {
  const { f, ids, w, alice, human, builder, secrets } = await twoMachines(t), moved = ledger(f.old), folder = join(f.dir, 'snapshots');
  const answered = await alice.write({ type: 'answer', question: ids.question, shown: await alice.shown(ids.question), choice: 2, close: false });
  assert.equal(answered.status, 200, answered.text);
  const made = await builder.json('add', 'Made on the server');
  const reviewerKey = w.state.keys(WORKSPACE).find((key) => key.role === 'reviewer').id;
  assert.equal((await alice.write({ type: 'key-revoke', key: reviewerKey })).status, 200);
  // A request that the server was cut off in, as its own file remembers it.
  const cut = { id: crypto.randomUUID(), argv: ['add', 'Cut off in the middle'], files: {} };
  w.state.beginRequest(w.state.keys(WORKSPACE).find((key) => key.role === 'builder').id, cut.id);
  const last = await freeze(f, w, human);
  await takeSnapshot([w.database, serverStatePath(w.database)], folder);
  const back = await backFrom(f, folder, 'back'), after = ledger(back);
  assert.deepEqual(differences(last, after), []);
  assert.deepEqual(after.proofs, [`${ids.question} true`]);
  assert.ok(after.questions.includes(`${ids.question} answered 2: Green`), after.questions.join());
  assert.ok(after.tasks.some((task) => task.startsWith(`${made.id} open`)));
  assert.ok(after.stops.filter((stop) => stop.endsWith('waiting')).length >= 2, after.stops.join());
  // The copy from before the move knows none of it, is as it was, and is never written over.
  assert.deepEqual(differences(moved, ledger(f.old)), []);
  assert.deepEqual(ledger(f.old).questions.filter((each) => each.includes('Green')), []);
  assert.ok(ledger(f.old).audit < after.audit);
  await assert.rejects(restoreDatabase(back, f.old), /destination already exists/);
  // One machine again: local commands work on it, and every worker waits until the person lets it go on.
  const local = (...args) => begin(args, { HOME: f.home, SASSATO_DB: back, SASSATO_WORKSPACE: WORKSPACE, SASSATO_ROLE: 'builder' }, f.dir).done;
  refused(await local('take', made.id), 4, /Stop requested/);
  const person = f.as('alice', back);
  resumeWork(person, [], { all: true });
  assert.equal((await local('take', made.id)).status, 0);
  // Or the server again, from the same files: the same passkey and key work, the revoked one does not, and what was cut off is not done twice.
  const again = await serving(t, f, back, { port: w.port, device: alice.device }), returned = await again.person('alice');
  assert.equal((await returned.write({ type: 'task', title: 'Signed after the return' })).status, 200);
  refused(await again.agent('reviewer', secrets.reviewer).run('tasks'), 3, /not valid here/);
  const asked = await exchange({ url: new URL(again.origin), key: secrets.builder, request: cut }, 10_000);
  assert.equal(asked.exit, 1);
  assert.match(asked.err, /It may be done: look/);
  assert.equal(person.all("SELECT 1 FROM tasks WHERE title='Cut off in the middle'").length, 0);
});

gap('backup-without-access', 'a plain backup leaves out keys and passkeys without a word, so no signed answer can be checked after it', async (t) => {
  const { f, ids, w, alice, human } = await twoMachines(t), back = join(f.dir, 'back', 'state.db');
  assert.equal((await alice.write({ type: 'answer', question: ids.question, shown: await alice.shown(ids.question), choice: 1, close: false })).status, 200);
  const last = await freeze(f, w, human);
  const local = { HOME: f.home, SASSATO_WORKSPACE: WORKSPACE }, file = join(f.dir, 'plain.db');
  const made = await begin(['backup', file, '--db', w.database, '--as', 'alice'], local, f.dir).done;
  assert.equal(made.status, 0, made.stderr);
  assert.doesNotMatch(made.stdout + made.stderr, /passkey|\bkeys?\b|state-server/i);
  await restoreDatabase(file, back);
  assert.deepEqual(last.proofs, [`${ids.question} true`]);
  assert.deepEqual([ledger(back).proofs, ledger(back).access], [[`${ids.question} null`], null]);
});

gap('older-snapshot', 'a snapshot from before a STOP and a revoked key brings back neither, and nothing says so', async (t) => {
  const { f, w, human, builder, secrets } = await twoMachines(t), folder = join(f.dir, 'snapshots');
  const { id } = await builder.json('add', 'Work for later', '--for', 'builder'), now = await builder.json('add', 'Work for now', '--for', 'builder');
  const taken = await takeSnapshot([w.database, serverStatePath(w.database)], folder);
  w.state.revokeKey(WORKSPACE, w.state.keys(WORKSPACE).find((key) => key.role === 'reviewer').id);
  await freeze(f, w, human);
  const old = await backFrom(f, folder, 'older', taken.name), state = new ServerState(old);
  assert.ok(state.findKey(secrets.reviewer), 'the revoked key works again');
  state.close();
  const person = f.as('alice', old);
  assert.equal(stopStatus(person).length, 0);
  const served = await serving(t, f, old);
  for (const [role, ...args] of [['reviewer', 'tasks'], ['builder', 'take', now.id]]) { const r = await served.agent(role, secrets[role]).run(...args); assert.equal(r.status, 0, r.stderr); }
  await served.down();
  // What holds today: the person stops every role in the restored file before anything serves it.
  requestStop(person, [], { all: true });
  const again = await serving(t, f, old);
  refused(await again.agent('builder', secrets.builder).run('take', id), 4, /Stop requested/);
});

test('the verdict: while one gap is open the move stays blocked, and the report names each of them', () => {
  const report = readFileSync('docs/design/authority-rehearsal.md', 'utf8'), named = [...report.matchAll(/^### `([a-z-]+)`/gm)].map((each) => each[1]);
  assert.deepEqual([...named].sort(), [...found].sort());
  assert.match(report, named.length ? /^\*\*Verdict: blocked\.\*\*/m : /^\*\*Verdict: /m);
});
