// T6781: the orchestrator gives any task to another worker, or changes its MUST, its SHOULD or its priority, with a reason
// that is kept in the task's history. The human assistant does the same for a waiting task that nobody holds. A task in
// somebody's hands changes hands only when its session has handed it over or is proved gone, so there are never two holders.
import { activeStop } from './control.js';
import { send } from './coordination.js';
import { AppError, check, integer, text } from './errors.js';
import { holdActive } from './install-hold.js';
import { isKind, kindValue, namedSlot, requireSlots } from './kinds.js';
import { isUiSpecialistWork, providerOfFamily } from './model-needs.js';
import { doesTask, familyOf, isCritical, placementCheck } from './placement.js';
import type { Row, Store } from './storage.js';
import { bound, startAskedFor, startsAsked } from './supervisor-placement.js';
import { askerRoles } from './supervisor-policy.js';
import { sessionsGone } from './supervisor-sessions.js';
import { levelText, MARK_EFFORTS, meets, mustOf, parseMust } from './task-levels.js';
import { SETTING, withLevel } from './category-levels.js';
import { assertSetsLevel } from './level-gate.js';
import { blocking, change, human, kindWork, NOW, notify, nowRule, pendingHandoff, placed, placedKind, priorityValue, taskId, taskView, terminal, workOnly } from './tasks.js';
import { label, parseModel } from './workers.js';
import { HUMAN_ASSISTANT, workspaceSettings } from './workspace-settings.js';

/** --must TIER/EFFORT and --should MODEL[+ADVISOR]/EFFORT as columns; `none` clears one. */
export function marksPatch(row: Row, must?: string | null, should?: string | null): Row {
  const patch: Row = {};
  if (must === null) patch.must_effort = null;
  else if (must !== undefined) { const { tier, effort } = parseMust(must); patch.needs = tier; patch.must_effort = effort; }
  if (should === null) { patch.should_model = null; patch.effort = null; }
  else if (should !== undefined) {
    const [name, effort, ...rest] = should.trim().split('/');
    check(name && MARK_EFFORTS.includes(effort) && !rest.length, `--should takes MODEL[+ADVISOR]/EFFORT, such as claude-opus-5-6/high; efforts ${MARK_EFFORTS.join(', ')}`, 2);
    patch.should_model = label(parseModel(name)); patch.effort = effort;
  }
  if (!Object.keys(patch).length) return patch;
  const final = { ...row, ...patch }, least = mustOf(final);
  check(!isUiSpecialistWork(final.ui, final.work_type) || !(least && !meets({ tier: 'tier-1', effort: 'high' }, least)) && !(final.should_model && final.effort !== 'high'),
    'UI drafts and the final look are done by Opus 5.6 at high effort: no MUST above tier-1/high, and a SHOULD at high', 2);
  if (final.should_model) {
    const [model, advisor = null] = String(final.should_model).split('+');
    check(doesTask(final, { provider: providerOfFamily(familyOf(model)) ?? null, model, advisor, effort: final.effort ?? null }),
      `The SHOULD ${final.should_model}/${final.effort ?? 'no effort'} does not meet ${mustOf(final) ? `the MUST ${final.needs}/${final.must_effort}` : `what the task needs (${final.needs ?? 'opus'}); give --must too`}`, 2);
  }
  return patch;
}

/** Critical work, sassato's own core among it, is done by a tier-1 model at high effort; sassato's web pages (area ui) are not its core. */
const topWork = (row: Row): boolean => isCritical(row) && (Number(row.critical) === 1 || row.needs === 'core' || !String(row.area ?? '').includes(',ui,'));
function assertTopWork(s: Store, row: Row): void {
  if (!topWork(row) || human(s)) return;
  const must = mustOf(row);
  check(must && meets(must, { tier: 'tier-1', effort: 'high' }), `${taskId(row)} is critical or sassato's core: its MUST is tier-1/high at least${must ? '' : '. Say so with --must tier-1/high'}`, 3);
}

interface Asked { from: string | null; /** the role a start of the task was asked for then */ start?: string; to: string | null; kind: string | null; marks: Row; reason: string; by: string; waits: string }
/** The reassignment that waits for the task's holder. One whose holder changed since, or whose work was approved, no longer stands. */
export function pendingReassign(s: Store, row: Row): Asked & { event: number } | undefined {
  if (!row.reassign_event || terminal(row) || row.reviewed_by) return undefined;
  const e = s.get("SELECT id,actor,detail FROM events_all WHERE workspace_id=? AND id=? AND action='reassign-asked'", s.ws, row.reassign_event);
  if (!e) return undefined;
  const asked = { ...JSON.parse(String(e.detail)), by: String(e.actor), event: Number(e.id) } as Asked & { event: number };
  return asked.from === (row.owner ?? null) || !asked.from && !!asked.start && asked.start === row.owner ? asked : undefined;
}

/** Why the task cannot change hands this moment, or undefined when nobody works on it. */
function inHands(s: Store, row: Row): string | undefined {
  const id = taskId(row);
  if (pendingHandoff(s, row)) return 'a hand-over of it is open';
  if (startAskedFor(s, id)) return 'a start is asked for it';
  if (bound(s, row)) return `the checkout of ${row.owner ?? 'a session'} is bound to it`;
  if (!row.owner || row.status === 'open') return undefined;
  if (s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running')", s.ws, row.owner)) return `a job of ${row.owner} runs`;
  return sessionsGone(s, row.owner) && !s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, row.owner) ? undefined : `${row.owner} holds it`;
}

export interface ReassignOptions { version: number; reason: string; /** a role, a kind, or null for any worker */ to?: string | null; must?: string | null; should?: string | null; priority?: number }
export function reassign(s: Store, task: string, options: ReassignOptions): Row {
  return s.tx(() => {
    const row = s.task(task), id = taskId(row), actor = s.requireActor(), person = human(s), lead = workspaceSettings(s).orchestrator === actor;
    check(person || lead || actor === HUMAN_ASSISTANT, `Only the orchestrator, ${HUMAN_ASSISTANT} or a human reassigns a task`, 3);
    workOnly(row);
    check(!terminal(row), `${id} is closed; reopen it first`, 4);
    check(!row.human_only, `${id} is a human's own; only a human changes it`, 3);
    const waiting = !row.owner && ['open', 'blocked'].includes(row.status);
    check(person || lead || waiting, `${id} is in ${row.owner ?? 'somebody'}'s hands: only the orchestrator or a human reassigns it. ${HUMAN_ASSISTANT} does so for waiting tasks nobody holds`, 3);
    const reason = text(options.reason, 'reason', 2000).trim();
    check(reason.length >= 15, '--reason says in at least 15 characters why; it is kept on the task', 2);
    check(row.version === integer(options.version, 'version', 1), 'Task changed; reload it and retry with its current version', 4);
    check(options.to !== undefined || options.must !== undefined || options.should !== undefined || options.priority !== undefined, 'Nothing to change: give --to, --must, --should or --priority', 2);
    const kind = isKind(options.to) ? kindValue(options.to) : null, role = kind ? null : options.to ?? null;
    check(!activeStop(s, [actor, ...(role ? [role] : [])]), `A STOP is active${role ? ` for you or ${role}` : ''}; nothing is reassigned until a human lifts it`, 4);
    if (role) check(s.workRole(role).kind === 'agent', `${role} is a human; a task for one is handed over (sassato handoff)`, 2);
    if (kind) requireSlots(s, kind);

    if (options.must !== undefined || options.should !== undefined) assertSetsLevel(s);
    const marks = marksPatch(row, options.must, options.should), patch: Row = { ...marks };
    if (options.priority !== undefined) {
      check(waiting, `The priority of ${id} is changed only while it waits and nobody holds it`, 3);
      patch.priority = priorityValue(options.priority);
      check(person || patch.priority < NOW && row.priority < NOW || patch.priority === row.priority, nowRule, 3);
    }
    const stays = options.to === undefined || !!row.owner && role === row.owner, target: Row = stays ? {} : { for_role: role, for_kind: kind };
    // T7025: judged at its category's level; a MUST below that stands only as the exception the setting allows.
    const final: Row = withLevel(s, { ...row, ...patch, ...target, ...(options.must ? { level_by: actor } : {}) });
    check(!options.must || !final.level_from, `--must ${options.must} is below ${levelText(mustOf(final))}, which the workspace's ${SETTING} asks of ${final.level_from === 'none' ? 'a task with no category' : `category ${final.level_from}`}; only on a task with area ui may a human or a role it names go below`, 3);
    if (options.to !== undefined || Object.keys(marks).length) assertTopWork(s, final);

    const fits = (who: string): boolean => !placementCheck(s, { act: 'take', role: who, task: final }).some((f) => f.level === 'refuse');
    const holder = row.owner as string | null, why = inHands(s, row);
    if (holder && stays && (row.status === 'open' || fits(holder)) || !holder && stays && !why) {
      const ending = holder && s.get("SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=? AND state!='running'", s.ws, holder);
      check(!pendingHandoff(s, row) && !ending, `${holder ?? id} is being handed over: ask again when it is through`, 4);
      const checked = Object.keys(marks).length && (holder ?? row.for_role) ? placed(s, final, holder ?? row.for_role, 'route') : final.for_kind && Object.keys(marks).length ? placedKind(s, final, final.for_kind, 'route') : {};
      const was = pendingReassign(s, row);
      if (was && !Object.keys(patch).length) {
        // Only taken back: the holder's task did not change, so neither does the version it knows.
        s.run('UPDATE tasks SET reassign_event=NULL WHERE workspace_id=? AND id=?', s.ws, row.id);
        s.event('task', id, 'reassign-withdrawn', { asked: was.event, reason });
        if (holder && s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reassign-told' AND json_extract(detail,'$.asked')=?", s.ws, id, was.event))
          send(s, [holder], `${id} stays with you after all: ${reason}\nGo on with it; what asked you to give it up no longer holds.`, { task: id, urgent: true });
        return { ...taskView(s.task(task)), reassigned: 'withdrawn' };
      }
      return { ...change(s, row, { ...patch, reassign_event: null }, 'reassigned', { reason, ...checked, ...(was ? { withdraws: `E${was.event}` } : {}) }), reassigned: 'now' };
    }
    check(!stays || options.to === undefined, `${holder} is below the MUST ${final.needs}/${final.must_effort} it would get; name another worker with --to, or none`, 4);
    check(!row.reviewed_by, `${id} is approved: it goes on to its merge, and a reassignment would drop the verdict`, 4);
    // Checked now, so that a refusal reaches the one who asks; it is checked again when it takes effect.
    const free: Row = { ...final, owner: null, ...(stays && holder ? { for_role: null, for_kind: null } : {}) }, checked = placement(s, free, reason);
    if (!why) return { ...move(s, row, { from: holder, to: free.for_role, kind: free.for_kind, marks: patch, reason }, checked), reassigned: 'now' };
    const start = holder ? undefined : startsAsked(s).find((r) => r.task === id)?.role;
    const event = s.event('task', id, 'reassign-asked', { from: holder, ...(start ? { start } : {}), to: free.for_role, kind: free.for_kind, marks: patch, reason, waits: why });
    // Not a new version: the one who holds it goes on with the version it knows until it hands over.
    s.run('UPDATE tasks SET reassign_event=? WHERE workspace_id=? AND id=?', event, s.ws, row.id);
    const now = s.task(task); askHolder(s, now, pendingReassign(s, now)!);
    return { ...taskView(now), reassigned: `waits: ${why}` };
  });
}

function placement(s: Store, free: Row, reason: string): Row {
  kindWork(free);
  if (free.for_kind) return placedKind(s, free, free.for_kind, 'route');
  return free.for_role ? { ...placed(s, free, free.for_role, 'route'), ...namedSlot(s, free, free.for_role, reason, 'reassign') } : {};
}
/** The change of hands itself: the task is open again, for whom it was given to, and nobody holds it. */
function move(s: Store, row: Row, to: Pick<Asked, 'from' | 'to' | 'kind' | 'marks' | 'reason'>, detail: Row): Row {
  const status = blocking(s, row).some((b) => b.kind !== 'dependency') ? 'blocked' : 'open';
  const patch = { ...to.marks, owner: null, for_role: to.to, for_kind: to.kind, lease_until: null, status, reviewed_by: null, review_note: null, reassign_event: null };
  const after = change(s, row, patch, 'reassigned', { reason: to.reason, from: to.from, ...detail });
  if (to.to) notify(s, [to.to], `${after.id} is given to you${to.from ? `, from ${to.from}` : ''}: ${to.reason}`, row);
  return after;
}

/**
 * Asks the holder of a task that waits to go over to give it up, once for each way of asking. A running worker whose checkout
 * is bound to the task gives it up when its session ends: it is asked to hand over, unless it holds other work too, and then
 * only to stop with this one. Who may not ask for a hand-over leaves that to the supervisor's next round, and so does a
 * worker that is still starting. A session with no binding is asked to release the task.
 */
function askHolder(s: Store, row: Row, asked: Asked & { event: number }): void {
  const id = taskId(row), holder = row.owner as string | null;
  if (!holder) return;
  const w = s.get('SELECT state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, holder);
  if (w ? w.state !== 'running' : sessionsGone(s, holder)) return;
  const other = s.get("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND id<>? AND status IN ('doing','review') LIMIT 1", s.ws, holder, row.id);
  const how = !bound(s, row) ? 'release' : w && !other && askerRoles(s, holder).includes(s.requireActor()) ? 'hand over' : 'stop';
  if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reassign-told' AND json_extract(detail,'$.asked')=? AND json_extract(detail,'$.how') IN (?,'hand over')", s.ws, id, asked.event, how)) return;
  const first = `${id} goes to ${asked.to ?? asked.kind ?? 'another worker'}: ${asked.reason}`, safe = 'Stop at the next safe point, never inside a merge, a gate or an install, then commit and push.';
  if (how === 'hand over') send(s, [holder], `${first}\n${safe} Then hand over as your start prompt says; ${id} changes hands when your session has ended.`, { task: id, handover: true, seenSession: true });
  else if (how === 'stop') send(s, [holder], `${first}\nDo no more on it: commit and push what you have, and note where it stands (sassato note ${id} NOTE). It changes hands when your session ends${other ? `; go on with T${other.id}` : ''}.`, { task: id, urgent: true });
  else send(s, [holder], `${first}\n${safe} Then give it up with your hand-over note: sassato release ${id} NOTE (what is done, the branch and commit, the next step).`, { task: id, urgent: true });
  s.event('task', id, 'reassign-told', { asked: asked.event, holder, how });
}

/** At the claim of a start and again at its commit: a task that is to go elsewhere starts no session first. */
export function assertStays(s: Store, asked: { task: string; read?: unknown }): void {
  check(asked.read || !pendingReassign(s, s.task(asked.task)), `${asked.task} is given to somebody else since this start was asked for`, 4);
}

/** A waiting reassignment takes effect: at the holder's release, at a proved retirement, or when nobody works on the task any more. */
export function settleReassign(s: Store, row: Row, how: Row): Row | undefined {
  const asked = pendingReassign(s, row);
  if (!asked) return undefined;
  let to: Pick<Asked, 'to' | 'kind'> = asked, detail: Row = {};
  const free = withLevel(s, { ...row, ...asked.marks, owner: null, for_role: asked.to, for_kind: asked.kind, ...(asked.marks.must_effort ? { level_by: asked.by, level_event: asked.event } : {}) });
  // What fitted when it was asked may not now. The holder is done with it all the same, so it goes to any worker that fits.
  try { detail = placement(s, free, asked.reason); }
  catch (error) { if (!(error instanceof AppError)) throw error; to = { to: null, kind: null }; detail = { refused: error.message }; }
  const after = move(s, row, { ...asked, ...to }, { asked: `E${asked.event}`, asked_by: asked.by, ...how, ...detail });
  if (detail.refused) notify(s, [asked.by], `${after.id} is not for ${asked.to ?? asked.kind} as you asked: ${detail.refused} Any worker that meets its MUST may take it now.`, row);
  return after;
}

/** Each round of the supervisor: those whose session is gone or whose start is over. Never in a STOP or an install. */
export function reassignRound(s: Store, log: (entry: Row) => void): void {
  for (const { id } of s.all('SELECT id FROM tasks WHERE workspace_id=? AND reassign_event IS NOT NULL ORDER BY id', s.ws)) {
    const task = `T${id}`;
    try {
      const done = s.tx(() => {
        const row = s.task(task), asked = pendingReassign(s, row);
        if (!asked) { s.run('UPDATE tasks SET reassign_event=NULL WHERE workspace_id=? AND id=?', s.ws, id); return undefined; }
        if (activeStop(s, [s.requireActor(), ...(row.owner ? [row.owner] : [])]) || holdActive(s)) return undefined;
        if (inHands(s, row)) { askHolder(s, row, asked); return undefined; }
        return settleReassign(s, row, { note: `${asked.from ?? 'Its start'} is gone without a hand-over` });
      });
      if (done) log({ event: 'reassign', task, to: done.for_role ?? done.for_kind ?? null });
    } catch (error) { log({ event: 'reassign', task, step: 'stand-down', reason: String((error as Error).message ?? error).slice(0, 500) }); }
  }
}
