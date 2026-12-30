import type { Store } from './storage.js';
import { sessionState } from './coordination.js';
import { activeStop } from './control.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { runningWaiter } from './waiter-beat.js';
import { nudgeChain, workspaceSettings } from './workspace-settings.js';

/** A human, or an agent whose latest session is a running provider process or whose waiter runs. Writes alone prove nothing: the controller writes all day and reads no mail. */
function readsMail(s: Store, role: string): boolean {
  if (s.role(role).kind === 'human') return true;
  const last = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1', s.ws, role);
  return !!last && sessionState(last) === 'running' || !!runningWaiter(s, role);
}

/**
 * T6254: who is told when `role` cannot meet a request to hand over that the controller sent by itself. The controller is a
 * program: mail to it is never received. The first of replace_tells (else the nudge chain) that reads mail and is under no
 * STOP, else the default human, else any human. Undefined for every other asker, and for a controller role that has a
 * session of its own: they are answered directly.
 */
export function refusalTo(s: Store, role: string, asker: string): string | undefined {
  if (asker !== getSupervisorPolicy(s)?.controller_role || readsMail(s, asker)) return undefined;
  const settings = workspaceSettings(s);
  return (settings.replace_tells ?? nudgeChain(settings)).find((r) => r !== role && r !== asker && readsMail(s, r) && !activeStop(s, [r]))
    ?? settings.default_human ?? s.get("SELECT name FROM roles WHERE workspace_id=? AND kind='human' ORDER BY name LIMIT 1", s.ws)?.name;
}
