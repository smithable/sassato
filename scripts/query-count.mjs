// T6784: node --import scripts/query-count.mjs … counts the SQL statements a process runs, whatever build of sassato it is, so an
// installed build without a counter of its own is counted the same way. At exit it writes counts, never a statement or a row, to
// QUERY_COUNT_FILE. QUERY_COUNT_CLOCK sets the clock the process starts at. With QUERY_COUNT_INERT, a folder, the process can start
// no program, signal nobody, connect nowhere and write no file or database outside that folder: the supervisor's round is measured so.
import child from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { basename, resolve, sep } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const file = process.env.QUERY_COUNT_FILE, clock = Number(process.env.QUERY_COUNT_CLOCK), inert = process.env.QUERY_COUNT_INERT;
const { openSync, writeSync } = fs; // before anything is refused below
const count = { queries: 0, held: {}, refused: {} };
let writing = 0; // a write transaction of this process is open
const add = (where, name) => { where[name] = (where[name] ?? 0) + 1; };

const control = /^\s*(BEGIN(?:\s+(IMMEDIATE|EXCLUSIVE))?|COMMIT|END|ROLLBACK)\b/i, { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql) {
  count.queries++;
  const mark = control.exec(sql), result = exec.call(this, sql);
  if (mark?.[2]) writing = 1; else if (mark && !/^BEGIN/i.test(mark[1]) && !/^\s*ROLLBACK\s+TO\b/i.test(sql)) writing = 0;
  return result;
};
for (const name of ['run', 'get', 'all', 'iterate']) {
  const real = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...given) { count.queries++; return real.apply(this, given); };
}

/** A program started, or every process looked at, while others wait for the write lock (T6683). */
const held = (name) => { if (writing) add(count.held, name); };
const denied = (what) => { add(count.refused, what); return Object.assign(new Error(`${what} is not allowed while the build is measured`), { code: 'EPERM' }); };
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = child[name];
  child[name] = function (program, ...rest) {
    const called = basename(String(program).trim().split(/\s/)[0]);
    held(called);
    if (!inert) return real.call(this, program, ...rest);
    const error = denied(`starting ${called}`);
    if (name === 'spawnSync') return { pid: 0, status: null, signal: null, error, stdout: '', stderr: '', output: [null, '', ''] };
    throw error;
  };
}
const readdirSync = fs.readdirSync;
fs.readdirSync = function (path, ...rest) { if (String(path) === '/proc') held('a look at every process'); return readdirSync.call(this, path, ...rest); };

if (inert) {
  const root = resolve(inert) + sep, inside = (path) => typeof path === 'number' || resolve(String(path instanceof URL ? path.pathname : path)).startsWith(root);
  const guard = (from, name, paths) => {
    const real = from[name];
    from[name] = function (...given) {
      if (paths(given).some((path) => !inside(path))) throw denied('writing outside the copy');
      return real.apply(this, given);
    };
  };
  const first = ([path]) => [path], both = ([from, to]) => [from, to], writes = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const opened = ([path, flags = 'r']) => (typeof flags === 'number' ? flags & writes : !/^rs?$/.test(flags)) ? [path] : [];
  const changing = { writeFile: first, appendFile: first, mkdir: first, mkdtemp: first, rm: first, rmdir: first, unlink: first, truncate: first, chmod: first, chown: first, utimes: first, rename: both, link: both, symlink: ([, path]) => [path], copyFile: ([, path]) => [path], cp: ([, path]) => [path], open: opened };
  for (const [name, paths] of Object.entries(changing)) {
    for (const [from, called] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) if (typeof from[called] === 'function') guard(from, called, paths);
  }
  guard(fs, 'createWriteStream', first);
  // node:sqlite cannot be replaced, so a connection is judged when it is used: one outside the folder only reads,
  // and a new one there stays the empty file that opening it makes.
  // backup() is out of reach: sassato makes one only beside its database, which is the copy.
  const seen = new WeakSet(), { exec: execute, prepare } = DatabaseSync.prototype;
  const only = (db, sql) => {
    if (/^\s*ATTACH\b|;\s*ATTACH\b|\bVACUUM\b[^;]*\bINTO\b/i.test(sql)) throw denied('writing another database');
    if (seen.has(db)) return;
    const path = db.location();
    if (path && !inside(path)) { if (!fs.statSync(path, { throwIfNoEntry: false })?.size) throw denied('writing outside the copy'); exec.call(db, 'PRAGMA query_only=ON'); }
    seen.add(db);
  };
  DatabaseSync.prototype.exec = function (sql) { only(this, sql); return execute.call(this, sql); };
  DatabaseSync.prototype.prepare = function (sql, ...rest) { only(this, sql); return prepare.call(this, sql, ...rest); };
  const kill = process.kill;
  process.kill = function (pid, signal) { if (signal === 0) return kill.call(process, pid, 0); throw denied('signalling a process'); };
  net.Socket.prototype.connect = () => { throw denied('connecting'); };
  for (const module of [http, https]) for (const name of ['request', 'get']) module[name] = () => { throw denied('connecting'); };
  globalThis.fetch = async () => { throw denied('connecting'); };
  globalThis.WebSocket = undefined;
}
syncBuiltinESMExports();

if (clock) {
  const Real = Date, offset = clock - Real.now();
  globalThis.Date = class Date extends Real {
    constructor(...given) { if (given.length) super(...given); else super(Real.now() + offset); }
    static now() { return Real.now() + offset; }
  };
}
process.on('exit', () => {
  const { user, system } = process.cpuUsage();
  if (file) try { writeSync(openSync(file, 'w', 0o600), JSON.stringify({ ...count, cpu_ms: Math.round((user + system) / 1000) })); } catch { /* no figure: the caller says so */ }
});
