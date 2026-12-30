// The sidecar of a supervised Codex generation (supervised-watch.ts) is its only watcher. Every way it ends by itself is
// recorded or ends the window with it, except a SIGKILL (T2484): the observation round reads the window's own children and
// tells HA when the sidecar is gone. It signals and ends nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Row, Store } from './storage.js';
import { processIdentity, send } from './coordination.js';
import { activeStop } from './control.js';
import { SUPERVISED } from './supervisor-kind.js';

export type Watcher = 'present' | 'missing' | 'unknown';
export interface SidecarLook { worker_id: string; generation: number; pid: number; watcher: Watcher }

const vanished = (error: unknown): boolean => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Whether a live child of `leader` runs the sidecar. A zombie is not alive. Anything unreadable is unknown, never missing. */
export function watcherOf(leader: number, proc = '/proc'): Watcher {
  try {
    for (const name of readdirSync(proc)) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(join(proc, name, 'stat'), 'utf8');
        const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(parent) !== leader || state === 'Z' || state === 'X') continue;
        const script = readFileSync(join(proc, name, 'cmdline'), 'utf8').split('\0')[1];
        if (script && basename(script) === 'supervised-watch.js') return 'present';
      } catch (error) { if (!vanished(error)) return 'unknown'; }
    }
  } catch { return 'unknown'; }
  return 'missing';
}

/** The role's record while it is a running supervised Codex generation whose window is the same live process. */
function running(s: Store, role: string): Row | undefined {
  const w = s.get('SELECT id,generation,state,provider,context,pid,process_start FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w || w.provider !== 'codex' || w.state !== 'running' || JSON.parse(w.context as string).evidence_kind !== SUPERVISED) return undefined;
  return w.pid && w.process_start && processIdentity(w.pid as number) === w.process_start ? w : undefined;
}

/** A watch that closed its own enrollment (a STOP, a handover, a person) ended cleanly, and only for its own generation. */
function closedCleanly(s: Store, role: string, w: Row): boolean {
  const last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  if (last?.action !== 'closed') return false;
  const opened = s.get('SELECT detail FROM events_all WHERE workspace_id=? AND id=?', s.ws, JSON.parse(last.detail).epoch);
  const target = opened ? JSON.parse(opened.detail).target : undefined;
  return target?.worker_id === w.id && target?.generation === w.generation;
}

/** The read, outside any transaction: it walks the process table. Nothing for a role it does not concern. */
export function lookSidecar(s: Store, role: string, watcher: (leader: number) => Watcher = watcherOf): SidecarLook | undefined {
  const w = running(s, role);
  if (!w || closedCleanly(s, role, w)) return undefined;
  return { worker_id: w.id as string, generation: w.generation as number, pid: w.pid as number, watcher: watcher(w.pid as number) };
}

/**
 * Inside the round's write: the record, the window and the enrollment are read again. A gone sidecar is told only when two
 * rounds in a row found it gone (the first moments of a generation have none yet), once per generation.
 */
export function actSidecar(s: Store, role: string, seen: SidecarLook, quiet: boolean): string | undefined {
  if (seen.watcher === 'unknown') return 'the processes could not be read';
  const w = running(s, role);
  if (!w || w.id !== seen.worker_id || w.generation !== seen.generation || closedCleanly(s, role, w)) return undefined;
  const own = "workspace_id=? AND entity='supervisor' AND entity_id=? AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=?";
  const of = [s.ws, role, seen.worker_id, seen.generation] as const, detail = { worker_id: seen.worker_id, generation: seen.generation };
  const before = s.get(`SELECT action FROM events WHERE ${own} AND action IN ('sidecar-missing','sidecar-seen') ORDER BY id DESC LIMIT 1`, ...of)?.action;
  if (seen.watcher === 'present') {
    if (before === 'sidecar-missing') s.event('supervisor', role, 'sidecar-seen', detail);
    return undefined;
  }
  if (before !== 'sidecar-missing') { s.event('supervisor', role, 'sidecar-missing', detail); return 'held one round'; }
  if (s.get(`SELECT 1 FROM events_all WHERE ${own} AND action='sidecar-gone' LIMIT 1`, ...of)) return 'already told for this generation';
  if (quiet) return 'held: quiet hours';
  const to = 'hassist';
  if (to === role || to === s.actor || !s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND viewer IS NOT 1', s.ws, to) || activeStop(s, [to]))
    return 'HA is unavailable';
  const mail = send(s, [to], `${role}: the sidecar of Codex generation ${seen.generation} is gone while its window (pid ${seen.pid}) runs. Nothing wakes it for mail or tasks. The supervisor ended nothing; check the session.`, { urgent: true, watcher: true });
  s.event('supervisor', role, 'sidecar-gone', { ...detail, to, mail: mail.id });
  return `told ${to} (${mail.id})`;
}
