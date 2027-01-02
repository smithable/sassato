// T2426: at the service's start, every enrolled role with no generation is asked to start from its saved checkpoint.
// Stateless: nothing is kept but sassato's own records and the log. It only writes the same request a human's
// `supervise start` writes (the enrolment in --real-roles is the human's word); the successor round then acts on it
// under every check a first start has (STOP, locks, jobs, the switch). A role it cannot read clearly is left alone and
// the reason is logged: no guessing a task, a checkout or a checkpoint.
import { holdActive, holdReason, installTransition } from './install-hold.js';
import { realpathSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { getCheckpoint } from './checkpoints.js';
import { isOwnedUnblockedOpenTask, listCheckouts } from './checkouts.js';
import { waitsForLevel } from './level-gate.js';
import { activeStop } from './control.js';
import { workspaceSettings } from './workspace-settings.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { blockedRole, successorRound } from './supervisor-successor.js';
import { askStart, codexCommand, noPlace, openStart, startable } from './supervisor-start.js';
import type { RoundIo } from './supervisor-service.js';

/** Providers supported by supervised first start. */
export const START_ALL_PROVIDERS: readonly string[] = ['codex', 'claude'];

/** One role's decision: the request it would write, or why not. */
export function planStart(s: Store, role: string, checkpointOf: (s: Store, role: string) => Row | null = getCheckpoint, codexChecked = false): { task: string; checkout: string } | string {
  if (activeStop(s, [role, s.requireActor()])) return 'a STOP is active';
  if (openStart(s, role)) return 'a start is asked for already';
  if (s.get('SELECT id FROM managed_workers WHERE role=?', role)) return 'the role has a generation already (a restart is not this step)';
  if (blockedRole(s, role)) return 'blocked until a human clears it';
  const checkpoint = checkpointOf(s, role);
  if (!checkpoint) return 'no checkpoint is saved';
  if (checkpoint.state !== 'current') return `the checkpoint is ${checkpoint.state}: ${(checkpoint.reasons as string[] | undefined)?.[0] ?? 'save a new one'}`;
  let tasks = s.all("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review') AND human_only=0 ORDER BY id", s.ws, role);
  if (!tasks.length) {
    tasks = s.all("SELECT id,status,owner,human_only,not_before FROM tasks WHERE workspace_id=? AND owner=? AND status='open' AND human_only=0 ORDER BY id", s.ws, role)
      .filter(task => isOwnedUnblockedOpenTask(s, task, role) && !waitsForLevel(s, s.task(`T${task.id}`)));
  }
  if (tasks.length !== 1) return tasks.length ? `${tasks.length} tasks are eligible: not guessed` : 'no eligible owned task';
  const task = `T${tasks[0].id}`;
  let directory: string;
  try { directory = realpathSync(s.role(role).working_dir); } catch (error) { return `the working directory cannot be read: ${(error as Error).message}`; }
  const found = listCheckouts(s).filter((c) => c.root === directory);
  if (found.length !== 1) return found.length ? 'several checkouts match the working directory' : 'no registered checkout matches the working directory';
  const checkout = found[0].checkout_id as string;
  try { startable(s, role, task, checkout, codexChecked); } catch (error) { return String((error as Error).message ?? error).slice(0, 500); }
  return { task, checkout };
}

/** Asks every enrolled, unstarted role of the providers; returns what each came to. Logged line by line. */
export function startAll(s: Store, io: RoundIo, providers: readonly string[] = START_ALL_PROVIDERS, checkpointOf?: (s: Store, role: string) => Row | null): Row[] {
  // Only the policy's controller acts; any other actor writes nothing (the round checks it again under the locks).
  let controller: string | undefined;
  try { controller = getSupervisorPolicy(s)?.controller_role; } catch { controller = undefined; }
  if (!controller || controller !== s.requireActor()) { io.log({ event: 'start-all', summary: true, roles: 0, started: 0, reason: 'the supervisor does not run as the controller role of the policy: nothing asked' }); return []; }
  const settings = workspaceSettings(s), out: Row[] = [];
  const enrolled = (settings.real_roles ?? []).filter((r) => settings.supervised_roles?.includes(r) && settings.replace_roles?.includes(r) && settings.actuate_roles?.includes(r));
  // The provider's --version runs once here, outside the write transactions (up to 5 s a role inside one held the database).
  let codexRefusal: string | undefined, codexProbed = false;
  for (const role of enrolled) {
    try {
      const provider = s.role(role).provider as string;
      if (!providers.includes(provider)) continue;
      if (provider === 'codex' && !codexProbed) { codexProbed = true; try { codexCommand(); } catch (error) { codexRefusal = String((error as Error).message ?? error).slice(0, 500); } }
      if (provider === 'codex' && codexRefusal) { out.push({ role, started: false, reason: codexRefusal }); continue; }
      // Checked and written in one transaction: a human's ask cannot slip in between and make two requests.
      out.push(s.tx(() => {
        const plan = planStart(s, role, checkpointOf, provider === 'codex'), full = noPlace(s, role);
        if (typeof plan === 'string') return { role, started: false, reason: plan };
        if (full) return { role, started: false, reason: full };
        askStart(s, role, { ...plan, by: 'service-start' });
        return { role, started: true, ...plan };
      }));
    } catch (error) { out.push({ role, started: false, reason: String((error as Error).message ?? error).slice(0, 500) }); }
  }
  for (const line of out) io.log({ event: 'start-all', ...line });
  io.log({ event: 'start-all', summary: true, roles: out.length, started: out.filter((r) => r.started).length });
  return out;
}

/** The service's act: the start-all once, in the first round, then the ordinary successor round every time. */
export function actWithStartAll(providers?: readonly string[], checkpointOf?: (s: Store, role: string) => Row | null): (s: Store, now: number, io: RoundIo) => Promise<void> {
  let first = true, waiting = false;
  return async (s, now, io) => {
    // Done only in a round with no STOP for the supervisor: after a planned restart the STOP may still be up at boot.
    if (first) {
      const held = holdActive(s);
      if (activeStop(s, [s.requireActor()])) { if (!waiting) io.log({ event: 'start-all', waits: 'STOP', reason: 'a STOP is active: asked in the first round after it is lifted' }); waiting = true; }
      else if (held) { if (!waiting) io.log({ event: 'start-all', waits: 'install hold', reason: `${holdReason(held)}: asked in the first round after it ends` }); waiting = true; }
      else if (!installTransition(s, now)) { first = false; startAll(s, io, providers, checkpointOf); }
    }
    await successorRound(s, now, io);
  };
}
