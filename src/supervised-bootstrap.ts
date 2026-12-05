// A supervised generation's first program on its terminal: registers itself, waits for the release, becomes the provider.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store, type Row } from './storage.js';
import { check, now } from './errors.js';
import { workerTokenHash } from './managed-generation.js';
import { processIdentity } from './coordination.js';
import { activeStop } from './control.js';
import { bootstrapPrompt } from './launch.js';
import { allowedKind, SUPERVISED } from './supervisor-kind.js';

/** A bootstrap that comes to its release later than this after it was given does not start a provider. */
const STALE_MS = 10_000;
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
  const deadline = s.tx(() => {
    const t = own(), payload = JSON.parse(t.payload);
    check(t.state === 'starting' && t.worker_state === 'starting' && !t.bootstrap_pid, 'Bootstrap already registered; no duplicate', 4);
    s.run('UPDATE managed_transitions SET bootstrap_pid=?,bootstrap_start=?,payload=?,updated_at=? WHERE id=?', process.pid, start, JSON.stringify({ ...payload, holder_pid: holder, holder_start: holderStart }), now(), t.id);
    s.event('managed-transition', t.id, 'bootstrap-registered', { generation: t.generation, pid: process.pid, process_start: start, holder_pid: holder, holder_start: holderStart, evidence_kind: SUPERVISED });
    return Date.now() + Math.max(0, Math.min(120_000, Date.parse(payload.bootstrap_deadline) - Date.now()));
  });
  for (;;) {
    // Reads only, and no transaction: once released, the generation may write nothing until it has reconciled.
    const t = own();
    if (t.bootstrap_released_at && t.state === 'reconciling') {
      const { configuration } = JSON.parse(t.payload).context as Row, prompt = bootstrapPrompt(s, role, s.role(role).provider as 'claude' | 'codex');
      const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !OWN.includes(entry[0])));
      check(process.execve, 'Provider exec requires Node execve on Linux', 4);
      process.chdir(configuration.cwd);
      // Read again at the last moment: the switch, STOP and the record, and how old the release is.
      const last = own();
      check(last.state === 'reconciling' && Date.now() - Date.parse(last.bootstrap_released_at) < STALE_MS, 'The release is stale or was withdrawn; no provider launched', 4);
      s.close();
      process.execve(configuration.executable, [configuration.executable, ...configuration.argv_template, prompt], environment);
    }
    check(Date.now() < deadline, 'Bootstrap release deadline elapsed; no provider launched', 4);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(error instanceof Error ? error.message : 'Supervised bootstrap failed'); process.exitCode = 4; });
