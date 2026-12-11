import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** T2951: is any of these names a viewer role (read-only), in the workspace named, or in any when none is? A database that cannot be read means yes (fails closed); one without the viewer column yet, or none, means no. */
export function isViewer(db: string, workspace: string | undefined, names: (string | undefined)[], say?: (line: string) => void): boolean {
  const roles = names.filter((n): n is string => !!n);
  if (!roles.length || !existsSync(db)) return false;
  try {
    const peek = new DatabaseSync(db, { readOnly: true });
    try {
      // A writer holding the file for a moment is not a viewer: wait for it before giving up (T3014).
      peek.exec('PRAGMA busy_timeout = 2000');
      const sql = 'SELECT 1 FROM roles r JOIN workspaces w ON w.id=r.workspace_id WHERE r.name=? AND r.viewer=1' + (workspace ? ' AND w.name=?' : '');
      return roles.some((role) => !!peek.prepare(sql).get(...(workspace ? [role, workspace] : [role])));
    } finally { peek.close(); }
  } catch (error) {
    const message = String((error as Error).message);
    if (/no such (column|table)/.test(message)) return false;
    // Fails closed, but not in silence: a read error is said to the command's own caller (never a hook, which prints nothing), so a refused command or a dropped hook line has its reason (T3014).
    say?.(`sassato: the viewer check could not read the database (${message}); treating the caller as a viewer\n`);
    return true;
  }
}

/** The caller is a viewer if any name it gave with --as is one in the workspace it named, or its session role (SASSATO_ROLE) is one in any workspace. */
export function viewerCaller(db: string, workspace: string | undefined, as: string[], sessionRole: string | undefined, say?: (line: string) => void): boolean {
  return isViewer(db, workspace, as, say) || isViewer(db, undefined, [sessionRole], say);
}

/** The caller a hook's argv names (--as, --workspace, --db), the environment's otherwise, for the checks that run before parsing. */
export function hookCaller(argv: string[], env: NodeJS.ProcessEnv = process.env): { as: string[]; workspace?: string; db?: string } {
  // Every occurrence, in both `--as X` and `--as=X` forms: the parser's own choice between repeats is not guessed.
  const values = (name: string): string[] => argv.flatMap((a, i) => a === `--${name}` ? (argv[i + 1] === undefined ? [] : [argv[i + 1]]) : a.startsWith(`--${name}=`) ? [a.slice(name.length + 3)] : []);
  const as = values('as'), workspaces = [...new Set(values('workspace'))];
  return { as, workspace: workspaces.length > 1 ? undefined : workspaces[0] ?? (env.SASSATO_WORKSPACE || undefined), db: values('db').at(-1) };
}
