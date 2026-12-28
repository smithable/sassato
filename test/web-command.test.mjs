import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const folder = (t) => { const dir = mkdtempSync(join(tmpdir(), 'sassato-web-command-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const clean = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SASSATO_'))), ...extra });
/** A made-up workspace, with the viewer role unless told otherwise. */
function workspace(t, bin, { viewer = true } = {}) {
  const db = join(folder(t), 'state.db');
  const run = (role, ...args) => {
    const r = spawnSync(process.execPath, [bin, ...args, '--workspace', 'team', ...(role ? ['--as', role] : []), '--json'], { encoding: 'utf8', env: clean({ SASSATO_DB: db, ...(role === 'human' ? { SASSATO_ROLE: 'human' } : {}) }) });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  run('', 'init', '--config', fixtureConfig);
  if (viewer) run('human', 'role', 'set', 'web-viewer', '--viewer');
  return { db, run };
}
async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); server.close(); await once(server, 'close'); return port;
}
/** Starts the page and waits for the line it prints. */
async function started(t, command, args, env, cwd) {
  const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = '';
  const ended = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await ended; } });
  child.stderr.on('data', (chunk) => { err += chunk; });
  await new Promise((ready, failed) => {
    child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) ready(); });
    ended.then(([code]) => failed(new Error(`ended with ${code}: ${err}`)));
  });
  return out;
}
const get = (port, path, { host = `localhost:${port}`, to = '127.0.0.1', method = 'GET', headers = {} } = {}) => new Promise((done, failed) => {
  const req = request({ hostname: to, port, path, method, timeout: 3000, headers: { Host: host, ...headers } }, (res) => {
    let text = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { text += chunk; }); res.on('end', () => done({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('timeout', () => req.destroy(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' }))); req.on('error', failed); req.end();
});

test('the packed program, installed offline in an empty folder, shows its page to this computer only', async (t) => {
  const dir = folder(t), into = join(dir, 'empty'); mkdirSync(into);
  const npm = (args, cwd) => { const r = spawnSync('npm', args, { cwd, encoding: 'utf8', env: clean({ npm_config_cache: join(dir, 'cache'), npm_config_registry: 'http://127.0.0.1:9' }) }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const [packed] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', dir], resolve('.')));
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', into, join(dir, packed.filename)], into);
  const root = join(into, 'node_modules/sassato'), sassato = join(root, 'bin/sassato.js');
  assert.ok(existsSync(join(root, 'web/server.mjs')) && !existsSync(join(root, 'test')));

  const { db, run } = workspace(t, sassato), { id } = run('b', 'add', 'Packed work'); run('b', 'take', id);
  run('b', 'ask-human', run('b', 'add', 'Packed question').id, 'Which colour?', '--for', 'human'); run('human', 'workspace', 'set', '--question-viewers', '{"web-viewer":["human"]}', '--stats-viewers', 'web-viewer');
  const port = await freePort();
  // The role of the session that starts it changes nothing: every read is the viewer's.
  const line = await started(t, join(into, 'node_modules/.bin/sassato'), ['web', '--port', String(port), '--workspace', 'team'], clean({ SASSATO_DB: db, SASSATO_ROLE: 'b' }), into);
  assert.equal(line, `team at http://localhost:${port}/ for this computer only. Ctrl+C ends it.\n`);

  const pages = await Promise.all(['/', '/tasks', '/questions', '/stats', '/said', '/changes'].map((path) => get(port, path)));
  assert.deepEqual(pages.map((page) => page.status), [200, 200, 200, 200, 503, 503], 'the last two are not allowed yet');
  assert.match(pages[1].text, /Packed work/); assert.match(pages[2].text, /Which colour\?/);
  for (const { text, headers } of pages) { assert.doesNotMatch(text, /<script/i); assert.match(headers['content-security-policy'], /^default-src 'none'; style-src 'unsafe-inline'; form-action 'self'/); }

  assert.deepEqual((await Promise.all([
    get(port, '/', { host: 'example.com' }), get(port, '/', { host: `example.com:${port}` }), get(port, '/', { host: 'localhost:8300' }),
    get(port, '/', { headers: { 'Sec-Fetch-Site': 'cross-site' } }), get(port, '/', { method: 'POST' }),
  ])).map((page) => page.status), [400, 400, 400, 403, 405]);
  // It listens on the loopback address alone, so nothing answers on the addresses others reach this computer by.
  const others = Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
  for (const to of [...others, ...(process.platform === 'linux' ? ['127.0.0.2'] : [])]) await assert.rejects(get(port, '/', { to }), { code: /ECONNREFUSED|ETIMEDOUT/ }, to);
});

test('what stops the page is said in one line, with what to do', async (t) => {
  const bin = resolve('bin/sassato.js'), { db } = workspace(t, bin), bare = workspace(t, bin, { viewer: false }), named = workspace(t, bin, { viewer: false });
  named.run('human', 'role', 'set', 'web-viewer');
  const held = createServer(); held.listen(0, '127.0.0.1'); await once(held, 'listening'); t.after(() => held.close());
  const { port } = held.address(), empty = folder(t);
  const says = (args, env = {}) => {
    const r = spawnSync(process.execPath, [bin, 'web', ...args], { encoding: 'utf8', cwd: empty, timeout: 20_000, env: clean({ SASSATO_DB: db, ...env }) });
    assert.ok(r.status > 0 && r.stdout === '', `${args}: ${r.status} ${r.stdout}`); assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr); return r.stderr;
  };
  assert.match(says(['--workspace', 'team', '--port', String(port)]), new RegExp(`Port ${port} is in use\\. .*sassato web --port \\d+`));
  for (const wrong of ['0', '65536', '80a', '-1', '1e3', '']) assert.match(says(['--workspace', 'team', `--port=${wrong}`]), /--port takes a number from 1 to 65535, such as --port 8300/, wrong);
  assert.match(says(['--workspace', 'other']), /There is no workspace other in .*--workspace, or make it with sassato init/);
  assert.match(says([]), /Choose --workspace/);
  assert.match(says(['--workspace', 'team'], { SASSATO_DB: join(empty, 'none.db') }), /run sassato init first/);
  assert.match(says(['--workspace', 'team'], { SASSATO_DB: bare.db }), /A human makes it: sassato role set web-viewer --viewer --workspace team --as HUMAN/);
  assert.match(says(['--workspace', 'team'], { SASSATO_DB: named.db }), /The role web-viewer in team is not a viewer/);
  assert.match(says(['--workspace', 'team', '--as', 'web-viewer']), /viewer role may only run/);
});

test('8300 stays the usual port, and the page still starts as a file of its own', async (t) => {
  assert.equal((await import('../web/server.mjs')).usualPort, 8300);
  const none = spawnSync(process.execPath, [resolve('web/server.mjs')], { encoding: 'utf8', env: clean({}) });
  assert.deepEqual([none.status, none.stderr], [1, "Set SASSATO_WEB_WORKSPACE to the viewer's workspace.\n"]);
  assert.match(readFileSync('web/sassato-web.service', 'utf8'), /^ExecStart=\/usr\/bin\/env sassato web$/m);
});
