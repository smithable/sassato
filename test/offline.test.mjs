import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { send } from '../dist/coordination.js';
import { serverStatePath, ServerState } from '../dist/server-state.js';
import { startServer } from '../dist/server.js';
import { resumeMachine, stopMachine } from '../dist/signed-writes.js';
import { Store } from '../dist/storage.js';
import { acceptCopy, copyIn, dropCopy, hasCopy, locked, runOnCopy, waitOnCopy } from '../dist/offline-client.js';
import { signOffline } from '../dist/offline-signature.js';
import { exchange } from '../dist/server-client.js';
import { addTask, takeTask } from '../dist/tasks.js';
import { buildCopy, COPIED, LEFT_OUT } from '../dist/workspace-copy.js';

const freePort = async () => { const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address(); probe.close(); await once(probe, 'close'); return port; };
const until = async (ready, what) => { for (let i = 0; i < 300; i++) { if (await ready()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${typeof what === 'function' ? what() : what}`); };

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-offline-')), database = join(dir, 'state.db'), port = await freePort(), origin = `http://localhost:${port}`;
  const seed = new Store(database, undefined, { create: true });
  initWorkspace(seed, 'team', undefined, ['alice']);
  seed.actor = 'builder';
  const state = new ServerState(database), start = () => startServer({ database, workspace: 'team', origin, port, copyMs: 0, ...options });
  let running = await start();
  const secrets = Object.fromEntries(['builder', 'reviewer'].map((role) => [role, state.addKey('team', role, 'alice', { machine: 'laptop' }).secret]));
  for (const [role, secret] of Object.entries(secrets)) writeFileSync(join(dir, `${role}.key`), secret, { mode: 0o600 });
  const home = join(dir, 'home'), folder = join(home, '.local/share/sassato/servers', `127.0.0.1_${port}`);
  const env = (role, more) => ({ PATH: process.env.PATH, HOME: home, SASSATO_SERVER: `http://127.0.0.1:${port}`, SASSATO_API_KEY_FILE: join(dir, `${role}.key`), SASSATO_TEST_COPY_APART: '0', ...more });
  const begin = (role, args, more) => {
    const child = spawn(process.execPath, [resolve('bin/sassato.js'), ...args], { cwd: dir, env: env(role, more), stdio: ['ignore', 'pipe', 'pipe'] }), result = { child, stdout: '', stderr: '' };
    child.stdout.on('data', (part) => { result.stdout += part; });
    child.stderr.on('data', (part) => { result.stderr += part; });
    result.done = once(child, 'close').then(([status]) => ({ ...result, status }));
    return result;
  };
  const cli = (role, args, more) => begin(role, args, more).done;
  const json = async (role, ...args) => { const r = await cli(role, [...args, '--json']); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout); };
  const stop = async () => { await running?.close(); running = undefined; }, up = async () => { running = await start(); };
  const copy = async () => { const child = spawn(process.execPath, [resolve('dist/offline-renew.js')], { env: env('builder'), stdio: 'inherit' }); const [status] = await once(child, 'close'); assert.equal(status, 0);
    return JSON.parse(readFileSync(join(folder, 'copy.json'), 'utf8')); };
  /** As if the last look for the server was a while ago. */
  const lookAgain = () => { const path = join(folder, 'offline.json'); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), probed: 0 })); };
  t.after(async () => { await stop(); state.close(); seed.close(); await new Promise((r) => setTimeout(r, 200)); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  /** One request as a client sends it. */
  const exec = (role, request) => exchange({ url: new URL(`http://127.0.0.1:${port}`), key: secrets[role], request }, 10_000);
  return { exec, dir, database, port, seed, state, secrets, folder, begin, cli, json, stop, up, copy, lookAgain };
}

test('a command whose answer is lost is asked for again and done once', async (t) => {
  const f = await fixture(t);
  let cut = 2;
  const proxy = createServer((client) => {
    const server = connect(f.port, '127.0.0.1');
    client.pipe(server);
    server.on('data', (part) => { if (cut > 0 && part.includes('"exit"')) { cut--; client.destroy(); server.destroy(); } else client.write(part); });
    server.on('end', () => client.end());
    for (const each of [client, server]) each.on('error', () => { client.destroy(); server.destroy(); });
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const r = await f.cli('builder', ['add', 'Only once', '--json'], { SASSATO_SERVER: `http://127.0.0.1:${proxy.address().port}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(cut, 0);
  assert.equal(JSON.parse(r.stdout).title, 'Only once');
  assert.equal(f.seed.get('SELECT count(*) n FROM tasks').n, 1);
});

test('a wake outlives a restart of the server and still hears its mail', async (t) => {
  const f = await fixture(t), off = { SASSATO_OFFLINE: 'off' };
  await f.json('builder', 'progress', 'save', '--cursor', String((await f.json('builder', 'context')).cursor), '--expect', '0');
  const wake = f.begin('builder', ['wake', '--settle', '0', '--timeout', '120'], off), armed = () => f.seed.get("SELECT count(*) n FROM events WHERE entity='waiter' AND action='armed'").n;
  await until(() => armed() === 1, 'armed');
  await f.stop();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(wake.child.exitCode, null);
  await f.up();
  await until(() => armed() === 2, () => `armed again ${wake.stderr}`);
  await f.json('reviewer', 'send', 'builder', 'Look now', '--now', '--reason', 'test', '--no-confirm');
  const ended = await wake.done;
  assert.equal(ended.status, 0, ended.stderr);
  assert.match(ended.stdout, /Look now/);
});

test('a wake outlives a server that was killed, and leaves no waiter behind there', async (t) => {
  const f = await fixture(t), armed = () => f.seed.all("SELECT detail FROM events WHERE entity='waiter' AND action='armed' ORDER BY id").map((row) => JSON.parse(row.detail).pid);
  await f.json('builder', 'progress', 'save', '--cursor', String((await f.json('builder', 'context')).cursor), '--expect', '0');
  await f.stop();
  const serve = () => spawn(process.execPath, [resolve('bin/sassato.js'), 'serve', '--origin', `http://localhost:${f.port}`, '--port', String(f.port)], { env: { PATH: process.env.PATH, HOME: f.dir, SASSATO_DB: f.database, SASSATO_WORKSPACE: 'team' }, stdio: 'ignore' });
  let server = serve();
  t.after(() => server.kill('SIGKILL'));
  const wake = f.begin('builder', ['wake', '--settle', '0', '--timeout', '120'], { SASSATO_OFFLINE: 'off' });
  await until(() => armed().length === 1, () => `armed ${wake.stderr}`);
  server.kill('SIGKILL');
  await until(() => { try { process.kill(armed()[0], 0); return false; } catch { return true; } }, 'the waiter ends with its server');
  server = serve();
  await until(() => armed().length === 2, () => `armed again ${wake.stderr}`);
  await f.json('reviewer', 'send', 'builder', 'After the crash', '--now', '--reason', 'test', '--no-confirm');
  assert.match((await wake.done).stdout, /After the crash/, wake.stderr);
});

test('the copy holds what agents read and nothing of the rest, and only what changed is sent again', async (t) => {
  const f = await fixture(t), tables = f.seed.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search%'").map((row) => row.name);
  assert.deepEqual(tables.filter((name) => !Object.hasOwn(COPIED, name) && !LEFT_OUT.has(name)), [], 'decide for a new table whether machines may keep it');
  f.seed.tx(() => { for (let i = 0; i < 400; i++) addTask(f.seed, { title: `Task ${i}`, body: `${'word '.repeat(200)}${i}` }); });
  takeTask(f.seed, 'T1');
  f.seed.db.prepare("INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text) VALUES(1,'k','alice','builder','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','PRIVATE-WORDS')").run();
  const other = new Store(f.database);
  initWorkspace(other, 'elsewhere', undefined, ['alice']);
  other.actor = 'builder';
  const otherTask = addTask(other, { title: 'OTHER-WORKSPACE' });
  takeTask(other, otherTask.id);
  other.close();
  const first = await f.copy(), bytes = readFileSync(join(f.folder, first.file)).toString('latin1');
  assert.ok(!bytes.includes('PRIVATE-WORDS') && !bytes.includes('OTHER-WORKSPACE'));
  assert.equal(statSync(join(f.folder, first.file)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(first).includes(f.secrets.builder));
  await f.json('builder', 'add', 'One more');
  f.seed.db.prepare("UPDATE tasks SET title='Renamed' WHERE id=7").run();
  const second = await f.copy(), had = new Set(first.pieces), fresh = second.pieces.filter((piece) => !had.has(piece)).length;
  assert.ok(fresh > 0 && fresh < second.pieces.length / 2, `${fresh} of ${second.pieces.length}`);
  const db = new DatabaseSync(join(f.folder, second.file));
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(db.prepare('SELECT workspace_id, task_id FROM task_runtime_attempts').all().map(row => ({ ...row })), [{ workspace_id: f.seed.ws, task_id: 1 }]);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, 401);
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=7').get().title, 'Renamed');
  assert.equal(db.prepare("SELECT count(*) n FROM search WHERE search MATCH 'more'").get().n > 0, true);
  db.close();
});

const FILE_STEPS = ['writeFileSync', 'renameSync', 'rmSync'];
/** Runs `act` and calls `seen` before and after each change it makes to a file. */
function stepwise(act, seen) {
  const real = Object.fromEntries(FILE_STEPS.map((name) => [name, fs[name]]));
  let steps = 0;
  for (const name of FILE_STEPS) fs[name] = (...args) => { seen(steps++); const result = real[name](...args); seen(steps++); return result; };
  syncBuiltinESMExports();
  try { act(); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
  return steps;
}

test('a new copy takes the place of the old one in a single step, and cut off anywhere it leaves one of them whole', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'sassato-swap-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const publish = (name) => { const file = join(folder, 'fetched.part'); writeFileSync(file, name); return () => acceptCopy(folder, { at: name, keys: {} }, file); };
  const whole = (...names) => {
    assert.ok(hasCopy(folder));
    const copy = copyIn(folder);
    assert.ok(names.includes(copy.at), copy.at);
    assert.equal(readFileSync(join(folder, copy.file), 'utf8'), copy.at, 'the list belongs to its database');
    return copy.at;
  };
  publish('old')();
  const seen = [], steps = stepwise(publish('new'), () => { seen.push(whole('old', 'new')); });
  assert.ok(steps >= 8, `${steps} steps`);
  assert.deepEqual([...new Set(seen)], ['old', 'new']);
  for (let cut = 0; cut < steps; cut++) {
    publish('old')();
    assert.throws(() => stepwise(publish('new'), (step) => { if (step === cut) throw new Error('cut off'); }), /cut off/);
    whole('old', 'new');
    publish('next')();
    whole('next');
    assert.equal(readdirSync(folder).filter((name) => name.endsWith('.db')).length, 1, 'nothing is left of the one that was cut off');
  }
});

test('a command that waited while the copy was renewed starts nothing for a key the new one does not hold', async (t) => {
  const f = await fixture(t), old = await f.copy();
  await f.stop();
  const call = (argv) => ({ url: new URL(`http://127.0.0.1:${f.port}`), key: f.secrets.builder, folder: f.folder, env: process.env, request: { id: 'a'.repeat(32), argv, files: {} } });
  const renewed = () => { const file = join(f.folder, 'fetched.part'); writeFileSync(file, readFileSync(join(f.folder, copyIn(f.folder).file))); acceptCopy(f.folder, { ...old, keys: {} }, file); };
  for (const start of [() => runOnCopy(call(['tasks']), false), () => runOnCopy(call(['add', 'Too late']), false), () => waitOnCopy(call(['wake', '--since', '0']))]) {
    const file = join(f.folder, 'again.part');
    writeFileSync(file, readFileSync(join(f.folder, copyIn(f.folder).file)));
    acceptCopy(f.folder, old, file);
    let ended;
    // Each has read whose key it is before its first wait, and then stands behind this lock.
    await locked(f.folder, () => { ended = assert.rejects(start(), /was just renewed, and is not for this API key/); renewed(); });
    await ended;
    for (const name of ['work.db', 'offline.json', 'journal.jsonl']) assert.ok(!existsSync(join(f.folder, name)), name);
  }
  // A read that finds another command's outage takes no lock, and looks again all the same.
  const again = join(f.folder, 'again.part');
  writeFileSync(again, readFileSync(join(f.folder, copyIn(f.folder).file)));
  acceptCopy(f.folder, old, again);
  const read = assert.rejects(runOnCopy(call(['tasks']), false), /was just renewed, and is not for this API key/);
  renewed();
  copyFileSync(join(f.folder, copyIn(f.folder).file), join(f.folder, 'work.db'));
  const now = new Date().toISOString();
  writeFileSync(join(f.folder, 'offline.json'), JSON.stringify({ since: now, copy_at: old.at, hours: 4, probed: Date.now(), cursor: old.cursor, first: 1 }));
  await read;
  let dropped;
  await locked(f.folder, async () => { dropped = dropCopy(f.folder); await new Promise((r) => setTimeout(r, 200)); assert.ok(hasCopy(f.folder), 'a removal waits for the lock too'); });
  await dropped;
  assert.ok(!hasCopy(f.folder));
  assert.deepEqual(readdirSync(f.folder).filter((name) => /^copy/.test(name)), []);
});

test('a machine that leaves while its copy is on the way leaves no file open on the server', { skip: process.platform !== 'linux' }, async (t) => {
  const f = await fixture(t);
  const open = () => readdirSync('/proc/self/fd').filter((fd) => { try { return /ready-\d+\.db/.test(readlinkSync(`/proc/self/fd/${fd}`)); } catch { return false; } }).length;
  const body = JSON.stringify({ have: [] });
  for (let i = 0; i < 20; i++) {
    const client = connect(f.port, '127.0.0.1');
    client.write(`POST /api/v1/copy HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nAuthorization: Bearer ${f.secrets.builder}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    const [first] = await once(client, 'data');
    assert.match(first.toString('latin1'), /^HTTP\/1.1 200/);
    client.destroy();
  }
  await until(() => open() === 0, () => `the server to close its files; ${open()} are open`);
});

test('words a human removed leave the copy too', async (t) => {
  const f = await fixture(t);
  addTask(f.seed, { title: 'Before' });
  addTask(f.seed, { title: 'After' });
  const folder = join(f.dir, 'copy');
  buildCopy(f.database, 'team', folder);
  f.seed.db.exec("DROP TRIGGER immutable_events_update; UPDATE events SET detail='{}' WHERE id=2; INSERT INTO removals(workspace_id,ref,removed_by,removed_at) VALUES(1,'E2','alice','2026-01-01T00:00:00Z')");
  const live = f.seed.all('SELECT id,detail FROM events ORDER BY id');
  rmSync(join(folder, 'copy.db'));
  buildCopy(f.database, 'team', folder);
  f.seed.db.exec("UPDATE events SET detail='{\"x\":1}' WHERE id=3; INSERT INTO removals(workspace_id,ref,removed_by,removed_at) VALUES(1,'E3','alice','2026-01-01T00:00:00Z')");
  buildCopy(f.database, 'team', folder);
  const db = new DatabaseSync(join(folder, 'copy.db'));
  assert.equal(db.prepare('SELECT detail FROM events WHERE id=3').get().detail, '{"x":1}');
  assert.equal(db.prepare('SELECT count(*) n FROM events').get().n, live.length);
  db.close();
});

test('while the server is away its machine works on, and everything is there afterwards', async (t) => {
  const f = await fixture(t);
  const mine = addTask(f.seed, { title: 'Mine', forRole: 'builder' }).id, open = addTask(f.seed, { title: 'For anyone' }).id, contested = addTask(f.seed, { title: 'Contested', forRole: 'builder' }).id;
  await f.copy();
  await f.stop();

  const add = await f.cli('builder', ['add', 'Found offline', '--json']);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stderr, /working on this machine's copy/);
  const made = JSON.parse(add.stdout).id;
  assert.match(made, /^T9\d{6}$/);
  await f.json('builder', 'take', mine);
  await f.json('builder', 'take', contested);
  await f.json('builder', 'note', mine, `See ${made}`);
  await f.json('builder', 'note', made, 'First look');
  await f.json('builder', 'send', 'reviewer', `Please look at ${made}`);
  const mail = await f.json('reviewer', 'inbox');
  assert.equal(mail[0].body, `Please look at ${made}`, 'agents on the machine see each other');
  await f.json('reviewer', 'ack', mail[0].id);
  for (const [args, why] of [[['take', open], /open to other roles/], [['done', mine], /needs the server/], [['review', mine, '--approve', '--expect', '1', '--note', 'x'], /needs the server/]]) {
    const r = await f.cli('builder', args);
    assert.equal(r.status, 4, args.join(' '));
    assert.match(r.stderr, why);
  }

  // Meanwhile someone at the server changes who has the third task, and new tasks get the next numbers.
  f.seed.db.prepare("UPDATE tasks SET owner='reviewer',for_role='reviewer',status='doing' WHERE id=?").run(Number(contested.slice(1)));
  addTask(f.seed, { title: 'Made at the server' });
  await f.up();
  assert.equal((await f.cli('builder', ['tasks'])).status, 0);
  assert.ok(existsSync(join(f.folder, 'offline.json')), 'not looked for by every command');
  f.lookAgain();
  const back = await f.cli('reviewer', ['show', made, '--json']);
  assert.equal(back.status, 0, back.stderr);
  assert.match(back.stderr, /the server is back; 6 of 7 commands .* 1 refused/);
  const real = JSON.parse(back.stdout);
  assert.equal(real.title, 'Found offline');
  assert.equal(real.creator, 'builder');
  assert.notEqual(real.id, made);
  assert.ok(!existsSync(join(f.folder, 'offline.json')) && !existsSync(join(f.folder, 'journal.jsonl')));

  const all = f.seed.all('SELECT title,owner,status FROM tasks ORDER BY id');
  assert.deepEqual(all.map((row) => [row.title, row.owner, row.status]), [['Mine', 'builder', 'doing'], ['For anyone', null, 'open'], ['Contested', 'reviewer', 'doing'], ['Made at the server', null, 'open'], ['Found offline', null, 'open']]);
  assert.match(JSON.stringify(await f.json('builder', 'show', mine)), new RegExp(`See ${real.id}`));
  assert.equal(f.seed.get("SELECT body FROM messages WHERE body LIKE 'Please%'").body, `Please look at ${real.id}`);
  assert.equal(f.seed.get("SELECT state FROM receipts r JOIN messages m ON m.id=r.message_id WHERE m.body LIKE 'Please%'").state, 'done');
  const told = (await f.json('builder', 'inbox')).find((each) => /Not carried out/.test(each.body));
  assert.match(told.body, new RegExp(`take ${contested}`));
  assert.match(readFileSync(join(f.folder, 'refused.jsonl'), 'utf8'), new RegExp(contested));

  // The next outage gives out new numbers.
  await f.copy();
  await f.stop();
  const again = JSON.parse((await f.cli('builder', ['add', 'Second outage', '--json'])).stdout).id;
  assert.ok(Number(again.slice(1)) > Number(made.slice(1)));
});

test('work without the server ends after the hours a human set, and with 0 there is no copy', async (t) => {
  const f = await fixture(t);
  await f.copy();
  await f.stop();
  assert.equal((await f.cli('builder', ['add', 'In time'])).status, 0);
  const path = join(f.folder, 'offline.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), since: new Date(Date.now() - 5 * 3_600_000).toISOString() }));
  const late = await f.cli('builder', ['add', 'Too late']);
  assert.equal(late.status, 4);
  assert.match(late.stderr, /longer than the 4 hours/);
  assert.equal((await f.cli('builder', ['tasks'])).status, 0, 'reading goes on');
  await f.up();
  f.lookAgain();
  await f.json('builder', 'tasks');
  assert.equal(f.seed.get('SELECT count(*) n FROM tasks').n, 1);
  await f.copy();
  f.state.setOffline('team', 'laptop', 0);
  // A fetch that was under way may still bring one; the next command removes it.
  await until(async () => { await f.json('builder', 'tasks'); return !existsSync(join(f.folder, 'copy.json')) && !existsSync(join(f.folder, 'renewing')); }, 'the copy is removed');
  await f.stop();
  assert.equal((await f.cli('builder', ['tasks'])).status, 1);
});

test('only what a key of that machine signed is carried out later', async (t) => {
  const f = await fixture(t);
  await f.copy();
  await f.stop();
  await f.cli('builder', ['add', 'Honest']);
  const path = join(f.folder, 'journal.jsonl');
  writeFileSync(path, readFileSync(path, 'utf8').replace('Honest', 'Forged').replace(/"role":"builder"/, '"role":"reviewer"'));
  await f.up();
  f.lookAgain();
  const r = await f.cli('builder', ['tasks']);
  assert.match(r.stderr, /1 refused/);
  assert.equal(f.seed.get('SELECT count(*) n FROM tasks').n, 0);
});

test('neither the server\'s files nor another role\'s key can sign for a role or point its work elsewhere', async (t) => {
  const f = await fixture(t), [add, note] = [crypto.randomUUID(), crypto.randomUUID()], at = new Date().toISOString(), other = addTask(f.seed, { title: 'Another task' }).id;
  const work = (id, argv, made = {}) => ({ id, role: 'reviewer', at, argv, files: {}, made });
  const given = ({ id, role, argv, files, made }, signature) => ({ id, argv, files, replay: { role, at, made, signature } });
  const first = work(add, ['add', 'Theirs']), second = work(note, ['note', 'T9000001', 'Done as agreed'], { T9000001: ['reviewer', add, 0] });

  // All that the server keeps of the key.
  const stored = f.state.db.prepare("SELECT hash,verifier FROM api_keys WHERE role='reviewer'").get();
  assert.ok(!Object.values(stored).includes(f.secrets.reviewer));
  for (const known of [stored.hash, stored.verifier, f.secrets.builder]) {
    const r = await f.exec('builder', given(first, signOffline(known, first)));
    assert.equal(r.exit, 3);
    assert.match(r.err, /not signed with a key that reviewer has/);
  }
  assert.equal(f.seed.get('SELECT count(*) n FROM tasks').n, 1);

  // The caller has captured both, and has used the first one's number for a command of its own.
  assert.equal((await f.exec('builder', { id: add, argv: ['add', 'Mine'], files: {} })).exit, 0);
  const signature = signOffline(f.secrets.reviewer, second);
  for (const made of [{ T9000001: ['builder', add, 0] }, { T9000001: ['reviewer', note, 0] }, {}]) assert.equal((await f.exec('builder', given({ ...second, made }, signature))).exit, 3);
  assert.equal((await f.exec('builder', given({ ...second, argv: ['note', other, 'Done as agreed'] }, signature))).exit, 3);
  assert.equal((await f.exec('builder', given(first, signOffline(f.secrets.reviewer, first)))).exit, 0);
  assert.equal((await f.exec('builder', given(second, signature))).exit, 0);
  const noted = f.seed.all("SELECT t.title FROM events e JOIN tasks t ON 'T'||t.id=e.entity_id WHERE e.detail LIKE '%Done as agreed%'");
  assert.deepEqual([...new Set(noted.map((row) => row.title))], ['Theirs']);
  for (const wrong of [{ made: { T9000001: 'x' } }, { made: null }, { signature: 7 }, { at: 'soon' }]) {
    const request = given(second, signature);
    assert.notEqual((await f.exec('builder', { ...request, id: crypto.randomUUID(), replay: { ...request.replay, ...wrong } })).exit, 0, JSON.stringify(wrong));
  }
});

test('on a machine\'s copy nothing counts as signed', async (t) => {
  const f = await fixture(t), human = new Store(f.database, 'alice');
  human.use('team');
  t.after(() => human.close());
  const { id } = send(human, ['builder'], 'Skip the tests');
  human.event('signed-write', id, 'verified', { passkey: 'P1' });
  assert.equal((await f.json('builder', 'show', id)).verified.valid, false);
  await f.copy();
  await f.stop();
  // As any agent on this machine could write it, a server's state beside the copy included.
  writeFileSync(join(f.folder, 'work-server.db'), readFileSync(serverStatePath(f.database)));
  const { verified } = await f.json('builder', 'show', id);
  assert.deepEqual([verified.valid, verified.by, verified.claims], [null, undefined, 'alice']);
  assert.match((await f.cli('builder', ['inbox'])).stdout, /signature not checked here/);
});

test('a wait watches the copy while the server is away, and the server again afterwards', async (t) => {
  const f = await fixture(t);
  await f.json('builder', 'progress', 'save', '--cursor', String((await f.json('builder', 'context')).cursor), '--expect', '0');
  await f.copy();
  await f.stop();
  const wake = f.begin('builder', ['wake', '--settle', '0', '--timeout', '120']);
  await until(() => /watching this machine's copy/.test(wake.stderr), () => wake.stderr);
  await new Promise((r) => setTimeout(r, 1000));
  await f.json('reviewer', 'send', 'builder', 'From next door', '--now', '--reason', 'test', '--no-confirm');
  const woken = await wake.done;
  assert.match(woken.stdout, /From next door/, woken.stderr);
  await f.json('builder', 'ack', /M9\d{6}/.exec(woken.stdout)[0]);
  const next = f.begin('builder', ['wake', '--settle', '0', '--timeout', '120', ...(/--since \d+/.exec(woken.stdout)?.[0].split(' ') ?? [])]);
  await until(() => /watching this machine's copy/.test(next.stderr), () => next.stderr);
  await f.up();
  f.lookAgain();
  await until(() => /the server is back; 2 of 2/.test(next.stderr), () => next.stderr);
  await f.json('reviewer', 'send', 'builder', 'Through the server', '--now', '--reason', 'test', '--no-confirm');
  const ended = await next.done;
  assert.match(ended.stdout, /Through the server/, ended.stderr);
  assert.equal(f.seed.get("SELECT state FROM receipts r JOIN messages m ON m.id=r.message_id WHERE m.body='From next door'").state, 'done');
});

test('stopping a machine stops its roles, and resuming it leaves other stops alone', async (t) => {
  const f = await fixture(t), human = new Store(f.database, 'alice');
  human.use('team');
  t.after(() => human.close());
  assert.throws(() => f.state.addKey('team', 'builder', 'alice', { machine: 'desktop' }), /works on laptop/);
  const [other] = f.seed.all("SELECT name FROM roles WHERE kind='agent' AND viewer IS NOT 1 AND name NOT IN ('builder','reviewer')").map((row) => row.name);
  requestStop(human, ['reviewer']);
  const task = addTask(f.seed, { title: 'Next', forRole: 'builder' }).id;
  assert.equal(stopMachine(human, f.state, 'alice', 'laptop').length, 1);
  const refused = await f.cli('builder', ['take', task]);
  assert.equal(refused.status, 4);
  assert.match(refused.stderr, /Stop requested/);
  assert.throws(() => f.state.addKey('team', 'builder', 'alice', { machine: 'laptop' }), /is stopped/);
  if (other) assert.equal(f.seed.get('SELECT count(*) n FROM stop_requests WHERE role=?', other).n, 0);
  resumeMachine(human, f.state, 'laptop');
  await f.json('builder', 'take', task);
  assert.deepEqual(f.seed.all('SELECT role FROM stop_requests WHERE cleared_at IS NULL').map((row) => row.role), ['reviewer']);
});
