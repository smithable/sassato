// T4227: the supervisor's placement step. Once a round it looks at every ready task in the pick's order, whatever the
// workers are doing, and for each picks the best-fitting model first, then a live generation of it with recent context:
// it queues the task after that worker's current one, gives it to that worker when idle, starts a fresh generation where
// a human allows it, or records why the task waits. Only roles in placement_roles are touched (empty by default); a fresh
// start needs placement_start_roles too. It grants no new launch, resume or retirement authority: a start is the existing
// start request, a finish the existing idle request (supervisor-idle.ts), and every write is checked again in its own
// transaction.
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { send } from './coordination.js';
import { holdActive, holdReason } from './install-hold.js';
import { placementCheck } from './placement.js';
import { barredRoles, classesFor, LIGHT_CATEGORIES, pick, PICK_MIN_MB, readyRows, type PickOptions } from './pick.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { positivelyGone } from './supervisor-monitor.js';
import { openStart, rolesAsked, START, startable } from './supervisor-start.js';
import { loadavg } from 'node:os';
import { machine } from './jobs.js';
import { change } from './tasks.js';
import { idleBlocker } from './supervisor-idle.js';
import { workspaceSettings } from './workspace-settings.js';

export const PLACEMENT = 'supervisor-placement';
/** The start request's `by` for a start the placement step asked for. */
export const PLACEMENT_BY = 'placement';
/** Context counts when the role wrote to the matching task this recently (the same-files window, astra-2 M15123). */
export const CONTEXT_MS = 8 * 3_600_000;

export type Room = Pick<PickOptions, 'load' | 'mem'>;
export type Outcome = 'queued-next' | 'assigned' | 'fresh-start' | 'waiting';
export interface Placed { task: string; version: number; outcome: Outcome; reason: string; role?: string; worker_id?: string; generation?: number; request?: number; evidence?: Row }
export interface PlacementIo { log: (entry: Row) => void; room?: Room; now?: number }

export const placementRoles = (s: Store): string[] => workspaceSettings(s).placement_roles ?? [];
const startRoles = (s: Store): string[] => workspaceSettings(s).placement_start_roles ?? [];

/** The role's managed generation, when it is running and its recorded process is there. */
export function liveWorker(s: Store, role: string): Row | undefined {
  const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role);
  if (!w || !w.pid || !w.process_start || positivelyGone(Number(w.pid), String(w.process_start))) return undefined;
  return w;
}

/** A task the role works on now: doing or in review. */
const busyWith = (s: Store, role: string): Row | undefined =>
  s.get("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review') ORDER BY id LIMIT 1", s.ws, role);

/** Work this step gave or queued for the role that is still open and still the role's: at most one at a time. Only the
 * task's latest giving counts (a later wait about the task does not hide it). */
const queuedFor = (s: Store, role: string): Row | undefined =>
  s.get(`SELECT t.id FROM tasks t WHERE t.workspace_id=? AND t.owner=? AND t.status='open' AND (SELECT json_extract(e.detail,'$.role') FROM events e
    WHERE e.workspace_id=t.workspace_id AND e.entity=? AND e.entity_id='T'||t.id AND e.action IN ('queued-next','assigned') ORDER BY e.id DESC LIMIT 1)=? LIMIT 1`, s.ws, role, PLACEMENT, role);

/** Why a task cannot be taken up now on this machine, by the pick's own rules: heavy work beside a running job, or a
 * load at or above the cores for anything but light, not heavy work. Undefined when it can. */
function noRoomNow(s: Store, row: Row, room: Room | undefined, heavyGiven = false): string | undefined {
  const m = machine(), heavyRunning = !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1"), high = (room?.load ?? loadavg()[0]) >= m.cores;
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
export function contextOf(s: Store, role: string, row: Row, now: number, worker: Row): Row | undefined {
  const mine = areas(row), deps = new Set(s.all('SELECT depends_on FROM dependencies WHERE workspace_id=? AND task_id=?', s.ws, row.id).map((d) => Number(d.depends_on)));
  // Only what this generation itself saw: from its own first transition, which an earlier generation's writes precede.
  const born = s.get('SELECT min(created_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', worker.id, worker.generation)?.at;
  const start = born ? Date.parse(String(born)) : NaN;
  if (!Number.isFinite(start)) return undefined;
  const since = new Date(Math.max(now - CONTEXT_MS, start)).toISOString();
  const touched = s.all(`SELECT t.id,t.area,max(e.created_at) at FROM tasks t JOIN events e ON e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id
    WHERE t.workspace_id=? AND t.owner=? AND t.status IN ('done','doing','review','blocked') AND t.id!=? AND e.actor=? AND e.created_at>=?
    GROUP BY t.id ORDER BY at DESC,t.id DESC`, s.ws, role, row.id, role, since);
  const hit = touched.find((t) => deps.has(Number(t.id)) || areas(t).some((a) => mine.includes(a)));
  return hit ? { task: `T${hit.id}`, area: areas(hit).filter((a) => mine.includes(a)).join(',') || null, dependency: deps.has(Number(hit.id)), at: hit.at } : undefined;
}

/** Why the role cannot take this task now, or undefined when it can: model fit, the placement rules, a STOP, the barred roles. */
function unfit(s: Store, role: string, row: Row, barred: string[]): string | undefined {
  if (barred.includes(role)) return `${role} is a human, a coordinator or outside open_work_roles`;
  if (activeStop(s, [role])) return `a STOP is active for ${role}`;
  const r = s.role(role), needs = row.needs ?? 'opus';
  if (!classesFor(r.provider, r.model).includes(needs)) return `${role} (${r.provider} ${r.model ?? 'no model'}) does not do ${needs}`;
  const refused = placementCheck(s, { act: 'take', role, task: row }).find((f) => f.level === 'refuse');
  return refused ? `placement refuses ${role}: ${refused.text}` : undefined;
}

/** The order of fit: the task's class earlier in the role's own classes first, then the role name. */
const fitRank = (s: Store, role: string, needs: string): number => { const r = s.role(role); return classesFor(r.provider, r.model).indexOf(needs); };

/** Whether this wait was said already for this task version and reason, at any time (A, B, A says A once). */
const saidWait = (s: Store, task: string, version: number, reason: string): boolean =>
  !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='waiting'
    AND json_extract(detail,'$.version')=? AND json_extract(detail,'$.reason')=? LIMIT 1`, s.ws, PLACEMENT, task, version, reason);

/** The checkout the role's last generation worked in: a fresh start goes back to it. */
function lastCheckout(s: Store, role: string): string | undefined {
  const e = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired' ORDER BY id DESC LIMIT 1", s.ws, role);
  const id = e ? JSON.parse(e.detail).checkout_id : undefined;
  return typeof id === 'string' ? id : undefined;
}

interface Plan { outcome: Outcome; reason: string; role?: string; worker?: Row; evidence?: Row; checkout?: string }

/** One task's plan, read only. */
interface Round { room?: Room; heavyGiven: boolean }
function planFor(s: Store, row: Row, now: number, fresh: (role: string, task: string) => string | undefined, round: Round): Plan {
  // Read afresh each time: the transaction that writes the plan calls this again.
  const barred = barredRoles(s), roles = placementRoles(s), target = (row.owner ?? row.for_role) as string | null;
  // A named route is a person's or a session's choice, never moved: while its role lives it is that role's to take up, and
  // the caller passes over it. With no live generation it waits: the supervisor starts none for an owned or routed task.
  if (target) return { outcome: 'waiting', reason: `${row.owner ? 'its owner' : 'it is routed to'} ${target}, which has no live generation; the supervisor starts none for a named task` };
  const needs = row.needs ?? 'opus', fits: string[] = [], refusals: string[] = [];
  for (const role of roles) { const why = unfit(s, role, row, barred); if (why) refusals.push(why); else fits.push(role); }
  if (!fits.length) return { outcome: 'waiting', reason: `no role in placement_roles fits: ${refusals.join('; ') || 'none listed'}` };
  // Model first: the best-fitting class; within it, live context, newest first, then the role name.
  const best = Math.min(...fits.map((r) => fitRank(s, r, needs))), first = fits.filter((r) => fitRank(s, r, needs) === best).sort();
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
    const no = fresh(role, `T${row.id}`);
    if (!no) return { outcome: 'fresh-start', reason: 'no live context; a fresh generation', role, checkout: lastCheckout(s, role) };
    reasons.push(no);
  }
  return { outcome: 'waiting', reason: reasons.join('; ') };
}

/** A start request with no outcome yet names the task. */
const startAskedFor = (s: Store, task: string): boolean =>
  !!s.get(`SELECT 1 FROM events WHERE id IN (SELECT max(id) FROM events WHERE workspace_id=? AND entity=? GROUP BY entity_id)
    AND action='requested' AND json_extract(detail,'$.task')=? LIMIT 1`, s.ws, START, task);

/** Writes one plan, after every read that decided it is made again inside this transaction. */
function apply(s: Store, row: Row, plan: Plan, again: () => Plan, ready = true): Placed | undefined {
  return s.tx(() => {
    const current = s.task(`T${row.id}`);
    if (current.version !== row.version) return undefined;
    // A start asked for this task since the read is that start's to finish.
    if (startAskedFor(s, `T${row.id}`)) return undefined;
    // Still ready: a dependency reopened or a blocker added since the read changes no version of this task.
    if (ready && !readyRows(s).rows.some((r) => r.id === row.id)) return undefined;
    const now = again();
    if (now.outcome !== plan.outcome || now.role !== plan.role || now.worker?.id !== plan.worker?.id || now.worker?.generation !== plan.worker?.generation
      || now.checkout !== plan.checkout || now.reason !== plan.reason) return undefined;
    if (activeStop(s, [s.requireActor(), ...(plan.role ? [plan.role] : [])]) || holdActive(s)) return undefined;
    const task = `T${row.id}`;
    const base: Placed = { task, version: row.version, outcome: plan.outcome, reason: plan.reason, ...(plan.role ? { role: plan.role } : {}), ...(plan.evidence ? { evidence: plan.evidence } : {}) };
    if (plan.outcome === 'waiting') {
      // Said once for each task version and reason.
      if (saidWait(s, task, row.version, plan.reason)) return undefined;
      s.event(PLACEMENT, task, 'waiting', base);
      return base;
    }
    const role = plan.role!;
    if (plan.outcome === 'fresh-start') {
      change(s, current, { owner: role, for_role: role }, 'assigned', { note: `Given to ${role} by the supervisor's placement for a fresh start: ${plan.reason}` });
      const { provider, model } = s.role(role);
      const request = s.event(START, role, 'requested', { task, checkout: plan.checkout, by: PLACEMENT_BY, picked: true, provider, model });
      const placed = { ...base, request };
      s.event(PLACEMENT, task, 'fresh-start', placed);
      return placed;
    }
    const w = plan.worker!, next = plan.outcome === 'queued-next';
    change(s, current, { owner: role, for_role: role }, 'assigned', { note: `${next ? 'Queued after its current task for' : 'Given to'} ${role} by the supervisor's placement: ${plan.reason}${plan.evidence ? ` (${plan.evidence.task}, last written ${plan.evidence.at})` : ''}` });
    send(s, [role], next
      ? `The supervisor queued ${task} (${row.title}) for you after your current task: ${plan.reason}. Finish what you hold first, then take it: sassato take ${task}.`
      : `The supervisor gave you ${task} (${row.title}): ${plan.reason}. Take it now: sassato take ${task}.`, {});
    const placed = { ...base, worker_id: w.id, generation: w.generation };
    s.event(PLACEMENT, task, plan.outcome, placed);
    return placed;
  });
}

/**
 * One placement round. Nothing happens unless placement_roles names a role. A STOP for the supervisor or an install hold
 * stands the whole step down; a STOP for a role keeps that role out.
 */
export function placementRound(s: Store, io: PlacementIo): Placed[] {
  const roles = placementRoles(s), out: Placed[] = [];
  if (!roles.length) return out;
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
    const policy = getSupervisorPolicy(s);
    if (round.heavyGiven && s.task(task).heavy === 1) return 'no room: a heavy task was given already this round';
    if (!policy) return 'there is no supervisor policy';
    if (!policy.worker_roles.includes(role)) return `${role} is not in the policy's worker_roles`;
    if (s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)) return `${role} has a generation already`;
    if (openStart(s, role)) return `${role} has a start asked for already`;
    // Every start asked for and not answered counts, whoever asked for it.
    const used = Number(s.get('SELECT count(*) n FROM managed_workers WHERE workspace_id=?', s.ws)!.n) + rolesAsked(s).length;
    if (used >= policy.maximum_workers) return `the policy's ${policy.maximum_workers} workers are all in use or asked for`;
    const checkout = lastCheckout(s, role);
    if (!checkout) return `no checkout is known for ${role}`;
    try { startable(s, role, undefined, checkout, true, (condition, verify) => { if (condition !== 'task') verify(); }); }
    catch (error) { return `${role} cannot be started: ${String((error as Error).message ?? error).slice(0, 300)}`; }
    const r = s.role(role), room = pick(s, { ...io.room, slots: policy.maximum_workers - used, needs: classesFor(r.provider, r.model), noKinds: true });
    return room.picked.some((p) => p.task === task && p.to === 'new worker') ? undefined : `no room: ${room.reason ?? 'the pick does not give it to a new worker now'}`;
  };
  for (const row of rows) {
    const task = `T${row.id}`;
    // A start already on its way for this task is that start's to finish.
    if (startAskedFor(s, task)) continue;
    // T4155: work for a kind (NAME-*) has no named role to give; its slots take it, until placement learns the kind route.
    if (row.for_kind) continue;
    const target = (row.owner ?? row.for_role) as string | null;
    // A task named for a role outside placement_roles stays on its existing path; one for a live role is that role's.
    if (target && (!roles.includes(target) || liveWorker(s, target))) continue;
    try {
      const plan = planFor(s, row, now, fresh, round);
      const placed = apply(s, row, plan, () => planFor(s, s.task(task), now, fresh, round));
      if (placed) { out.push(placed); io.log({ event: 'placement', ...placed }); }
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
      const placed = apply(s, row, plan, () => liveWorker(s, row.owner) ? { outcome: 'assigned', reason: 'live again' } : plan, false);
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
    const line = { role, worker_id: w.id, generation: w.generation, reason: why };
    s.tx(() => s.event(PLACEMENT, role, 'ineligible', line));
    io.log({ event: 'placement', step: 'not finished', ...line });
  }
  return out;
}
