// T4727: requested reads for names a human has moved under the workers setting (docs/workers-per-model.md, Reviews). A read is
// a task in review at its latest submission with no verdict, asked of a role by name or of a slot of a kind. Its reader never
// owns the task, so a start for it is checked against the submission in place of the ownership: here, and nowhere else.
import type { Row, Store } from './storage.js';
import { check } from './errors.js';
import { slotOf, slotsOf } from './kinds.js';
import { providerOfFamily } from './model-needs.js';
import { familyOf, placementCheck } from './placement.js';
import { idleRequest } from './supervisor-idle.js';
import { sessionsGone } from './supervisor-sessions.js';
import { aboveNumber } from './workers.js';
import { underWorkers, workspaceSettings } from './workspace-settings.js';

/** What a start for a read is for, on its request and in the generation's launch record. */
export interface ReadRef { submission: number; /** asked of a slot of this kind; else of the role by name */ kind?: string }
export interface OpenRead { task: string; row: Row; submission: number; named: string[]; kinds: string[] }

/** The reads asked for and not given, the oldest submission first. */
export function openReads(s: Store): OpenRead[] {
  const out: OpenRead[] = [];
  for (const row of s.all("SELECT * FROM tasks WHERE workspace_id=? AND status='review' AND reviewed_by IS NULL AND human_only=0", s.ws)) {
    const e = s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1", s.ws, `T${row.id}`);
    if (!e) continue;
    const d = JSON.parse(String(e.detail)), list = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : [];
    out.push({ task: `T${row.id}`, row, submission: Number(e.id), named: list(d.reviewers), kinds: list(d.reviewer_kinds) });
  }
  return out.sort((a, b) => a.submission - b.submission);
}

type Runs = { model: string | null; advisor: string | null };
/** Why the review rules keep this model from the read: its author's own model, or a placement rule. */
export function readRefused(s: Store, read: OpenRead, role: string, { model, advisor }: Runs): string | undefined {
  if (read.row.owner === role) return `${role} owns ${read.task}`;
  const family = familyOf(model), subject = { provider: providerOfFamily(family) ?? null, family, advisor_family: familyOf(advisor) };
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

/**
 * The live slot a kind's read belongs to, so that no second one is started for it: the one started for the task, else the one
 * that gave the task's last verdict (a reread goes on with it, also at number 0), else one that is there with no work.
 */
export function slotFor(s: Store, read: OpenRead, kind: string): string | undefined {
  const slots = slotsOf(s, kind).slots.filter((role) => (live(s, role) || attended(s, role)) && mayGive(s, read, role));
  const launched = slots.find((role) => { const w = live(s, role); return w && readOf(w)?.task === read.task; });
  if (launched) return launched;
  const last = s.get("SELECT actor FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('review-approved','review-rejected') ORDER BY id DESC LIMIT 1", s.ws, read.task)?.actor;
  if (slots.includes(String(last))) return String(last);
  return slots.find((role) => !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND (owner=? OR owner IS NULL AND for_role=?) AND status NOT IN ('done','dropped','blocked') LIMIT 1", s.ws, role, role)
    && takesNew(s, role));
}
/** Not one that is asked to finish, or above its model's number: such a worker takes no new read, only a reread. */
const takesNew = (s: Store, role: string): boolean => {
  const w = live(s, role);
  return !w || w.state === 'running' && !idleRequest(s, w) && !(underWorkers(s, role) && aboveNumber(s, role));
};

/** The read a live worker under the setting still has to give. It keeps its generation, at number 0 too. */
export const readHeld = (s: Store, role: string): string | undefined => !underWorkers(s, role) ? undefined
  : openReads(s).find((read) => read.named.includes(role) ? mayGive(s, read, role) : read.kinds.some((kind) => slotFor(s, read, kind) === role))?.task;

/** The reads with no reader: `role` for one asked by name, `kind` for one asked of a kind. Only names under the setting. */
export function readsToPlace(s: Store): (OpenRead & { role?: string; kind?: string })[] {
  const names = workspaceSettings(s).workers_names ?? [], out: (OpenRead & { role?: string; kind?: string })[] = [];
  if (!names.length) return out;
  for (const read of openReads(s)) {
    for (const role of read.named) if (names.includes(role) && !live(s, role) && !attended(s, role) && !started(s, read, role)) out.push({ ...read, role });
    for (const kind of read.kinds) if (names.some((role) => slotOf(s, role, kind)) && !slotFor(s, read, kind) && !started(s, read, undefined, kind)) out.push({ ...read, kind });
  }
  return out;
}
const requests = (s: Store, read: OpenRead, role?: string, kind?: string): Row[] =>
  s.all(`SELECT id,entity_id role FROM events WHERE workspace_id=? AND entity='supervisor-start' AND action='requested' AND json_extract(detail,'$.read.submission')=?
    AND ${kind ? "json_extract(detail,'$.read.kind')=?" : 'entity_id=?'} ORDER BY id`, s.ws, read.submission, kind ?? role ?? '');
/** A start asked for this read has no outcome yet. */
const started = (s: Store, read: OpenRead, role?: string, kind?: string): boolean => requests(s, read, role, kind)
  .some((e) => s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='supervisor-start' AND entity_id=?", s.ws, e.role)!.id === e.id);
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
  check(ref.kind ? read.kinds.includes(ref.kind) && slotOf(s, role, ref.kind) : read.named.includes(role), `The read of ${task} is not asked of ${role}`, 4);
  const why = readRefused(s, read, role, runs);
  check(!why, `${role} may not read ${task}: ${why}`, 4);
}
