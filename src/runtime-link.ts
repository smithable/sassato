import { accessSync, constants, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OWN_CLI = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
const RUNTIME_DIR = /\/\.(runtime|sat)-/;
const quote = (value: string): string => `'${value.split("'").join(`'\\''`)}'`;

/**
 * The `sassato` and `sas` a launched session finds first (T2695). A link to the launcher's own bin/sassato.js kept every
 * session on the build of whoever launched it (a copy under test, an older install) for as long as it ran, so an install
 * left it refused ("created by a newer Sassato"). Each name is a small script that runs the first one of the launcher's
 * PATH directories that has `sassato` (`sas` is the same program), looked up when the command runs, and falls back to the launcher's own build only when none
 * has. Another session's runtime directory is never taken: it would lead to its old build.
 */
export function linkCli(directory: string, names: string[], searchPath: string): void {
  const dirs = searchPath.split(':').filter((d) => d.startsWith('/') && d !== directory && !RUNTIME_DIR.test(d));
  for (const name of names) {
    const lookup = dirs.length ? `for d in ${dirs.map(quote).join(' ')}; do\n  if [ -f "$d/sassato" ] && [ -x "$d/sassato" ]; then exec "$d/sassato" "$@"; fi\ndone\n` : '';
    writeFileSync(join(directory, name), `#!/bin/sh\n${lookup}exec ${quote(process.execPath)} ${quote(OWN_CLI)} "$@"\n`, { mode: 0o755, flag: 'wx' });
  }
}

/** The refusal for a database made by a newer build: which build this is, and the first other `sassato` on PATH. */
export function newerBuildMessage(searchPath: string = process.env.PATH ?? '', self: string = process.argv[1] ?? ''): string {
  let own = self;
  try { own = realpathSync(self); } catch { /* the path as given */ }
  let other = '';
  for (const dir of searchPath.split(':')) {
    if (!dir.startsWith('/') || RUNTIME_DIR.test(dir)) continue;
    try {
      const candidate = join(dir, 'sassato');
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      const found = realpathSync(candidate);
      if (found !== own) { other = found; break; }
    } catch { /* not in this directory */ }
  }
  return `Database was created by a newer Sassato; upgrade this CLI (this one is ${own || 'unknown'}${other ? `; another on PATH is ${other}: run that, or relaunch the session so its links follow the install` : ''})`;
}
