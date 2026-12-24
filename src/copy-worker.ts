// Builds the copy for machines in a process of its own: a large workspace would hold up the server.
import { renewReady } from './workspace-copy.js';

const [database, workspace, folder] = process.argv.slice(2);
try { renewReady(database, workspace, folder); }
catch (error) { console.error(error instanceof Error ? error.message : 'The copy failed'); process.exitCode = 1; }
