// T2425 slice 3: a supervised Codex generation the supervisor started and that is found dead is started again by itself,
// for a role a human put in restart_roles. Stateless: the tries are counted from sassato's own events. The dead record is
// retired with every check a human's `supervise retire` makes (nothing of it may be left, nothing unreadable), and then the
// same start request a human's `supervise start` writes is made; the round acts on it under every check of a first start.
// A live generation is never ended here (that is the silent case, its own switch).
import type { Row, Store } from './storage.js';
import { getCheckpoint } from './checkpoints.js';
import { SUPERVISED } from './supervisor-kind.js';
import { openStart, START } from './supervisor-start.js';
import { retireHeld, type RetireIo } from './supervisor-retire.js';
import { workspaceSettings } from './workspace-settings.js';
import { activeStop } from './control.js';
import { check } from './errors.js';

export const RESTART = 'supervisor-restart';
/** Tries before the role is blocked and the chain told (Fable, M10106). */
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

export interface RestartIo extends RetireIo { block(phase: string, reason: string, more?: Record<string, unknown>): void }

/**
 * Called under both supervisor locks for a role whose recorded process is proven gone. Either a start is asked for (the
 * round acts on it), or it waits for the gap, or the role is blocked and the chain told: never two of them.
 */
export function restartDead(s: Store, w: Row, now: number, io: RestartIo): void {
  const role = w.role as string, generation = w.generation as number, context = JSON.parse(w.context as string);
  const { tries, last, lived_ms } = triesOf(s, w);
  const base = { role, worker_id: w.id, generation };
  // Read once per dead generation: the retirement below or a block ends its record or its turn either way.
  // Once per dead generation: a STOP or a refused retirement holds it here round after round.
  const resetDone = !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='tries-reset' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? LIMIT 1", s.ws, RESTART, role, w.id, generation);
  if (lived_ms >= RESTART_RESET_MS && !resetDone) {
    s.event(RESTART, role, 'tries-reset', { ...base, lived_minutes: Math.floor(lived_ms / 60_000) });
    io.log({ event: 'restart', ...base, step: 'tries-reset', lived_minutes: Math.floor(lived_ms / 60_000) });
  }
  if (tries >= RESTART_TRIES) {
    // The block first: cut off between the two, the role stays blocked, never back to a fresh budget.
    io.block('restart gave up', `the generation died ${tries + 1} times; ${tries} restarts did not hold`, { dead: `${w.id}:${generation}` });
    s.event(RESTART, role, 'gave-up', { ...base, tries });
    io.log({ event: 'restart', ...base, step: 'gave-up', tries });
    return;
  }
  if (last !== undefined && Math.max(now, Date.now()) - last < RESTART_GAP_MS) {
    io.log({ event: 'restart', ...base, step: 'waiting', reason: `the last try was asked ${Math.floor((Math.max(now, Date.now()) - last) / 1000)} s ago; tries are ${RESTART_GAP_MS / 60_000} min apart`, tries });
    return;
  }
  // What the new start would need, read before anything is removed: a task that moved on is a human's to look at.
  const task = context.task_id as string, checkout = context.checkout_id as string;
  const t = s.get('SELECT owner,status,human_only FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(String(task).slice(1)));
  const why = !t ? `its task ${task} cannot be read`
    : t.owner !== role || !['doing', 'review'].includes(t.status) || t.human_only ? `its task ${task} moved on (${t.owner ?? 'nobody'}, ${t.status}${t.human_only ? ', human-only' : ''})`
    : !getCheckpoint(s, role) ? 'it has no saved checkpoint'
    : openStart(s, role) ? 'a start is asked for already' : undefined;
  if (why) {
    io.log({ event: 'restart', ...base, step: 'stand-down', reason: why });
    return io.block('restart refused', `the generation is dead and ${why}: not started again`, { dead: `${w.id}:${generation}` });
  }
  const reason = `generation ${generation} is dead (the recorded process is gone); restart ${tries + 1} of ${RESTART_TRIES}`;
  // The record goes, and the new request is made, in one transaction, after STOP and the switch are read again there.
  const ask = (): void => {
    check(!activeStop(s, [role, s.requireActor()]), 'A STOP came while the generation was looked at', 4);
    check(restartable(s, w), 'The role left restart_roles, or its provider changed, while the generation was looked at', 4);
    const ending = s.get("SELECT id,action FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN ('ending-silent','back-to-running') AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1", s.ws, RESTART, role, w.id, generation);
    s.event(START, role, 'requested', { task, checkout, by: 'restart', provider: w.provider, try: tries + 1, ...(ending?.action === 'ending-silent' ? { silent_record: ending.id } : {}) });
    s.event(RESTART, role, 'asked', { ...base, try: tries + 1, task, checkout, reason });
  };
  try { retireHeld(s, role, reason, io, 'restart', ask); }
  catch (error) {
    const said = String((error as Error).message ?? error).slice(0, 1000);
    io.log({ event: 'restart', ...base, step: 'stand-down', reason: said });
    // A STOP is waited out like any other: the next round after it looks again.
    if (said.startsWith('A STOP came')) return;
    return io.block('restart refused', `the dead generation could not be retired: ${said}`, { dead: `${w.id}:${generation}` });
  }
  io.log({ event: 'restart', ...base, step: 'asked', try: tries + 1, task, checkout, reason });
}
