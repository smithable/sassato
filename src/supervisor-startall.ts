// T2426: at the service's start, every enrolled role with no generation is asked to start from its saved checkpoint.
// Stateless: nothing is kept but sassato's own records and the log. It only writes the same request a human's
// `supervise start` writes (the enrolment in --real-roles is the human's word); the successor round then acts on it
// under every check a first start has (STOP, locks, jobs, the switch). A role it cannot read clearly is left alone and
// the reason is logged: no guessing a task, a checkout or a checkpoint.
import { realpathSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { getCheckpoint } from './checkpoints.js';
import { listCheckouts } from './checkouts.js';
import { activeStop } from './control.js';
import { workspaceSettings } from './workspace-settings.js';
import { blockedRole, successorRound } from './supervisor-successor.js';
import { openStart, startable, START } from './supervisor-start.js';
import type { RoundIo } from './supervisor-service.js';

/** The providers started at service start. Claude roles are added here later. */
export const START_ALL_PROVIDERS: readonly string[] = ['codex'];

/** One role's decision: the request it would write, or why not. */
export function planStart(s: Store, role: string, checkpointOf: (s: Store, role: string) => Row | null = getCheckpoint): { task: string; checkout: string } | string {
  if (activeStop(s, [role, s.requireActor()])) return 'a STOP is active';
  if (openStart(s, role)) return 'a start is asked for already';
  if (s.get('SELECT id FROM managed_workers WHERE role=?', role)) return 'the role has a generation already (a restart is not this step)';
  if (blockedRole(s, role)) return 'blocked until a human clears it';
  const checkpoint = checkpointOf(s, role);
  if (!checkpoint) return 'no checkpoint is saved';
  if (checkpoint.state !== 'current') return `the checkpoint is ${checkpoint.state}: ${(checkpoint.reasons as string[] | undefined)?.[0] ?? 'save a new one'}`;
  const tasks = s.all("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review') AND human_only=0 ORDER BY id", s.ws, role);
  if (tasks.length !== 1) return tasks.length ? `${tasks.length} tasks are doing or in review: not guessed` : 'no task is doing or in review';
  const task = `T${tasks[0].id}`;
  let directory: string;
  try { directory = realpathSync(s.role(role).working_dir); } catch (error) { return `the working directory cannot be read: ${(error as Error).message}`; }
  const found = listCheckouts(s).filter((c) => c.root === directory);
  if (found.length !== 1) return found.length ? 'several checkouts match the working directory' : 'no registered checkout matches the working directory';
  const checkout = found[0].checkout_id as string;
  try { startable(s, role, task, checkout); } catch (error) { return String((error as Error).message ?? error).slice(0, 500); }
  return { task, checkout };
}

/** Asks every enrolled, unstarted role of the providers; returns what each came to. Logged line by line. */
export function startAll(s: Store, io: RoundIo, providers: readonly string[] = START_ALL_PROVIDERS, checkpointOf?: (s: Store, role: string) => Row | null): Row[] {
  const settings = workspaceSettings(s), out: Row[] = [];
  const enrolled = (settings.real_roles ?? []).filter((r) => settings.supervised_roles?.includes(r) && settings.replace_roles?.includes(r) && settings.actuate_roles?.includes(r));
  for (const role of enrolled) {
    try {
      if (!providers.includes(s.role(role).provider as string)) continue;
      // Checked and written in one transaction: a human's ask cannot slip in between and make two requests.
      out.push(s.tx(() => {
        const plan = planStart(s, role, checkpointOf);
        if (typeof plan === 'string') return { role, started: false, reason: plan };
        s.event(START, role, 'requested', { ...plan, by: 'service-start' });
        return { role, started: true, ...plan };
      }));
    } catch (error) { out.push({ role, started: false, reason: String((error as Error).message ?? error).slice(0, 500) }); }
  }
  for (const line of out) io.log({ event: 'start-all', ...line });
  io.log({ event: 'start-all', summary: true, roles: out.length, started: out.filter((r) => r.started).length });
  return out;
}

/** The service's act: the start-all once, in the first round, then the ordinary successor round every time. */
export function actWithStartAll(providers?: readonly string[]): (s: Store, now: number, io: RoundIo) => Promise<void> {
  let first = true;
  return async (s, now, io) => {
    if (first) { first = false; startAll(s, io, providers); }
    await successorRound(s, now, io);
  };
}
