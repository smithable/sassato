import { closeSync, constants, openSync, readFileSync } from 'node:fs';

/** A launcher can still identify a session when a subprocess omitted the role from its environment. */
export function parentRole(pid = process.ppid, read = (path: string): string => readFileSync(path, 'utf8')): string | undefined {
  const value = (path: string): string => { try { return read(path); } catch { return ''; } };
  const key = 'SASSATO_ROLE=';
  for (let depth = 0; pid > 0 && depth < 64; depth++) {
    const env = value(`/proc/${pid}/environ`);
    const found = env.split('\0').find(entry => entry.startsWith(key) && entry.length > key.length);
    if (found) return found.slice(key.length);
    const stat = value(`/proc/${pid}/stat`);
    // The process name can itself contain spaces or parentheses.
    const parent = Number(/^\s+\S+\s+(\d+)(?:\s|$)/.exec(stat.slice(stat.lastIndexOf(')') + 1))?.[1]);
    if (parent === pid) break;
    pid = parent;
  }
  return undefined;
}

/** Standard streams may be pipes even when the caller belongs to a human terminal. */
export function hasControllingTerminal(open = openSync, close = closeSync): boolean {
  try { close(open('/dev/tty', constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK)); return true; }
  catch { return false; }
}
