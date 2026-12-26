// What the core may know of the Codex watcher without loading it.
import { dirname, join } from 'node:path';
import { shippedFile } from '../shipped.js';
import type { ProcessReads, ProcessRow, Watcher } from '../../session-program.js';

// Mail and status carry a fixed reason only, never provider output: the full error stays in the launcher's terminal.
// Each pattern is anchored at the start of sassato's own message, so quoted provider output cannot pick a reason.
export const reasons:[RegExp,string][]=[
  [/^Cannot read the Codex CLI version/,'Codex CLI version unreadable'],
  [/^Codex CLI [0-9.]+ is older than/,'Codex CLI older than the oldest supported version'],
  [/^Required Codex queue interface unavailable/,'Codex queue interface unavailable'],
  [/^Watcher session, endpoint or configuration changed/,'session, endpoint or configuration changed'],
  [/^Close the existing waiter enrollment/,'an earlier enrollment is still open'],
  [/^Reconcile the role’s notification progress/,'notification progress missing'],
  [/^Queue delivery is uncertain/,'queue delivery uncertain'],
  [/^Five minutes elapsed/,'no worker receipt within five minutes'],
  [/^Watch requires the live registered Codex remote TUI/,'the Codex window is gone'],
  [/^The Codex app server/,'the Codex app server is gone'],
];
/** The only reasons a watcher event carries; status shows any other stored text as the last one. */
export const WATCH_REASONS=new Set([...reasons.map(([,reason])=>reason),'interrupted','see the launcher terminal']);

/**
 * A Codex generation's own processes, which live as long as it does: the app server its bootstrap recorded (pid and start),
 * and the one code-mode host that app server starts, a direct child whose executable is codex-code-mode-host beside the app
 * server's own and whose arguments are exactly that host's. Nothing else is left out: a command the worker runs is a child
 * of one of them and still counts (T3136).
 */
export function codexOwnProcesses(server: { pid: number; start: string } | undefined, rows: ProcessRow[], io: ProcessReads): Set<number> {
  const own = new Set<number>();
  if (!server || !Number.isSafeInteger(server.pid) || typeof server.start !== 'string' || io.identity(server.pid) !== server.start) return own;
  const row = rows.find((r) => r.pid === server.pid && server.start.endsWith(`:${r.start}`));
  if (row) own.add(row.pid);
  const exe = io.exe(server.pid);
  if (!exe) return own;
  const host = join(dirname(exe), 'codex-code-mode-host');
  const hosts = rows.filter((r) => r.parent === server.pid && io.exe(r.pid) === host && JSON.stringify(io.args(r.pid)?.slice(1)) === JSON.stringify(['--listen', 'grpc+stdio://']));
  if (hosts.length === 1) own.add(hosts[0].pid);
  return own;
}
export const codexWatcher: Watcher = {
  event: 'codex-generation',
  steps: new Set(['seed started', 'seed ended', 'compile cache', 'app server started', 'app server not ready',
  'sidecar started', 'children started', 'child gone before the window', 'window never came up', 'no managed transition',
  'prompt queued', 'prompt not queued', 'app server gone', 'window gone', 'watch starting', 'watch ended', 'never reconciled',
  'window ended', 'sidecar failed', 'refused: the generation registered another conversation']),
  reasons: WATCH_REASONS,
  own: codexOwnProcesses,
  proof: shippedFile('codex-processes.py'),
  thread: (env) => env.CODEX_THREAD_ID,
  load: async () => (await import('./beside.js')).beside,
};
