// T2306: a human frees a role from a supervised generation that is blocked or was never finished. While a record of
// the role exists, every write as the role needs its generation's token and no first start is allowed. Removing it
// lets anything still running act as the ordinary role, so every process and unit of every generation must be read as
// positively gone first: whatever cannot be read is a refusal. What was removed stays in the events.
import { readFileSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { upkeepDone } from './standing-grants.js';
import { AppError, check, name, now, text } from './errors.js';
import { activeStop } from './control.js';
import { processIdentity } from './coordination.js';
import { firstBusyJob, type LifecycleJobTarget } from './jobs.js';
import { bootedAt, CLOCK_MARGIN_S, sessionsGone } from './supervisor-sessions.js';
import { positivelyGone } from './supervisor-monitor.js';
import { acquireSupervisorLock, requireSupervisorLease, type SupervisorLease } from './supervisor-locks.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { openStart, START } from './supervisor-start.js';
import { blockedRole, scanScope, scopeMarker } from './supervisor-successor.js';
import { FIXTURE, SUPERVISED } from './supervisor-kind.js';
import { applyNext, type Applied } from './role-next.js';
import { applyNamedHandoff, pendingBoundHandoffEvents } from './tasks.js';
import { pendingReassign, settleReassign } from './reassign.js';
import { startedElsewhere, systemdUnits, unitName, type UnitHost } from './supervisor-unit.js';

/** Linux reports process start times to user space in hundredths of a second. */
const TICKS = 100;

/**
 * The earliest start a process of this generation can have had in this boot, as a process identity: a younger process
 * whose environment cannot be read could be one of its. A registered bootstrap says it exactly; without one it is read
 * from the time of the launch intent. When the records say that all of it predates this boot, no process is young
 * enough; the marker is looked for all the same, since the boot time follows the wall clock.
 */
function born(rows: Row[]): string {
  const boot = processIdentity(process.pid)!.split(':')[0]!, before = `${boot}:${Number.MAX_SAFE_INTEGER}`;
  const registered = rows.map((t) => t.bootstrap_start as string | null).filter((start): start is string => !!start);
  if (registered.length) {
    const ticks = registered.filter((start) => start.startsWith(`${boot}:`)).map((start) => BigInt(start.split(':').at(-1)!));
    return ticks.length ? `${boot}:${ticks.reduce((a, b) => (a < b ? a : b))}` : before;
  }
  const booted = bootedAt((path) => readFileSync(path, 'utf8'));
  // A transition moves on to the successor: it began when it was created and may have been launched when last written.
  const first = Math.min(...rows.map((t) => Date.parse(t.created_at))), last = Math.max(...rows.map((t) => Date.parse(t.updated_at)));
  check(Number.isFinite(booted) && Number.isFinite(first) && Number.isFinite(last), 'The boot time or the time of the launch intent cannot be read', 4);
  if (last / 1000 < booted - CLOCK_MARGIN_S) return before;
  return `${boot}:${Math.max(0, Math.floor((first / 1000 - booted - CLOCK_MARGIN_S) * TICKS))}`;
}

function goneProcess(pid: unknown, start: unknown, what: string): void {
  if (!pid && !start) return;
  check(typeof pid === 'number' && typeof start === 'string' && positivelyGone(pid, start), `${what} (process ${String(pid)}) is running, or its end cannot be read`, 4);
}

/** Every generation of the record: its recorded processes, its unit and control group, and its inherited marker. */
export function proveGone(worker: Row, transitions: Row[], units: UnitHost, read?: (path: string) => string): void {
  goneProcess(worker.pid, worker.process_start, 'The recorded worker');
  check(transitions.some((t) => t.generation === worker.generation), 'The generation has no launch intent on record; nothing proves what it started', 4);
  for (const t of transitions) {
    const payload = JSON.parse(t.payload);
    goneProcess(t.bootstrap_pid, t.bootstrap_start, `The bootstrap of generation ${t.generation}`);
    goneProcess(payload.holder_pid, payload.holder_start, `The terminal holder of generation ${t.generation}`);
    goneProcess(payload.spawned_holder_pid, payload.spawned_holder_start, `The spawned holder of generation ${t.generation}`);
  }
  for (let generation = 1; generation <= worker.generation; generation++) {
    const unit = unitName(worker.id, generation), members = units.members(units.cgroup(unit)), { active } = units.show(unit);
    check(!members.length, `Processes are left in the unit of generation ${generation}: ${members.join(', ')}`, 4);
    check(['inactive', 'failed'].includes(active), `The unit of generation ${generation} is ${active || 'unknown'}`, 4);
    // A retry moves a launch's row on to the next generation. One whose own bootstrap is on no row is bounded by the
    // record's first launch intent, never by another generation's bootstrap, which may be younger than its processes.
    const own = transitions.filter((t) => t.generation === generation);
    const rows = own.some((t) => t.bootstrap_start) ? own : transitions.map((t): Row => ({ ...t, bootstrap_start: null })), start = born(rows);
    const pid = rows.find((t) => t.bootstrap_start === start)?.bootstrap_pid ?? 0;
    const scope = scanScope(scopeMarker(worker.id, generation), { pid, process_start: start }, '/proc', read, (other, ticks) => startedElsewhere(units, other, ticks));
    const marked = [...(scope.leader ? [pid] : []), ...scope.others];
    check(!marked.length, `Processes of generation ${generation} are still running: ${marked.join(', ')}`, 4);
    check(!scope.unknown.length, `Whether these processes belong to generation ${generation} cannot be read: ${scope.unknown.join(', ')}. After a restart of the machine nothing of it is left.`, 4);
  }
}

export interface RetiredHandoff { task: string; to: string }

export function hasPendingRetirementHandoff(s: Store, worker: Row): boolean {
  const context = JSON.parse(worker.context);
  return context.evidence_kind === SUPERVISED && (pendingBoundHandoffEvents(s, context.task_id).length > 0 || !!reassigned(s, worker, context.task_id));
}

/** T6781: the reassignment of the generation's own task, which takes effect when it is retired. */
function reassigned(s: Store, worker: Row, task: string): ReturnType<typeof pendingReassign> {
  const row = s.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(String(task).replace(/^T/, '')));
  return row?.owner === worker.role ? pendingReassign(s, row!) : undefined;
}

// Called only inside the retirement transaction after the exact generation is proven gone.
function finalizeRetirementHandoff(s: Store, worker: Row): RetiredHandoff | undefined {
  const context = JSON.parse(worker.context), task = context.task_id;
  if (context.evidence_kind !== SUPERVISED) return;
  const asked = reassigned(s, worker, task);
  if (asked) {
    check(!activeStop(s, [worker.role, s.requireActor()]), 'A STOP came while the generation was looked at', 4);
    // This generation's own brief, written with its ready: an earlier one's on the same checkout is no hand-over of this one.
    const open = pendingBoundHandoffEvents(s, task), brief = s.get('SELECT brief_id id FROM managed_transitions WHERE worker_id=? AND generation=? AND idempotency_key=?', worker.id, worker.generation, `ready-${worker.generation}`);
    const after = settleReassign(s, s.task(task), { retired_generation: worker.generation, worker_id: worker.id, note: brief?.id ? `Handed over by ${worker.role} in brief ${brief.id}` : `${worker.role}'s session is gone without a hand-over` })!;
    for (const prior of open) s.event('task-handoff', task, 'superseded', { pending_event: `E${prior.id}`, superseded_by: `E${asked.event}` });
    return { task, to: after.for_role ?? after.for_kind ?? 'any worker' };
  }
  const [pending, ...earlier] = pendingBoundHandoffEvents(s, task);
  if (!pending) return;
  check(!activeStop(s, [worker.role, s.requireActor()]), 'A STOP came while the generation was looked at', 4);
  const intent = JSON.parse(pending.detail), pendingEvent = `E${pending.id}`;
  const row = s.task(task);
  const prefix = `${task} pending handoff ${pendingEvent}`;
  const binding = s.get(`SELECT * FROM checkout_bindings WHERE workspace_id=? AND id=? AND released_at IS NULL`, s.ws, worker.binding_id);
  check(binding && binding.id === intent.binding_id && binding.task_id === row.id && binding.role === worker.role
    && binding.checkout_id === worker.checkout_id && binding.provider === worker.provider && binding.provider_session_id === worker.external_id,
    `${prefix}: the active checkout binding does not match the retired generation`, 4);
  check(pending.actor === worker.role && row.owner === worker.role && ['doing', 'review'].includes(row.status),
    `${prefix}: the task is no longer active work of ${worker.role}`, 4);
  check(row.version === intent.task_version,
    `${prefix}: task version changed from ${intent.task_version} to ${row.version}`, 4);
  check(s.get(`SELECT 1 FROM task_briefs WHERE workspace_id=? AND id=? AND digest=? AND task_id=? AND role=? AND binding_id=?
    AND json_extract(body, '$.observed.provider_session_id')=?`, s.ws, intent.brief_id, intent.brief_digest, row.id,
    worker.role, binding.id, worker.external_id), `${prefix}: its saved brief does not match the retired provider session`, 4);
  for (const prior of earlier) {
    const detail = JSON.parse(prior.detail);
    check(prior.actor === pending.actor && detail.binding_id === binding.id && detail.to === intent.to,
      `${prefix}: earlier pending handoff E${prior.id} names a different origin, binding or recipient; inspect and cancel the obsolete request`, 4);
  }
  const evidence = { pending_event: pendingEvent, brief_id: intent.brief_id, binding_id: binding.id, worker_id: worker.id, retired_generation: worker.generation, from: worker.role, to: intent.to };
  try {
    applyNamedHandoff(s, row, intent.to, text(intent.summary, 'handoff summary'), { context: intent.context }, evidence);
  } catch (error) {
    check(false, `${prefix}: ${(error as Error).message}`, 4);
  }
  s.event('task-handoff', task, 'finalized', evidence);
  for (const prior of earlier) {
    s.event('task-handoff', task, 'superseded', { pending_event: `E${prior.id}`, superseded_by: pendingEvent });
  }
  return { task, to: intent.to };
}

/** How long `supervise retire` waits for each supervisor lock before it refuses. */
export const RETIRE_WAIT_SECONDS = 10;

export interface RetireIo { log: (entry: Row) => void; units?: UnitHost; read?: (path: string) => string; lockWaitSeconds?: number }

/** A job is in the way. That passes by itself, so a caller that can wait looks again (T6554). */
export class JobInTheWay extends AppError {}
const noJob = (job: unknown, message: string): void => { if (job) throw new JobInTheWay(message, 4); };
/** T6554: the worker beside which a separate job does not count; none after a suspension was resumed. The controller asks the
 * same of the same transition, so a generation it let go is not refused here once it is gone. */
export function jobTarget(s: Store, w: Row): LifecycleJobTarget | undefined {
  const latest = s.get("SELECT json_extract(payload,'$.resumed_from_suspension') resumed FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY rowid DESC LIMIT 1", w.id, w.generation);
  return latest?.resumed ? undefined : { role: w.role, checkout: w.checkout_id, worker: w.id };
}

export function retireGeneration(s: Store, role: string, reason: string, io: RetireIo): Row {
  s.requireHuman(true); name(role); text(reason, 'reason', 2000);
  const policy = getSupervisorPolicy(s);
  check(policy, 'The workspace has no supervisor policy', 4);
  // Never beside a round of the service or a person at the controller. A round holds the lock for a moment, so a
  // person's command waits a few seconds for it (T4061, T4192); still busy then, the refusal names who has it open.
  const controller = acquireSupervisorLock(policy.controller_lock, 'exclusive', io.lockWaitSeconds ?? RETIRE_WAIT_SECONDS);
  try {
    const maintenance = acquireSupervisorLock(policy.maintenance_lock, 'exclusive', io.lockWaitSeconds ?? RETIRE_WAIT_SECONDS);
    try { return retireHeld(s, role, reason, io, [controller, maintenance]); } finally { maintenance.close(); }
  } finally { controller.close(); }
}

/**
 * The retirement itself, for a caller that holds both supervisor locks: a human's command above, or the service's
 * restart of a dead generation (T2425 slice 3), which proves the same things before it asks for a new start. `by`
 * says which in the event.
 */
export function retireHeld(s: Store, role: string, reason: string, io: RetireIo, locks: readonly [SupervisorLease, SupervisorLease], by?: string, also?: (handoff?: RetiredHandoff) => void): Row {
  const look = () => {
    const worker = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    check(worker, 'The role has no managed record', 4);
    return { worker, transitions: s.all('SELECT * FROM managed_transitions WHERE worker_id=? ORDER BY generation,rowid', worker.id) };
  };
  const seen = look();
  check([FIXTURE, SUPERVISED].includes(JSON.parse(seen.worker.context).evidence_kind), 'Only a supervised generation is retired here; an attended one has its own commands', 4);
  // Outside the transaction: asking the user manager and reading /proc take time that no other writer should wait.
  proveGone(seen.worker, seen.transitions, io.units ?? systemdUnits, io.read);
  let settings: Applied | undefined;
  const removed = s.tx(() => {
    for (const lease of locks) requireSupervisorLease(lease, 'exclusive');
    const { worker, transitions } = look();
    check(JSON.stringify({ worker, transitions }) === JSON.stringify(seen), 'The record changed while it was being looked at; ask again', 4);
    check(sessionsGone(s, role), 'The role has a live or unknown session', 4);
    noJob(s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running')", s.ws, role), 'The role has a job waiting or running');
    noJob(firstBusyJob(s, jobTarget(s, worker)), 'Running or unknown job inventory blocks worker retirement');
    for (const waiter of s.all('SELECT pid,process_start FROM supervisor_waiters WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role)) goneProcess(waiter.pid, waiter.process_start, 'A waiter of the role');
    if (by === 'restart') {
      const wake = s.get("SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
      if (wake?.action === 'opened') {
        const { session, thread } = JSON.parse(wake.detail);
        // The generation's checkout binding links the exact session row and provider thread.
        check(worker.provider === 'codex' && thread && thread === worker.external_id && Number.isSafeInteger(session) &&
          s.get(`SELECT 1 FROM checkout_bindings b JOIN sessions x ON x.id=b.session_row_id
            WHERE b.id=? AND b.workspace_id=? AND b.role=? AND b.provider='codex' AND b.provider_session_id=?
              AND x.id=? AND x.workspace_id=b.workspace_id AND x.role=b.role AND x.provider='codex' AND x.external_id=?`,
            worker.binding_id, s.ws, role, thread, session, thread),
          'Open waiter enrollment cannot be attributed to the dead generation', 4);
        s.event('wake-enrollment', role, 'closed', { epoch: wake.id, worker_id: worker.id, generation: worker.generation });
      }
    }
    const handoff = finalizeRetirementHandoff(s, worker);
    // No token hash and no payload: they are not for the record of what happened.
    const record = {
      worker_id: worker.id, generation: worker.generation, state: worker.state, pid: worker.pid, process_start: worker.process_start,
      binding_id: worker.binding_id, checkout_id: worker.checkout_id,
      transitions: transitions.map((t) => ({ id: t.id, generation: t.generation, state: t.state, bootstrap_pid: t.bootstrap_pid, bootstrap_start: t.bootstrap_start, reason: t.reason })),
    };
    s.run('DELETE FROM managed_transitions WHERE worker_id=?', worker.id);
    s.run('DELETE FROM managed_workers WHERE id=?', worker.id);
    // A new record counts its generations from 1 again: nothing of the old one's may answer for it.
    s.run('DELETE FROM supervisor_waiters WHERE workspace_id=? AND role=? AND generation>0', s.ws, role);
    s.run('DELETE FROM supervisor_pings WHERE workspace_id=? AND role=? AND generation>0', s.ws, role);
    if (worker.binding_id && s.run('UPDATE checkout_bindings SET released_at=? WHERE id=? AND released_at IS NULL', now(), worker.binding_id).changes) s.event('checkout-binding', worker.binding_id, 'released', {});
    const asked = openStart(s, role);
    if (asked) s.event(START, role, 'refused', { request: asked.id, reason: 'A human retired the record' });
    if (blockedRole(s, role)) s.event('supervisor-replace', role, 'cleared', { reason });
    // Also the role's last step now, so that a replacement begun and never answered is no longer one.
    s.event('supervisor-replace', role, 'retired', { reason, ...(by ? { by } : {}), ...record });
    // T4672: before the caller's writes, so that the next task is picked for the model the next start has.
    settings = applyNext(s, role, { worker_id: worker.id, retired_generation: worker.generation });
    // The caller's own writes, in the same transaction: a restart's new request is never lost between the two (T2425).
    also?.(handoff);
    upkeepDone(s, 'supervise retire', [role]);
    return { ...record, ...(handoff ? { handoff } : {}) };
  });
  const entry = { event: 'retired', role, worker_id: removed.worker_id, generation: removed.generation, state: removed.state, ...(removed.handoff ? { handoff: removed.handoff } : {}), ...(by ? { by } : {}), ...(settings ? { settings: { from: settings.from, to: settings.to } } : {}) };
  io.log(entry);
  return { ...entry, reason };
}
