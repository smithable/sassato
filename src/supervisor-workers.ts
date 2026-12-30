// T4727: workers per model (docs/workers-per-model.md), build step 3: the setting acts. Only for names a human has moved
// under it (workers_names, empty by default): with none there nothing here does anything. A ready task with no worker gets a
// fresh start of the first model in the setting's order that may do it and has a free place, on the lowest free name of that
// model's family. It grants no new launch authority: the start is the existing start request, checked again at its claim and
// in the transaction of its launch intent. What a finished worker does next is finishBySetting (workers.ts).
import { heavyTask, heavyUnavailable, withRoundTimes } from './task-room.js';
import { awaited } from './effort-change.js';
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { check } from './errors.js';
import { slotOf, standingOffer } from './kinds.js';
import { writeChosen } from './role-next.js';
import { providerOfFamily } from './model-needs.js';
import { familyOf } from './placement.js';
import { barredRoles } from './pick.js';
import { WORKERS_BY } from './supervisor-next.js';
import { allBound, allOnOffer, lastRetired, noRoomNow, once, readOnce, startAskedFor, startBlock, startCheckout, type Room } from './supervisor-placement.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { assertRead, tellReaders } from './supervisor-reads.js';
import { blockedRole } from './supervisor-successor.js';
import { idleBlocker } from './supervisor-idle.js';
import { askStart, START, type Asked } from './supervisor-start.js';
import { startEffort } from './task-effort.js';
import { taskLevels } from './task-levels.js';
import { allHandedOff, change } from './tasks.js';
import { countOf, label, nameFits, placesOf, same, unfit, wouldDecide, type Model, type Would } from './workers.js';
import { MAX_WORKERS, underWorkers, workspaceSettings } from './workspace-settings.js';

export interface WorkersIo { log: (entry: Row) => void; room?: Room; now?: number; /** the supervisor has blocked the role, or has it in recovery */ blocked: (role: string) => boolean }

const number = (role: string): number => Number(/\d+$/.exec(role)?.[0] ?? 0);

/** The lowest free name for a start of this model, or why there is none. A name in any uncertain state is not free, nor one
 * that `refused` gives a reason for: a placement rule may keep the work from one slot and not from the next (T6615). */
export function freeName(s: Store, m: Model, kind: string | null, target: string | null, blocked?: (role: string) => boolean, refused?: (role: string) => string | undefined): { role: string } | { why: string } {
  const provider = providerOfFamily(familyOf(m.model)), barred = once(s, ['barred'], () => barredRoles(s)), family = [familyOf(m.model), ...(m.advisor ? [familyOf(m.advisor)] : [])].join('-');
  const names = (workspaceSettings(s).workers_names ?? []).filter((role) => target ? role === target : nameFits(role, m)).sort((a, b) => number(a) - number(b) || a.localeCompare(b));
  if (!names.length) return { why: `has no ${family} name under the setting` };
  const reasons: string[] = [];
  for (const role of names) {
    // Asked once for every task of a look (T6687): only what this model and kind ask of the name is new.
    const runs = (): string | null => once(s, ['role', role], () => s.role(role)).provider;
    const why = barred.includes(role) ? `${role} is a human, a coordinator or outside open_work_roles`
      : once(s, ['stop', role], () => activeStop(s, [role])) ? `a STOP is active for ${role}`
      : (blocked ? blocked(role) : once(s, ['blocked', role], () => blockedRole(s, role))) ? `${role} is blocked or in recovery`
      : runs() !== provider ? `${role} is a ${runs() ?? 'providerless'} role`
      : kind && !target && !slotOf(s, role, kind) ? `${role} is no slot of ${kind}`
      : once(s, ['start-block', role], () => startBlock(s, role)) ?? refused?.(role);
    if (!why) return { role };
    reasons.push(why);
  }
  return { why: `has no free name: ${reasons.join('; ')}` };
}

/** The task is on offer to a worker that has not answered yet: on the same files, or as a fresh slot of its kind. */
export const onOffer = (s: Store, row: Row, now: number): boolean => allOnOffer(s, now).has(`T${row.id}`)
  || once(s, ['running'], () => s.all("SELECT * FROM managed_workers WHERE workspace_id=? AND state='running'", s.ws)).some((w) => standingOffer(s, row, String(w.role), w) && (!heavyTask(row) || !heavyUnavailable(s, w.role)));

/** Two starts for the task that were refused since the task or the settings last changed, in a day: no third (T4268's rule). */
function refusedTwice(s: Store, task: string, now: number): boolean {
  // T6687: read once for all tasks.
  return once(s, ['refused-twice', now, s.actor], () => {
    const me = getSupervisorPolicy(s)?.controller_role ?? s.requireActor();
    const refused = s.all(`SELECT r.id,json_extract(q.detail,'$.task') task FROM events r JOIN events q ON q.id=json_extract(r.detail,'$.request') AND q.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.entity=? AND r.action='refused' AND json_extract(q.detail,'$.by')=? AND r.created_at>=?
      AND r.id>coalesce((SELECT max(id) FROM events WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'),0)`,
    s.ws, START, WORKERS_BY, new Date(now - 86_400_000).toISOString(), s.ws), of = (id: unknown): Row[] => refused.filter((r) => r.task === id);
    const tasks = [...new Set(refused.map((r) => String(r.task)))].filter((id) => of(id).length >= 2);
    if (!tasks.length) return new Set<string>();
    const changed = new Map(s.all("SELECT entity_id,max(id) id FROM events WHERE workspace_id=? AND entity='task' AND entity_id IN (SELECT value FROM json_each(?)) AND actor<>? GROUP BY entity_id",
      s.ws, JSON.stringify(tasks), me).map((e) => [String(e.entity_id), Number(e.id)]));
    return new Set(tasks.filter((id) => of(id).filter((r) => Number(r.id) > (changed.get(id) ?? 0)).length >= 2));
  }).has(task);
}

/** Why a ready task is left alone, whatever places are free. */
export const taskHeld = (s: Store, row: Row, now: number): string | undefined => {
  const id = `T${row.id}`;
  return startAskedFor(s, id) ? 'a start is asked for it' : allHandedOff(s).has(id) ? 'a hand-over of it is open' : allBound(s).has(row.id) ? 'a checkout is bound to it'
    : onOffer(s, row, now) ? 'it is on offer to a worker that has not answered' : refusedTwice(s, id, now) ? 'its start was refused twice in a day'
    : awaited(s, now).has(id) ? `${awaited(s, now).get(id)} takes it once its effort is changed` : undefined;
};

/** Asks for one start, in the transaction that decided it: the model on the name, the task given to it, the request. */
function start(s: Store, x: Would): Row {
  const role = x.role!, row = s.task(x.id), checkout = startCheckout(s, role)!, named = !!(row.owner ?? row.for_role);
  // First, so that the request says what the start runs on.
  writeChosen(s, role, { model: x.start!.model, advisor: x.start!.advisor });
  const note = `Given to ${role} by the supervisor for a fresh start on ${label(x.start!)}, by the workers setting`;
  let request: number;
  // A read: the task stays its author's, and the request names the submission instead.
  if (x.read) {
    assertRead(s, role, x.id, x.read, { ...x.start!, effort: startEffort(s, role, x.id, s.role(role), true).effort });
    return { task: x.id, role, model: label(x.start!), read: x.read.submission, request: askStart(s, role, { task: x.id, checkout, by: WORKERS_BY, read: x.read }) };
  }
  if (row.for_kind && !named) {
    // The hold of today for work for a kind: the request first, and only the generation launched for it may take the task.
    request = askStart(s, role, { task: x.id, checkout, by: WORKERS_BY, picked: true, reserved: { kind: row.for_kind, retired: lastRetired(s, role) } });
    change(s, row, { owner: role }, 'assigned', { note, reservation: { request, kind: row.for_kind, slot: role } });
  } else {
    if (row.owner !== role) change(s, row, { owner: role, for_role: role }, 'assigned', { note });
    request = askStart(s, role, { task: x.id, checkout, by: WORKERS_BY, picked: !named });
  }
  // T6781: usage or the places are short, so another model than the SHOULD's does it; never one below the MUST.
  if (x.left) s.event('task', x.id, 'should-left', { role, request, should: taskLevels(row).should, runs: { model: label(x.start!), effort: startEffort(s, role, x.id).effort }, reason: x.left });
  return { task: x.id, role, model: label(x.start!), request };
}

/** Why each name was kept when this log last said it, by its generation. */
const keptBy = new WeakMap<object, Map<string, string>>();
/** T6822: why a running worker under the setting is not asked to finish, said when the reason changes and not each round. */
function sayKept(s: Store, log: WorkersIo['log']): void {
  const before = keptBy.get(log), now = new Map<string, string>();
  for (const w of s.all("SELECT * FROM managed_workers WHERE workspace_id=? AND state='running' ORDER BY role", s.ws)) {
    const reason = underWorkers(s, w.role) ? idleBlocker(s, w) : undefined, key = `${w.id}/${w.generation}`;
    if (!reason) continue;
    now.set(key, reason);
    if (before?.get(key) !== reason) log({ event: 'workers', acted: false, kept: w.role, generation: w.generation, reason });
  }
  keptBy.set(log, now);
}

/** One round of the setting, the reads asked for first and then the ready tasks: each start is decided and asked for in one transaction, so a place is never given twice. */
export const workersRound = (s: Store, io: WorkersIo): Row[] => withRoundTimes(s, () => runRound(s, io));
function runRound(s: Store, io: WorkersIo): Row[] {
  const asked: Row[] = [], now = io.now ?? Date.now();
  if (!workspaceSettings(s).workers_names?.length) return asked;
  for (const told of s.tx(() => tellReaders(s))) io.log({ event: 'workers', acted: true, step: 'read-given', ...told });
  // A start that fails is logged, leaves the others alone and takes no place from them.
  const failed = new Set<string>();
  const skip = (row: Row): boolean => failed.has(`T${row.id}`);
  let heavyGiven = false, at: string | undefined;
  while (asked.length < MAX_WORKERS) {
    at = undefined;
    try {
      const line = s.tx(() => {
        // The supervisor's own check of a role, asked once in this look: inside this write transaction no one else changes its answer.
        const seen = new Map<string, boolean>(), blocked = (role: string): boolean => { if (!seen.has(role)) seen.set(role, io.blocked(role)); return seen.get(role)!; };
        const x = readOnce(s, () => wouldDecide(s, { now, room: io.room, acting: true, heavyGiven, skip, nameOf: (m, kind, target, refused) => freeName(s, m, kind, target, blocked, refused) }))?.find((d) => d.kind !== 'finished' && d.start);
        if (!x) return undefined;
        at = x.id;
        const heavy = !x.read && heavyTask(s.task(x.id)), made = start(s, x);
        heavyGiven ||= heavy;
        return { ...made, reason: x.reason };
      });
      if (!line) break;
      asked.push(line);
      io.log({ event: 'workers', acted: true, step: 'start-asked', ...line });
    } catch (error) {
      if (!at) throw error;
      failed.add(at);
      io.log({ event: 'workers', step: 'stand-down', task: at, reason: String((error as Error).message ?? error).slice(0, 500) });
    }
  }
  sayKept(s, io.log);
  return asked;
}

/** Recheck work chosen by the pick or the workers setting. A legacy finish that delivers an explicit
 * assignment has no pick and no later round to request it again if a new wait expires. */
export const waitsForRoom = (s: Store, asked: Asked & { picked?: boolean }, room: Room | undefined): string | undefined =>
  asked.by === WORKERS_BY || asked.picked ? noRoomNow(s, asked.read ? { category: 'review' } : s.task(asked.task), room) : undefined;

/**
 * At the claim of a start the setting asked for, and again in the transaction of its launch intent: the name is still under
 * the setting, the model still has the place this start holds, and it may still do the task. STOP and an install hold are
 * asked beside this (assertFinishStart), and that the start runs on what its request says (assertRunsOn).
 */
export function assertBySetting(s: Store, role: string, asked: Asked): void {
  if (asked.by !== WORKERS_BY) return;
  const { workers = [], workers_names: names = [] } = workspaceSettings(s);
  check(names.includes(role), `A start by the workers setting is asked for ${role}, which is no longer under it`, 4);
  const m: Model = { model: String(asked.model), advisor: asked.advisor ?? null }, entry = workers.find((e) => same(e, m)), count = countOf(placesOf(s), m);
  check(entry && count <= entry.number, `${label(m)} has ${count} places taken of ${entry?.number ?? 0}, this start's among them: its number was lowered since`, 4);
  if (asked.read) return assertRead(s, role, asked.task, asked.read, { ...m, effort: asked.effort ?? null });
  check(!entry.reviews_only, `${label(m)} is for reviews only now`, 4);
  const row = s.task(asked.task), why = unfit(s, row, m, !(asked as Asked & { picked?: boolean }).picked, role);
  check(!why, `${label(m)} ${why?.text} (${asked.task})`, 4);
}
