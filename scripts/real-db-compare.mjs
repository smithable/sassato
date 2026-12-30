// T6784: does a new build of sassato ask more of the real database than the one that is installed?
//   node scripts/real-db-compare.mjs NEW_BUILD DB [--installed DIR] [--workspace NAME] [--role ROLE]
// Each build gets a copy of its own (SQLite's backup, in a private folder that is deleted at the end), migrated by itself and not
// counted. Both run the same commands as the same role from the same clock, each twice, and the second is counted. Fails when a
// command asks a fifth more queries and at least 20 more, unless real-db-allowed.txt of the new build names it, or when it starts a program or looks at
// every process under the write lock where the installed build does not. Processor time only warns. Prints names and figures, never a row.
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const SHARE = 1.2, AT_LEAST = 20, ABSENT = 3, HELD = 4;
const here = fileURLToPath(new URL('.', import.meta.url));

/** The lines of real-db-allowed.txt: how many queries a command may ask. */
export function allowedFrom(text) {
  const allowed = {};
  for (const line of text.split('\n').filter((l) => l.trim() && !l.startsWith('#'))) {
    const [, name, most, why] = /^(\S+) (\d+) (T\d+ \S.*)$/.exec(line) ?? [];
    if (!name) throw new Error(`real-db-allowed.txt: write COMMAND QUERIES TASK why, not "${line.slice(0, 80)}"`);
    allowed[name] = { most: Number(most), why };
  }
  return allowed;
}

const LOCK_MS = 30_000;
/** The live file, only read. Another process opening, closing or checkpointing it locks it for a moment: that is waited out (T6809). */
export const liveFile = (db) => new DatabaseSync(db, { readOnly: true, timeout: LOCK_MS });

/** In the copy only: an install hold, which HA sets before an install, is cleared by hand, or both rounds would stop at it half-way. */
function freed(copy) {
  const d = new DatabaseSync(copy, { timeout: LOCK_MS });
  const last = d.prepare("SELECT id,workspace_id,actor,action FROM events WHERE entity='hold' AND entity_id='install' ORDER BY id DESC LIMIT 1").get();
  if (last) d.prepare("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,'hold','install',?,'cleared',?,?)")
    .run(last.workspace_id, last.actor, JSON.stringify({ set: `E${last.id}`, by: 'hand', how: 'real-db-compare, in its copy' }), new Date().toISOString());
  d.close();
}

/** What is said of one command: `fail` holds the reasons it does not pass. */
export function judge(name, before, after, allowed = {}) {
  const fail = [], warn = [];
  if (before?.exit === ABSENT && after?.exit === ABSENT) warn.push('not measured: the workspace has no supervisor');
  else if (!after || after.exit !== 0) fail.push(after?.why ?? 'did not run in the new build');
  else if (!before || before.exit !== 0) warn.push('did not run in the installed build, so there is nothing to compare');
  else {
    const grown = after.queries >= before.queries * SHARE && after.queries - before.queries >= AT_LEAST, let_ = allowed[name];
    if (grown && !(let_ && after.queries <= let_.most)) fail.push(`asks ${after.queries} queries, ${before.queries} before${let_ ? `, and ${let_.most} are allowed` : ''}`);
    else if (grown) warn.push(`grown as allowed: ${let_.why}`);
    else if (after.queries <= before.queries / 1.5 && before.queries - after.queries >= AT_LEAST) warn.push('asks far less: see that it still does all its work');
    if (after.cpu_ms >= before.cpu_ms * 1.5 && after.cpu_ms - before.cpu_ms >= 300) warn.push('more processor time (it varies with the machine)');
  }
  if (after?.held) {
    for (const [program, times] of Object.entries(after.held)) if (times > (before?.held?.[program] ?? 0)) fail.push(`${program} under the write lock, ${times} times, ${before?.held?.[program] ?? 0} before`);
  }
  return { name, fail, warn };
}

const COMMANDS = (role) => [
  ['context', ['context', '--as', role, '--brief']], ['inbox', ['inbox', '--as', role, '--peek']], ['tasks', ['tasks']], ['pick', ['pick', '--as', role]],
  ['workers', ['workers', '--as', role]], ['supervise-status', ['supervise', 'status', '--as', role]], ['look', 'look'], ['round', 'round'],
];

const running = new Set();
function run(args, env, seconds = 120) {
  return new Promise((done) => {
    const p = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] }); let lines = 0; running.add(p);
    const timer = setTimeout(() => p.kill('SIGKILL'), seconds * 1000);
    // Error text can carry a row: only its length is kept.
    p.stderr.on('data', (d) => { lines += String(d).split('\n').length - 1; });
    p.once('close', (exit) => { clearTimeout(timer); running.delete(p); done({ exit: exit ?? -1, lines }); });
  });
}

/** One build on its own copy: every command twice, the second counted. */
async function measure(build, copy, folder, { workspace, role, clock }) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SASSATO|CLAUDE|NODE_OPTIONS)/.test(k))), cli = join(build, 'bin/sassato.js');
  const base = { ...clean, SASSATO_DB: copy, SASSATO_ROLE: '', SASSATO_WORKSPACE: '' }, at = ['--db', copy, '--workspace', workspace];
  const migrated = await run([cli, ...at, 'migrate'], base);
  if (migrated.exit !== 0) throw new Error(`migrate of ${build} ended with ${migrated.exit}`);
  const out = {};
  for (const [name, what] of COMMANDS(role)) {
    for (const turn of [1, 2]) {
      const file = join(folder, `${name}-${turn}.json`), env = { ...base, QUERY_COUNT_FILE: file, QUERY_COUNT_CLOCK: String(clock + turn * 1000), ...(name === 'round' ? { QUERY_COUNT_INERT: folder } : {}) };
      const args = typeof what === 'string' ? [join(here, 'real-db-part.mjs'), build, copy, workspace, role, what] : [cli, ...at, ...what];
      const ended = await run(['--import', join(here, 'query-count.mjs'), ...args], env);
      if (ended.exit !== 0 || !existsSync(file)) { out[name] = { exit: ended.exit || -1, why: name === 'round' && ended.exit === HELD ? 'waits for an install, so it was not measured whole' : `ended with ${ended.exit} (${ended.lines} error lines, not shown)` }; break; }
      out[name] = { exit: 0, ...JSON.parse(readFileSync(file, 'utf8')) };
    }
  }
  return out;
}

async function main(given) {
  const plain = [], options = {};
  while (given.length) { const a = given.shift(); if (['--installed', '--workspace', '--role'].includes(a) && given.length) options[a.slice(2)] = given.shift(); else if (a.startsWith('-')) return usage(); else plain.push(a); }
  if (plain.length !== 2) return usage();
  const build = realpathSync(plain[0]), db = resolve(plain[1]);
  const installed = realpathSync(options.installed ?? (await import(join(build, 'dist/standing-install-identity.js'))).installedPackage());
  for (const b of [build, installed]) if (!existsSync(join(b, 'bin/sassato.js')) || !existsSync(join(b, 'dist/storage.js'))) throw new Error(`Not a built sassato: ${b}`);
  const allowed = allowedFrom(existsSync(join(build, 'scripts/real-db-allowed.txt')) ? readFileSync(join(build, 'scripts/real-db-allowed.txt'), 'utf8') : '');
  const state = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'sassato-real-db-check');
  mkdirSync(state, { recursive: true, mode: 0o700 }); chmodSync(state, 0o700);
  const folder = mkdtempSync(join(state, 'compare.')), gone = () => { for (const p of running) p.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { gone(); process.exit(130); });
  try {
    const started = performance.now(), source = liveFile(db), sides = {};
    const workspace = options.workspace ?? 'smithable', ws = source.prepare('SELECT id FROM workspaces WHERE name=?').get(workspace)?.id;
    if (!ws) throw new Error('No such workspace in the database');
    const role = options.role ?? source.prepare("SELECT role FROM managed_workers WHERE workspace_id=? AND state='running' ORDER BY role LIMIT 1").get(ws)?.role
      ?? source.prepare("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' ORDER BY name LIMIT 1").get(ws)?.name;
    if (!role) throw new Error('No agent role: name one with --role');
    for (const side of ['installed', 'new']) { sides[side] = join(folder, side); mkdirSync(sides[side], { mode: 0o700 }); }
    const first = join(sides.installed, 'copy.db'), second = join(sides.new, 'copy.db');
    await backup(source, first, { rate: 100_000 }); source.close();
    // The same rows for both: the second is a copy of the first, which nobody has open, not of the live file a little later.
    freed(first); copyFileSync(first, second);
    for (const copy of [first, second]) chmodSync(copy, 0o600);
    console.log(`copies ${((performance.now() - started) / 1000).toFixed(1)} s`);
    const clock = Date.now(), about = { workspace, role, clock };
    const [before, after] = await Promise.all([measure(installed, first, sides.installed, about), measure(build, second, sides.new, about)]);
    let failed = 0;
    console.log(`${'command'.padEnd(17)}${'queries before'.padStart(15)}${'new'.padStart(8)}${'cpu ms before'.padStart(15)}${'new'.padStart(7)}`);
    for (const [name] of COMMANDS(role)) {
      const b = before[name], a = after[name], said = judge(name, b, a, allowed), figure = (x, key) => String(x?.[key] ?? '-');
      console.log(`${name.padEnd(17)}${figure(b, 'queries').padStart(15)}${figure(a, 'queries').padStart(8)}${figure(b, 'cpu_ms').padStart(15)}${figure(a, 'cpu_ms').padStart(7)}`);
      for (const text of said.fail) { failed++; console.log(`  FAIL ${name}: ${text}`); }
      for (const text of said.warn) console.log(`  note ${name}: ${text}`);
    }
    console.log(failed ? `real-db-compare FAIL ${failed}` : 'real-db-compare PASS');
    return failed ? 1 : 0;
  } finally { gone(); if (existsSync(folder)) { console.log(`real-db-compare FAIL the copies could not be deleted: ${folder}`); process.exitCode = 1; } }
}
function usage() { console.error('usage: real-db-compare.mjs NEW_BUILD DB [--installed DIR] [--workspace NAME] [--role ROLE]'); return 2; }
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode ||= code; }, (error) => { console.error(`real-db-compare FAIL ${error.message}`); process.exitCode = 1; });
}
