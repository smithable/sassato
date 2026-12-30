// T3577: what follows a finished worker. For a role in pick_start_roles (a human's list, empty by default) the retirement
// of a finished generation also asks for one fresh start, on the next task the pick gives; a generation younger than
// eight hours is first offered a task on the same files. A generation at work for a day is reported once, never ended.
import { estimateReason, noRoomNow } from './task-room.js';
import { pick, type PickLine, type PickOptions } from './pick.js';
import { check, now as instantNow } from './errors.js';
import { TASK_DUE_SQL } from './task-readiness.js';
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { send } from './coordination.js';
import { isOwnedUnblockedOpenTask } from './checkouts.js';
import { holdActive, holdReason } from './install-hold.js';
import { askStart, noPlace, openStart, startable, type Asked } from './supervisor-start.js';
import { settleReassign } from './reassign.js';
import { change, pendingHandoff } from './tasks.js';
import { readyEvent } from './supervisor-idle.js';
import { currentReservation, holdOf, liveFor, slotOf } from './kinds.js';
import { placementCheck, roleClasses, startsAboveTier } from './placement.js';
import { isModelTier } from './model-needs.js';
import { mustOf } from './task-levels.js';
import { coordinators, nudgeChain, underWorkers, workspaceSettings } from './workspace-settings.js';

/** A generation older than this is not offered the same files again: at its next task boundary it ends (astra-2, M15123). */
export const SAME_FILES_MS = 8 * 3_600_000;
export const LONG_MS = 24 * 3_600_000;
const FINISH = 'finish';
/** T4227: a start the placement step asked for (supervisor-placement.ts). */
const PLACEMENT_BY = 'placement';
/** T4727: a start the workers setting asked for (supervisor-workers.ts), for a name a human moved under it. */
export const WORKERS_BY = 'workers';
const IDLE = 'supervisor-idle';
/** The machine's readings, given by a test; read from the machine otherwise. */
export type Room = Pick<PickOptions, 'load' | 'mem'>;

/** T4727: a name under the workers setting is in neither list, whatever they say: that setting gives it its next work. */
const enabled = (s: Store, role: string): boolean => !underWorkers(s, role) && !!workspaceSettings(s).pick_start_roles?.includes(role);
/** T4227: a role in placement_roles gets its next work from the placement step, never also from the legacy offer or pick here. */
const placementRole = (s: Store, role: string): boolean => !underWorkers(s, role) && !!workspaceSettings(s).placement_roles?.includes(role);

/** The pick's tasks for a new worker that this role's model does, in the pick's order, and the pick's reason for none. */
function free(s: Store, role: string, room: Room, starting = false): { lines: PickLine[]; reason: string } {
  // T4155: work for a kind only for a slot of it that its placement takes.
  const fits = (row: Row) => (!row.for_kind || slotOf(s, role, row.for_kind)) &&
    !placementCheck(s, { act: 'take', role, task: row, starting }).some((f) => f.level === 'refuse');
  // Another role's task is not this one's to take, so it takes no heavy place here either.
  const fitting = (needs: string[], only?: string) => {
    const got = pick(s, { ...room, slots: 1000, needs, fits: (row, holder) => !holder && (!only || row.needs === only) && fits(row) });
    return { lines: got.picked, reason: got.reason ?? 'no open task fits' };
  };
  const all = fitting(roleClasses(s, role, starting));
  if (!starting || !all.lines[0] || !startsAboveTier(s, role, s.task(all.lines[0].task))) return all;
  // Asked for alone: the pick shows one heavy task, and the tier-2 one may have hidden it.
  const top = fitting(['tier-1'], 'tier-1');
  return top.lines.length ? top : all;
}

export const releasedAt = (s: Store, w: Row): number =>
  Date.parse(String(s.get('SELECT max(bootstrap_released_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', w.id, w.generation)?.at));
export const said = (s: Store, w: Row, action: string, task?: string): boolean =>
  !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action=? AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=?
    AND (? IS NULL OR json_extract(detail,'$.task')=?) LIMIT 1`, s.ws, IDLE, w.role, action, w.id, w.generation, task ?? null, task ?? null);
const areas = (row: Row | undefined): string[] => String(row?.area ?? '').split(',').filter(Boolean);
/** The areas of the task the role closed last. */
export const areasClosedLast = (s: Store, role: string): string[] =>
  areas(s.get("SELECT area FROM tasks WHERE workspace_id=? AND owner=? AND status='done' ORDER BY updated_at DESC,id DESC LIMIT 1", s.ws, role));

/**
 * A finished generation's next task on the same files, offered once by mail; the worker takes it or not, nothing is
 * assigned. True when it was offered: the unhandled mail then keeps the worker from being asked to finish.
 */
export function offerSameFiles(s: Store, w: Row, now: number, room: Room = {}): boolean {
  // An age that cannot be read gives no offer.
  if (!enabled(s, w.role) || placementRole(s, w.role) || !(now - releasedAt(s, w) < SAME_FILES_MS)) return false;
  const last = areasClosedLast(s, w.role);
  if (!last.length) return false;
  const next = free(s, w.role, room).lines.find((p) => areas(s.task(p.task)).some((a) => last.includes(a)) && !said(s, w, 'offered', p.task));
  if (!next) return false;
  sendOffer(s, w, next.task);
  return true;
}
/** The offer itself: a mail the worker answers by taking the task or acknowledging. Nothing is assigned. */
export function sendOffer(s: Store, w: Row, task: string): void {
  const row = s.task(task);
  const mail = send(s, [w.role], `Your task is done, and ${task} (${row.title}) is on the same files. If you go on with it, take it before you acknowledge this mail: sassato take ${task}. If not, acknowledge this mail; a fresh worker gets it.`, {});
  s.event(IDLE, w.role, 'offered', { worker_id: w.id, generation: w.generation, task, message: mail.id, for_kind: row.for_kind ?? null });
}

/**
 * For the retirement's transaction, after the record is gone: the next task given to the role and its start asked for.
 * That transaction has no savepoint, so everything that can refuse is read before the first write, and a refusal is
 * returned, never thrown: the retirement stands either way. Undefined: the role is not in the list.
 */
export function startNext(s: Store, role: string, checkout: string, room: Room = {}, retiring?: { worker_id: string; generation: number }): { task?: string; reason: string } | undefined {
  // T4155: a hold for an earlier start of the role that its generation never took goes back to its kind.
  endEndedHolds(s, (r) => r === role);
  if (!enabled(s, role)) return undefined;
  let row: Row, picked = true, reason: string;
  try {
    if (activeStop(s, [role, s.requireActor()])) return { reason: 'a STOP is active' };
    // T4227: a placement role is started only by the placement step, under placement_start_roles; never here, not even
    // on work that came for it.
    if (placementRole(s, role)) return { reason: 'the placement step gives this role its next work' };
    const held = holdActive(s);
    if (held) return { reason: holdReason(held) };
    const full = noPlace(s, role);
    if (full) return { reason: full };
    startable(s, role, undefined, checkout, true, (condition, verify) => { if (condition !== 'task') verify(); });
    // Work that came for the role after the last guard goes first: there is no session left to see it.
    const arrived = s.get(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND (t.owner=? OR (t.owner IS NULL AND t.for_role=?)) AND t.status NOT IN ('done','dropped') AND ${TASK_DUE_SQL} ORDER BY t.priority DESC,t.id LIMIT 1`, s.ws, role, role, instantNow());
    if (arrived) {
      if (!isOwnedUnblockedOpenTask(s, { ...arrived, owner: role }, role)) return { reason: `T${arrived.id} came for the role and cannot be started` };
      const full = noRoomNow(s, arrived, room);
      if (full) return { reason: full + estimateReason(s, arrived) };
      row = arrived; picked = false; reason = 'came for the role' + estimateReason(s, arrived);
    } else {
      const { lines, reason: none } = free(s, role, room, true);
      if (!lines[0]) return { reason: none };
      row = s.task(lines[0].task); reason = lines[0].why;
    }
  } catch (error) { return { reason: String((error as Error).message ?? error).slice(0, 1000) }; }
  const task = `T${row.id}`;
  if (row.for_kind && !row.owner) {
    // T4155: work for a kind is held for this start, its request written first and kept the role's last START event.
    const request = askStart(s, role, { task, checkout, by: FINISH, picked, reserved: { kind: row.for_kind, retired: retiring ?? null } });
    change(s, row, { owner: role }, 'assigned', { note: `Held for ${role}'s fresh start by the supervisor: ${reason}`, reservation: { request, kind: row.for_kind, slot: role } });
    return { task, reason };
  }
  if (row.owner !== role) change(s, row, { owner: role, for_role: role }, 'assigned', { note: `Given to ${role} by the supervisor for a fresh start: ${reason}` });
  askStart(s, role, { task, checkout, by: FINISH, picked });
  return { task, reason };
}

type Finish = Asked & { picked?: boolean; model?: string | null; reserved?: { kind: string; retired?: { worker_id: string; generation: number } | null } };
/** A start asked for by a finish: it may wait for a lock or a job. */
export const byFinish = (asked: Asked): boolean => asked.by === FINISH || asked.by === PLACEMENT_BY || asked.by === WORKERS_BY;

/**
 * Refuses a start after a finish that would no longer be asked for. Read before the waits and again in the transaction
 * that writes the launch intent, since the list, the role, the task, a STOP or a hold may change in between.
 */
export function assertFinishStart(s: Store, role: string, asked: Finish): void {
  if (!byFinish(asked)) return;
  if (asked.by === PLACEMENT_BY) check(!!workspaceSettings(s).placement_start_roles?.includes(role), 'A start the placement step asked for is for a role no longer in placement_start_roles', 4);
  // Whether the setting still allows its own start is asked beside this (assertBySetting).
  else if (asked.by !== WORKERS_BY) {
    check(enabled(s, role), 'A start after a finish is asked for a role no longer in pick_start_roles', 4);
    // T4227: a role that entered placement_roles since is started only under placement_start_roles.
    check(!placementRole(s, role), 'A start after a finish is asked for a role now in placement_roles; only the placement step starts it', 4);
  }
  check(!activeStop(s, [role, s.requireActor()]), 'A STOP is active', 4);
  const held = holdActive(s);
  check(!held, held ? holdReason(held) : '', 4);
  if (asked.reserved) {
    // T4155: the hold still stands, and the role is still a slot of the kind that its placement takes.
    const row = s.task(asked.task);
    check(currentReservation(s, row)?.request === asked.id, `${asked.task} is no longer held for this start: its owner, role or kind changed since`, 4);
    // The retirement the hold followed is the role's latest, and its record is gone.
    const retired = asked.reserved.retired;
    if (retired) {
      const last = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired' ORDER BY id DESC LIMIT 1", s.ws, role);
      const named = last ? JSON.parse(String(last.detail)) : undefined;
      check(named?.worker_id === retired.worker_id && Number(named?.generation) === retired.generation
        && !s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND id=?', s.ws, retired.worker_id),
        `${asked.task} was held after ${role}'s generation ${retired.generation} retired, and that is no longer the role's latest retirement`, 4);
    }
    check(slotOf(s, role, asked.reserved.kind), `${role} is no longer a slot of ${asked.reserved.kind}`, 4);
    const refusal = placementCheck(s, { act: 'take', role, task: row, starting: true }).find((f) => f.level === 'refuse');
    check(!refusal, `Placement refuses ${role} for ${asked.task}: ${refusal?.text}`, 4);
  }
  if (!asked.picked) return;
  const r = s.role(role), needs = s.task(asked.task).needs ?? 'opus';
  check(r.provider === asked.provider && r.model === asked.model, `${asked.task} was picked for ${asked.provider} ${asked.model}, and ${role} is now ${r.provider} ${r.model}`, 4);
  check(!!mustOf(s.task(asked.task)) || roleClasses(s, role, true).includes(needs), `${asked.task} now needs ${needs}, which ${role} (${r.model}) does not do`, 4);
  if (isModelTier(needs)) {
    const refusal = placementCheck(s, { act: 'take', role, task: s.task(asked.task), starting: true }).find(f => f.level === 'refuse');
    check(!refusal, `Placement refuses ${role} for ${asked.task}: ${refusal?.text}`, 4);
  }
}

/** In the transaction that refuses such a start before anything was launched: the picked task is free again. */
export function returnPicked(s: Store, role: string, asked: Finish, reason: string): void {
  if (!byFinish(asked) || !asked.picked || openStart(s, role)) return;
  if (asked.reserved) { endReservation(s, asked.task, asked.id, `the supervisor's start of ${role} was refused: ${reason}`); return; }
  const row = s.task(asked.task);
  if (row.owner !== role || row.status !== 'open') return;
  // Handed or directed by anyone since, to this role too, it is their assignment and stays.
  if (s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>?
    AND (json_type(detail,'$.after.owner') IS NOT NULL OR json_type(detail,'$.after.for_role') IS NOT NULL) LIMIT 1`, s.ws, asked.task, asked.id)) return;
  if (settleReassign(s, row, { note: `The supervisor's start of ${role} was refused: ${reason}` })) return;
  change(s, row, { owner: null, for_role: null }, 'released', { note: `The supervisor's start of ${role} was refused, so the task is free again: ${reason}` });
}

/**
 * T4155: the supervisor gives a task held for a start back to its kind (owner cleared, the kind kept), only while that
 * very hold stands and nothing else holds the task: no checkout binding, no pending handoff. Otherwise it writes
 * nothing to the task and says once why the hold was kept. A claim, a later assignment or edit ends the hold first.
 */
export function endReservation(s: Store, task: string, request: number, reason: string): boolean {
  const row = s.task(task), r = holdOf(s, row);
  if (r?.request !== request) return false;
  const bound = !!s.get('SELECT id FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL', s.ws, row.id);
  if (bound || pendingHandoff(s, row)) {
    if (!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='task-reservation' AND entity_id=? AND action='kept' AND json_extract(detail,'$.request')=?", s.ws, task, request))
      s.event('task-reservation', task, 'kept', { request, slot: r.slot, reason: bound ? 'a checkout is bound to it' : 'a handoff is pending' });
    return false;
  }
  change(s, row, { owner: null, lease_until: null }, 'reservation-ended', { note: `Back to ${r.kind}: ${reason}`, reservation: { request, kind: r.kind, slot: r.slot } });
  return true;
}

/**
 * T4155: each round, a hold whose start is over and whose generation is not live goes back to its kind: the start was
 * refused or overtaken by a later one, or the generation it launched exited or was retired without taking the task.
 * A start still waiting for its outcome, or a live generation launched for it, keeps the hold. endReservation keeps
 * the bound and the handed-off ones. Returns the tasks given back.
 */
export function endEndedHolds(s: Store, which: (role: string) => boolean = () => true): string[] {
  const back: string[] = [];
  for (const held of s.all("SELECT id,owner FROM tasks WHERE workspace_id=? AND owner IS NOT NULL AND for_kind IS NOT NULL AND status IN ('open','blocked') ORDER BY id", s.ws)) {
    if (!which(String(held.owner))) continue;
    const task = `T${held.id}`, r = holdOf(s, s.task(task));
    if (!r || openStart(s, r.slot)?.id === r.request || liveFor(s, r.request)) continue;
    if (endReservation(s, task, r.request, 'the start it was held for is over and its generation did not take it')) back.push(task);
  }
  return back;
}

/** How long a generation that wrote ready may wait for its end before somebody is told, once (T6554). */
const WAITING_MS = 30 * 60_000;
export function reportWaiting(s: Store, role: string, now: number, reason: string): string | undefined {
  return s.tx(() => {
    const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='ready'", s.ws, role), settings = workspaceSettings(s);
    const at = w && s.get('SELECT created_at FROM events WHERE id=?', readyEvent(s, w))?.created_at;
    if (!w || !at || !(now - Date.parse(at) >= WAITING_MS) || said(s, w, 'waiting')) return undefined;
    const to = (settings.replace_tells ?? nudgeChain(settings)).find((r) => r !== role && r !== s.actor);
    if (!to) return undefined;
    send(s, [to], `Supervisor: ${role} (generation ${w.generation}) declared ready ${Math.floor((now - Date.parse(at)) / 60_000)} minutes ago and could not be ended yet: ${reason.slice(0, 1000)}. Nothing was signalled, and every round looks again. This is said once.`, {});
    s.event(IDLE, role, 'waiting', { worker_id: w.id, generation: w.generation, to, reason });
    return to;
  });
}

/** One mail when a generation that may be finished has been at work for a day. Nothing is ended. */
export function reportLong(s: Store, role: string, now: number): string | undefined {
  return s.tx(() => {
    const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role), settings = workspaceSettings(s);
    if (!w || coordinators(settings.orchestrator).includes(role) || !(underWorkers(s, role) || settings.finish_roles?.includes(role)) || !(now - releasedAt(s, w) >= LONG_MS) || said(s, w, 'long')) return undefined;
    const held = s.all("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review') ORDER BY id", s.ws, role).map((t) => `T${t.id}`);
    const to = (settings.replace_tells ?? nudgeChain(settings)).find((r) => r !== role && r !== s.actor);
    if (!held.length || !to) return undefined;
    send(s, [to], `Supervisor: ${role} (generation ${w.generation}) has worked for more than 24 hours and holds ${held.join(', ')}. Nothing is ended. To end it at its next task boundary, leave it no further task; to replace it now, send it a hand-over request.`, {});
    s.event(IDLE, role, 'long', { worker_id: w.id, generation: w.generation, to, tasks: held });
    return to;
  });
}
