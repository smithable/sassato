// The sidecar of a supervised Codex generation (T2425), started in its unit by the bootstrap. It queues the real prompt once the
// window exists, waits until the worker has reconciled with the thread it was seeded with, and only then asks for the grant and
// runs the watch as the worker itself. It holds nothing the generation does not have: the credentials are the unit's own.
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { databasePath, Store, type Row } from './storage.js';
import { check } from './errors.js';
import { processIdentity } from './coordination.js';
import { grantManagedWatch } from './launch-admission.js';
import { launchWatch, WINDOW_SETTINGS } from './launch-watch.js';
import { queueClient } from './queue-client.js';
import { supervisedPrompt } from './supervised.js';
import { supervisorLog } from './supervised-codex.js';

const POLL_MS = 500, RECONCILE_MS = 10 * 60_000, WINDOW_MS = 60_000, QUEUE_MS = 30_000;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const cmdline = (pid: number): string[] | undefined => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0$/, '').split('\0'); } catch { return undefined; } };

/** True while the generation's window is the program the bootstrap became: the attach form the watch accepts, last on its command line. */
export function windowUp(pid: number, thread: string, endpoint: string): boolean {
  const args = cmdline(pid), want = [...WINDOW_SETTINGS, '--remote', endpoint, 'resume', thread];
  return !!args && args.length > want.length && JSON.stringify(args.slice(-want.length)) === JSON.stringify(want);
}

async function run(s: Store, o: { thread: string; endpoint: string; codex: string; server: number; window: number; cwd: string; windowIs?: (pid: number) => boolean; windowMs?: number; endWindow?: (pid: number) => void }, log: (entry: Row) => void, credentials: { generation: string; token: string }): Promise<number> {
  const role = s.requireActor(), base = { event: 'codex-generation', role, thread: o.thread };
  const stop = (step: string, more: Row = {}): number => { log({ ...base, step, ...more }); return 4; };
  const queued = await (async () => {
    for (const until = Date.now() + (o.windowMs ?? WINDOW_MS); !(o.windowIs ?? ((pid) => windowUp(pid, o.thread, o.endpoint)))(o.window);) {
      if (Date.now() > until || !alive(o.window)) return false;
      await delay(POLL_MS);
    }
    return true;
  })();
  if (!queued) return stop('window never came up');
  const w = s.get('SELECT id,generation FROM managed_workers WHERE role=?', role);
  const t = w && s.get('SELECT id,payload FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY rowid DESC LIMIT 1', w.id, w.generation);
  if (!w || !t) return stop('no managed transition');
  const { task_id, read } = JSON.parse(t.payload).context as Row, prompt = supervisedPrompt(s, role, task_id, w.generation, o.thread, read);
  const sent = await queueClient(o.codex, ['queue', '--thread', o.thread, '--remote', o.endpoint, '--message', prompt, '--resume'], { cwd: o.cwd, timeoutMs: QUEUE_MS });
  log({ ...base, step: 'prompt queued', code: sent.code, timed_out: !!sent.timedOut, transition: t.id });
  if (sent.code !== 0) return stop('prompt not queued');
  for (const until = Date.now() + RECONCILE_MS; ; await delay(POLL_MS)) {
    const now = s.get('SELECT state,external_id,controller_id FROM managed_workers WHERE role=?', role);
    if (!alive(o.server) || processIdentity(o.server) === undefined) return stop('app server gone');
    if (!alive(o.window)) return stop('window gone');
    // The id is the one the bootstrap made, never the model's word alone: another id ends the generation. Until this one has
    // reconciled, the record still has the id of the generation it replaces (T6615).
    if (now?.external_id && !['starting', 'reconciling'].includes(String(now.state)) && now.external_id !== o.thread) {
      return stop('refused: the generation registered another conversation', { registered: now.external_id });
    }
    if (now?.state === 'running' && now.external_id === o.thread) {
      const grant = grantManagedWatch(s, role, o.thread, now.controller_id as string, credentials);
      log({ ...base, step: 'watch starting' });
      const ended = await launchWatch(s, role, o.endpoint, o.thread, undefined, undefined, grant);
      log({ ...base, step: 'watch ended', outcome: String((ended as Row | undefined)?.reason ?? 'ended') });
      return 0;
    }
    if (Date.now() > until) return stop('never reconciled');
  }
}

/** Whatever ends the sidecar without a clean watch ends the window too, only while it is still this generation's own: an unwatched worker never runs on. */
export async function sidecar(s: Store, o: Parameters<typeof run>[1], log: (entry: Row) => void, credentials: Parameters<typeof run>[3]): Promise<number> {
  const end = (after: string) => {
    if (!(o.windowIs ?? ((pid) => windowUp(pid, o.thread, o.endpoint)))(o.window)) return;
    (o.endWindow ?? ((pid: number) => process.kill(pid, 'SIGTERM')))(o.window);
    log({ event: 'codex-generation', role: s.actor, thread: o.thread, step: 'window ended', after });
  };
  let code: number;
  try { code = await run(s, o, log, credentials); } catch (error) { end('sidecar failed'); throw error; }
  if (code !== 0) end('sidecar ended with ' + code);
  return code;
}

// Linux records the WAL writer's byte lock on the shared memory file. Never log
// command lines or SQL. The owner can have gone away by the time we look.
export function walWriter(db: string): number | undefined {
  try {
    const { dev, ino } = statSync(db + '-shm', { bigint: true });
    for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
      const match = /^\d+: POSIX\s+ADVISORY\s+WRITE (\d+) ([\da-f]+):([\da-f]+):(\d+) (\d+) (\d+)$/i.exec(line);
      if (!match || BigInt(match[4]) !== ino || Number(match[5]) > 120 || Number(match[6]) < 120) continue;
      const major = BigInt('0x' + match[2]), minor = BigInt('0x' + match[3]);
      if ((major << 8n | (minor & 255n) | (minor >> 8n) << 20n) === dev) return Number(match[1]);
    }
  } catch { /* Optional evidence only. */ }
  return undefined;
}

async function main(): Promise<void> {
  const env = process.env, thread = env.SASSATO_CODEX_THREAD, endpoint = env.SASSATO_CODEX_ENDPOINT, codex = env.SASSATO_CODEX_EXECUTABLE;
  check(thread && endpoint && codex && env.SASSATO_WORKER_GENERATION && env.SASSATO_WORKER_TOKEN, 'The sidecar is started only by the bootstrap of a supervised Codex generation', 4);
  const log = supervisorLog(), db = databasePath(env.SASSATO_DB);
  const s = new Store(db, env.SASSATO_ROLE, {
    onBusy: attempt => log({ event: 'codex-generation', role: env.SASSATO_ROLE, thread, step: 'waiting for database', attempt, writer_pid: walWriter(db) })
  });
  s.use(env.SASSATO_WORKSPACE);
  try { process.exitCode = await sidecar(s, { thread: thread!, endpoint: endpoint!, codex: codex!, server: Number(env.SASSATO_CODEX_SERVER_PID), window: process.ppid, cwd: process.cwd() }, log, { generation: env.SASSATO_WORKER_GENERATION!, token: env.SASSATO_WORKER_TOKEN! }); }
  catch (error) { log({ event: 'codex-generation', role: env.SASSATO_ROLE, thread, step: 'sidecar failed', reason: String((error as Error).message ?? error).slice(0, 500) }); process.exitCode = 4; }
  finally { s.close(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => { process.exitCode = 4; });
