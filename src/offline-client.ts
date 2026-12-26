// A machine's own copy of the workspace, for as long as the server is away. What is done on it is written to a journal
// too, and carried out on the server, in order, once that answers again.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ClientError, Down, exchange, renewCopy, type Call, type Request } from './server-client.js';
import { signOffline, type Made } from './offline-signature.js';
import { FIRST_TEMPORARY, remap, temporaries, type IdMap } from './temporary-ids.js';

/** A server that is away is looked for this often, not by every command. */
const PROBE_MS = 15_000;
const HOUR = 3_600_000;

export interface Copy { at: string; cursor: number; schema: number; workspace: string; hours: number; keys: Record<string, string>; triggers: string[]; size: number; sha256: string; pieces: string[] }
export interface Outage { since: string; copy_at: string; hours: number; probed: number; cursor: number; first: number }
interface Ids { next: number; map: IdMap; outages: { first: number; last: number; cursor: number }[] }
type Line = { entry: Request & { replay: NonNullable<Request['replay']> } } | { result: { id: string; exit: number; created: string[] } } | { done: { id: string } };

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const at = (folder: string, name: string): string => join(folder, name);
function read<T>(folder: string, name: string): T | undefined { try { return JSON.parse(readFileSync(at(folder, name), 'utf8')) as T; } catch { return undefined; } }
function put(folder: string, name: string, value: unknown, before = (): void => {}): void {
  const part = at(folder, `${name}.${process.pid}.part`);
  writeFileSync(part, JSON.stringify(value), { mode: 0o600, flush: true });
  before();
  renameSync(part, at(folder, name));
}
const clock = (iso: string): string => iso.slice(0, 16).replace('T', ' ');

export const outageOf = (folder: string): Outage | undefined => read(folder, 'offline.json');
export const hasCopy = (folder: string): boolean => existsSync(at(folder, 'offline.json')) || existsSync(at(folder, 'copy.json')) && existsSync(at(folder, 'copy.db'));
const emptyIds = (): Ids => ({ next: FIRST_TEMPORARY + 1, map: {}, outages: [] });

/** Held for each change on the copy and for the whole reconciliation: the journal's order is the order things happened in. */
export async function locked<T>(folder: string, act: () => T | Promise<T>): Promise<T> {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(at(folder, 'lock'));
  try {
    lock.exec('PRAGMA busy_timeout=0');
    for (const until = Date.now() + 120_000; ;) {
      try { lock.exec('BEGIN EXCLUSIVE'); break; }
      catch { if (Date.now() > until) throw new ClientError('Another sassato command holds this machine\'s copy; try again', 4); }
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return await act();
  } finally { lock.close(); }
}

export function dropCopy(folder: string): void {
  // While the server is away the copy is all there is; a refusal comes from a server that is there.
  if (existsSync(at(folder, 'journal.jsonl'))) return;
  for (const name of ['copy.json', 'copy.db', 'work.db', 'work.db-wal', 'work.db-shm', 'offline.json']) rmSync(at(folder, name), { force: true });
}

/** Numbers and cursors from an earlier outage, as the server knows them. */
export function realNumbers(folder: string, argv: string[], words: string[]): string[] {
  const ids = read<Ids>(folder, 'ids.json');
  if (!ids || existsSync(at(folder, 'offline.json'))) return argv;
  const cursorOf = (value: string): string | undefined => {
    const n = Number(value);
    return n > FIRST_TEMPORARY ? ids.outages.find((each) => n >= each.first && n <= each.last)?.cursor.toString() : undefined;
  };
  const result: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const [, option, joined] = /^--(since|cursor)(?:=(.*))?$/.exec(argv[i]) ?? [];
    const real = option && cursorOf(joined ?? argv[i + 1] ?? '');
    if (!real) { result.push(remap(argv[i], ids.map)); continue; }
    if (joined === undefined) i++;
    // The server may have saved an older place than the copy had, and a wake goes on from what is saved.
    if (words[0] !== 'wake') result.push(`--${option}=${real}`);
  }
  return result;
}

function begin(folder: string): Outage {
  const known = outageOf(folder), copy = read<Copy>(folder, 'copy.json');
  if (known && existsSync(at(folder, 'work.db'))) return known;
  if (!copy) throw new ClientError('This machine has no copy to work on', 1);
  const ids = read<Ids>(folder, 'ids.json') ?? emptyIds(), part = at(folder, 'work.db.part');
  copyFileSync(at(folder, 'copy.db'), part);
  chmodSync(part, 0o600);
  const db = new DatabaseSync(part);
  try {
    db.exec('BEGIN');
    for (const trigger of copy.triggers) db.exec(trigger);
    const numbered = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%AUTOINCREMENT%'").all() as { name: string }[];
    for (const { name } of numbered) {
      db.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(name);
      db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(name, ids.next - 1);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  for (const end of ['-wal', '-shm']) rmSync(at(folder, `work.db${end}`), { force: true });
  renameSync(part, at(folder, 'work.db'));
  const outage: Outage = { since: new Date().toISOString(), copy_at: copy.at, hours: copy.hours, probed: Date.now(), cursor: copy.cursor, first: ids.next };
  put(folder, 'offline.json', outage);
  return outage;
}

const minutes = (iso: string): number => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));

/** Runs the command on the copy. `sent`: the server may have received it already; its number keeps it from being done twice. */
export async function runOnCopy(call: Call, sent: boolean): Promise<number> {
  const folder = call.folder!, copy = read<Copy>(folder, 'copy.json'), role = copy?.keys[digest(digest(call.key))];
  if (!copy || !role) throw new ClientError('The server does not answer, and this machine\'s copy is not for this API key', 1);
  const [{ COPY_ONLY, OFFLINE, planCommand, READS }, { main }, { created, Store }] = await Promise.all([import('./server-commands.js'), import('./cli.js'), import('./storage.js')]);
  const plan = planCommand(call.request, { role, workspace: copy.workspace }), kept = OFFLINE.has(plan.command);
  try {
    if (!kept && !READS.has(plan.command) && !COPY_ONLY.has(plan.command))
      throw new ClientError(`${plan.command} needs the server, which does not answer.${sent ? ' It may have been carried out just before.' : ''} Other work can go on: reading, notes, checkpoints, mail, new tasks and what is yours already.`, 4);
    const act = async (): Promise<number> => {
      const outage = begin(folder), over = Date.parse(outage.since) + outage.hours * HOUR < Date.now();
      if (kept && over) throw new ClientError(`The server has been away since ${clock(outage.since)} UTC, longer than the ${outage.hours} hours this machine may work without it. You can still read. Finish safely and wait.`, 4);
      if (plan.command === 'take') {
        const store = new Store(at(folder, 'work.db'), role);
        try {
          store.use(copy.workspace);
          const task = store.task(plan.argv[plan.argv.indexOf('--') + 2] ?? '');
          if (task.owner !== role && task.for_role !== role) throw new ClientError(`${plan.argv.at(-1)} is open to other roles too, and the server that decides who gets it does not answer. Take one that is assigned to ${role}.`, 4);
        } finally { store.close(); }
      }
      process.stderr.write(`sassato: the server does not answer; working on this machine's copy, ${minutes(outage.copy_at)} min old${kept ? '. This is carried out on the server when it is back' : ''}\n`);
      if (kept) {
        // Numbers of an earlier outage are known by now; those of this one are signed as the command that made them.
        const { map } = read<Ids>(folder, 'ids.json') ?? emptyIds(), { id } = call.request, when = new Date().toISOString();
        const argv = call.request.argv.map((arg) => remap(arg, map)), files = Object.fromEntries(Object.entries(call.request.files).map(([option, content]) => [option, remap(content, map)]));
        const made = madeBefore(folder, [...argv, ...Object.values(files)]);
        journal(folder, { entry: { id, argv, files, replay: { role, at: when, made, signature: signOffline(call.key, { id, role, at: when, argv, files, made }) } } });
      }
      Object.assign(process.env, { SASSATO_DB: at(folder, 'work.db'), SASSATO_ROLE: role, SASSATO_WORKSPACE: copy.workspace, SASSATO_THROUGH_SERVER: '1', SASSATO_ON_COPY: '1' });
      created.length = 0;
      process.exitCode = 0;
      await main(plan.argv);
      const exit = Number(process.exitCode ?? 0);
      if (kept) journal(folder, { result: { id: call.request.id, exit, created: [...created] } });
      return exit;
    };
    return kept || !existsSync(at(folder, 'work.db')) ? await locked(folder, act) : await act();
  } finally { plan.cleanup(); }
}
function lines(folder: string): Line[] {
  return existsSync(at(folder, 'journal.jsonl'))
    ? readFileSync(at(folder, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as Line]; } catch { return []; } }) : [];
}
/** Which command on this copy made each of the temporary numbers in these texts. */
function madeBefore(folder: string, texts: string[]): Made {
  const wanted = new Set(texts.flatMap(temporaries)), roles = new Map<string, string>(), made: Made = {};
  if (wanted.size) for (const line of lines(folder)) {
    if ('entry' in line) roles.set(line.entry.id, line.entry.replay.role);
    else if ('result' in line) for (const ref of line.result.created) if (wanted.has(ref)) made[ref] = [roles.get(line.result.id) ?? '', line.result.id, line.result.created.filter((each) => each[0] === ref[0]).indexOf(ref)];
  }
  return made;
}
function journal(folder: string, line: Line): void { appendFileSync(at(folder, 'journal.jsonl'), `${JSON.stringify(line)}\n`, { mode: 0o600, flush: true }); }

export function probe(url: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const req = (url.protocol === 'https:' ? https : http)(new URL('/healthz', url), { agent: false }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    const timer = setTimeout(() => req.destroy(), 3_000);
    req.on('close', () => { clearTimeout(timer); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** True when the server is back and has everything that was done without it. */
export async function reconnect(call: Call): Promise<boolean> {
  const folder = call.folder!, before = outageOf(folder);
  if (!before) return true;
  if (Date.now() - before.probed < PROBE_MS) return false;
  put(folder, 'offline.json', { ...before, probed: Date.now() });
  if (!await probe(call.url)) return false;
  return locked(folder, async () => {
    const outage = outageOf(folder);
    if (!outage) return true;
    try { await carryOut(call, folder, outage); return true; }
    catch (error) { if (error instanceof Down) return false; throw error; }
  });
}

async function carryOut(call: Call, folder: string, outage: Outage): Promise<void> {
  const ids = read<Ids>(folder, 'ids.json') ?? emptyIds(), written = lines(folder);
  const results = new Map(written.flatMap((line) => 'result' in line ? [[line.result.id, line.result] as const] : [])), done = new Set(written.flatMap((line) => 'done' in line ? [line.done.id] : []));
  // Without a result the command was cut off here; the server decides.
  const entries = written.flatMap((line) => 'entry' in line ? [line.entry] : []).filter((entry) => (results.get(entry.id)?.exit ?? 0) === 0);
  let refused = 0;
  for (const entry of entries) {
    if (done.has(entry.id)) continue;
    const answer = await exchange({ ...call, request: entry }, 30_000);
    if (answer.exit !== 0) { refused++; appendFileSync(at(folder, 'refused.jsonl'), `${JSON.stringify({ at: entry.replay.at, role: entry.replay.role, argv: entry.argv, files: entry.files, why: answer.err.trim() })}\n`, { mode: 0o600 }); }
    else {
      const here = results.get(entry.id)?.created ?? [];
      for (const letter of new Set(here.map((ref) => ref[0]))) {
        const mine = here.filter((ref) => ref[0] === letter), theirs = answer.created.filter((ref) => ref[0] === letter);
        mine.forEach((ref, i) => { if (theirs[i]) ids.map[ref] = theirs[i]; });
      }
    }
    // Before the mark: a number that is known twice does no harm, one that is lost does.
    put(folder, 'ids.json', ids);
    journal(folder, { done: { id: entry.id } });
  }
  const db = new DatabaseSync(at(folder, 'work.db'));
  let last = ids.next - 1;
  try { last = Math.max(last, Number((db.prepare('SELECT max(seq) AS n FROM sqlite_sequence').get() as { n: number }).n)); } finally { db.close(); }
  ids.outages.push({ first: outage.first, last, cursor: outage.cursor });
  ids.next = last + 1;
  put(folder, 'ids.json', ids);
  for (const name of ['journal.jsonl', 'work.db', 'work.db-wal', 'work.db-shm', 'offline.json']) rmSync(at(folder, name), { force: true });
  process.stderr.write(`sassato: the server is back${entries.length ? `; ${entries.length - refused} of ${entries.length} commands done without it were carried out there${refused ? `, ${refused} refused (their roles have mail about it)` : ''}` : ''}\n`);
  await renewCopy(call, 0);
}

/** Waits on the copy until the server is back (undefined) or something there wakes the role (the exit code). */
export async function waitOnCopy(call: Call): Promise<number | undefined> {
  const folder = call.folder!, copy = read<Copy>(folder, 'copy.json'), role = copy?.keys[digest(digest(call.key))];
  const back = async (): Promise<boolean> => { try { return await reconnect(call); } catch (error) { if (error instanceof ClientError) return false; throw error; } };
  if (!copy || !role) { await new Promise((resolve) => { setTimeout(resolve, PROBE_MS); }); return undefined; }
  const outage = await locked(folder, () => begin(folder));
  // A place the server knows is behind everything on the copy.
  const env = { ...call.env, SASSATO_DB: at(folder, 'work.db'), SASSATO_ROLE: role, SASSATO_WORKSPACE: copy.workspace, SASSATO_THROUGH_SERVER: '1', SASSATO_ON_COPY: '1' };
  delete (env as NodeJS.ProcessEnv).SASSATO_SERVER;
  process.stderr.write(`sassato: watching this machine's copy, ${minutes(outage.copy_at)} min old, until the server is back\n`);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/sassato.js', import.meta.url)), ...call.request.argv], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '', ended: number | undefined;
  child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
  const closed = new Promise<void>((resolve) => { child.once('close', (code) => { ended = code ?? 1; resolve(); }); });
  const stop = (): void => { child.kill('SIGTERM'); };
  process.once('exit', stop);
  try {
    for (;;) {
      await Promise.race([closed, new Promise((resolve) => { setTimeout(resolve, 1_000).unref(); })]);
      if (ended !== undefined) { process.stdout.write(out); return ended; }
      if (await back()) { stop(); await closed; return undefined; }
    }
  } finally { process.off('exit', stop); }
}

/** For the process that fetches a new copy. */
export function acceptCopy(folder: string, copy: Copy, file: string): void {
  if (existsSync(at(folder, 'offline.json'))) { rmSync(file, { force: true }); return; }
  // The new list is on the disk before the old one goes: a command may look for the copy at any moment.
  put(folder, 'copy.json', copy, () => { rmSync(at(folder, 'copy.json'), { force: true }); renameSync(file, at(folder, 'copy.db')); });
}
export const copyIn = (folder: string): Copy | undefined => existsSync(at(folder, 'copy.db')) ? read(folder, 'copy.json') : undefined;
export const markOf = (folder: string): string => at(folder, 'renewing');
export const copyAge = (folder: string): number => Date.now() - (statSync(at(folder, 'copy.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0);
