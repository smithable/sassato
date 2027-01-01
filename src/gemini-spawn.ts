import { bootOf, processIdentity } from './coordination.js';
import { check } from './errors.js';
import type { Store } from './storage.js';
import { positivelyGone } from './supervisor-monitor.js';

// exec preserves pid and start. Until the launcher commits that identity and sends one byte,
// even SIGKILL in the middle of spawn leaves only a reader which exits on EOF. Read exactly
// one byte so the worker gets the assignment unchanged. A review has its own input and fd 3.
export function gatedCommand(fd: 0 | 4, argv: string[]): string[] {
  return ['-I', '-S', '-c', `import os, sys
if os.read(${fd}, 1) != b'1': sys.exit(1)
if ${fd}: os.close(${fd})
os.execv(sys.argv[1], sys.argv[1:])`, ...argv];
}

export function recordSpawn(s: Store, role: string, digest: string, pid: number | undefined) {
  const start = pid && processIdentity(pid), launcher = processIdentity(process.pid);
  check(pid && bootOf(start) && start && launcher, 'Cannot verify the Gemini launch process', 4);
  s.event('gemini-launch', role, 'spawned', { digest, pid, start, launcher: process.pid, identity: launcher });
  return { pid, start };
}

export function geminiChildGone(s: Store, role: string, launcher: number, identity: string, digest?: string): boolean {
  const row = s.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='gemini-launch' AND entity_id=? AND action='spawned'
    AND json_extract(detail,'$.launcher')=? AND json_extract(detail,'$.identity')=? ORDER BY id DESC LIMIT 1`, s.ws, role, launcher, identity);
  if (!row) return true;
  const child = JSON.parse(row.detail);
  return (!digest || child.digest === digest) && Number.isSafeInteger(child.pid) && child.pid > 0 && !!bootOf(child.start)
    && positivelyGone(child.pid, child.start);
}
