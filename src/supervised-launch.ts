// What a supervised generation's unit runs: the terminal holder, which starts the bootstrap on a terminal of its own.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkCli } from './runtime-link.js';
import type { Store } from './storage.js';
import { check } from './errors.js';
import { resolveExecutable } from './launch.js';
import type { Launch } from './supervisor-unit.js';

const holderHelper = fileURLToPath(new URL('../bin/attended-pty.py', import.meta.url));
const bootstrap = fileURLToPath(new URL('./supervised-bootstrap.js', import.meta.url));

/** Where a generation's runtime directory is, beside the database. */
export const runtimeDirectory = (db: string, workerId: string, generation: number): string => join(dirname(db), `.sup-${workerId.slice(0, 12)}-${generation}`);

/** The generation's runtime directory, beside the database. Refused here, before anything is signalled, if it cannot be used. */
export function supervisedRuntime(db: string, workerId: string, generation: number): { directory: string; python: string } {
  const directory = runtimeDirectory(db, workerId, generation);
  check(Buffer.byteLength(join(directory, 'terminal.sock')) < 104, 'The database path is too long for a Unix terminal socket beside it', 4);
  check(!existsSync(directory), `The generation's runtime directory is there already: ${directory}`, 4);
  return { directory, python: realpathSync(resolveExecutable('python3', true)) };
}

/** How many of a worker's runtime directories stay, the new one counted: each holds a terminal log of a few MiB. */
const KEPT = 3;
/** Older ones go, this worker's only. A directory that cannot be removed stays: it must not cost the role its successor. */
function dropOld(beside: string, workerId: string, generation: number): void {
  const mine = `.sup-${workerId.slice(0, 12)}-`;
  try {
    for (const name of readdirSync(beside)) {
      const old = name.startsWith(mine) ? name.slice(mine.length) : '';
      if (/^\d+$/.test(old) && Number(old) <= generation - KEPT) try { rmSync(join(beside, name), { recursive: true, force: true }); } catch { /* it stays */ }
    }
  } catch { /* nothing is removed */ }
}

/** Makes the directory (never one that exists) and says what to run. The executable is absolute: execve searches no PATH. */
export function supervisedLaunch(s: Store, role: string, generation: { worker_id: string; generation: number }, base: NodeJS.ProcessEnv): Launch {
  const { directory, python } = supervisedRuntime(s.path, generation.worker_id, generation.generation);
  mkdirSync(directory, { mode: 0o700 });
  dropOld(dirname(s.path), generation.worker_id, generation.generation);
  linkCli(directory, ['sassato', 'sas'], base.PATH ?? '');
  const env = {
    ...base, TERM: base.TERM ?? 'xterm-256color', PATH: [directory, dirname(process.execPath), base.PATH ?? ''].join(':'),
    SASSATO_DB: s.path, SASSATO_WORKSPACE: s.workspace, SASSATO_ROLE: role,
  };
  return { executable: python, argv: ['-B', holderHelper, 'holder', directory, process.execPath, bootstrap], env: env as Record<string, string> };
}

/** The parent of a process, as /proc has it now; throws when it cannot be read. */
export const parentOf = (pid: number): number => { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); };

/** One folder for Node's compile cache, shared by every supervised Codex role (T2847): made if missing, mode 700, outside ~/repos.
 *  An existing one must be a real directory of this user (made 700 if it was wider); anything else, or any failure, means no cache: null. */
export function compileCacheFolder(home = homedir()): string | null {
  const folder = join(home, '.cache', 'smithable', 'node-compile-cache');
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return null;
    if (stat.mode & 0o077) chmodSync(folder, 0o700);
    return folder;
  } catch { return null; }
}
