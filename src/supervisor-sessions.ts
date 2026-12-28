// Whether any provider session of a role may still be running, as a supervised first start and retire ask it.
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Row, Store } from './storage.js';
import { processIdentity, providerProcess, sessionState } from './coordination.js';
import { check } from './errors.js';
import { insideCheckout } from './repository-identity.js';

/** Room for a wall clock that was stepped between a recorded time and now. */
export const CLOCK_MARGIN_S = 300;

/** When this boot began, in seconds; NaN when it cannot be read. */
export function bootedAt(read: (path: string) => string): number {
  try { return Number(/^btime (\d+)$/m.exec(read('/proc/stat'))?.[1]); } catch { return NaN; }
}

/**
 * Every session row of the role is positively over. A row with a process identity is judged by it. A row without one
 * (T2315) only by time: it ended before this boot, and no process survives a restart. A row with no end, an end in
 * this boot, or a boot time that cannot be read leaves it unknown.
 */
export function sessionsGone(s: Store, role: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): boolean {
  return s.all('SELECT * FROM sessions WHERE role=?', role).every((row: Row) => row.pid && row.process_start
    ? ['ended', 'stale'].includes(sessionState(row))
    : Date.parse(row.ended_at) / 1000 < bootedAt(read) - CLOCK_MARGIN_S);
}

/** Verified retirement is the most recent lifecycle step, with no newer session or waiter. */
export function currentRetirement(s: Store, role: string): Row | undefined {
  const last = s.get("SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  if (last?.action !== 'retired' || s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)) return;
  // Look up each kind by index. One OR went through the whole log since the retirement (T5100).
  if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND id>? AND action='armed' LIMIT 1", s.ws, role, Number(last.id))
    || s.get(`SELECT 1 FROM sessions x CROSS JOIN events e ON e.workspace_id=x.workspace_id AND e.entity='session' AND e.entity_id='S'||x.id AND e.id>?
      WHERE x.workspace_id=? AND x.role=? AND e.action IN ('registered','replaced') LIMIT 1`, Number(last.id), s.ws, role)) return;
  return last;
}

/** Whether a process is over: gone from the inventory, or ended and only waiting to be collected. */
export function processOver(pid: number): boolean {
  try {
    const state = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return ['Z', 'X'].includes(state[state.lastIndexOf(')') + 2]);
  } catch (error) { return ['ENOENT', 'ESRCH'].includes(String((error as NodeJS.ErrnoException).code)); }
}

/** The same for one that is just ending: it gets a moment to be over. Asked only where it could not be read. */
function endsSoon(pid: number): boolean {
  for (let i = 0; i < 4; i++) {
    if (processOver(pid)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return processOver(pid);
}

/** Observe local sessions in the role's directory as well as registered ones. A raw launcher
 * does not participate in the trusted lock: this is a refusal check, never a lock on that process. */
export function assertRawSessionsGone(directory: string): void {
  const uid = process.getuid?.();
  check(process.platform === 'linux' && uid !== undefined, 'Cannot verify local provider liveness', 4);
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    const pid = Number(entry), proc = `/proc/${entry}`;
    try {
      if (statSync(proc).uid !== uid) continue;
      if (processOver(pid)) continue;
      const before = processIdentity(pid);
      const argv = readFileSync(`${proc}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const comm = readFileSync(`${proc}/comm`, 'utf8').trim();
      const possibleProvider = [comm, ...argv.slice(0, 2)].some(part =>
        /^(claude|codex)([.-]|$)|^\d+(\.\d+){2}/.test(basename(part)));
      let cwd: string;
      try { cwd = readlinkSync(`${proc}/cwd`); } catch (error) {
        // Some unrelated local daemons conceal their cwd despite exposing their command.
        if ((error as NodeJS.ErrnoException).code === 'EACCES' && argv.length && !possibleProvider &&
          !providerProcess(pid, 'claude') && !providerProcess(pid, 'codex')) continue;
        throw error;
      }
      if (!insideCheckout(directory, cwd.replace(/ \(deleted\)$/, ''))) continue;
      check(before && !cwd.endsWith(' (deleted)') && argv.length && readlinkSync(`${proc}/exe`),
        'Local provider liveness is uncertain', 4);
      const provider = providerProcess(pid, 'claude') || providerProcess(pid, 'codex');
      check(before === processIdentity(pid), 'Local provider liveness changed during the check', 4);
      check(!provider, 'A live provider process shares the role working directory', 4);
      check(!possibleProvider, 'Local provider liveness is uncertain', 4);
    } catch (error) {
      // Disappearance is expected in a process inventory. An unreadable surviving process
      // cannot serve as evidence that the workspace has no live raw session. One that ended while it was
      // read loses its command, folder and program before its entry (T6210): it is over, not uncertain.
      if (endsSoon(pid)) continue;
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code === 'string') check(false, 'Local provider liveness is uncertain', 4);
      throw error;
    }
  }
}
