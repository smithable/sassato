// The server's backup work, in a process of its own: reading a large database would hold up the server.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchOffsite, sendOffsite } from './offsite.js';
import { extractSnapshot, takeSnapshot } from './snapshots.js';
import { Store } from './storage.js';

const [act, options] = [process.argv[2], JSON.parse(process.argv[3])] as [string, { folder: string; databases: string[]; workspace: string; s3?: string; key?: string }];
const said = (error: unknown): string => error instanceof Error ? error.message : 'unexpected failure';

async function take(): Promise<unknown> {
  const taken = await takeSnapshot(options.databases, options.folder);
  if (!options.s3) return { taken };
  // Its own failure: the snapshot on this disk is good all the same.
  try { return { taken, sent: await sendOffsite(options.folder, options.s3, options.key!) }; } catch (error) { return { taken, offsite_error: said(error) }; }
}
/** Restores the newest backup, from S3 when it is sent there, and reads the workspace in it. */
async function tryOut(): Promise<unknown> {
  const temp = mkdtempSync(join(tmpdir(), 'sassato-restore-'));
  try {
    let folder = options.folder;
    if (options.s3) { folder = join(temp, 'fetched'); await fetchOffsite(options.s3, folder, options.key!); }
    const { id, files } = extractSnapshot(folder, join(temp, 'out')), store = new Store(files[0].path, undefined, { formatBackup: false });
    try { store.use(options.workspace); return { id, tasks: store.get('SELECT count(*) AS n FROM tasks WHERE workspace_id=?', store.ws)!.n }; } finally { store.close(); }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
try { console.log(JSON.stringify(await (act === 'take' ? take() : tryOut()))); }
catch (error) { console.error(said(error)); process.exitCode = 1; }
