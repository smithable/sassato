import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { check } from './errors.js';
import { databasePath, type Row } from './storage.js';

/**
 * Incremental copies: a snapshot lists the pieces of each database by their hash, and a piece already in the folder is
 * not written again. Every snapshot restores on its own, and any one of them may be removed.
 */
const PIECE = 64 * 1024;
const HOUR = 3_600_000, DAY = 24 * HOUR;
interface Entry { name: string; size: number; sha256: string; pieces: string[] }
interface Manifest { version: 1; created_at: string; files: Entry[] }

const piecePath = (folder: string, hash: string): string => join(folder, 'pieces', hash.slice(0, 2), `${hash}.gz`);
const manifests = (folder: string): string[] => existsSync(join(folder, 'snapshots')) ? readdirSync(join(folder, 'snapshots')).filter((file) => file.endsWith('.json')).sort() : [];
const nameOf = (file: string): string => file.slice(0, -5);
const timeOf = (file: string): number => Date.parse(nameOf(file).replace(/T(\d\d)-(\d\d)-(\d\d)/, 'T$1:$2:$3'));
function read(folder: string, file: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(folder, 'snapshots', file), 'utf8')) as Manifest;
  check(manifest.version === 1 && Array.isArray(manifest.files) && manifest.files.every((entry) => /^[\w.-]+$/.test(entry.name) && entry.pieces.every((hash) => /^[0-9a-f]{64}$/.test(hash))), `Snapshot ${nameOf(file)} is not readable`, 1);
  return manifest;
}
/** Written whole or not at all, so a copy to another machine never picks up half a file. */
function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, content, { mode: 0o600, flush: true });
  renameSync(part, path);
}

/** Kept: every snapshot of the last day, one an hour for a week, one a day for 90 days. The newest always. */
export function expired(files: string[], at: number): string[] {
  const kept = new Set<string>();
  return [...files].reverse().filter((file, index) => {
    const time = timeOf(file), age = at - time;
    const slot = age < DAY ? file : age < 7 * DAY ? `h${Math.floor(time / HOUR)}` : age < 90 * DAY ? `d${Math.floor(time / DAY)}` : undefined;
    if (index > 0 && (slot === undefined || kept.has(slot))) return true;
    if (slot !== undefined) kept.add(slot);
    return false;
  });
}

export async function takeSnapshot(databases: string[], target: string): Promise<Row> {
  const folder = resolve(target), at = new Date();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Held for the whole run: pruning must not remove a piece another run is about to list.
  const lock = new DatabaseSync(join(folder, 'lock'));
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); } catch { check(false, 'Another snapshot is being taken into this folder', 4); }
    const files: Entry[] = [];
    let written = 0;
    for (const path of databases.filter((each) => existsSync(each))) {
      const copy = join(folder, `copy.${process.pid}.part`), source = new DatabaseSync(path, { readOnly: true });
      try {
        // In one step: SQLite starts a stepped copy over whenever another process writes.
        try { source.exec('PRAGMA busy_timeout=30000'); await backup(source, copy, { rate: 2_147_483_647 }); } finally { source.close(); }
        const whole = createHash('sha256'), pieces: string[] = [], buffer = Buffer.alloc(PIECE), fd = openSync(copy, 'r');
        let size = 0;
        try {
          for (let n = readSync(fd, buffer, 0, PIECE, null); n; n = readSync(fd, buffer, 0, PIECE, null)) {
            const piece = buffer.subarray(0, n), hash = createHash('sha256').update(piece).digest('hex'), file = piecePath(folder, hash);
            whole.update(piece); size += n; pieces.push(hash);
            if (!existsSync(file)) { const packed = gzipSync(piece); put(file, packed); written += packed.length; }
          }
        } finally { closeSync(fd); }
        files.push({ name: basename(path), size, sha256: whole.digest('hex'), pieces });
      } finally { for (const each of [copy, `${copy}-journal`, `${copy}-wal`, `${copy}-shm`]) rmSync(each, { force: true }); }
    }
    check(files.length, 'There is no database to copy', 3);
    const before = manifests(folder).at(-1), last = before && read(folder, before);
    const same = last && JSON.stringify(last.files.map((file) => [file.name, file.sha256])) === JSON.stringify(files.map((file) => [file.name, file.sha256]));
    const name = same ? nameOf(before) : at.toISOString().replaceAll(':', '-');
    if (!same) put(join(folder, 'snapshots', `${name}.json`), JSON.stringify({ version: 1, created_at: at.toISOString(), files } satisfies Manifest));
    const removed = prune(folder, at.getTime());
    return { name, changed: !same, bytes: files.reduce((sum, file) => sum + file.size, 0), written, removed, folder };
  } finally { lock.close(); }
}

function prune(folder: string, at: number): number {
  const gone = expired(manifests(folder), at);
  if (!gone.length) return 0;
  // Read before anything is removed: a manifest that cannot be read stops the pruning.
  const needed = new Set(manifests(folder).filter((file) => !gone.includes(file)).flatMap((file) => read(folder, file).files.flatMap((entry) => entry.pieces)));
  for (const file of gone) rmSync(join(folder, 'snapshots', file));
  for (const group of readdirSync(join(folder, 'pieces'))) for (const file of readdirSync(join(folder, 'pieces', group)))
    if (!needed.has(file.slice(0, 64))) rmSync(join(folder, 'pieces', group, file));
  return gone.length;
}

export function listSnapshots(target: string): Row[] {
  const folder = resolve(target);
  return manifests(folder).reverse().map((file) => ({ id: nameOf(file), files: read(folder, file).files.map(({ name, size }) => ({ name, size })) }));
}

/** Writes the databases of one snapshot, the newest when none is named, into a new folder, each piece checked. */
export function extractSnapshot(target: string, output: string, name?: string): Row {
  const folder = resolve(target), out = dirname(databasePath(join(output, 'x'))), files = manifests(folder);
  const file = name === undefined ? files.at(-1) : files.find((each) => nameOf(each) === name);
  check(file, name === undefined ? 'No snapshot in this folder' : `No snapshot ${name} in this folder`, 3);
  check(!existsSync(out), 'Give a new folder; nothing is overwritten', 4);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  try {
    const written = read(folder, file).files.map((entry) => {
      const path = join(out, entry.name), fd = openSync(path, 'wx', 0o600), whole = createHash('sha256');
      try {
        for (const hash of entry.pieces) {
          let piece: Buffer | undefined;
          try { piece = gunzipSync(readFileSync(piecePath(folder, hash))); } catch { /* reported below */ }
          check(piece && createHash('sha256').update(piece).digest('hex') === hash, `A piece of ${entry.name} is missing or damaged; try another snapshot`, 1);
          whole.update(piece); writeSync(fd, piece);
        }
      } finally { closeSync(fd); }
      check(whole.digest('hex') === entry.sha256, `${entry.name} does not match its snapshot`, 1);
      const db = new DatabaseSync(path);
      try { check(db.prepare('PRAGMA integrity_check').get()!.integrity_check === 'ok', `${entry.name} did not pass SQLite's integrity check`, 1); } finally { db.close(); }
      return { name: entry.name, path, size: statSync(path).size };
    });
    return { id: nameOf(file), files: written };
  } catch (error) { rmSync(out, { recursive: true, force: true }); throw error; }
}
