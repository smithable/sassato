// What a supervised generation's unit runs: the terminal holder, which starts the bootstrap on a terminal of its own.
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './storage.js';
import { check } from './errors.js';
import { resolveExecutable } from './launch.js';
import type { Launch } from './supervisor-unit.js';

const holderHelper = fileURLToPath(new URL('../bin/attended-pty.py', import.meta.url));
const bootstrap = fileURLToPath(new URL('./supervised-bootstrap.js', import.meta.url));

/** The generation's runtime directory, beside the database. Refused here, before anything is signalled, if it cannot be used. */
export function supervisedRuntime(db: string, workerId: string, generation: number): { directory: string; python: string } {
  const directory = join(dirname(db), `.sup-${workerId.slice(0, 12)}-${generation}`);
  check(Buffer.byteLength(join(directory, 'terminal.sock')) < 104, 'The database path is too long for a Unix terminal socket beside it', 4);
  check(!existsSync(directory), `The generation's runtime directory is there already: ${directory}`, 4);
  return { directory, python: realpathSync(resolveExecutable('python3', true)) };
}

/** Makes the directory (never one that exists) and says what to run. The executable is absolute: execve searches no PATH. */
export function supervisedLaunch(s: Store, role: string, generation: { worker_id: string; generation: number }, base: NodeJS.ProcessEnv): Launch {
  const { directory, python } = supervisedRuntime(s.path, generation.worker_id, generation.generation);
  mkdirSync(directory, { mode: 0o700 });
  for (const cli of ['sassato', 'sas']) symlinkSync(fileURLToPath(new URL('../bin/sassato.js', import.meta.url)), join(directory, cli));
  const env = {
    ...base, TERM: base.TERM ?? 'xterm-256color', PATH: [directory, dirname(process.execPath), base.PATH ?? ''].join(':'),
    SASSATO_DB: s.path, SASSATO_WORKSPACE: s.workspace, SASSATO_ROLE: role,
  };
  return { executable: python, argv: ['-B', holderHelper, 'holder', directory, process.execPath, bootstrap], env: env as Record<string, string> };
}

/** The parent of a process, as /proc has it now; throws when it cannot be read. */
export const parentOf = (pid: number): number => { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); };
