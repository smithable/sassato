// A supervised Codex generation's own pieces (T2425), all started inside its unit by its bootstrap: the seed thread, the
// role's app server, and the sidecar that queues the real prompt and runs the watch. Every step is a line in `supervise log`.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './errors.js';
import { defaultLogPath, openLog } from './supervisor-service.js';
import type { Row } from './storage.js';

/** The seed's one fixed line: it asks for no work and no tool, and only leaves a thread the window can resume. */
export const SEED_PROMPT = 'Reply with the single word ready. Use no tool and do no other work.';
export const SEED_MS = 60_000, SOCKET_MS = 20_000;
const SEED_PAUSE_MS = 5_000, SEED_RETRY_MIN_MS = 20_000;
const sidecar = fileURLToPath(new URL('./supervised-watch.js', import.meta.url));

/** The supervisor's own log, from the unit: the service's default path, or the one it was given. */
export const supervisorLog = (): ((entry: Row) => void) => openLog(process.env.SASSATO_SUPERVISOR_LOG ?? defaultLogPath());

export interface SeedRetry {
  /** Asked after the pause and before the second attempt; it throws when no further model call may be made. */
  again?: () => void;
  pauseMs?: number;
  /** The second attempt is made only with at least this much of the budget left. */
  minMs?: number;
}

/**
 * The role's own settings as overrides, and the thread the seed turn left (its `thread.started` line). A seed that fails fast
 * (network, rate limit) is tried once more (T2487). `waitMs` is the budget of both attempts together: the bootstrap's deadline
 * has no room for two.
 */
export async function seedThread(codex: string, cwd: string, args: string[], env: Record<string, string>, logPath: string, log: (entry: Row) => void, base: Row, waitMs = SEED_MS, retry: SeedRetry = {}): Promise<string> {
  const { again, pauseMs = SEED_PAUSE_MS, minMs = SEED_RETRY_MIN_MS } = retry, until = Date.now() + waitMs;
  const file = openSync(logPath, 'a', 0o600);
  try {
    for (let attempt = 1; ; attempt++) {
      const child = spawn(codex, ['exec', '--json', '--skip-git-repo-check', '-C', cwd, ...args, SEED_PROMPT], { cwd, env, stdio: ['ignore', 'pipe', file] });
      log({ ...base, step: 'seed started', attempt, pid: child.pid });
      let out = '';
      child.stdout!.on('data', (chunk) => { out += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(0, until - Date.now()));
      const code = await new Promise<number | null>((done) => { child.once('exit', done); child.once('error', () => done(null)); });
      clearTimeout(timer);
      const thread = out.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .find((event) => event?.type === 'thread.started' && typeof event.thread_id === 'string')?.thread_id as string | undefined;
      log({ ...base, step: 'seed ended', attempt, code, thread: thread ?? null });
      if (code === 0 && thread) return thread;
      check(attempt === 1 && until - Date.now() - pauseMs >= minMs, `The seed turn ended with ${code ?? 'a timeout'} and ${thread ? 'a' : 'no'} thread after ${attempt} attempt(s); see ${logPath}`, 4);
      await new Promise((done) => setTimeout(done, pauseMs));
      again?.();
    }
  } finally { closeSync(file); }
}

export interface Children { endpoint: string; server: ChildProcess; sidecar: ChildProcess }
/** The app server with the role's settings on a socket in the generation's own folder, then the sidecar. Both stay in the unit. */
export async function startChildren(o: { codex: string; args: string[]; cwd: string; directory: string; thread: string; env: Record<string, string>; log: (entry: Row) => void; base: Row; waitMs?: number }): Promise<Children> {
  const socket = join(o.directory, 'codex.sock'), endpoint = `unix://${socket}`, logPath = join(o.directory, 'codex-children.log');
  const file = openSync(logPath, 'a', 0o600);
  try {
    const server = spawn(o.codex, ['app-server', ...o.args, '--listen', endpoint], { cwd: o.cwd, env: o.env, stdio: ['ignore', file, file] });
    o.log({ ...o.base, step: 'app server started', pid: server.pid });
    const waitMs = o.waitMs ?? SOCKET_MS, until = Date.now() + waitMs;
    let gone: number | null | undefined;
    server.once('exit', (code) => { gone = code; }); server.once('error', () => { gone = null; });
    while (gone === undefined && !(existsSync(socket) && statSync(socket).isSocket()) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
    if (gone !== undefined || !(existsSync(socket) && statSync(socket).isSocket())) {
      o.log({ ...o.base, step: 'app server not ready', exited: gone ?? null });
      server.kill();
      check(false, `The app server did not open its socket within ${waitMs / 1000} seconds; see ${logPath}`, 4);
    }
    const side = spawn(process.execPath, [sidecar], { cwd: o.cwd, env: { ...o.env, SASSATO_CODEX_THREAD: o.thread, SASSATO_CODEX_ENDPOINT: endpoint, SASSATO_CODEX_EXECUTABLE: o.codex, SASSATO_CODEX_SERVER_PID: String(server.pid) }, stdio: ['ignore', file, file] });
    o.log({ ...o.base, step: 'sidecar started', pid: side.pid, thread: o.thread });
    return { endpoint, server, sidecar: side };
  } finally { closeSync(file); }
}
