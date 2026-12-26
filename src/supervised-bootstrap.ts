// A supervised generation's first program on its terminal: registers itself, waits for the release, becomes the provider.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, type Row } from './storage.js';
import { check, now } from './errors.js';
import { workerTokenHash } from './managed-generation.js';
import { processIdentity } from './coordination.js';
import { activeStop } from './control.js';
import { supervisedPrompt } from './supervised.js';
import { allowedKind, SUPERVISED } from './supervisor-kind.js';
import { settings, windowArgs } from './launch-watched.js';
import { programFor } from './workspace-settings.js';
import { launchEffort, withEffort } from './task-effort.js';
import { runtimeDirectory } from './supervised-launch.js';
import { compileCacheFolder } from './compile-cache.js';
import { seedThread, startChildren, supervisorLog, type Children } from './supervised-codex.js';

/** A bootstrap that comes to its release later than this after it was given does not start a provider. */
const STALE_MS = 10_000;
/** What the provider and the sidecar are given: everything but what was this program's alone. */
const childEnvironment = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !OWN.includes(entry[0])));
/** What was this program's alone. The provider keeps the generation, the worker token and the tree's marker. */
const OWN = ['SASSATO_SUCCESSOR_LAUNCH_TOKEN', 'SASSATO_SUCCESSOR_TRANSITION', 'SASSATO_SUCCESSOR_DB', 'SASSATO_SUCCESSOR_DIST', 'SASSATO_ATTENDED_HOLDER_PID'];

async function main(): Promise<void> {
  const transition = process.env.SASSATO_SUCCESSOR_TRANSITION, launch = process.env.SASSATO_SUCCESSOR_LAUNCH_TOKEN;
  check(transition && launch, 'Missing owned bootstrap intent', 3);
  const s = new Store(process.env.SASSATO_DB!, process.env.SASSATO_ROLE, { managedWriteMode: 'bootstrap' });
  s.use(process.env.SASSATO_WORKSPACE);
  const role = s.requireActor(), start = processIdentity(process.pid), holder = Number(process.env.SASSATO_ATTENDED_HOLDER_PID), holderStart = processIdentity(holder);
  const fields = readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1)!.split(' ');
  check(start && holderStart && Number(fields[1]) === holder && Number(fields[2]) === process.pid && Number(fields[3]) === process.pid, 'Bootstrap must be the terminal holder child and lead its own session', 4);
  /** The intent as it is now, with the human's switch and any STOP. */
  const own = (): Row => {
    const t = s.get('SELECT t.*,w.generation AS current_generation,w.state AS worker_state,c.role AS controller_role FROM managed_transitions t JOIN managed_workers w ON w.id=t.worker_id JOIN managed_controllers c ON c.id=w.controller_id WHERE t.id=? AND w.workspace_id=? AND w.role=?', transition, s.ws, role);
    check(t && t.launch_token_hash === workerTokenHash(launch) && t.generation === t.current_generation, 'Bootstrap intent/token/generation changed', 4);
    const context = JSON.parse(t.payload).context as Row;
    check(context.evidence_kind === SUPERVISED && allowedKind(s, role, context), 'Real provider bootstrap is disabled', 4);
    check(!activeStop(s, [role, t.controller_role]), 'STOP prevents the bootstrap', 4);
    check(!['blocked', 'stopped'].includes(t.state), 'Bootstrap cancelled', 4);
    return t;
  };
  // A Codex generation first makes its conversation and starts its app server and sidecar, before it registers (T2425): a failure here
  // is a bootstrap that never registered. The supervisor waits for that registration longer for Codex than for Claude.
  const first = own(), configuration0 = (JSON.parse(first.payload).context as Row).configuration as Row;
  let children: Children | undefined, thread: string | undefined;
  const log = supervisorLog(), base = { event: 'codex-generation', role, worker_id: first.worker_id, generation: first.generation };
  // T3133: the effort the supervisor decided and logged for this generation before its intent or signal, never read again.
  const effort = launchEffort(s, role, { worker_id: first.worker_id as string, generation: first.generation as number }, (JSON.parse(first.payload).context as Row).task_id as string);
  log({ event: 'effort', role, generation: first.generation, effort: effort.effort, source: effort.source });
  const program = programFor(s, configuration0.provider);
  check(program, 'No program is known for the sessions of this provider', 4);
  if (program.waits === 'beside') {
    const args = withEffort(configuration0.provider, settings(s, role).args, effort.effort, configuration0), directory = runtimeDirectory(s.path, first.worker_id, first.generation);
    // Every Codex role shares one compile cache folder; a Claude start is left as it was (T2847).
    const cache = compileCacheFolder();
    if (cache) process.env.NODE_COMPILE_CACHE = cache;
    log({ ...base, step: 'compile cache', folder: cache ?? 'none: the shared folder is not usable' });
    thread = await seedThread(configuration0.executable, configuration0.cwd, args, childEnvironment(), join(directory, 'codex-seed.log'), log, base);
    children = await startChildren({ codex: configuration0.executable, args, cwd: configuration0.cwd, directory, thread, env: childEnvironment(), log, base });
    log({ ...base, step: 'children started', thread, app_server: children.server.pid, sidecar: children.sidecar.pid });
  }
  const deadline = s.tx(() => {
    const t = own(), payload = JSON.parse(t.payload);
    check(t.state === 'starting' && t.worker_state === 'starting' && !t.bootstrap_pid, 'Bootstrap already registered; no duplicate', 4);
    // The app server is the generation's own, for its whole life: recorded here, so the replacement read can tell it from work the worker started (T3136).
    const server = children?.server.pid ? { pid: children.server.pid, start: processIdentity(children.server.pid) } : undefined;
    check(!children || server?.start, 'The app server has no readable identity', 4);
    s.run('UPDATE managed_transitions SET bootstrap_pid=?,bootstrap_start=?,payload=?,updated_at=? WHERE id=?', process.pid, start, JSON.stringify({ ...payload, holder_pid: holder, holder_start: holderStart, ...(server ? { codex_app_server: server } : {}) }), now(), t.id);
    s.event('managed-transition', t.id, 'bootstrap-registered', { generation: t.generation, pid: process.pid, process_start: start, holder_pid: holder, holder_start: holderStart, evidence_kind: SUPERVISED, ...(thread ? { codex_thread: thread } : {}) });
    return Date.now() + Math.max(0, Math.min(120_000, Date.parse(payload.bootstrap_deadline) - Date.now()));
  });
  for (;;) {
    // Reads only, and no transaction: once released, the generation may write nothing until it has reconciled.
    const t = own();
    if (children && (children.server.exitCode !== null || children.server.signalCode !== null || children.sidecar.exitCode !== null || children.sidecar.signalCode !== null)) {
      log({ ...base, step: 'child gone before the window', app_server_exit: children.server.exitCode, sidecar_exit: children.sidecar.exitCode });
      check(false, 'The app server or the sidecar has ended; no window launched', 4);
    }
    if (t.bootstrap_released_at && t.state === 'reconciling') {
      const { configuration, task_id, read } = JSON.parse(t.payload).context as Row, prompt = supervisedPrompt(s, role, task_id, t.generation, undefined, read);
      const environment = childEnvironment();
      check(process.execve, 'Provider exec requires Node execve on Linux', 4);
      process.chdir(configuration.cwd);
      // Read again at the last moment: the switch, STOP and the record, and how old the release is.
      const last = own();
      check(last.state === 'reconciling' && Date.now() - Date.parse(last.bootstrap_released_at) < STALE_MS, 'The release is stale or was withdrawn; no provider launched', 4);
      if (children) {
        // The window is the generation: attached to its own app server, resuming the conversation it was seeded with. The sidecar queues the prompt.
        check(children.server.exitCode === null && children.server.signalCode === null && children.sidecar.exitCode === null && children.sidecar.signalCode === null, 'The app server or the sidecar has ended; no window launched', 4);
        s.close();
        process.execve(configuration.executable, [configuration.executable, ...windowArgs(children.endpoint, thread!)], environment);
      }
      s.close();
      const args = effort.effort ? program.withEffort(configuration.argv_template, effort.effort, configuration) : configuration.argv_template;
      process.execve(configuration.executable, [configuration.executable, ...args, ...program.prompt?.(prompt) ?? [prompt]], { ...environment, ...program.environment?.(args) });
    }
    check(Date.now() < deadline, 'Bootstrap release deadline elapsed; no provider launched', 4);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(error instanceof Error ? error.message : 'Supervised bootstrap failed'); process.exitCode = 4; });
