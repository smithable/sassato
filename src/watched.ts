// Roles whose sessions are watched from beside: finds the watcher of the program they run in.
import { check } from './errors.js';
import { programOf, PROVIDERS } from './providers.js';
import type { Beside, WatchedOptions, Watcher } from './session-program.js';
import type { Row, Store } from './storage.js';

const watchers = (): Watcher[] => Object.values(PROVIDERS).flatMap(({ session }) => session?.watcher ?? []);
/** For a role of another program the first watcher answers, which refuses it in its own words. */
function watcherOf(s: Store, role: string | undefined): Watcher {
  const provider = role && s.get('SELECT provider FROM roles WHERE workspace_id=? AND name=?', s.ws, role)?.provider;
  const found = programOf(provider)?.watcher ?? watchers()[0];
  check(found, 'No provider here has sessions that are watched', 4);
  return found;
}
export const besideOf = (s: Store, role: string | undefined): Promise<Beside> => watcherOf(s, role).load();

export async function launchBeside(s: Store, roles: string[], options: WatchedOptions): Promise<Row[]> {
  const groups = new Map<Watcher, string[]>();
  if (options.all || !roles.length) for (const watcher of watchers()) groups.set(watcher, roles);
  else for (const role of roles) { const watcher = watcherOf(s, role); groups.set(watcher, [...groups.get(watcher) ?? [], role]); }
  const rows: Row[] = [];
  for (const [watcher, names] of groups) {
    const beside = await watcher.load(), started = await beside.launch(s, names, options);
    if (!options.dryRun) beside.launched?.(s, started);
    rows.push(...started);
  }
  return rows;
}
