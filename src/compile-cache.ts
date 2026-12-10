import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** One folder for Node's compile cache, shared by the CLI and every supervised Codex role (T2847): made if missing, mode 700, outside ~/repos.
 *  An existing one must be a real directory of this user (made 700 if it was wider); anything else, or any failure, means no cache: null. */
export function compileCacheFolder(home?: string): string | null {
  try {
    const folder = join(home ?? homedir(), '.cache', 'smithable', 'node-compile-cache');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return null;
    // A folder others can write may already hold entries they placed: no cache rather than reuse it.
    if (stat.mode & 0o022) return null;
    if ((stat.mode & 0o777) !== 0o700) chmodSync(folder, 0o700);
    return folder;
  } catch { return null; }
}
