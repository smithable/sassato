// `sassato web`: starts the page of web/ for one workspace, as its read-only viewer role.
import { fileURLToPath } from 'node:url';
import { check, fail } from './errors.js';
import { Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

export const VIEWER = 'web-viewer';
interface WebPage {
  usualPort: number;
  startWeb(options: { read: unknown; human?: string; prices?: string; workspace: string; port: number }): Promise<string>;
}

function webPort(value: string | undefined, usual: number): number {
  const port = value === undefined ? usual : /^[0-9]{1,5}$/.test(value) ? Number(value) : 0;
  check(port >= 1 && port <= 65535, `--port takes a number from 1 to 65535, such as --port ${usual}`);
  return port;
}

/** The workspace and the human whose questions the page shows; refused in one line when the page would have nothing to read. */
function webSource(db: string, workspace: string | undefined): { workspace: string; human?: string } {
  const s = new Store(db, undefined, { readonly: true });
  try {
    if (workspace) check(s.get('SELECT 1 FROM workspaces WHERE name=?', workspace), `There is no workspace ${workspace} in ${db}. Name one that exists with --workspace, or make it with sassato init`, 3);
    s.use(workspace);
    const role = s.get('SELECT viewer FROM roles WHERE workspace_id=? AND name=?', s.ws, VIEWER);
    check(role, `The page reads as the role ${VIEWER}, which ${s.workspace} does not have. A human makes it: sassato role set ${VIEWER} --viewer --workspace ${s.workspace} --as HUMAN`, 3);
    check(role.viewer === 1, `The role ${VIEWER} in ${s.workspace} is not a viewer, and the page reads only as one. Use a workspace where a human made it with sassato role set ${VIEWER} --viewer`, 3);
    const humans = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws);
    return { workspace: s.workspace, human: workspaceSettings(s).default_human ?? (humans.length === 1 ? humans[0].name : undefined) };
  } finally { s.close(); }
}

export async function startWebPage(options: { db: string; workspace?: string; port?: string }): Promise<{ url: string; workspace: string }> {
  const page = (file: string) => import(new URL(`../web/${file}`, import.meta.url).href);
  const { usualPort, startWeb } = await page('server.mjs') as WebPage, { readSassato } = await page('read.mjs');
  const port = webPort(options.port, usualPort), source = webSource(options.db, options.workspace);
  // The page reads with this same program and database, never as the role of the session that starts it.
  const { SASSATO_ROLE: _role, ...env } = process.env;
  const read = readSassato(source.workspace, [process.execPath, fileURLToPath(new URL('../bin/sassato.js', import.meta.url))], { ...env, SASSATO_DB: options.db });
  try {
    return { url: await startWeb({ read, human: process.env.SASSATO_WEB_HUMAN || source.human, prices: process.env.SASSATO_WEB_PRICES, workspace: source.workspace, port }), workspace: source.workspace };
  } catch (error) { return fail((error as Error).message, 4); }
}
