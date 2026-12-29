// T6784: one part of sassato that is no command, run once for real-db-compare.mjs: BUILD DB WORKSPACE ROLE look|round.
// The round is measured only under query-count.mjs's inert mode; without it nothing is run.
import { join } from 'node:path';
const [build, db, workspace, role, part] = process.argv.slice(2), from = (name) => import(join(build, 'dist', name));
const { Store } = await from('storage.js');
if (part === 'look') {
  const { findStalls } = await from('stalls.js'), s = new Store(db, role);
  s.use(workspace); if (!Array.isArray(findStalls(s, Date.now()))) throw new Error('findStalls returned no list'); s.close();
} else {
  if (!process.env.QUERY_COUNT_INERT) throw new Error('The round runs only where it can start, signal and write nothing');
  const { runRound } = await from('supervisor-service.js'), { successorRound } = await from('supervisor-successor.js'), { getSupervisorPolicy } = await from('supervisor-policy.js');
  const s = new Store(db, role); s.use(workspace);
  const controller = getSupervisorPolicy(s)?.controller_role;
  if (!controller) process.exit(3); // no supervisor in this workspace: real-db-compare.mjs's ABSENT
  s.actor = controller;
  const { holdActive, installWait } = await from('install-hold.js'), io = { log: () => {}, locks: [] }, now = Date.now();
  // Asked of the build itself: a hold in force stops parts of the round without a word. real-db-compare.mjs's HELD.
  if (holdActive?.(s) || installWait?.(s, now)) process.exit(4);
  runRound(s, now, io); await successorRound(s, now, io); s.close();
}
