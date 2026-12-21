#!/usr/bin/env node
// A separate, explicitly authorized operator step after either installer succeeds.
// Never invoked by an unattended grant, the service or an ordinary CLI command.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { check } from '../dist/errors.js';
import { databasePath, Store } from '../dist/storage.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { coordinationIdentity, installedSassato } from '../dist/standing-install-identity.js';
import { checkInstallOperator, finishSupervisorInstall } from '../dist/supervisor-install.js';
import { hasControllingTerminal, parentRole } from '../dist/write-origin.js';

async function main() {
  const [action,workspace,commit,build,...extra] = process.argv.slice(2);
  check(['restart','verify','recover','start'].includes(action) && workspace && commit && build && !extra.length,
    'Usage: node scripts/finish-supervisor-install.mjs restart|verify|recover|start WORKSPACE COMMIT BUILD');
  const global = join(dirname(process.execPath),'../lib/node_modules/sassato');
  const lock = acquireSupervisorLock(global+'.lock','exclusive');
  try {
    const installed = installedSassato(), db = databasePath();
    check(installed.root === dirname(dirname(fileURLToPath(import.meta.url))) && realpathSync(global) === installed.root &&
      installed.commit === commit && installed.build === build, 'Run the installed operator script for the reviewed revision and build',4);
    check(installed.coordination === coordinationIdentity(db),'Missing or different coordination database',4);
    const s = new Store(db, undefined, {readonly:true});
    try {
      s.use(workspace);
      checkInstallOperator(s,parentRole(),process.env.SASSATO_ROLE,hasControllingTerminal());
      const result = await finishSupervisorInstall(s,{root:installed.root,commit,build},action);
      console.log(JSON.stringify(result));
    } finally { s.close(); }
  } finally { lock.close(); }
}
main().catch(error => {
  console.error('Supervisor upgrade unverified. Keep starts paused. Inspect the service and install record before recovery.',error.message);
  process.exitCode = 1;
});
