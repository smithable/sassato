// T4155: work for a kind of worker (NAME-*, such as 'astra-*'), done by any fresh slot of that kind (docs/kinds.md).
import { check } from './errors.js';
import { firstIdFrom, searchLog } from './log-search.js';
import { classesFor, doesTask, familyOf, reportLine, startSubject } from './placement.js';
import { isTopReader, providerOfFamily, type ModelTier } from './model-needs.js';
import { effortForTask } from './task-effort.js';
import { once } from './look.js';
import { mustOf } from './task-levels.js';
import type { Row, Store } from './storage.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { coordinators, roleAdvisor, workspaceSettings } from './workspace-settings.js';

const KIND = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*-\*$/;
/** Written NAME-*: a bare name is the role of that name. */
export const isKind = (value: unknown): value is string => typeof value === 'string' && value.endsWith('-*');
export function kindValue(value: string): string {
  check(KIND.test(value), `${value} is not a kind: write NAME-*, quoted in a shell, such as 'astra-*'`, 2);
  return value;
}

/** Never a slot of any kind, read at each use: the orchestrator now, the coordinators, the controller, the askers and named_roles. */
export function keptOut(s: Store): Set<string> {
  const settings = workspaceSettings(s);
  return new Set([...coordinators(settings.orchestrator), getSupervisorPolicy(s)?.controller_role, ...(settings.handover_askers ?? []),
    settings.nudge_escalate, ...(settings.named_roles ?? [])].filter((r): r is string => !!r));
}

export interface Slots { kind: string; slots: string[]; left: { role: string; why: string }[] }
/**
 * The slots of a kind: agent roles of the supervisor policy (every agent role without one) named NAME-<number>, the
 * name before the number exactly, whose model family is the name's first word and advisor family its second, if any.
 */
export const slotsOf = (s: Store, kind: string): Slots => once(s, ['slots', kind], () => readSlots(s, kind));
function readSlots(s: Store, kind: string): Slots {
  kindValue(kind);
  const prefix = kind.slice(0, -2), [family, advisor, ...more] = prefix.split('-'), settings = workspaceSettings(s), out = keptOut(s);
  const policy = getSupervisorPolicy(s), number = (r: string) => Number(r.slice(prefix.length + 1));
  const names = policy ? policy.worker_roles : s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0", s.ws).map(r => String(r.name));
  const result: Slots = { kind, slots: [], left: [] };
  for (const role of names.filter(n => n.startsWith(`${prefix}-`) && /^[0-9]+$/.test(n.slice(prefix.length + 1))).sort((a, b) => number(a) - number(b))) {
    const r = s.get('SELECT kind,provider,model FROM roles WHERE workspace_id=? AND name=?', s.ws, role);
    if (r?.kind !== 'agent') continue;
    if (out.has(role)) { result.left.push({ role, why: 'kept out: the orchestrator, a coordinator, the controller, an asker or in named_roles' }); continue; }
    const has = familyOf(r.model), with_ = familyOf(roleAdvisor(settings, role));
    if (r.provider === 'gemini' && has === 'gemini') { result.left.push({ role, why: 'Gemini requires a named assignment' }); continue; }
    if (more.length || has !== family || (advisor !== undefined && with_ !== advisor))
      result.left.push({ role, why: `its model ${r.model ?? '(unset)'}${advisor !== undefined ? ` with advisor ${roleAdvisor(settings, role) ?? '(none)'}` : ''} does not fit ${kind}` });
    else result.slots.push(role);
  }
  return result;
}
export const slotOf = (s: Store, role: string, kind: string): boolean => slotsOf(s, kind).slots.includes(role);
/** The kinds a role is a slot of now. */
export function kindsOf(s: Store, role: string): string[] {
  const m = /^(.+)-[0-9]+$/.exec(role);
  return m && KIND.test(`${m[1]}-*`) && slotOf(s, role, `${m[1]}-*`) ? [`${m[1]}-*`] : [];
}

/** When the role's current session began: its running managed generation's launch intent, else its live session's start. */
export const sessionOf = (s: Store, role: string): { at: string; worker?: Row } | undefined => once(s, ['session', role], () => readSession(s, role));
function readSession(s: Store, role: string): { at: string; worker?: Row } | undefined {
  const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role);
  const at = w ? s.get('SELECT min(created_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', w.id, w.generation)?.at : undefined;
  if (w && at) return { at: String(at), worker: w };
  const live = s.get('SELECT started_at FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role);
  return live ? { at: String(live.started_at) } : undefined;
}
/** The first task the role claimed since its current session began, if any: a slot with none is fresh. T6688: a first search begins a day before
 * that time, not at the start of the log: a claim missed would give a used worker a task, so a clock set back by hours must hide none. */
export function tookSince(s: Store, role: string, at: string): string | undefined {
  return once(s, ['took', role, at], () => searchLog(s, `took:${role}:${at}`, (after, upto, found) => found
    ?? s.get("SELECT entity_id FROM events WHERE workspace_id=? AND entity='task' AND action='claimed' AND actor=? AND created_at>=? AND id>? AND id<=? ORDER BY id LIMIT 1", s.ws, role, at, after || firstIdFrom(s, at, 86_400_000) - 1, upto)))?.entity_id as string | undefined;
}
export function fresh(s: Store, role: string): boolean {
  const session = sessionOf(s, role);
  return !!session && !tookSince(s, role, session.at);
}

export const SAME_FILES_MS = 8 * 3_600_000;
/** T6687: every same-files offer made to this generation of the role, read once for a look at many tasks. */
export const offersTo = (s: Store, role: string, worker: Row): { at: string; detail: Row }[] => once(s, ['offers-to', role, worker.id, worker.generation], () =>
  s.all(`SELECT created_at,detail FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id=? AND action='offered'
    AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC`, s.ws, role, worker.id, worker.generation)
    .map(e => ({ at: String(e.created_at), detail: JSON.parse(String(e.detail)) })));
/**
 * A same-files offer (supervisor-next offerSameFiles) is the slot's context reuse only while it stands: made to the
 * actor's running generation, under eight hours old, its mail not acknowledged (that declines it), and the task as it
 * was offered: open, unowned and for the same kind.
 */
export function standingOffer(s: Store, row: Row, role: string, worker: Row | undefined): boolean {
  if (!worker || row.owner || row.status !== 'open') return false;
  const since = new Date(Date.now() - SAME_FILES_MS).toISOString();
  return offersTo(s, role, worker).some(({ at, detail: d }) => {
      if (!(at > since) || d.task !== `T${row.id}`) return false;
      const message = Number(String(d.message ?? '').replace(/^M/, ''));
      const receipt = s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, message, role);
      return d.for_kind === row.for_kind && !!receipt && receipt.state !== 'done';
    });
}

/** Why the role may not take a task for a kind from the open race, or nothing. A human is never asked. */
export function kindRefusal(s: Store, row: Row, role: string): string | undefined {
  const kind = String(row.for_kind), id = `T${row.id}`;
  if (s.role(role).kind === 'human') return undefined;
  if (!slotOf(s, role, kind)) return `${id} is for '${kind}', and ${role} is not a slot of it now (sassato kinds ${kind})`;
  const session = sessionOf(s, role);
  if (!session) return `${id} is for '${kind}', and ${role} has no live session`;
  const took = tookSince(s, role, session.at);
  if (took && !standingOffer(s, row, role, session.worker))
    return `${id} is for '${kind}' and wants a fresh session: ${role}'s took ${took} since it started. A coordinator can name you with --context, or a fresh slot takes it`;
  return undefined;
}

/** The task event that last set its owner, for_role or for_kind. */
export function lastTarget(s: Store, task: string): Row | undefined {
  return s.get(`SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND (json_type(detail,'$.after.owner') IS NOT NULL OR json_type(detail,'$.after.for_role') IS NOT NULL OR json_type(detail,'$.after.for_kind') IS NOT NULL OR action='created')
    ORDER BY id DESC LIMIT 1`, s.ws, task);
}
export interface Reservation { event: number; request: number; kind: string; slot: string }
/** A start's hold on a task for a kind (startNext), found by the task and the START request it names. */
export function reservationOf(s: Store, task: string, request: number): Reservation | undefined {
  const e = s.get(`SELECT id,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='assigned'
    AND json_extract(detail,'$.reservation.request')=? ORDER BY id DESC LIMIT 1`, s.ws, task, request);
  if (!e) return undefined;
  const r = JSON.parse(String(e.detail)).reservation;
  return { event: Number(e.id), request, kind: r.kind, slot: r.slot };
}
/**
 * The start hold the task is under, standing or not: its latest change of targets is a start's assignment to the
 * slot, and nothing moved it since. Ownership that came any other way (a claim kept through a drop and a reopen, a
 * lapsed lease, a blocker resolved) is ordinary ownership, not a hold.
 */
export function holdOf(s: Store, row: Row): Reservation | undefined {
  const id = `T${row.id}`, last = lastTarget(s, id);
  if (!last || last.action !== 'assigned') return undefined;
  const request = Number(JSON.parse(String(last.detail)).reservation?.request);
  if (!Number.isSafeInteger(request)) return undefined;
  const r = reservationOf(s, id, request);
  if (!r || r.event !== Number(last.id) || row.owner !== r.slot || row.for_role !== null || row.for_kind !== r.kind) return undefined;
  return r;
}
/** The hold the task is under now: its START request is still the slot's latest. */
export function currentReservation(s: Store, row: Row): Reservation | undefined {
  const r = holdOf(s, row);
  if (!r) return undefined;
  // The slot's latest START request is this one.
  const latest = s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='supervisor-start' AND entity_id=? AND action='requested'", s.ws, r.slot)?.id;
  return Number(latest) === r.request ? r : undefined;
}
/** The actor's running generation is the one the request launched: its launch intent carries the request's key. */
export function launchedBy(s: Store, role: string, request: number): boolean {
  const w = s.get("SELECT id,generation FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role);
  return !!w && !!s.get('SELECT 1 FROM managed_transitions WHERE worker_id=? AND generation=? AND idempotency_key=?', w.id, w.generation, `start-${request}`);
}

/** The generation launched for a START request, while its record is there and it has not exited. */
export function liveFor(s: Store, request: number): { worker_id: string; generation: number } | undefined {
  const w = s.get(`SELECT w.id,w.generation FROM managed_transitions t JOIN managed_workers w ON w.id=t.worker_id AND w.generation=t.generation
    WHERE w.workspace_id=? AND t.idempotency_key=? AND w.state!='exited'`, s.ws, `start-${request}`);
  return w ? { worker_id: String(w.id), generation: Number(w.generation) } : undefined;
}

/** The would-be worker a kind stands for in a placement check: its family and its advisor's. */
export function kindSubject(kind: string): { family: string; advisor_family: string | null } {
  const [family, advisor] = kindValue(kind).slice(0, -2).split('-');
  return { family, advisor_family: advisor ?? null };
}

/** Use a configured slot for tier checks, including kinds whose names omit an advisor. */
export function tierKindSubject(s: Store, kind: string, task: Row, tier: ModelTier, read = false) {
  for (const role of slotsOf(s, kind).slots) {
    const subject = startSubject(s, role, task, read);
    const { provider = null, family, advisor_family, model = null, effort = null } = subject;
    if (advisor_family !== 'fable' && (read ? isTopReader(provider, family, model, effort) : mustOf(task) ? doesTask(task, { provider, model, advisor: advisor_family, effort }) : classesFor(provider, model, advisor_family, effort).includes(tier)))
      return subject;
  }
  return { ...kindSubject(kind), provider: null };
}
/** T4783: no slot of the kind, and no entry of the workers setting that one of its slots could run on, does what the task asks. */
export function kindCannot(s: Store, kind: string, task: Row): boolean {
  const { family, advisor_family } = kindSubject(kind), provider = providerOfFamily(family) ?? null;
  const entries = (workspaceSettings(s).workers ?? []).filter(e => familyOf(e.model) === family && (!advisor_family || familyOf(e.advisor) === advisor_family));
  return !slotsOf(s, kind).slots.some(role => { const r = startSubject(s, role, task); return doesTask(task, { provider: r.provider ?? null, model: r.model ?? null, advisor: r.advisor_family, effort: r.effort ?? null }); })
    && !entries.some(e => doesTask(task, { provider, model: e.model, advisor: e.advisor, effort: effortForTask(task, { provider, model: e.model, advisor: e.advisor }).effort }));
}
/** A kind must have a slot now to be written; the refusal lists what was left out. */
export function requireSlots(s: Store, kind: string): void {
  const found = slotsOf(s, kind);
  check(found.slots.length > 0, `${kind} has no slot: ${found.left.length ? found.left.map(l => `${l.role} (${l.why})`).join('; ') : 'no worker role is named like it'}`, 2);
}
/** Slots of the kind that held or closed work in the task's areas in the last seven days, for a named slot's warning. */
function suggested(s: Store, row: Row, kind: string, role: string): string[] {
  const areas = String(row.area ?? '').split(',').filter(Boolean), since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  if (!areas.length) return [];
  const slots = slotsOf(s, kind).slots.filter(r => r !== role);
  return slots.filter(r => s.get(`SELECT 1 FROM tasks WHERE workspace_id=? AND owner=? AND updated_at>=? AND id<>? AND (${areas.map(() => 'area LIKE ?').join(' OR ')}) LIMIT 1`,
    s.ws, r, since, row.id ?? 0, ...areas.map(a => `%,${a},%`)));
}
/**
 * D5: a slot of a kind named by role is asked what context it brings. With --context the text is kept in the
 * write's event and the slot is named on purpose; without, a warning (slot_context refuse: a refusal, exit 3).
 */
export function namedSlot(s: Store, row: Row, role: string, context: string | undefined, act: string, allowHumanOverride = true): Row {
  if (context !== undefined) check(typeof context === 'string' && context.trim().length >= 15 && context.length <= 2000, '--context says in at least 15 characters what the named slot brings', 2);
  const kind = s.role(role).kind === 'agent' ? kindsOf(s, role)[0] : undefined;
  if (!kind) return {};
  if (context) return { context: { role, text: context } };
  const others = suggested(s, row, kind, role);
  const said = `${role} is a slot of '${kind}' and was named with no --context: say what context it brings, or write '${kind}' so any fresh slot takes it${others.length ? ` (also worked in these areas this week: ${others.join(', ')})` : ''}`;
  check((allowHumanOverride && s.acts(s.requireActor())) || workspaceSettings(s).slot_context !== 'refuse', `Refused (slot_context is refuse): ${said}`, 3);
  reportLine(`kind ${act} T${row.id ?? '(new)'}: ${said}`);
  return { context: { role, text: null } };
}
