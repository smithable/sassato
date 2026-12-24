import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { Alerts } from '../dist/alerts.js';
import { fetchOffsite, makeBackupKey, sendOffsite } from '../dist/offsite.js';
import { authorization, bucketFrom } from '../dist/s3.js';
import { startServer } from '../dist/server.js';
import { extractSnapshot, takeSnapshot } from '../dist/snapshots.js';
import { Store } from '../dist/storage.js';
import { addTask } from '../dist/tasks.js';

const access = { id: 'test-id', secret: 'test-secret', region: 'eu-north-1' };
const until = async (ready, what) => { for (let i = 0; i < 200; i++) { if (await ready()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${typeof what === 'function' ? what() : what}`); };

/** A store in memory that checks each signature by making it again from what arrived. */
async function store(t) {
  const objects = new Map(), state = { objects, refuse: undefined, puts: 0 };
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts), path = decodeURIComponent(req.url), names = /SignedHeaders=([^,]+)/.exec(req.headers.authorization)[1].split(';');
    const expected = authorization(access, req.method, path, Object.fromEntries(names.map((name) => [name, req.headers[name]])), req.headers['x-amz-date']);
    const reply = (status, content = '') => { res.writeHead(status); res.end(content); };
    if (expected !== req.headers.authorization || req.headers['x-amz-content-sha256'] !== createHash('sha256').update(body).digest('hex')) return reply(403, '<Code>SignatureDoesNotMatch</Code>');
    if (state.refuse?.(req.method, path)) return reply(403, '<Code>AccessDenied</Code>');
    if (req.method === 'PUT') { state.puts++; objects.set(path, body); return reply(200); }
    if (req.method === 'DELETE') { objects.delete(path); return reply(204); }
    return objects.has(path) ? reply(200, objects.get(path)) : reply(404, '<Code>NoSuchKey</Code>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { AWS_ACCESS_KEY_ID: access.id, AWS_SECRET_ACCESS_KEY: access.secret, AWS_REGION: access.region, AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${server.address().port}` };
  return Object.assign(state, { env, bucket: bucketFrom('s3://backups/team one', env) });
}
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-offsite-')), database = join(dir, 'state.db'), s = new Store(database, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']);
  s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { dir, database, s, folder: join(dir, 'backups'), key: join(dir, 'backup.key') };
}

test('requests are signed as in the examples AWS publishes', () => {
  const example = { id: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' }, at = '20130524T000000Z', host = 'examplebucket.s3.amazonaws.com';
  const empty = createHash('sha256').update('').digest('hex'), content = createHash('sha256').update('Welcome to Amazon S3.').digest('hex');
  assert.match(authorization(example, 'GET', '/test.txt', { Host: host, Range: 'bytes=0-9', 'x-amz-content-sha256': empty, 'x-amz-date': at }, at), /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.match(authorization(example, 'PUT', '/test$file.text', { Host: host, Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-content-sha256': content, 'x-amz-date': at, 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, at),
    /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
});

test('S3 gets only what is new, sealed, and gives a snapshot back that restores', async (t) => {
  const f = workspace(t), s3 = await store(t);
  makeBackupKey(f.key);
  assert.throws(() => makeBackupKey(f.key), /exists/);
  f.s.tx(() => { for (let i = 0; i < 300; i++) addTask(f.s, { title: `Readable ${i}`, body: 'word '.repeat(300) + i }); });
  const first = await takeSnapshot([f.database], f.folder), address = 's3://backups/team one', send = () => sendOffsite(f.folder, address, f.key, s3.bucket);
  const { pieces } = await send(), puts = s3.puts;
  assert.ok(pieces > 5);
  await send();
  assert.equal(s3.puts, puts, 'nothing is sent twice');
  addTask(f.s, { title: 'Another' });
  await takeSnapshot([f.database], f.folder);
  assert.ok((await send()).pieces < pieces);
  const names = [...s3.objects.keys()].join('\n'), hashes = readdirSync(join(f.folder, 'pieces'), { recursive: true }).filter((file) => file.endsWith('.gz')).map((file) => file.slice(-67, -3));
  assert.ok(hashes.every((hash) => !names.includes(hash)));
  assert.ok([...s3.objects].every(([name, body]) => !body.includes('"files"') && !(name.includes('/pieces/') && body.readUInt16BE() === 0x1f8b && body.readUInt16BE(12) === 0x1f8b)), 'neither lists nor packed pieces are readable');

  for (const [name, count] of [[undefined, 301], [first.name, 300]]) {
    const folder = join(f.dir, `fetched-${count}`);
    await fetchOffsite(address, folder, f.key, name, s3.bucket);
    const db = new Store(extractSnapshot(folder, join(f.dir, `out-${count}`)).files[0].path);
    db.use('team');
    assert.equal(db.get('SELECT count(*) n FROM tasks').n, count);
    db.close();
  }
  const other = join(f.dir, 'other.key');
  makeBackupKey(other);
  await assert.rejects(fetchOffsite(address, join(f.dir, 'x'), other, undefined, s3.bucket), /does not fit this key/);
  chmodSync(f.key, 0o644);
  await assert.rejects(send(), /chmod 600/);
  chmodSync(f.key, 0o600);
  const [one, two] = [...s3.objects.keys()].filter((name) => name.includes('/pieces/'));
  s3.objects.set(one, s3.objects.get(two));
  await assert.rejects((async () => { await fetchOffsite(address, join(f.dir, 'y'), f.key, undefined, s3.bucket); await fetchOffsite(address, join(f.dir, 'z'), f.key, first.name, s3.bucket); })(), /was changed/);
});

test('a transfer that fails ends whole: nothing goes on behind it, and it can be done again', async (t) => {
  const f = workspace(t), s3 = await store(t), address = 's3://backups/team one', settle = () => new Promise((r) => setTimeout(r, 300));
  makeBackupKey(f.key);
  f.s.tx(() => { for (let i = 0; i < 300; i++) addTask(f.s, { title: `Task ${i}`, body: `${Math.random()} `.repeat(300) }); });
  await takeSnapshot([f.database], f.folder);
  const send = () => sendOffsite(f.folder, address, f.key, s3.bucket);
  let asked = 0;
  s3.refuse = () => ++asked === 3;
  await assert.rejects(send(), /AccessDenied/);
  const puts = s3.puts, listed = JSON.parse(readFileSync(join(f.folder, 'offsite.json'), 'utf8')).pieces.length;
  await settle();
  assert.equal(s3.puts, puts);
  assert.equal(listed, puts, 'what was sent is remembered');
  s3.refuse = undefined;
  await send();

  const folder = join(f.dir, 'fetched'), fetch = () => fetchOffsite(address, folder, f.key, undefined, s3.bucket);
  asked = 0;
  s3.refuse = () => ++asked === 5;
  await assert.rejects(fetch(), /AccessDenied/);
  await settle();
  assert.equal(existsSync(folder), false);
  s3.refuse = undefined;
  await fetch();
  extractSnapshot(folder, join(f.dir, 'out'));
});

test('a login that may not delete still sends backups', async (t) => {
  const f = workspace(t), s3 = await store(t);
  makeBackupKey(f.key);
  await takeSnapshot([f.database], f.folder);
  const send = () => sendOffsite(f.folder, 's3://backups/team one', f.key, s3.bucket);
  await send();
  s3.refuse = (method) => method === 'DELETE';
  const [old] = readdirSync(join(f.folder, 'snapshots'));
  addTask(f.s, { title: 'More' });
  await takeSnapshot([f.database], f.folder);
  rmSync(join(f.folder, 'snapshots', old));
  await send();
  addTask(f.s, { title: 'Again' });
  await takeSnapshot([f.database], f.folder);
  assert.ok((await send()).pieces > 0);
});

test('the server sends its backups, tries the newest one out, and says when a backup fails and works again', async (t) => {
  const f = workspace(t), s3 = await store(t), heard = [], listener = createServer(async (req, res) => { let text = ''; for await (const part of req) text += part; heard.push(`${req.method} ${text}`); res.end(); }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  makeBackupKey(f.key);
  const url = `http://127.0.0.1:${listener.address().port}/`, env = { ...s3.env, SASSATO_ALERT_URL: url, SASSATO_HEARTBEAT_URL: url }, before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const lines = [], { log } = console;
  console.log = (line) => lines.push(line);
  let running;
  t.after(async () => { console.log = log; for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; listener.close(); });
  const start = () => startServer({ database: f.database, workspace: 'team', origin: 'http://localhost:1', port: 0, backups: f.folder, s3: 's3://backups/team', backupKey: f.key });
  s3.refuse = () => true;
  running = await start();
  await until(() => heard.some((each) => /POST Sassato: the copy to S3 FAILED/.test(each)), () => lines.join('\n'));
  await running.close();
  s3.refuse = undefined;
  running = await start();
  await until(() => lines.some((line) => /restored snapshot \S+ as a test: 0 tasks/.test(line)), () => lines.join('\n'));
  await running.close();
  assert.ok(heard.some((each) => each.startsWith('GET')), 'a heartbeat');
  assert.ok(heard.every((each) => !each.includes('team')), 'no names leave the server');
});

test('an alert is said once, and again when it is over', async (t) => {
  const heard = [], listener = createServer(async (req, res) => { let text = ''; for await (const part of req) text += part; heard.push(text); res.end(); }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const alerts = new Alerts(() => {}, { SASSATO_ALERT_URL: `http://127.0.0.1:${listener.address().port}/` });
  alerts.about('x', undefined, 'the backup');
  for (let i = 0; i < 3; i++) alerts.about('x', 'disk full', 'the backup');
  await until(() => heard.length === 1, 'the alert');
  alerts.about('x', undefined, 'the backup');
  await until(() => heard.length === 2, 'the end of it');
  assert.match(heard[0], /the backup FAILED/);
  assert.match(heard[1], /works again/);
  assert.throws(() => new Alerts(() => {}, { SASSATO_ALERT_URL: 'http://example.com' }), /https/);
});
