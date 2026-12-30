// A disposable workspace that moves to a server and back (docs/design/authority-rehearsal.md). Synthetic data only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initWorkspace } from '../../dist/admin.js';
import { ServerState, serverStatePath } from '../../dist/server-state.js';
import { startServer } from '../../dist/server.js';
import { verifiedBy } from '../../dist/signed-writes.js';
import { Store } from '../../dist/storage.js';
import { authenticator } from './passkey.mjs';

export const WORKSPACE = 'rehearsal';
export const freePort = async () => { const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address(); probe.close(); await once(probe, 'close'); return port; };
export const until = async (ready, what) => { for (let i = 0; i < 600; i++) { if (await ready()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${what}`); };

/** One command of the CLI with this environment and nothing else of ours. */
export function begin(args, env, cwd) {
  const child = spawn(process.execPath, [resolve('bin/sassato.js'), ...args], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { child, stdout: '', stderr: '', status: undefined };
  child.stdout.on('data', (part) => { result.stdout += part; });
  child.stderr.on('data', (part) => { result.stderr += part; });
  result.done = once(child, 'close').then(([status]) => Object.assign(result, { status }));
  return result;
}

/** A folder for one rehearsal, with the old machine's database in it. */
export function disposable(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-authority-')), home = join(dir, 'home'), old = join(dir, 'old', 'state.db');
  mkdirSync(home);
  const open = [], children = [];
  /** Writes to a database beside whatever serves it, as this role. */
  const as = (actor, path) => { const s = new Store(path, actor); s.use(WORKSPACE); open.push(s); return s; };
  const seed = new Store(old, undefined, { create: true });
  initWorkspace(seed, WORKSPACE, undefined, ['alice', 'bob']);
  seed.close();
  t.after(() => { for (const { child } of children) child.kill('SIGKILL'); for (const s of open) try { s.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { dir, home, old, as, children };
}

/** The server on this database, with one person's passkey and keys for the agents, as docs/server.md sets it up. */
export async function serving(t, f, database, { port, device } = {}) {
  port ??= await freePort();
  const origin = `http://localhost:${port}`, state = new ServerState(database);
  let running;
  const up = async () => { running = await startServer({ database, workspace: WORKSPACE, origin, port, copyMs: 0 }); };
  const down = async () => { const each = running; running = undefined; await each?.close(); };
  await up();
  t.after(async () => { await down(); try { state.close(); } catch { /* closed by the test */ } });
  const http = (method, path, value, headers = {}) => new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { Host: `localhost:${port}`, ...(method === 'POST' ? { Origin: origin, 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (part) => { text += part; });
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', fail);
    req.end(value === undefined ? undefined : JSON.stringify(value));
  });
  async function person(human) {
    let own = device;
    if (!own) {
      own = authenticator();
      const code = state.invite(WORKSPACE, human), { challenge } = (await http('POST', '/enrol/begin', { code })).json().publicKey;
      assert.equal((await http('POST', '/enrol/finish', { code, challenge, registration: own.register(challenge, origin) })).status, 200);
    }
    const { challenge } = (await http('POST', '/login/begin', {})).json().publicKey;
    const Cookie = (await http('POST', '/login/finish', { challenge, assertion: own.assert(challenge, origin) })).headers['set-cookie'][0].split(';')[0];
    const ask = (action) => http('POST', '/write/begin', { action }, { Cookie });
    const sign = (begun) => { const { challenge: given } = begun.json().publicKey; return http('POST', '/write/finish', { challenge: given, assertion: own.assert(given, origin) }, { Cookie }); };
    const write = async (action) => { const begun = await ask(action); return begun.status === 200 ? sign(begun) : begun; };
    const shown = async (question) => new RegExp(`name="question" value="${question}"><input type="hidden" name="shown" value="([\\w-]{43})"`).exec((await http('GET', '/questions', undefined, { Cookie })).text)?.[1];
    return { device: own, ask, sign, write, shown };
  }
  /** An agent on a machine of its own: nothing but the address, its key and an empty home. */
  function agent(role, secret, more = {}) {
    const file = join(f.dir, `${createHash('sha256').update(secret).digest('hex').slice(0, 12)}.key`), home = join(f.dir, `home-${role}`);
    writeFileSync(file, secret, { mode: 0o600 });
    mkdirSync(home, { recursive: true });
    const env = { HOME: home, SASSATO_SERVER: `http://127.0.0.1:${port}`, SASSATO_API_KEY_FILE: file, SASSATO_WORKSPACE: WORKSPACE, SASSATO_ROLE: role, ...more };
    const start = (...args) => { const each = begin(args, env, f.dir); f.children.push(each); return each; }, run = (...args) => start(...args).done;
    const json = async (...args) => { const r = await run(...args, '--json'); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout); };
    return { env, home, start, run, json, copies: () => existsSync(join(home, '.local/share/sassato/servers')),
      copied: () => existsSync(join(home, '.local/share/sassato/servers')) && readdirSync(join(home, '.local/share/sassato/servers'), { recursive: true }).some((name) => name.endsWith('copy.json')) };
  }
  return { database, port, origin, state, http, person, agent, up, down };
}

const sha = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
function tables(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({ name }) => {
      const read = db.prepare(`SELECT * FROM "${name}"`);
      const rows = read.all().map((row) => JSON.stringify(Object.values(row).map((value) => value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value))).sort();
      return [name, `${rows.length}:${sha(rows.join('\n'))}`];
    }));
  } finally { db.close(); }
}

/** What is recorded before and after each move: every row of every table, and in words what a person would look for. */
export function ledger(path) {
  const s = new Store(path, undefined, { readonly: true });
  try {
    s.use(WORKSPACE);
    const access = serverStatePath(path), all = (sql) => s.all(sql, s.ws);
    return {
      schema: s.get('PRAGMA user_version').user_version,
      audit: Number(s.get('SELECT max(id) n FROM events_all').n),
      tasks: all('SELECT id,status,owner,version FROM tasks WHERE workspace_id=? ORDER BY id').map((row) => `T${row.id} ${row.status} ${row.owner ?? '-'} v${row.version}`),
      questions: all('SELECT id,status,answer FROM questions WHERE workspace_id=? ORDER BY id').map((row) => `H${row.id} ${row.status} ${row.answer ?? '-'}`),
      stops: all('SELECT id,role,acknowledged_at,cleared_at FROM stop_requests WHERE workspace_id=? ORDER BY id').map((row) => `R${row.id} ${row.role} ${row.cleared_at ? 'cleared' : row.acknowledged_at ? 'acknowledged' : 'waiting'}`),
      proofs: all("SELECT entity_id FROM events_all WHERE workspace_id=? AND entity='signed-write' AND action='verified' AND entity_id GLOB '[HMT][0-9]*' ORDER BY id").map((row) => `${row.entity_id} ${verifiedBy(s, row.entity_id)?.valid}`),
      rows: tables(path),
      access: existsSync(access) ? tables(access) : null,
    };
  } finally { s.close(); }
}
/** The names of what is not the same, tables named one by one. */
export function differences(before, after) {
  const names = [];
  for (const key of ['schema', 'audit', 'tasks', 'questions', 'stops', 'proofs']) if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) names.push(key);
  for (const part of ['rows', 'access']) for (const table of new Set([...Object.keys(before[part] ?? {}), ...Object.keys(after[part] ?? {})]))
    if (before[part]?.[table] !== after[part]?.[table]) names.push(`${part}.${table}`);
  return names;
}

/** Another process that writes to the database for this long, so that every other write waits behind it; `ended` when it is done. */
export async function writing(f, database, ms) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE'); console.log('writing');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, Number(process.argv[2]));`, database, String(ms)], { stdio: ['ignore', 'pipe', 'inherit'] });
  f.children.push({ child });
  await once(child.stdout, 'data');
  return { ended: once(child, 'close') };
}
