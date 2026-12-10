import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** T2951: is any of these names a viewer role (read-only), in the workspace named, or in any when none is? Unreadable means no. */
export function isViewer(db: string, workspace: string | undefined, ...names: (string | undefined)[]): boolean {
  const roles = names.filter((n): n is string => !!n);
  if (!roles.length || !existsSync(db)) return false;
  try {
    const peek = new DatabaseSync(db, { readOnly: true });
    try {
      const sql = 'SELECT 1 FROM roles r JOIN workspaces w ON w.id=r.workspace_id WHERE r.name=? AND r.viewer=1' + (workspace ? ' AND w.name=?' : '');
      return roles.some((role) => !!peek.prepare(sql).get(...(workspace ? [role, workspace] : [role])));
    } finally { peek.close(); }
  } catch { return false; /* no database or an older schema: no viewer */ }
}

/** The caller a hook's argv names (--as, --workspace, --db), the environment's otherwise, for the checks that run before parsing. */
export function hookCaller(argv: string[], env: NodeJS.ProcessEnv = process.env): { as?: string; workspace?: string; db?: string } {
  const option = (name: string): string | undefined => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
  return { as: option('as') ?? (env.SASSATO_ROLE || undefined), workspace: option('workspace') ?? (env.SASSATO_WORKSPACE || undefined), db: option('db') };
}
