// T6784: a new build is compared with the installed one by the queries it asks. Synthetic databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { once } from 'node:events';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask } from '../dist/tasks.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { setHold } from '../dist/install-hold.js';
import { allowedFrom, judge, liveFile } from '../scripts/real-db-compare.mjs';
import { fixtureConfig } from './fixtures/team.mjs';

const counter = resolve('scripts/query-count.mjs'), compare = resolve('scripts/real-db-compare.mjs');
const folder = (t) => { const dir = mkdtempSync(join(tmpdir(), 'real-db-compare-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const ran = (queries, more = {}) => ({ exit: 0, queries, held: {}, cpu_ms: 100, ...more });

test('a fifth more and at least twenty more queries is a failure; less of either is not', () => {
  const fails = (before, after, allowed) => judge('pick', ran(before), ran(after), allowed).fail.length > 0;
  assert.deepEqual([fails(100, 120), fails(100, 119), fails(1000, 1199), fails(1000, 1200), fails(10, 29), fails(10, 30), fails(100, 50)], [true, false, false, true, false, true, false]);
  assert.match(judge('round', ran(2690), ran(1396)).warn[0], /far less/); assert.deepEqual(judge('round', ran(2690), ran(2600)).warn, []);
  assert.match(judge('pick', ran(1135), ran(9615)).fail[0], /asks 9615 queries, 1135 before/);
  const allowed = allowedFrom('# a comment\n\npick 1500 T1 the pick reads the marks of a task\n');
  assert.deepEqual([fails(1000, 1500, allowed), fails(1000, 1501, allowed)], [false, true], 'up to the figure and no further');
  assert.match(judge('pick', ran(1000), ran(1500), allowed).warn[0], /T1 the pick reads/);
  for (const line of ['pick', 'pick many T1 why', 'pick 10', 'pick 10 why']) assert.throws(() => allowedFrom(line), /COMMAND QUERIES TASK why/);
});

test('a program under the write lock is a fault only where the installed build has none; processor time only warns', () => {
  assert.match(judge('round', ran(10), ran(10, { held: { git: 2 } })).fail[0], /git under the write lock, 2 times, 0 before/);
  assert.deepEqual(judge('round', ran(10, { held: { git: 2 } }), ran(10, { held: { git: 2 } })).fail, []);
  const slow = judge('round', ran(10), ran(10, { cpu_ms: 5000 })); assert.deepEqual(slow.fail, []); assert.match(slow.warn[0], /processor time/);
  assert.match(judge('round', ran(10), { exit: 1, why: 'ended with 1' }).fail[0], /ended with 1/);
  assert.match(judge('round', ran(10), undefined).fail[0], /did not run/);
  assert.deepEqual(judge('round', { exit: 3 }, { exit: 3 }).fail, []); assert.equal(judge('round', ran(10), { exit: 3, why: 'x' }).fail.length, 1);
  const fresh = judge('round', { exit: 1 }, ran(10)); assert.deepEqual(fresh.fail, []); assert.match(fresh.warn[0], /nothing to compare/);
});

/** Runs a few lines under the counter and gives its figures. */
function counted(dir, code, env = {}) {
  const file = join(dir, 'count.json'), script = join(dir, 'part.mjs'); writeFileSync(script, code);
  const run = spawnSync(process.execPath, ['--import', counter, script], { encoding: 'utf8', env: { ...process.env, QUERY_COUNT_FILE: file, ...env } });
  return { ...run, figures: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined };
}

test('statements are counted from outside, with what is started under the write lock, on a clock that is given', (t) => {
  const { stdout, stderr, figures } = counted(folder(t), `import { DatabaseSync } from 'node:sqlite'; import { spawnSync } from 'node:child_process'; import { readdirSync } from 'node:fs';
    const d = new DatabaseSync(':memory:'); d.exec('CREATE TABLE x(a)'); const add = d.prepare('INSERT INTO x VALUES(?)');
    d.exec('BEGIN'); spawnSync(process.execPath, ['-e', '']); d.exec('COMMIT');
    d.exec('BEGIN IMMEDIATE'); add.run(1); add.run(2); spawnSync(process.execPath, ['-e', '']); readdirSync('/proc'); d.exec('COMMIT'); spawnSync(process.execPath, ['-e', '']);
    console.log([d.prepare('SELECT count(*) n FROM x').get().n, new Date().toISOString().slice(0, 16), new Date(0).getTime()].join(' '));`, { QUERY_COUNT_CLOCK: String(Date.parse('2026-12-01T10:00:00Z')) });
  assert.equal(stdout.trim(), '2 2026-12-01T10:00 0', stderr);
  assert.equal(figures.queries, 8); assert.deepEqual(figures.held, { node: 1, 'a look at every process': 1 });
});

test('the inert mode starts, signals, reaches and writes nothing outside its folder, also when the code fails', (t) => {
  const dir = folder(t), inside = join(dir, 'copy'), outside = join(dir, 'outside'); mkdirSync(inside); mkdirSync(outside); writeFileSync(join(outside, 'kept'), 'as it was'); new DatabaseSync(join(outside, 'real.db')).exec('CREATE TABLE x(a)');
  const { stdout, stderr, status, figures } = counted(dir, `import * as c from 'node:child_process'; import * as f from 'node:fs'; import * as p from 'node:fs/promises'; import { DatabaseSync } from 'node:sqlite'; import { connect } from 'node:net'; import { get } from 'node:http';
    const out = ${JSON.stringify(outside)}, own = ${JSON.stringify(inside)}, allowed = [];
    const deny = async (name, fn) => { try { await fn(); allowed.push(name); } catch (e) { if (e.code !== 'EPERM') allowed.push(name + ' ' + e.message); } };
    for (const name of ['spawn', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) await deny(name, () => c[name]('touch', [out + '/' + name]));
    if (c.spawnSync('touch', [out + '/sync']).error?.code !== 'EPERM') allowed.push('spawnSync');
    await deny('kill', () => process.kill(process.ppid, 'SIGTERM')); process.kill(process.ppid, 0);
    await deny('connect', () => connect('/tmp/none.sock')); await deny('http', () => get('http://127.0.0.1:9')); await deny('fetch', () => fetch('http://127.0.0.1:9'));
    for (const [name, fn] of Object.entries({ write: () => f.writeFileSync(out + '/w', ''), append: () => f.appendFileSync(out + '/kept', 'x'), open: () => f.openSync(out + '/kept', f.constants.O_RDWR | f.constants.O_CREAT), openw: () => f.openSync(out + '/o', 'w'),
      rm: () => f.rmSync(out + '/kept'), unlink: () => f.unlinkSync(out + '/kept'), rename: () => f.renameSync(out + '/kept', own + '/x'), mkdir: () => f.mkdirSync(out + '/d'), link: () => f.symlinkSync('/', out + '/l'), copy: () => f.copyFileSync(own, out + '/c'), promise: () => p.writeFile(out + '/p', ''), stream: () => f.createWriteStream(out + '/s') })) await deny(name, fn);
    await deny('database', () => new DatabaseSync(out + '/x.db').exec('CREATE TABLE x(a)'));
    try { new DatabaseSync(out + '/real.db').exec('CREATE TABLE y(a)'); allowed.push('real'); } catch (e) { if (!/readonly/.test(e.message)) allowed.push(e.message); } const d = new DatabaseSync(own + '/x.db'); d.exec('CREATE TABLE x(a)');
    await deny('attach', () => d.exec("ATTACH '" + out + "/a.db' AS a")); await deny('attach?', () => d.prepare('ATTACH ? AS a')); await deny('vacuum', () => d.exec("VACUUM INTO '" + out + "/v.db'"));
    f.writeFileSync(own + '/w', 'fine'); console.log(f.readFileSync(out + '/kept', 'utf8'), JSON.stringify(allowed)); throw new Error('fails');`, { QUERY_COUNT_INERT: inside });
  assert.equal(stdout.trim(), 'as it was []', stderr);
  assert.equal(status, 1); assert.deepEqual(readdirSync(outside).sort(), ['kept', 'real.db', 'x.db']); assert.equal(readFileSync(join(outside, 'x.db')).length, 0); assert.ok(figures.refused['starting touch'] >= 7, 'the figures come also from a run that fails');
});

test('a lock of a second on the live file is waited out, when it is opened and when it is copied (T6809)', async (t) => {
  const dir = folder(t), db = join(dir, 'live.db'), first = new DatabaseSync(db); first.exec('PRAGMA journal_mode=WAL; CREATE TABLE x(a); INSERT INTO x VALUES(1)'); first.close();
  // Another process holds the whole file until it is told, and then a second more.
  const held = async () => {
    const other = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite'), d = new DatabaseSync(process.argv[1]);
      d.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO x VALUES(1)'); process.send('held');
      process.once('message', () => setTimeout(() => { d.exec('COMMIT'); d.close(); process.disconnect(); }, 1000));`, db], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    t.after(() => other.kill('SIGKILL')); // a check that fails ends the test, not the whole run waiting for a lock nobody lets go
    const ended = once(other, 'exit'); assert.deepEqual(await Promise.race([once(other, 'message'), ended]).then(([said]) => said), 'held');
    return { ended, inASecond: () => new Promise((sent) => other.send('go', sent)) };
  };
  const count = (d) => d.prepare('SELECT count(*) n FROM x').get().n, plain = () => new DatabaseSync(db, { readOnly: true });
  let lock = await held(), reader = plain();
  assert.throws(() => count(reader), /database is locked/, 'without a wait it fails'); reader.close();
  await lock.inASecond(); reader = liveFile(db); assert.equal(count(reader), 2, 'read after the other was done'); reader.close();
  assert.deepEqual(await lock.ended, [0, null]);
  // Without a wait Node 24 refuses the copy and Node 26.15 tries until the lock is gone, so only the read is asked that way.
  lock = await held(); reader = plain(); assert.throws(() => count(reader), /database is locked/, 'locked again'); reader.close();
  await lock.inASecond(); reader = liveFile(db); await backup(reader, join(dir, 'copy.db'), { rate: 100_000 }); reader.close();
  assert.deepEqual(await lock.ended, [0, null]);
  const copy = new DatabaseSync(join(dir, 'copy.db')); assert.equal(count(copy), 3); copy.close();
});

/** A small database with a supervisor and some tasks, and a build that is this one, or this one asking more in its pick. */
function small(t) {
  const dir = folder(t), db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  setSupervisorPolicy(s, { version: 1, controller_id: randomUUID(), controller_role: 'lead', worker_roles: ['a'], repository_ids: [], controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: 1 });
  for (let i = 0; i < 5; i++) addTask(s, { title: `Fixture ${i}` });
  setHold(s, 'install', 'as HA sets it before an install'); s.close();
  const build = (name, change) => {
    const to = join(dir, name); mkdirSync(join(to, 'bin'), { recursive: true }); mkdirSync(join(to, 'scripts'));
    for (const part of ['dist', 'package.json', 'bin']) cpSync(part, join(to, part), { recursive: true });
    if (existsSync('node_modules')) symlinkSync(resolve('node_modules'), join(to, 'node_modules')); change?.(to); return to;
  };
  const run = (to, installed) => new Promise((done) => {
    const p = spawn(process.execPath, [compare, to, db, '--installed', installed, '--workspace', 'team', '--role', 'a'], { env: { ...process.env, XDG_STATE_HOME: join(dir, 'state') } }), out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) p[name].on('data', (d) => { out[name] += d; });
    p.on('close', (status) => done({ status, ...out }));
  });
  return { dir, db, build, run };
}

test('a build passes against itself, one that asks more fails and names the command, and the copies are gone', async (t) => {
  const f = small(t), before = readFileSync(f.db), same = f.build('same');
  const slower = (to) => { const file = join(to, 'dist/pick.js'), code = readFileSync(file, 'utf8'), head = 'export function pick(s, options = {}) {'; assert.ok(code.includes(head)); writeFileSync(file, code.replace(head, `${head} for (let i = 0; i < 40; i++) s.get('SELECT 1');`)); };
  const slow = f.build('slow', slower), let_ = f.build('let', (to) => { slower(to); writeFileSync(join(to, 'scripts/real-db-allowed.txt'), ['pick', 'workers', 'supervise-status', 'round'].map((name) => `${name} 100000 T1 fixture\n`).join('')); });
  const [even, more, allowed] = await Promise.all([f.run(same, same), f.run(slow, same), f.run(let_, same)]);
  assert.equal(even.status, 0, even.stdout + even.stderr); assert.match(even.stdout, /real-db-compare PASS\n$/); assert.match(even.stdout, /^round +\d+ +\d+/m);
  assert.equal(more.status, 1, more.stdout + more.stderr); assert.match(more.stdout, /FAIL pick: asks \d+ queries, \d+ before/); assert.match(more.stdout, /real-db-compare FAIL \d+\n$/);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr); assert.match(allowed.stdout, /note pick: grown as allowed: T1 fixture/);
  assert.doesNotMatch(more.stdout + even.stdout, /Fixture/, 'no row is printed');
  assert.deepEqual(readdirSync(join(f.dir, 'state/sassato-real-db-check')), []); assert.deepEqual(readFileSync(f.db), before);
});
