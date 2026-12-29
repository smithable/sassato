// T2425 slice 3: a supervised Codex generation the supervisor started and that is found dead is started again by itself,
// for a role a human put in restart_roles. Stateless: the tries are counted from sassato's own events. The dead record is
// retired with every check a human's `supervise retire` makes (nothing of it may be left, nothing unreadable), and then the
// same start request a human's `supervise start` writes is made; the round acts on it under every check of a first start.
// A live generation is never ended here (that is the silent case, its own switch).
import type { Row, Store } from './storage.js';
import { getCheckpoint } from './checkpoints.js';
import { SUPERVISED } from './supervisor-kind.js';
import { askStart, openStart } from './supervisor-start.js';
import { hasPendingRetirementHandoff, JobInTheWay, jobTarget, retireHeld, type RetiredHandoff, type RetireIo } from './supervisor-retire.js';
import { coordinators, workspaceSettings } from './workspace-settings.js';
import { pendingReassign } from './reassign.js';
import { startNext, type Room } from './supervisor-next.js';
import { activeStop } from './control.js';
import { check } from './errors.js';
import { firstBusyJob } from './jobs.js';
import type { SupervisorLease } from './supervisor-locks.js';
import { inspectCheckout, isOwnedUnblockedOpenTask } from './checkouts.js';

export const RESTART = 'supervisor-restart';
/** Tries before the role is blocked and the chain told (M10106). */
export const RESTART_TRIES = 3;
/** Between two tries for one role. */
export const RESTART_GAP_MS = 5 * 60_000;
/** A generation that worked this long gives the role its tries back. */
export const RESTART_RESET_MS = 60 * 60_000;

/** Whether a request the round is about to carry out as a restart still may be: the switch and the dead generation's provider, now. */
export function restartStillAllowed(s: Store, role: string, provider: string): boolean {
  return !!workspaceSettings(s).restart_roles?.includes(role) && ['codex', 'claude'].includes(provider) && s.role(role).provider === provider;
}

/** Whether a dead generation of this record is the restart's: the human's switch, a matching provider, a supervised record. */
export function restartable(s: Store, w: Row): boolean {
  return restartStillAllowed(s, w.role, w.provider)
    && JSON.parse(w.context as string).evidence_kind === SUPERVISED;
}

const lastOf = (s: Store, role: string, actions: string[]): Row | undefined =>
  s.get(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN (${actions.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, s.ws, RESTART, role, ...actions);

/**
 * The tries since the role last gave up or had its tries back, and when the last one was asked. The dead generation had
 * them back if it ran an hour from its release to the role's last write of its own (its heartbeats and work alike).
 */
export function triesOf(s: Store, w: Row): { tries: number; last?: number; lived_ms: number } {
  const role = w.role as string;
  const released = s.get('SELECT max(bootstrap_released_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', w.id, w.generation)?.at as string | null;
  // While the record exists, only its generation's token writes as the role, so these writes are that generation's.
  const wrote = s.get("SELECT max(created_at) at FROM events WHERE workspace_id=? AND actor=? AND entity NOT IN ('idle')", s.ws, role)?.at as string | null;
  const lived = released && wrote ? Math.max(0, Date.parse(wrote) - Date.parse(released)) : 0;
  const from = lastOf(s, role, ['gave-up', 'tries-reset'])?.id ?? 0;
  const asked = s.all('SELECT created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action=? AND id>? ORDER BY id', s.ws, RESTART, role, 'asked', from);
  return { tries: lived >= RESTART_RESET_MS ? 0 : asked.length, last: asked.length ? Date.parse(asked.at(-1)!.created_at) : undefined, lived_ms: lived };
}

/**
 * What a dead generation's role goes on with (T3785): its launch task while that is in progress, else the task it holds
 * now, doing before review, then one assigned and open with nothing in its way; each by priority. Never a human-only one.
 */
function heldTask(s: Store, role: string, launched: string): string | undefined {
  const held = s.all("SELECT * FROM tasks WHERE workspace_id=? AND owner=? AND human_only=0 AND status IN ('doing','review','open') ORDER BY instr('doing review open',status),priority DESC,id", s.ws, role)
    .filter((t) => (t.status !== 'open' || isOwnedUnblockedOpenTask(s, t, role)) && !pendingReassign(s, t));
  const t = held.find((row) => `T${row.id}` === launched && row.status !== 'open') ?? held[0];
  return t && `T${t.id}`;
}

/** Why the checkout the dead generation reserved cannot be used, if so. It is the role's one checkout, whatever the task. */
function checkoutFault(s: Store, checkout: string | null): string | undefined {
  try { check(checkout, 'the record names none', 4); inspectCheckout(s, checkout); return undefined; }
  catch (error) { return `its checkout cannot be read: ${String((error as Error).message ?? error).slice(0, 500)}`; }
}

export interface RestartIo extends RetireIo { room?: Room; block(phase: string, reason: string, more?: Record<string, unknown>): void }

/**
 * Called under both supervisor locks for a role whose recorded process is proven gone. Either a start is asked for (the
 * round acts on it), or it waits for the gap, or the role holds nothing and its record is only retired, or the role is
 * blocked and the chain told: never two of them.
 */
export function restartDead(s: Store, w: Row, now: number, io: RestartIo, locks: readonly [SupervisorLease, SupervisorLease]): void {
  const role = w.role as string, generation = w.generation as number, context = JSON.parse(w.context as string);
  const { tries, last, lived_ms } = triesOf(s, w);
  const base = { role, worker_id: w.id, generation };
  // T6554: a generation proven gone is retired like any other: a separate job of another role is not in its way.
  const job = firstBusyJob(s, jobTarget(s, w));
  if (job) return void io.log({ event: 'restart', ...base, step: 'stand-down', reason: `Running or unknown job inventory (${job})` });
  // Once per dead generation: a STOP or a refused retirement holds it here round after round.
  const resetDone = !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='tries-reset' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? LIMIT 1", s.ws, RESTART, role, w.id, generation);
  if (lived_ms >= RESTART_RESET_MS && !resetDone) {
    s.event(RESTART, role, 'tries-reset', { ...base, lived_minutes: Math.floor(lived_ms / 60_000) });
    io.log({ event: 'restart', ...base, step: 'tries-reset', lived_minutes: Math.floor(lived_ms / 60_000) });
  }
  const launched = context.task_id as string, checkout = context.checkout_id as string;
  const transferring = hasPendingRetirementHandoff(s, w);
  const task = transferring ? undefined : heldTask(s, role, launched);
  // T4728: a worker that holds nothing is free for its next task; the orchestrator without one would be gone with nobody told.
  if (!transferring && !task && coordinators(workspaceSettings(s).orchestrator).includes(role)) {
    io.log({ event: 'restart', ...base, step: 'stand-down', reason: 'the orchestrator holds no task' });
    return io.block('restart refused', 'the generation is dead and the role holds no task to be started on: give it its standing task and start it again', { dead: `${w.id}:${generation}` });
  }
  if (task && tries >= RESTART_TRIES) {
    // The block first: cut off between the two, the role stays blocked, never back to a fresh budget.
    io.block('restart gave up', `the generation died ${tries + 1} times; ${tries} restarts did not hold`, { dead: `${w.id}:${generation}` });
    s.event(RESTART, role, 'gave-up', { ...base, tries });
    io.log({ event: 'restart', ...base, step: 'gave-up', tries });
    return;
  }
  if (task && last !== undefined && Math.max(now, Date.now()) - last < RESTART_GAP_MS) {
    io.log({ event: 'restart', ...base, step: 'waiting', reason: `the last try was asked ${Math.floor((Math.max(now, Date.now()) - last) / 1000)} s ago; tries are ${RESTART_GAP_MS / 60_000} min apart`, tries });
    return;
  }
  // What the new start would need, read before anything is removed. A role that holds nothing needs none (T3785).
  const why = !task ? undefined
    : checkoutFault(s, checkout) ?? (!getCheckpoint(s, role) ? 'it has no saved checkpoint'
    : openStart(s, role) ? 'a start is asked for already' : undefined);
  if (why) {
    io.log({ event: 'restart', ...base, step: 'stand-down', reason: why });
    return io.block('restart refused', `the generation is dead and ${why}: not started again`, { dead: `${w.id}:${generation}` });
  }
  const reason = `generation ${generation} is dead (the recorded process is gone); ${transferring ? `retire to complete the pending handoff for ${launched}` : task ? `restart ${tries + 1} of ${RESTART_TRIES}${task === launched ? '' : `, on ${task}: its launch task ${launched} moved on`}` : 'the role holds no task to go on with'}`;
  let moved = false;
  // The record goes, and the new request is made, in one transaction, after STOP and the switch are read again there.
  const ask = (handoff?: RetiredHandoff): void => {
    check(!activeStop(s, [role, s.requireActor()]), 'A STOP came while the generation was looked at', 4);
    moved = Boolean(handoff) !== transferring;
    check(!moved, 'The pending handoff changed while the generation was looked at', 4);
    if (handoff) {
      const next = startNext(s, role, checkout, io.room, { worker_id: w.id, generation });
      s.event(RESTART, role, 'retired-handoff', { ...base, ...handoff, next: next ?? null, reason });
      return;
    }
    check(restartable(s, w), 'The role left restart_roles, or its provider changed, while the generation was looked at', 4);
    // Work that came, went or changed hands since the choice: the next round chooses again.
    moved = heldTask(s, role, launched) !== task;
    check(!moved, 'The tasks of the role changed while the generation was looked at', 4);
    if (!task) return void s.event(RESTART, role, 'retired-idle', { ...base, reason });
    const ending = s.get("SELECT id,action FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN ('ending-silent','back-to-running') AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1", s.ws, RESTART, role, w.id, generation);
    // No place is asked for: the dead generation's goes over to its restart in this transaction (T4726).
    askStart(s, role, { task, checkout, by: 'restart', try: tries + 1, ...(ending?.action === 'ending-silent' ? { silent_record: ending.id } : {}) });
    s.event(RESTART, role, 'asked', { ...base, try: tries + 1, task, checkout, reason });
  };
  try { retireHeld(s, role, reason, io, locks, 'restart', ask); }
  catch (error) {
    const said = String((error as Error).message ?? error).slice(0, 1000);
    io.log({ event: 'restart', ...base, step: 'stand-down', reason: said });
    // A STOP is waited out like any other, and so are a changed task and a job (T6554): the next round looks again.
    if (moved || said.startsWith('A STOP came') || error instanceof JobInTheWay) return;
    return io.block('restart refused', `the dead generation could not be retired: ${said}`, { dead: `${w.id}:${generation}` });
  }
  io.log({ event: 'restart', ...base, ...(task ? { step: 'asked', try: tries + 1, task, checkout } : { step: transferring ? 'retired-handoff' : 'retired-idle' }), reason });
}
