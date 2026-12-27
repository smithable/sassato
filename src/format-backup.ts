import { closeSync, fsyncSync, linkSync, openSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, fail } from './errors.js';

// The whole file name: `state` and `state.db` may both be databases in one folder.
const stem = (path: string): string => `${basename(path)}.format-`;
const quoted = (path: string): string => /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;

/**
 * A copy of the database beside it, before a new version changes its format (T5042). The caller holds the write lock,
 * so nothing is written between the copy and the change; the copy is read through a connection of its own. It has its
 * name only once it is whole and on the disk, and never takes the name of another file. Without it the format is not changed.
 */
export function backupBeforeFormat(path: string, format: number, at = new Date()): string {
  const target = join(dirname(path), `${stem(path)}${format}-${at.toISOString().replaceAll(':', '-')}.db`), part = `${target}.${process.pid}.part`;
  let reserved = false;
  try {
    // Made here, empty and for the owner only: SQLite then writes into it.
    closeSync(openSync(part, 'wx', 0o600)); reserved = true;
    const source = new DatabaseSync(path, { readOnly: true });
    try { source.function('sassato_principal_v1', () => 1); source.exec('PRAGMA busy_timeout=30000'); source.prepare('VACUUM INTO ?').run(part); } finally { source.close(); }
    const copy = new DatabaseSync(part, { readOnly: true });
    try { check(Number(copy.prepare('PRAGMA user_version').get()!.user_version) === format, 'the copy is of another format', 1); } finally { copy.close(); }
    const file = openSync(part, 'r+');
    try { fsyncSync(file); } finally { closeSync(file); }
    linkSync(part, target);
    const folder = openSync(dirname(target), 'r');
    try { fsyncSync(folder); } finally { closeSync(folder); }
    rmSync(part);
    return target;
  } catch (error) {
    if (reserved) for (const file of [part, `${part}-journal`]) rmSync(file, { force: true });
    return fail(`The database was not changed: this version changes its format, and the backup before that could not be written beside it (${error instanceof Error ? error.message : 'unknown error'}). Make room for a copy of ${path}, or free its folder for writing, and run the command again`, 3);
  }
}

/** What to do about a database of a newer format: the way forward, and the way back where a copy this version reads is there. */
export function newerFormatHelp(path: string, format: number, readable: number): string {
  const start = stem(path), form = /^(\d+)-(\d{4}-\d\d-\d\dT[\d.-]+Z)\.db$/;
  let copies: { file: string; format: number; at: string }[] = [];
  try {
    copies = readdirSync(dirname(path)).flatMap((file) => {
      const found = file.startsWith(start) ? form.exec(file.slice(start.length)) : null;
      return found && Number(found[1]) <= readable ? [{ file, format: Number(found[1]), at: found[2] }] : [];
    }).sort((a, b) => a.at < b.at ? 1 : -1);
  } catch { /* the way forward is enough */ }
  const forward = `Its format is ${format} and this version reads up to ${readable}. Nothing was changed. Install the newer version again to go on`;
  if (!copies.length) return `${forward}, or restore a backup made with this version or an older one`;
  return `${forward}. To go back to this version instead: stop all work, move ${quoted(path)}, ${quoted(`${path}-wal`)} and ${quoted(`${path}-shm`)} aside, and run: sassato restore ${quoted(join(dirname(path), copies[0].file))} --db ${quoted(path)} (the copy made before the format changed; what was written later is not in it)`;
}
