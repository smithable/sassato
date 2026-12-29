// T4727: requested reads for names a human has moved under the workers setting (docs/workers-per-model.md, Reviews). A read is
// a task in review at its latest submission with no verdict, asked of a role by name or of a slot of a kind. Its reader never
// owns the task, so a start for it is checked against the submission in place of the ownership: here, and nowhere else.
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { activeStop } from './control.js';
import { check } from './errors.js';
import { holdActive } from './install-hold.js';
import { kindsOf, slotOf, slotsOf } from './kinds.js';
import { providerOfFamily } from './model-needs.js';
import { familyOf, placementCheck } from './placement.js';
import { recordedEffort } from './task-effort.js';
import { idleRequest } from './supervisor-idle.js';
import { sessionsGone } from './supervisor-sessions.js';
import { submissionOf } from './submission.js';
import { aboveNumber } from './workers.js';
import { underWorkers, workspaceSettings } from './workspace-settings.js';

/** What a start for a read is for, on its request and in the generation's launch record. */
export interface ReadRef { submission: number; /** asked of a slot of this kind; else of the role by name */ kind?: string }
export interface OpenRead { task: string; row: Row; submission: number; named: string[]; kinds: string[] }

/** The reads asked for and not given, the oldest submission first. */
export function openReads(s: Store): OpenRead[] {
  const out: OpenRead[] = [];
  for (const row of s.all("SELECT * FROM tasks WHERE workspace_id=? AND status='review' AND reviewed_by IS NULL AND human_only=0", s.ws)) {
    const e = submissionOf(s, `T${row.id}`);
    if (e) out.push({ task: `T${row.id}`, row, submission: e.id, named: e.reviewers ?? [], kinds: e.reviewer_kinds ?? [] });
  }
  return out.sort((a, b) => a.submission - b.submission);
}

type Runs = { model: string | null; advisor: string | null; effort: string | null };
/** Why the review rules keep this model from the read: its author's own model, or a placement rule. */
export function readRefused(s: Store, read: OpenRead, role: string, { model, advisor, effort }: Runs): string | undefined {
  if (read.row.owner === role) return `${role} owns ${read.task}`;
  const family = familyOf(model), subject = { provider: providerOfFamily(family) ?? null, family, advisor_family: familyOf(advisor), model, effort };
  if (!family) return 'its model has no known family';
  return placementCheck(s, { act: 'read', role, task: read.row, subject }).find((f) => f.level === 'refuse')?.text;
}
/** A live reader is asked as itself: its session and what it ran on before count too. */
const mayGive = (s: Store, read: OpenRead, role: string): boolean =>
  read.row.owner !== role && !placementCheck(s, { act: 'read', role, task: read.row }).some((f) => f.level === 'refuse');

const live = (s: Store, role: string): Row | undefined => s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
/** As a start reads it: a session whose process is gone is none, whatever its row says. */
const attended = (s: Store, role: string): boolean => !sessionsGone(s, role);
export const readOf = (w: Row): (ReadRef & { task: string }) | undefined => {
  const context = JSON.parse(String(w.context));
  return context.read ? { ...context.read, task: context.task_id } : undefined;
};

/** T6719: the role's session was asked to end and has declared ready: it gives no read any more, and no successor comes. */
function ending(s: Store, role: string): boolean {
  const w = live(s, role);
  return !!w && ['ready', 'retiring'].includes(w.state) && !!idleRequest(s, w);
}
/** Nothing says that a session reads; it was started for this submission, or was told that the read is its own. */
const begun = (s: Store, read: OpenRead, role: string): boolean => {
  const w = live(s, role);
  return !!w && readOf(w)?.submission === read.submission || told(s, read, role);
};
/** Whom a read of the role goes over to when its session ends. */
const passesTo = (s: Store, role: string): string | undefined => underWorkers(s, role) ? kindsOf(s, role)[0] : undefined;
/** The kind asked in place of a role whose session has declared ready to end (tasks.ts, submitTask). */
export const readsPassTo = (s: Store, role: string): string | undefined => ending(s, role) ? passesTo(s, role) : undefined;
/**
 * T6719: the reads asked of the role by name that it has not begun go over to its kind, in the write in which it declares
 * ready to end. A name that is a slot of no kind keeps its read, and so does one whose kind is asked already, for two reads
 * asked are two reads given: a start by that name takes it up once the session is gone.
 */
export function passOnReads(s: Store, role: string): { task: string; kind: string }[] {
  const kind = passesTo(s, role);
  if (!kind) return [];
  return openReads(s).filter((read) => read.named.includes(role) && !read.kinds.includes(kind) && !begun(s, read, role)).map(({ task, submission }) => {
    s.event('task', task, 'read-passed-on', { submission, from: role, kind });
    return { task, kind };
  });
}

export interface Reader { role: string; /** started or told for it; gave the task's last verdict; or there with no work */ how: 'its own' | 'last verdict' | 'free' }
/**
 * The slot a kind's read belongs to, so that no second one is started, woken or heard for it: the one a start is asked for, or
 * that was started or told for it; else the one that gave the task's last verdict (a reread goes on with it, also at number
 * 0); else one that is there with no work and no other read to give. A slot started for one read is given no other task's.
 */
export function readerOf(s: Store, read: OpenRead, kind: string): Reader | undefined {
  const chosen = chosenReader(s, read, kind);
  if (chosen) return chosen;
  const others = openReads(s).filter((r) => r.task !== read.task);
  const reads = (role: string): boolean => others.some((r) => r.named.includes(role) || r.kinds.some((k) => slotOf(s, role, k) && chosenReader(s, r, k)?.role === role));
  const free = readers(s, read, kind).find((role) => !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND (owner=? OR owner IS NULL AND for_role=?) AND status NOT IN ('done','dropped','blocked') LIMIT 1", s.ws, role, role) && takesNew(s, role) && !reads(role));
  return free === undefined ? undefined : { role: free, how: 'free' };
}
/** The slots that are there and may give the read. Not one that is asked by name too: two reads asked are two readers (T6719). */
const readers = (s: Store, read: OpenRead, kind: string): string[] => slotsOf(s, kind).slots.filter((role) => {
  const w = live(s, role), own = w && readOf(w)?.task;
  return !read.named.includes(role) && (w || attended(s, role)) && (!own || own === read.task) && (!ending(s, role) || begun(s, read, role)) && mayGive(s, read, role);
});
function chosenReader(s: Store, read: OpenRead, kind: string): Reader | undefined {
  const asked = requests(s, read, undefined, kind).find((e) => pending(s, e));
  if (asked) return { role: String(asked.role), how: 'its own' };
  const slots = readers(s, read, kind);
  const own = slots.find((role) => { const w = live(s, role); return w && readOf(w) || told(s, read, role); });
  if (own) return { role: own, how: 'its own' };
  const last = s.get("SELECT actor FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('review-approved','review-rejected') ORDER BY id DESC LIMIT 1", s.ws, read.task)?.actor;
  return slots.includes(String(last)) ? { role: String(last), how: 'last verdict' } : undefined;
}
const told = (s: Store, read: OpenRead, role: string): boolean => {
  const w = live(s, role);
  return !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-read' AND entity_id=? AND action='given' AND json_extract(detail,'$.submission')=?
    AND json_extract(detail,'$.worker_id') IS ? AND json_extract(detail,'$.generation') IS ? LIMIT 1`, s.ws, role, read.submission, w?.id ?? null, w?.generation ?? null);
};

/**
 * Whose a read asked of a kind is, when that is not `role`: a name under the setting is then neither woken for it nor heard.
 * Undefined for a role the read names, for a name outside the setting (today's rule: the first slot gives it) and while the
 * read has no reader. `waking`: a slot that is only free is told by mail (tellReaders), when it is chosen.
 */
export function readIsOf(s: Store, task: string, role: string, waking = false): string | undefined {
  if (!underWorkers(s, role)) return undefined;
  const read = openReads(s).find((r) => r.task === task);
  if (!read || read.named.includes(role)) return undefined;
  const readers = read.kinds.filter((kind) => slotOf(s, role, kind)).map((kind) => readerOf(s, read, kind));
  if (!readers.length || readers.some((r) => r?.role === role && !(waking && r.how === 'free'))) return undefined;
  return readers.find((r) => r)?.role ?? (waking ? 'a reader still to be chosen' : undefined);
}

/** Tells a live slot that a kind's read is its own, once: it was free when it was chosen, which may be long after the submission. */
export function tellReaders(s: Store): { task: string; role: string; message: string }[] {
  if (!workspaceSettings(s).workers_names?.length || activeStop(s, [s.requireActor()]) || holdActive(s)) return [];
  return openReads(s).flatMap((read) => read.kinds.flatMap((kind) => {
    const reader = readerOf(s, read, kind);
    if (reader?.how !== 'free' || !underWorkers(s, reader.role)) return [];
    const { role } = reader, w = live(s, role);
    const mail = send(s, [role], `The review of ${read.task} (${read.row.title}), asked of ${kind}, is yours: read what was submitted and record your verdict with sassato review ${read.task} --approve or --reject --expect ${read.row.version} --note TEXT. The task stays its author's.`, {});
    s.event('supervisor-read', role, 'given', { task: read.task, submission: read.submission, kind, worker_id: w?.id ?? null, generation: w?.generation ?? null, message: mail.id });
    return [{ task: read.task, role, message: String(mail.id) }];
  }));
}

/** Not one that is asked to finish, or above its model's number: such a worker takes no new read, only a reread. */
const takesNew = (s: Store, role: string): boolean => {
  const w = live(s, role);
  return !activeStop(s, [role]) && (!w || w.state === 'running' && !idleRequest(s, w) && !(underWorkers(s, role) && aboveNumber(s, role)));
};

/** The read a live worker under the setting still has to give. It keeps its generation, at number 0 too. T6719: one that
 * declares ready to end, or has, is held only by a read it has begun. */
export const readHeld = (s: Store, role: string, ready = ending(s, role)): string | undefined => !underWorkers(s, role) ? undefined
  : openReads(s).filter((read) => !ready || begun(s, read, role)).find((read) => read.named.includes(role) ? mayGive(s, read, role) : read.kinds.some((kind) => readerOf(s, read, kind)?.role === role))?.task;

/** For the last guard before a signal (T6690): every read asked for up to this event is judged here, by the rules above and
 * the slots there are, and none is the role's. The guard refuses on a later one that names the role or asks one of these
 * kinds, whoever it is for, and the next round judges it here. */
export const readsJudged = (s: Store, role: string): { upto: number; kinds: string[] } => s.snapshot(() => {
  const read = readHeld(s, role);
  check(!read, `The read of ${read} arrived before the signal`, 4);
  return { upto: Number(s.get('SELECT max(id) id FROM events')!.id), kinds: kindsOf(s, role) };
});

/** The reads with no reader: `role` for one asked by name, `kind` for one asked of a kind. Only names under the setting. */
export function readsToPlace(s: Store): (OpenRead & { role?: string; kind?: string })[] {
  const names = workspaceSettings(s).workers_names ?? [], out: (OpenRead & { role?: string; kind?: string })[] = [];
  if (!names.length) return out;
  for (const read of openReads(s)) {
    for (const role of read.named) if (names.includes(role) && !live(s, role) && !attended(s, role) && !requests(s, read, role).some((e) => pending(s, e))) out.push({ ...read, role });
    for (const kind of read.kinds) if (names.some((role) => slotOf(s, role, kind)) && !readerOf(s, read, kind)) out.push({ ...read, kind });
  }
  return out;
}
const requests = (s: Store, read: OpenRead, role?: string, kind?: string): Row[] =>
  s.all(`SELECT id,entity_id role FROM events WHERE workspace_id=? AND entity='supervisor-start' AND action='requested' AND json_extract(detail,'$.read.submission')=?
    AND ${kind ? "json_extract(detail,'$.read.kind')=?" : 'entity_id=?'} ORDER BY id`, s.ws, read.submission, kind ?? role ?? '');
/** A start asked for this read has no outcome yet. */
const pending = (s: Store, e: Row): boolean => s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='supervisor-start' AND entity_id=?", s.ws, e.role)!.id === e.id;
/** Two starts for one submission since the settings last changed, refused or ended with no verdict: no third (T4268's rule). */
export function startedTwice(s: Store, read: OpenRead, role?: string, kind?: string): boolean {
  const since = Number(s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'", s.ws)?.id ?? 0);
  return requests(s, read, role, kind).filter((e) => Number(e.id) > since).length >= 2;
}

/**
 * A start for a read, in place of the ownership of its task: the task is in review at that submission with no verdict, this
 * role is the one asked for, and the review rules pass against the model and advisor on the request. For a name under the
 * setting only. Asked at the request, at the claim and in the transaction of the launch intent.
 */
export function assertRead(s: Store, role: string, task: string, ref: ReadRef, runs: Runs): void {
  check(underWorkers(s, role), `A start for a read is only for a name under the workers setting, and ${role} is not`, 4);
  const read = openReads(s).find((r) => r.task === task);
  check(read && read.submission === ref.submission, `${task} is no longer in review at submission E${ref.submission}, or its verdict was given`, 4);
  check(ref.kind ? read.kinds.includes(ref.kind) && slotOf(s, role, ref.kind) && !read.named.includes(role) : read.named.includes(role), `The read of ${task} is not asked of ${role}`, 4);
  const why = readRefused(s, read, role, runs);
  check(!why, `${role} may not read ${task}: ${why}`, 4);
}

/** Placement of the task that this generation keeps, at the admission boundary. */
export function assertGenerationPlacement(s: Store, role: string, context: Row, runs: Runs & { provider: string }): void {
  if (context.read) return assertRead(s, role, context.task_id, context.read, runs);
  const task = s.task(context.task_id), subject = { ...runs, family: familyOf(runs.model), advisor_family: familyOf(runs.advisor) };
  const refused = placementCheck(s, { act: 'take', role, task, subject }).find(f => f.level === 'refuse');
  check(!refused, `Placement refuses ${role} for ${context.task_id}: ${refused?.text}`, 4);
}

/** Recheck the retained task or read against this exact generation's captured model and effort. */
export function assertRecordedPlacement(s: Store, role: string, worker: { id: string; generation: number }, context: Row): void {
  if (!Array.isArray(context.configuration.argv_template)) return; // Fixture-only configuration.
  const { model, provider, argv_template: argv } = context.configuration;
  const advisorIndex = argv.indexOf('--advisor');
  const effort = recordedEffort(s, role, { worker_id: worker.id, generation: worker.generation })?.effort ?? null;
  assertGenerationPlacement(s, role, context, { provider, model: model ?? null, advisor: advisorIndex < 0 ? null : argv[advisorIndex + 1], effort });
}
