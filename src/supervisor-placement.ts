// T4227: the supervisor's placement step. Once a round it looks at every ready task in the pick's order, whatever the
// workers are doing, and for each picks the best-fitting model first, then a live generation of it with recent context:
// it queues the task after that worker's current one, gives it to that worker when idle, starts a fresh generation where
// a human allows it, or records why the task waits. Only roles in placement_roles are touched (empty by default); a fresh
// start needs placement_start_roles too. It grants no new launch, resume or retirement authority: a start is the existing
// start request, a finish the existing idle request (supervisor-idle.ts), and every write is checked again in its own
// transaction.
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { CHECKOUT_REBIND } from './checkouts.js';
import { send } from './coordination.js';
import { holdActive, holdReason } from './install-hold.js';
import { isPreferredBy, placementCheck, roleClasses } from './placement.js';
import { isModelTier } from './model-needs.js';
import { mustOf, taskLevels } from './task-levels.js';
import { barredRoles, LIGHT_CATEGORIES, pick, PICK_MIN_MB, placementWarning, readyRows, type PickOptions } from './pick.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { positivelyGone } from './supervisor-monitor.js';
import { askStart, noPlace, openStart, placesTaken, START, startable } from './supervisor-start.js';
import { loadavg } from 'node:os';
import { machine } from './jobs.js';
import { change, pendingHandoff } from './tasks.js';
import { endReservation, WORKERS_BY } from './supervisor-next.js';
import { fresh as kindFresh, holdOf, liveFor, slotOf, slotsOf } from './kinds.js';
import { idleBlocker } from './supervisor-idle.js';
import { once, readOnce, type Answers } from './look.js';
import { taskHeld } from './supervisor-workers.js';
import { roleAdvisor, underWorkers, workspaceSettings } from './workspace-settings.js';

export { once, readOnce };

export const PLACEMENT = 'supervisor-placement';
/** The start request's `by` for a start the placement step asked for. */
export const PLACEMENT_BY = 'placement';
/** Context counts when the role wrote to the matching task this recently (the same-files window, astra-2 M15123). */
export const CONTEXT_MS = 8 * 3_600_000;
/** T4240: an offer of kind work to a fresh live slot stands this long. */
export const OFFER_MS = 30 * 60_000;
/** T4240: a placement hold whose launched generation has not taken the task this long after its launch was released ends. */
export const HOLD_TAKE_MS = 60 * 60_000;

export type Room = Pick<PickOptions, 'load' | 'mem'>;
export type Outcome = 'queued-next' | 'assigned' | 'offered' | 'fresh-start' | 'waiting';
export interface Placed { task: string; version: number; outcome: Outcome; reason: string; role?: string; worker_id?: string; generation?: number; request?: number; evidence?: Row }
export interface PlacementIo { log: (entry: Row) => void; room?: Room; now?: number; /** roles in recovery: their holds are kept */ recovering?: Set<string> }

/** T4727: a name under the workers setting is in neither list, whatever they say. */
export const placementRoles = (s: Store): string[] => (workspaceSettings(s).placement_roles ?? []).filter((role) => !underWorkers(s, role));
const startRoles = (s: Store): string[] => (workspaceSettings(s).placement_start_roles ?? []).filter((role) => !underWorkers(s, role));

/** The role's managed generation, when it is running and its recorded process is there. */
export const liveWorker = (s: Store, role: string): Row | undefined => once(s, ['live', role], () => {
  const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role);
  if (!w || !w.pid || !w.process_start || positivelyGone(Number(w.pid), String(w.process_start))) return undefined;
  return w;
});

/** A task the role works on now: doing or in review. */
const busyWith = (s: Store, role: string): Row | undefined => once(s, ['busy', role], () =>
  s.get("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review') ORDER BY +id LIMIT 1", s.ws, role));

/** Work this step gave or queued for the role that is still open and still the role's: at most one at a time. Only the
 * task's latest giving counts (a later wait about the task does not hide it). */
const queuedFor = (s: Store, role: string): Row | undefined => once(s, ['queued', role], () =>
  s.get(`SELECT t.id FROM tasks t WHERE t.workspace_id=? AND t.owner=? AND t.status='open' AND (SELECT json_extract(e.detail,'$.role') FROM events e
    WHERE e.workspace_id=t.workspace_id AND e.entity=? AND e.entity_id='T'||t.id AND e.action IN ('queued-next','assigned') ORDER BY e.id DESC LIMIT 1)=? LIMIT 1`, s.ws, role, PLACEMENT, role));

/** Why a task cannot be taken up now on this machine, by the pick's own rules: heavy work beside a running job, or a
 * load at or above the cores for anything but light, not heavy work. Undefined when it can. */
export function noRoomNow(s: Store, row: Row, room: Room | undefined, heavyGiven = false): string | undefined {
  const m = machine(), heavyRunning = once(s, ['heavy-running'], () => !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1")), high = (room?.load ?? loadavg()[0]) >= m.cores;
  const mem = room?.mem ?? m.availableMb;
  if (mem < PICK_MIN_MB) return `${mem} MB available, under ${PICK_MIN_MB} MB`;
  // One heavy task a round, as the pick shows one: none it gave this round runs yet.
  if (row.heavy === 1 && heavyGiven) return 'a heavy task was given already this round';
  if (row.heavy === 1 && (heavyRunning || high)) return high ? 'it is heavy and the load is high' : 'it is heavy and a heavy job runs';
  if (high && !LIGHT_CATEGORIES.includes(String(row.category))) return 'the load is high and it is not light work';
  return undefined;
}

const areas = (row: Row | undefined): string[] => String(row?.area ?? '').split(',').filter(Boolean);

/**
 * The live generation's recent context for a task: a task of its role, done, doing, in review or parked, that shares an area
 * with this one or that this one depends on, which the role wrote to within CONTEXT_MS and since this generation began.
 * The newest such write is the evidence; with no readable start of the generation there is none.
 */
export function contextOf(s: Store, role: string, row: Row, now: number, worker: Row, strong = false): Row | undefined {
  const mine = areas(row), deps = new Set(s.all('SELECT depends_on FROM dependencies WHERE workspace_id=? AND task_id=?', s.ws, row.id).map((d) => Number(d.depends_on)));
  // Only what this generation itself saw: from its own first transition, which an earlier generation's writes precede.
  const born = once(s, ['born', worker.id, worker.generation], () => s.get('SELECT min(created_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', worker.id, worker.generation)?.at);
  const start = born ? Date.parse(String(born)) : NaN;
  if (!Number.isFinite(start)) return undefined;
  const since = new Date(Math.max(now - CONTEXT_MS, start)).toISOString();
  const touched = once(s, ['touched', role, since], () => s.all(`SELECT t.id,t.area,t.status,max(e.created_at) at FROM tasks t JOIN events e ON e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id
    WHERE t.workspace_id=? AND t.owner=? AND t.status IN ('done','doing','review','blocked') AND e.actor=? AND e.created_at>=?
    GROUP BY t.id ORDER BY at DESC,t.id DESC`, s.ws, role, role, since)).filter((t) => t.id !== row.id);
  // T4240: strong evidence, enough to queue kind work on a busy slot, is a dependency or the slot's own current task.
  const hit = touched.find((t) => deps.has(Number(t.id)) || (areas(t).some((a) => mine.includes(a)) && (!strong || ['doing', 'review'].includes(String(t.status)))));
  return hit ? { task: `T${hit.id}`, area: areas(hit).filter((a) => mine.includes(a)).join(',') || null, dependency: deps.has(Number(hit.id)), at: hit.at } : undefined;
}

const classesOf = (s: Store, role: string): string[] => once(s, ['classes', role], () => roleClasses(s, role, !liveWorker(s, role)));

/** Why the role cannot take this task now, or undefined when it can: model fit, the placement rules, a STOP, the barred roles. */
function unfit(s: Store, role: string, row: Row, barred: string[], now: number, round: Round): string | undefined {
  if (barred.includes(role)) return `${role} is a human, a coordinator or outside open_work_roles`;
  if (once(s, ['stop', role], () => activeStop(s, [role]))) return `a STOP is active for ${role}`;
  const r = once(s, ['role', role], () => s.role(role)), needs = row.needs ?? 'opus';
  // A marked task's MUST is judged by the placement check below, on the effort a start of the role would have.
  if (!mustOf(row) && !classesOf(s, role).includes(needs)) return `${role} (${r.provider} ${r.model ?? 'no model'}) does not do ${needs}`;
  // This step starts no owned or routed task.
  const canStart = (other: Row) => !other.owner && !other.for_role && !taskHeld(s, other, now) && !noRoomNow(s, other, round.room, round.heavyGiven);
  const refused = placementCheck(s, { act: 'take', role, task: row, starting: !liveWorker(s, role), canStart }).find((f) => f.level === 'refuse');
  return refused ? `placement refuses ${role}: ${refused.text}` : undefined;
}

/** The order of fit: the task's class earlier in the role's own classes first, then the role name. */
const fitRank = (s: Store, role: string, needs: string): number => isModelTier(needs) ? 0 : classesOf(s, role).indexOf(needs);

/** Whether this wait was said already for this task version and reason, at any time (A, B, A says A once). */
const saidWait = (s: Store, task: string, version: number, reason: string): boolean =>
  !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='waiting'
    AND json_extract(detail,'$.version')=? AND json_extract(detail,'$.reason')=? LIMIT 1`, s.ws, PLACEMENT, task, version, reason);

/** The checkout the role's last generation worked in: a fresh start goes back to it. */
export function lastCheckout(s: Store, role: string): string | undefined {
  const e = s.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired' ORDER BY id DESC LIMIT 1", s.ws, role);
  if (!e) return;
  const id = JSON.parse(e.detail).checkout_id;
  if (typeof id !== 'string') return;
  const rebound = s.get(`SELECT json_extract(detail,'$.checkout') AS checkout FROM events
    WHERE workspace_id=? AND entity=? AND entity_id=? AND action='rebound' AND id>?
      AND json_extract(detail,'$.retirement')=? AND json_extract(detail,'$.previous_checkout')=?
    ORDER BY id DESC LIMIT 1`, s.ws, CHECKOUT_REBIND, role, e.id, e.id, id);
  return rebound?.checkout ?? id;
}

/** T6717: the entity of the event a human's `workers move` leaves with the folder of a name that has never run. */
export const NAME_FOLDER = 'workers-name';
/** The checkout of that folder, while the name is under the setting: a human's word for a first start in it, and in no other. */
export function movedFolder(s: Store, role: string): string | undefined {
  if (!underWorkers(s, role)) return;
  const e = s.get("SELECT e.detail FROM events e JOIN roles r ON r.workspace_id=e.workspace_id AND r.name=e.actor AND r.kind='human' WHERE e.workspace_id=? AND e.entity=? AND e.entity_id=? AND e.action='folder' ORDER BY e.id DESC LIMIT 1", s.ws, NAME_FOLDER, role);
  return e && JSON.parse(String(e.detail)).checkout;
}
/** Where a fresh start of the role goes: back to its last checkout, or for a name that has none to the folder a human moved it
 * with. No other role is started for the first time by itself. */
export const startCheckout = (s: Store, role: string): string | undefined => lastCheckout(s, role) ?? movedFolder(s, role);

interface Plan { outcome: Outcome; reason: string; role?: string; worker?: Row; evidence?: Row; checkout?: string; /** T4240: work for this kind */ kind?: string; until?: number }

/** One task's plan, read only. */
interface Round { room?: Room; heavyGiven: boolean }
function planFor(s: Store, row: Row, now: number, fresh: (role: string, task: string) => string | undefined, round: Round): Plan | undefined {
  // Read afresh each time: the transaction that writes the plan calls this again.
  const barred = barredRoles(s), roles = placementRoles(s), target = (row.owner ?? row.for_role) as string | null;
  // A named route is a person's or a session's choice, never moved: while its role lives it is that role's to take up, and
  // the caller passes over it. With no live generation it waits: the supervisor starts none for an owned or routed task.
  if (target && (!roles.includes(target) || liveWorker(s, target))) return undefined;
  if (target) return { outcome: 'waiting', reason: `${row.owner ? 'its owner' : 'it is routed to'} ${target}, which has no live generation; the supervisor starts none for a named task` };
  const needs = row.needs ?? 'opus', fits: string[] = [], refusals: string[] = [];
  for (const role of roles) { const why = unfit(s, role, row, barred, now, round); if (why) refusals.push(why); else fits.push(role); }
  if (!fits.length) return { outcome: 'waiting', reason: `no role in placement_roles fits: ${refusals.join('; ') || 'none listed'}` };
  // Model first: the best-fitting class; within it, live context, newest first, then the role name.
  // T6781: the roles on the SHOULD's model first; another that meets the MUST only when none of those can have it, with the reason.
  const wanted = taskLevels(row).should.model, preferred = wanted ? fits.filter((r) => isPreferredBy(row, s.role(r).model, roleAdvisor(workspaceSettings(s), r))).sort() : [];
  const plan = preferred.length ? planAmong(s, row, preferred, now, fresh, round) : undefined, rest = fits.filter((r) => !preferred.includes(r));
  const best = Math.min(...rest.map((r) => fitRank(s, r, needs))), others = rest.filter((r) => fitRank(s, r, needs) === best).sort();
  if (plan && plan.outcome !== 'waiting' || !others.length) return plan;
  const other = planAmong(s, row, others, now, fresh, round);
  if (!wanted) return other;
  if (other.outcome === 'waiting') return { ...other, reason: plan ? `${plan.reason}; ${other.reason}` : other.reason };
  return { ...other, reason: `${other.reason}; its SHOULD ${wanted} is left: ${plan?.reason ?? 'no role in placement_roles runs on it'}` };
}
function planAmong(s: Store, row: Row, first: string[], now: number, fresh: (role: string, task: string) => string | undefined, round: Round): Plan {
  const matched = first.map((role) => ({ role, worker: liveWorker(s, role) }))
    .map((c) => ({ ...c, evidence: c.worker ? contextOf(s, c.role, row, now, c.worker) : undefined }))
    .filter((c) => c.worker && c.evidence && !queuedFor(s, c.role))
    .sort((a, b) => String(b.evidence!.at).localeCompare(String(a.evidence!.at)) || a.role.localeCompare(b.role))[0];
  if (matched) {
    const busy = busyWith(s, matched.role), full = busy ? undefined : noRoomNow(s, row, round.room, round.heavyGiven);
    if (full) return { outcome: 'waiting', reason: `${matched.role} has context in ${matched.evidence!.task} but cannot take it up now: ${full}` };
    return { outcome: busy ? 'queued-next' : 'assigned', reason: `context in ${matched.evidence!.task}`, role: matched.role, worker: matched.worker, evidence: matched.evidence };
  }
  // No live generation with context. A matching session that ended is not resumed: there is no supported path for it.
  const reasons = ['no live generation of a fitting role has context from the last 8 hours', 'no supported resume path'];
  for (const role of first) {
    if (!startRoles(s).includes(role)) { reasons.push(`a fresh start of ${role} is not allowed (placement_start_roles)`); continue; }
    // T4268: no third request after two the start refused, until the task or the role changes or a day passes.
    if (refusedStarts(s, `T${row.id}`, role, now) >= 2) { reasons.push(`a fresh start of ${role} for it was refused twice`); continue; }
    const no = fresh(role, `T${row.id}`);
    if (!no) return { outcome: 'fresh-start', reason: 'no live context; a fresh generation', role, checkout: lastCheckout(s, role) };
    reasons.push(no);
  }
  return { outcome: 'waiting', reason: reasons.join('; ') };
}

const slotNumber = (role: string): number => Number(/-([0-9]+)$/.exec(role)?.[1] ?? 0);
export const bound = (s: Store, row: Row): boolean => !!s.get('SELECT 1 FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL', s.ws, row.id);
/** T6687: the same for a look at many tasks: the ids of all that are bound. */
export const allBound = (s: Store): Set<number> => once(s, ['bound'], () => new Set(s.all('SELECT task_id FROM checkout_bindings WHERE workspace_id=? AND released_at IS NULL', s.ws).map((r) => Number(r.task_id))));

/** T4240: the placement offers of a task, newest first. */
const offersOf = (s: Store, task: string): Row[] =>
  s.all(`SELECT id,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='offered' ORDER BY id DESC`, s.ws, PLACEMENT, task)
    .map((e) => ({ ...JSON.parse(String(e.detail)), event: Number(e.id) }));

/** Records, once, each of the task's offers that lapsed, with the reason: it stays lapsed whatever comes back later. */
function settleOffers(s: Store, task: string, now: number): void {
  for (const o of offersOf(s, task)) {
    const why = offerLapsed(s, o, now);
    if (why && !s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='offer-lapsed' AND json_extract(detail,'$.offer')=? LIMIT 1`, s.ws, PLACEMENT, task, o.event))
      s.event(PLACEMENT, task, 'offer-lapsed', { offer: o.event, role: o.role, worker_id: o.worker_id, generation: o.generation, reason: why });
  }
}

/** Why an offer no longer stands, or undefined while it does. An offer that lapsed holds nothing back. */
function offerLapsed(s: Store, o: Row, now: number): string | undefined {
  // Once lapsed, an offer stays lapsed: a resume or a return to placement_roles does not bring it back.
  const said = s.get(`SELECT detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='offer-lapsed'
    AND json_extract(detail,'$.offer')=? LIMIT 1`, s.ws, PLACEMENT, o.task, Number(o.event));
  if (said) return String(JSON.parse(String(said.detail)).reason);
  if (now >= Number(o.until)) return 'its time ran out';
  // A STOP of the slot since the offer ends it, even when resumed before this round saw it.
  if (s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='stop' AND action='requested' AND id>? AND json_extract(detail,'$.role')=? LIMIT 1`, s.ws, Number(o.event), o.role))
    return 'a STOP of the slot came after it';
  // Opted out (or named apart) at any point since the offer ends it, even when opted in again before a round saw it.
  const optedOut = s.all(`SELECT detail FROM events WHERE workspace_id=? AND entity='workspace' AND action='settings-updated' AND id>?`, s.ws, Number(o.event))
    .some((e) => { const set = JSON.parse(String(e.detail)).settings ?? {}; return !(set.placement_roles ?? []).includes(o.role) || (set.named_roles ?? []).includes(o.role) || (set.workers_names ?? []).includes(o.role); });
  if (optedOut) return 'the slot was opted out of placement since';
  const row = s.get('SELECT for_kind FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(String(o.task).slice(1)));
  if (row?.for_kind !== o.kind) return 'the task is no longer for this kind';
  const w = liveWorker(s, o.role);
  if (!w || w.id !== o.worker_id || Number(w.generation) !== Number(o.generation)) return 'the generation it was made to is gone';
  if (activeStop(s, [o.role])) return 'a STOP is active for the slot';
  if (!placementRoles(s).includes(o.role) || !slotOf(s, o.role, o.kind)) return 'the slot is no longer in placement_roles or the kind';
  if (!kindFresh(s, o.role)) return 'the slot took other work';
  const receipt = s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, Number(String(o.message).replace(/^M/, '')), o.role);
  if (receipt?.state === 'done') return 'the slot acknowledged it without taking it';
  return undefined;
}
/** The offer standing for the task now, if any. */
export const standingOfferOf = (s: Store, task: string, now: number): Row | undefined => offersOf(s, task).find((o) => !offerLapsed(s, o, now));
/** T6687: the same for a look at many tasks: the tasks with such an offer. One whose time ran out has lapsed, whatever else is true of it. */
export const allOnOffer = (s: Store, now: number): Set<string> => once(s, ['on-offer', now], () => new Set(
  s.all(`SELECT id,entity_id,detail FROM events WHERE workspace_id=? AND entity=? AND action='offered' AND NOT coalesce(CAST(json_extract(detail,'$.until') AS REAL)<=?,0)`, s.ws, PLACEMENT, now)
    .filter((e) => !offerLapsed(s, { ...JSON.parse(String(e.detail)), event: Number(e.id) }, now)).map((e) => String(e.entity_id))));

/** B2: a fresh generation that holds a launch task, or has an offer standing for another task, gets no further offer. */
function outstanding(s: Store, role: string, w: Row, task: string, now: number): boolean {
  if (s.all("SELECT * FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('open','blocked')", s.ws, role).length) return true;
  return s.all(`SELECT id,entity_id,detail FROM events WHERE workspace_id=? AND entity=? AND action='offered' AND entity_id<>?
    AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=?`, s.ws, PLACEMENT, task, w.id, w.generation)
    .some((e) => !offerLapsed(s, { ...JSON.parse(String(e.detail)), event: Number(e.id) }, now) && !s.task(String(e.entity_id)).owner);
}

/**
 * D4: holds of this task for this slot that ended without a take, counted since the later of the last change of the
 * task by anyone but the supervisor, the last change of the slot's role, and a day ago.
 */
/** The event after which failed starts of the role for the task count again: a change of the task by anyone but the
 * supervisor, or of the role. A reset orders by event id (the same millisecond cannot hide it); the day is a time. */
const resetMark = (s: Store, task: string, role: string): number => Math.max(0,
  // Neither this round's actor nor the policy's controller (whose start outcomes free the task) counts as a change.
  Number(s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND actor NOT IN (?,?)", s.ws, task, s.requireActor(), getSupervisorPolicy(s)?.controller_role ?? s.requireActor())?.id ?? 0),
  Number(s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='role' AND entity_id=? AND action='updated'", s.ws, role)?.id ?? 0));

/** T4268: placement's own start requests of the role for the task that the start refused, counted as failedHolds counts. */
function refusedStarts(s: Store, task: string, role: string, now: number): number {
  const refused = once(s, ['refused', role], () => s.all(`SELECT r.id,json_extract(q.detail,'$.task') task FROM events r JOIN events q ON q.id=json_extract(r.detail,'$.request') AND q.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.entity=? AND r.entity_id=? AND r.action='refused' AND json_extract(q.detail,'$.by')=?
    AND r.created_at>=?`, s.ws, START, role, PLACEMENT_BY, new Date(now - 86_400_000).toISOString())).filter((r) => r.task === task);
  if (!refused.length) return 0;
  const after = resetMark(s, task, role);
  return refused.filter((r) => Number(r.id) > after).length;
}

function failedHolds(s: Store, task: string, role: string, now: number): number {
  const after = resetMark(s, task, role);
  return Number(s.get(`SELECT count(*) n FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reservation-ended'
    AND json_extract(detail,'$.reservation.slot')=? AND id>? AND created_at>=?`, s.ws, task, role, after, new Date(now - 86_400_000).toISOString())!.n);
}

/** The retirement a fresh start of the role follows, as startNext names it in a hold. */
export function lastRetired(s: Store, role: string): { worker_id: string; generation: number } | null {
  const e = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired' ORDER BY id DESC LIMIT 1", s.ws, role);
  const d = e ? JSON.parse(String(e.detail)) : undefined;
  return d?.worker_id && Number.isSafeInteger(Number(d.generation)) ? { worker_id: String(d.worker_id), generation: Number(d.generation) } : null;
}

/**
 * T4240: the plan for unowned work for a kind (NAME-*), read only. Its slots in placement_roles only; the others are
 * opted out and keep the kind's own race. First that applies: an idle live slot with context is named; a busy one with
 * strong evidence gets it queued; a fresh live slot is offered it once, nothing assigned; a slot in placement_start_roles
 * is started with startNext's request-bound hold; or it waits, saying why.
 */
function planKind(s: Store, row: Row, now: number, round: Round, start: (role: string, row: Row) => string | undefined): Plan {
  const kind = String(row.for_kind), task = `T${row.id}`, barred = barredRoles(s), on = placementRoles(s);
  const { slots } = slotsOf(s, kind), candidates = slots.filter((r) => on.includes(r)), out = slots.filter((r) => !on.includes(r));
  const wait = (reason: string): Plan => ({ outcome: 'waiting', reason, kind });
  if (!candidates.length) return wait(`no slot of ${kind} is in placement_roles${out.length ? ` (opted out: ${out.join(', ')})` : ''}; a fresh slot may take it itself`);
  const fits: string[] = [], refusals: string[] = [];
  for (const role of candidates) { const why = unfit(s, role, row, barred, now, round); if (why) refusals.push(why); else fits.push(role); }
  if (!fits.length) return wait(`no slot of ${kind} fits: ${refusals.join('; ')}`);
  const live = fits.map((role) => ({ role, worker: liveWorker(s, role)! })).filter((c) => c.worker && !queuedFor(s, c.role));
  const newest = (a: Row, b: Row) => String(b.evidence.at).localeCompare(String(a.evidence.at)) || a.role.localeCompare(b.role);
  const idle = live.filter((c) => !busyWith(s, c.role)).map((c) => ({ ...c, evidence: contextOf(s, c.role, row, now, c.worker) })).filter((c) => c.evidence).sort(newest)[0];
  if (idle) {
    const full = noRoomNow(s, row, round.room, round.heavyGiven);
    if (full) return wait(`${idle.role} has context in ${idle.evidence!.task} but cannot take it up now: ${full}`);
    return { outcome: 'assigned', reason: `context in ${idle.evidence!.task}`, role: idle.role, worker: idle.worker, evidence: idle.evidence, kind };
  }
  const busy = live.filter((c) => busyWith(s, c.role)).map((c) => ({ ...c, evidence: contextOf(s, c.role, row, now, c.worker, true) })).filter((c) => c.evidence).sort(newest)[0];
  if (busy) return { outcome: 'queued-next', reason: `strong context in ${busy.evidence!.task}`, role: busy.role, worker: busy.worker, evidence: busy.evidence, kind };
  const standing = standingOfferOf(s, task, now);
  if (standing) return wait(`offered to ${standing.role} until ${new Date(Number(standing.until)).toISOString()}`);
  const offered = new Set(offersOf(s, task).map((o) => `${o.worker_id}/${o.generation}`));
  const to = live.filter((c) => once(s, ['fresh', c.role], () => kindFresh(s, c.role)) && !offered.has(`${c.worker.id}/${c.worker.generation}`) && !outstanding(s, c.role, c.worker, task, now))
    .sort((a, b) => slotNumber(a.role) - slotNumber(b.role))[0];
  const reasons = [`no live slot of ${kind} has context for it`];
  if (to) {
    const full = noRoomNow(s, row, round.room, round.heavyGiven);
    if (!full) return { outcome: 'offered', reason: `${to.role} is a fresh ${kind} slot`, role: to.role, worker: to.worker, kind, until: now + OFFER_MS };
    reasons.push(`${to.role} is fresh but cannot take it up now: ${full}`);
  }
  for (const role of fits.filter((r) => startRoles(s).includes(r)).sort((a, b) => slotNumber(a) - slotNumber(b))) {
    if (failedHolds(s, task, role, now) >= 2) { reasons.push(`${role} was started for it twice and did not take it`); continue; }
    if (refusedStarts(s, task, role, now) >= 2) { reasons.push(`a fresh start of ${role} for it was refused twice`); continue; }
    const no = start(role, row);
    if (!no) return { outcome: 'fresh-start', reason: `a fresh ${kind} slot`, role, checkout: lastCheckout(s, role), kind };
    reasons.push(no);
  }
  if (!fits.some((r) => startRoles(s).includes(r))) reasons.push(`no fitting slot of ${kind} is in placement_start_roles`);
  return wait(reasons.join('; '));
}

/**
 * T4240: a placement hold whose generation is live but has not taken the task HOLD_TAKE_MS after its launch was released
 * goes back to the kind. Never before the launch is released, during a STOP or an install hold, or for a role in recovery;
 * legacy holds (startNext's) are left to endEndedHolds. endReservation keeps a bound or handed-off task.
 */
export function endUnclaimedHolds(s: Store, now: number, recovering: Set<string> = new Set()): string[] {
  const back: string[] = [];
  if (activeStop(s, [s.requireActor()]) || holdActive(s)) return back;
  for (const held of s.all("SELECT id FROM tasks WHERE workspace_id=? AND owner IS NOT NULL AND for_kind IS NOT NULL AND status IN ('open','blocked') ORDER BY id", s.ws)) {
    const task = `T${held.id}`;
    const ended = s.tx(() => {
      // Read again in the transaction that writes: a STOP or an install hold since the scan keeps every hold.
      if (activeStop(s, [s.requireActor()]) || holdActive(s)) return false;
      const r = holdOf(s, s.task(task));
      if (!r || recovering.has(r.slot) || activeStop(s, [r.slot])) return false;
      const asked = s.get("SELECT detail FROM events WHERE workspace_id=? AND id=? AND entity='supervisor-start' AND action='requested'", s.ws, r.request);
      if (!asked || ![PLACEMENT_BY, WORKERS_BY].includes(JSON.parse(String(asked.detail)).by)) return false;
      const w = liveFor(s, r.request);
      if (!w) return false;
      const released = s.get('SELECT max(bootstrap_released_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', w.worker_id, w.generation)?.at;
      const at = released ? Date.parse(String(released)) : NaN;
      if (!Number.isFinite(at) || now - at < HOLD_TAKE_MS) return false;
      return endReservation(s, task, r.request, `the generation launched for it (${w.worker_id} generation ${w.generation}) did not take it within ${HOLD_TAKE_MS / 60_000} minutes of its launch`);
    });
    if (ended) back.push(task);
  }
  return back;
}

/** The start requests with no outcome yet, the oldest first: which role for which task. */
export const startsAsked = (s: Store): Row[] =>
  once(s, ['asked'], () => s.all(`SELECT entity_id role,json_extract(detail,'$.task') task FROM events WHERE id IN (SELECT max(id) FROM events WHERE workspace_id=? AND entity=? GROUP BY entity_id)
    AND action='requested' ORDER BY id`, s.ws, START));
/** A start request with no outcome yet names the task. */
export const startAskedFor = (s: Store, task: string): boolean => startsAsked(s).some((r) => r.task === task);

/** Writes one plan, after every read that decided it is made again inside this transaction. */
function apply(s: Store, row: Row, plan: Plan, again: () => Plan | undefined, ready = true): Placed | undefined {
  // T5100: a wait already said writes nothing, so no other session's write is held up while it is planned again.
  if (plan.outcome === 'waiting' && saidWait(s, `T${row.id}`, row.version, plan.reason)) return undefined;
  return s.tx(() => {
    const current = s.task(`T${row.id}`);
    if (current.version !== row.version) return undefined;
    // A start asked for this task since the read is that start's to finish.
    if (startAskedFor(s, `T${row.id}`)) return undefined;
    // Still ready: a dependency reopened or a blocker added since the read changes no version of this task.
    if (ready && !readyRows(s).rows.some((r) => r.id === row.id)) return undefined;
    const now = again();
    if (!now || now.outcome !== plan.outcome || now.role !== plan.role || now.worker?.id !== plan.worker?.id || now.worker?.generation !== plan.worker?.generation
      || now.checkout !== plan.checkout || now.reason !== plan.reason) return undefined;
    if (activeStop(s, [s.requireActor(), ...(plan.role ? [plan.role] : [])]) || holdActive(s)) return undefined;
    // T4240: work for a kind is placed only while it is unowned, still that kind's, not handed off and not bound.
    if (plan.kind && (current.owner || current.for_kind !== plan.kind || pendingHandoff(s, current) || bound(s, current))) return undefined;
    const task = `T${row.id}`;
    const base: Placed = { task, version: row.version, outcome: plan.outcome, reason: plan.reason, ...(plan.role ? { role: plan.role } : {}), ...(plan.evidence ? { evidence: plan.evidence } : {}) };
    if (plan.outcome === 'waiting') {
      // Said once for each task version and reason.
      if (saidWait(s, task, row.version, plan.reason)) return undefined;
      s.event(PLACEMENT, task, 'waiting', base);
      return base;
    }
    const role = plan.role!;
    if (plan.kind && plan.outcome === 'fresh-start') {
      // startNext's hold: the request first, the task held for it, only the generation launched for it may take it.
      const request = askStart(s, role, { task, checkout: plan.checkout!, by: PLACEMENT_BY, picked: true, reserved: { kind: plan.kind, retired: lastRetired(s, role) } });
      change(s, current, { owner: role }, 'assigned', { note: `Held for ${role}'s fresh start by the supervisor's placement: ${plan.reason}`, reservation: { request, kind: plan.kind, slot: role } });
      const placed = { ...base, request, kind: plan.kind };
      s.event(PLACEMENT, task, 'fresh-start', placed);
      return placed;
    }
    if (plan.outcome === 'offered') {
      const w = plan.worker!, until = new Date(plan.until!).toISOString();
      const mail = send(s, [role], `${task} (${row.title}) is for ${plan.kind}, and you are a fresh slot of it. Nothing is assigned: if you will do it, take it before ${until}: sassato take ${task}. To leave it, acknowledge this mail.`, {});
      const placed = { ...base, worker_id: w.id, generation: w.generation, kind: plan.kind, until: plan.until, message: mail.id };
      s.event(PLACEMENT, task, 'offered', placed);
      return placed;
    }
    if (plan.outcome === 'fresh-start') {
      change(s, current, { owner: role, for_role: role }, 'assigned', { note: `Given to ${role} by the supervisor's placement for a fresh start: ${plan.reason}` });
      const request = askStart(s, role, { task, checkout: plan.checkout!, by: PLACEMENT_BY, picked: true });
      const placed = { ...base, request };
      s.event(PLACEMENT, task, 'fresh-start', placed);
      return placed;
    }
    const w = plan.worker!, next = plan.outcome === 'queued-next';
    const note = `${next ? 'Queued after its current task for' : 'Given to'} ${role} by the supervisor's placement: ${plan.reason}${plan.evidence ? ` (${plan.evidence.task}, last written ${plan.evidence.at})` : ''}`;
    // T4240: a slot named for its context, as --for SLOT --context does: the kind is cleared and kept as provenance.
    if (plan.kind) change(s, current, { owner: role, for_role: role, for_kind: null }, 'assigned', { note, context: { role, text: `${plan.evidence!.task}: ${plan.reason}` }, from_kind: plan.kind });
    else change(s, current, { owner: role, for_role: role }, 'assigned', { note });
    send(s, [role], next
      ? `The supervisor queued ${task} (${row.title}) for you after your current task: ${plan.reason}. Finish what you hold first, then take it: sassato take ${task}.`
      : `The supervisor gave you ${task} (${row.title}): ${plan.reason}. Take it now: sassato take ${task}.`, {});
    const placed = { ...base, worker_id: w.id, generation: w.generation, ...(plan.kind ? { kind: plan.kind } : {}) };
    s.event(PLACEMENT, task, plan.outcome, placed);
    return placed;
  });
}

/** Why the role may not be started now, before room: the policy, its list and limit (every unanswered start counts), the
 * checkout and startable. Undefined when it may. */
export function startBlock(s: Store, role: string): string | undefined {
  const policy = getSupervisorPolicy(s);
  if (!policy) return 'there is no supervisor policy';
  if (!policy.worker_roles.includes(role)) return `${role} is not in the policy's worker_roles`;
  if (s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)) return `${role} has a generation already`;
  if (openStart(s, role)) return `${role} has a start asked for already`;
  // Every start asked for and not answered counts, whoever asked for it.
  const full = noPlace(s, role);
  if (full) return full;
  const checkout = startCheckout(s, role);
  if (!checkout) return `no checkout is known for ${role}`;
  // T4268: the launch's own reservation check (supervisor-check's checkout-reservation), which startable does not make.
  if (s.get('SELECT 1 FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)', role, checkout)
    || s.get('SELECT 1 FROM managed_workers WHERE checkout_id=?', checkout)) return `${role}'s checkout is bound or reserved by a launch`;
  try { startable(s, role, undefined, checkout, true, (condition, verify) => { if (condition !== 'task') verify(); }); }
  catch (error) { return `${role} cannot be started: ${String((error as Error).message ?? error).slice(0, 300)}`; }
  return undefined;
}

/**
 * One placement round. Nothing happens unless placement_roles names a role. A STOP for the supervisor or an install hold
 * stands the whole step down; a STOP for a role keeps that role out.
 */
export function placementRound(s: Store, io: PlacementIo): Placed[] {
  const roles = placementRoles(s), out: Placed[] = [];
  if (!roles.length) return out;
  // T4315: placement lists that pick bars entirely place nothing; said in the log each round, not only when it was set.
  const barredAll = placementWarning(s);
  if (barredAll) io.log({ event: 'placement', step: 'warning', reason: barredAll });
  const actor = s.requireActor(), now = io.now ?? Date.now();
  if (activeStop(s, [actor])) { io.log({ event: 'placement', step: 'stand-down', reason: 'a STOP covers the supervisor' }); return out; }
  const held = holdActive(s);
  if (held) { io.log({ event: 'placement', step: 'stand-down', reason: holdReason(held) }); return out; }
  // Every ready row, before load and heavy filters: a task that waits for room says so.
  const { rows } = readyRows(s);
  // Room for fresh starts, from the pick's own rules (load, memory, heavy work) and the policy's worker limit; the policy is
  // read at each call, so the transaction's second reading sees a change.
  const round: Round = { room: io.room, heavyGiven: false };
  const fresh = (role: string, task: string): string | undefined => {
    if (round.heavyGiven && s.task(task).heavy === 1) return 'no room: a heavy task was given already this round';
    const no = startBlock(s, role);
    if (no) return no;
    const policy = getSupervisorPolicy(s)!, used = placesTaken(s).size;
    const slots = policy.maximum_workers - used, needs = classesOf(s, role);
    const room = once(s, ['pick', slots, needs], () => pick(s, { ...io.room, slots, needs, noKinds: true, plain: true }));
    return room.picked.some((p) => p.task === task && p.to === 'new worker') ? undefined : `no room: ${room.reason ?? 'the pick does not give it to a new worker now'}`;
  };
  // T4240: a kind task's start is counted by the round itself, not by pick (which leaves kinds out): only a start actually
  // asked for takes a worker, so a kind task that cannot be started takes no room from the rest.
  const startKind = (role: string, row: Row): string | undefined => {
    const no = startBlock(s, role);
    if (no) return no;
    const full = noRoomNow(s, row, io.room, round.heavyGiven);
    return full ? `no room: ${full}` : undefined;
  };
  // T4240: placement holds whose generation never took them go back to their kind first.
  try { for (const task of endUnclaimedHolds(s, now, io.recovering)) io.log({ event: 'placement', step: 'hold-ended', task }); }
  catch (error) { io.log({ event: 'placement', step: 'hold-ended', reason: String((error as Error).message ?? error).slice(0, 500) }); }
  const answers: Answers = new Map(), reading = <T>(plan: () => T): T => readOnce(s, plan, answers);
  for (const row of rows) {
    const task = `T${row.id}`;
    // A start already on its way for this task is that start's to finish.
    if (reading(() => startAskedFor(s, task))) continue;
    if (row.for_kind) {
      // T4240: owned kind work (a hold, or kept by its owner) is never moved; handed-off or bound work is not placed.
      if (row.owner || pendingHandoff(s, row) || bound(s, row)) continue;
      try {
        if (offersOf(s, task).length) s.tx(() => settleOffers(s, task, now));
        const plan = reading(() => planKind(s, row, now, round, startKind));
        const placed = apply(s, row, plan, () => planKind(s, s.task(task), now, round, startKind));
        if (placed) { answers.clear(); out.push(placed); io.log({ event: 'placement', ...placed }); }
        if (placed && row.heavy === 1 && ['assigned', 'offered', 'fresh-start'].includes(placed.outcome)) round.heavyGiven = true;
      } catch (error) {
        io.log({ event: 'placement', task, step: 'skipped', reason: String((error as Error).message ?? error).slice(0, 500) });
      }
      continue;
    }
    const target = (row.owner ?? row.for_role) as string | null;
    // A task named for a role outside placement_roles stays on its existing path; one for a live role is that role's.
    if (target && (!roles.includes(target) || liveWorker(s, target))) continue;
    try {
      const plan = reading(() => planFor(s, row, now, fresh, round));
      if (!plan) continue;
      const placed = apply(s, row, plan, () => planFor(s, s.task(task), now, fresh, round));
      if (placed) { answers.clear(); out.push(placed); io.log({ event: 'placement', ...placed }); }
      if (placed && row.heavy === 1 && (placed.outcome === 'assigned' || placed.outcome === 'fresh-start')) round.heavyGiven = true;
    } catch (error) {
      io.log({ event: 'placement', task, step: 'skipped', reason: String((error as Error).message ?? error).slice(0, 500) });
    }
  }
  // The ready query is open tasks only: work of an absent role that came back as doing or in review is said apart.
  for (const row of s.all(`SELECT * FROM tasks WHERE workspace_id=? AND status IN ('doing','review') AND owner IN (${roles.map(() => '?').join(',')}) ORDER BY id`, s.ws, ...roles)) {
    if (liveWorker(s, row.owner)) continue;
    const plan: Plan = { outcome: 'waiting', reason: `${row.status} for ${row.owner}, which has no live generation; the supervisor starts none for it` };
    try {
      const placed = apply(s, row, plan, () => !placementRoles(s).includes(row.owner) || liveWorker(s, row.owner) ? { outcome: 'assigned', reason: 'live or outside placement' } : plan, false);
      if (placed) { out.push(placed); io.log({ event: 'placement', ...placed }); }
    } catch (error) {
      io.log({ event: 'placement', task: `T${row.id}`, step: 'skipped', reason: String((error as Error).message ?? error).slice(0, 500) });
    }
  }
  // A live worker that holds nothing it works on and cannot be finished says why, once per generation and reason.
  for (const role of roles) {
    const w = liveWorker(s, role);
    if (!w || busyWith(s, role)) continue;
    const why = idleBlocker(s, w);
    if (!why || s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='ineligible'
      AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? AND json_extract(detail,'$.reason')=? LIMIT 1`, s.ws, PLACEMENT, role, w.id, w.generation, why)) continue;
    const line = s.tx(() => {
      if (!placementRoles(s).includes(role) || activeStop(s, [actor]) || holdActive(s)) return undefined;
      const current = liveWorker(s, role);
      if (!current || busyWith(s, role)) return undefined;
      const reason = idleBlocker(s, current);
      if (!reason || s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='ineligible'
        AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? AND json_extract(detail,'$.reason')=? LIMIT 1`, s.ws, PLACEMENT, role, current.id, current.generation, reason)) return undefined;
      const entry = { role, worker_id: current.id, generation: current.generation, reason };
      s.event(PLACEMENT, role, 'ineligible', entry);
      return entry;
    });
    if (line) io.log({ event: 'placement', step: 'not finished', ...line });
  }
  return out;
}
