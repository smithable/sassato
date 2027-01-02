// A cooperative idle shutdown applies only to the generation that has finished or transferred its work.
// T4227: for a role in placement_roles a generation that holds nothing is idle whatever its launch task is, and a request
// it withdrew lets a new one go out an hour later. Every other guard stays, for every role.
import type { Row, Store } from './storage.js';
import { coordinators, underWorkers, workspaceSettings } from './workspace-settings.js';
import { terminal } from './tasks.js';
import { send } from './coordination.js';
import { awaitedBy } from './effort-change.js';
import { openStart } from './supervisor-start.js';
import { readHeld } from './supervisor-reads.js';
import { WAITING_TASK_SQL } from './task-readiness.js';
import { now } from './errors.js';
import { activeStop } from './control.js';
import { firstIdFrom } from './log-search.js';

/** After a request the worker withdrew, a new one waits this long (T4227). */
export const IDLE_RETRY_MS = 3_600_000;
/** Idle is what it holds, not its launch task: a role in placement_roles, or a name under the workers setting (T4727). */
const placed = (s: Store, role: string): boolean => underWorkers(s, role) || !!workspaceSettings(s).placement_roles?.includes(role);

export function idleRequest(s: Store, w: Row): Row | undefined {
  return s.get(`SELECT e.id,json_extract(e.detail,'$.message') message FROM events e
    WHERE e.workspace_id=? AND e.entity='supervisor-idle' AND e.entity_id=? AND e.action='requested'
      AND json_extract(e.detail,'$.worker_id')=? AND json_extract(e.detail,'$.generation')=?
      AND NOT EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=e.workspace_id AND x.entity='message'
        AND x.entity_id=json_extract(e.detail,'$.message') AND x.action='handover-withdrawn')
    ORDER BY e.id DESC LIMIT 1`, s.ws,w.role,w.id,w.generation);
}

/** The event in which this generation wrote ready, or null while it has not: mail sent after it waits for the next generation (T6609). */
export function readyEvent(s: Store, w: Row): number | null {
  if (!['ready', 'retiring'].includes(w.state)) return null;
  return s.get(`SELECT e.id FROM events e JOIN managed_transitions t ON t.id=e.entity_id
    WHERE e.workspace_id=? AND e.entity='managed-transition' AND e.action='supervised-ready' AND t.worker_id=? AND t.generation=?
      AND json_extract(e.detail,'$.generation')=t.generation ORDER BY e.id DESC LIMIT 1`, s.ws, w.id, w.generation)?.id ?? null;
}

/** Why the generation is not idle, or undefined when it is: the guards of a cooperative finish, in order. */
/** T4155: the task was handed off to a kind and the role has not taken it since; another slot's claim or hold since then
 * keeps the handoff. A release alone writes no handoff and does not count. */
function gaveToKind(s: Store, task: string, role: string): boolean {
  const handed = s.get(`SELECT id FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='handed-off'
    AND json_type(detail,'$.after.for_kind')='text' ORDER BY id DESC LIMIT 1`, s.ws, task);
  return !!handed && !s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>?
    AND json_extract(detail,'$.after.owner')=? LIMIT 1`, s.ws, task, handed.id, role);
}

/** `ready`: asked in the write in which the generation declares ready to end (T6719). */
export function idleBlocker(s: Store, w: Row, ready?: boolean): string | undefined {
  return notListed(s, w.role) ?? workBlocker(s, w, ready);
}
function notListed(s: Store, role: string): string | undefined {
  // T4728: the one session that may run long is never ended at a task boundary, whatever list it is in; a hand-over replaces it.
  if (coordinators(workspaceSettings(s).orchestrator).includes(role)) return 'the orchestrator and the coordinators run long';
  if (!underWorkers(s, role) && !workspaceSettings(s).finish_roles?.includes(role)) return 'not in finish_roles';
  return undefined;
}

/**
 * T5980: a generation asked to hand over by somebody else than the supervisor, whose name a human lets finish and which
 * has no task or read left: a successor would start on a task that is done, so its ready is the end the supervisor's own
 * request asks for. One with a start asked for is replaced as before.
 */
export function endsAtReady(s: Store, w: Row): boolean {
  return w.state === 'running' && !idleRequest(s, w) && !notListed(s, w.role) && !tasksLeft(s, w, true)
    && !(placed(s, w.role) && openStart(s, w.role));
}
/** Written in the transaction of ready: from there on it is a finish the supervisor asked for, but for the mail. */
export function endAtReady(s: Store, w: Row): void {
  if (endsAtReady(s, w)) s.event('supervisor-idle', w.role, 'requested', { worker_id: w.id, generation: w.generation, message: null, at_ready: true });
}

/** The mail that keeps the generation: sent to it, read or not, and not acknowledged. T6609: a generation that wrote ready
 * can acknowledge nothing more, and mail sent after that is the next generation's. */
const keptBy = (s: Store, w: Row): string[] => s.all(`SELECT r.message_id id FROM receipts r WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND NOT EXISTS (SELECT 1 FROM events e
    WHERE e.workspace_id=r.workspace_id AND e.entity='message' AND e.entity_id='M'||r.message_id AND e.action='sent' AND e.id>?) ORDER BY r.message_id`, s.ws, w.role, readyEvent(s, w)).map((r) => `M${r.id}`);
const NAMED = 20;
const some = (ids: string[]): string => `${ids.slice(0, NAMED).join(' ')}${ids.length > NAMED ? ` and ${ids.length - NAMED} more` : ''}`;

/** What keeps a generation that has no task and no read left, or undefined: it is busy, or nothing keeps it (T4844). */
export const keptIdle = (s: Store, w: Row): string | undefined => tasksLeft(s, w) ? undefined : workBlocker(s, w);

/** How long a generation with no work may leave its mail before it is told. */
export const MAIL_KEEPS_MS = 10 * 60_000;
/**
 * T4844: a generation that could be asked to finish, but for mail it has not acknowledged, is told once which mail that is.
 * Without it the worker waits for work, the supervisor waits for the worker, and its place is taken all the while. Not while
 * it still writes, nor within ten minutes of the newest of that mail.
 */
export function tellKept(s: Store, at: number): { role: string; mail: string[] }[] {
  const told: { role: string; mail: string[] }[] = [];
  for (const w of s.all("SELECT * FROM managed_workers WHERE workspace_id=? AND state='running' ORDER BY role", s.ws)) {
    if (notListed(s, w.role) || tasksLeft(s, w) || activeStop(s, [w.role])) continue;
    const mail = keptBy(s, w), since = new Date(at - MAIL_KEEPS_MS).toISOString();
    if (!mail.length || s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running') LIMIT 1", s.ws, w.role)
      || s.get('SELECT 1 FROM messages WHERE workspace_id=? AND id=? AND created_at>?', s.ws, Number(mail.at(-1)!.slice(1)), since)
      || s.get('SELECT 1 FROM events WHERE workspace_id=? AND id>=? AND actor=? AND created_at>? LIMIT 1', s.ws, firstIdFrom(s, since), w.role, since)
      || s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id=? AND action='mail-told' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? LIMIT 1`, s.ws, w.role, w.id, w.generation)) continue;
    const sent = send(s, [w.role], `You hold no task, and mail you have not acknowledged keeps you from ending and your place from other work: ${some(mail)}. Handle what is left of it, then acknowledge it and this mail: sassato ack M1 M2 (sassato inbox lists it). This is said once.`, { urgent: true });
    s.event('supervisor-idle', w.role, 'mail-told', { worker_id: w.id, generation: w.generation, message: sent.id, mail: mail.length });
    told.push({ role: String(w.role), mail });
  }
  return told;
}

/** The same guards without the human's list: what the generation still has to do. */
export function workBlocker(s: Store, w: Row, ready?: boolean): string | undefined {
  const left = tasksLeft(s, w, ready);
  if (left) return left;
  const mail = keptBy(s, w);
  if (mail.length) return `has mail not done: ${some(mail)}`;
  if (s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running') LIMIT 1", s.ws,w.role)) return 'has a job waiting or running';
  if (placed(s, w.role) && openStart(s, w.role)) return 'has a start asked for';
  const next = ready ? undefined : awaitedBy(s, w.role, Date.now());
  if (next) return `waits for another effort to take ${next}`;
  return undefined;
}
/** Of those guards, the tasks and reads. */
function tasksLeft(s: Store, w: Row, ready?: boolean): string | undefined {
  const context = JSON.parse(w.context);
  if (context.evidence_kind !== 'supervised') return 'not a supervised generation';
  // T4727: a reader never owned its launch task, so that task says nothing of what it still has to do.
  if (!placed(s, w.role) && !context.read) {
    const launch = s.task(context.task_id);
    // A handoff moves both fields. A blocker, a pending handoff or a release alone does not.
    const transferred = launch.owner && launch.owner !== w.role && launch.for_role === launch.owner
      // T4155: handed back to its kind by this role, whoever claims or holds it since; a release alone does not count.
      || launch.owner !== w.role && launch.for_role !== w.role && gaveToKind(s, `T${launch.id}`, w.role);
    if (!terminal(launch) && !transferred) return `its launch task ${context.task_id} is not finished`;
  }
  // T3779: parked work keeps the generation, as any other task of its own not done or dropped does. T4727: not for a name
  // under the workers setting, whose task boundary is a task merged, parked or done; the task stays the name's. T6822: nor
  // does an open task that cannot be started yet.
  const named = underWorkers(s, w.role), parked = named ? 'blocked' : 'done';
  const held = s.get("SELECT id,status FROM tasks WHERE workspace_id=? AND (owner=? OR (owner IS NULL AND for_role=?)) AND status IN ('open','doing','review','blocked') AND status!=?" + (named ? ` AND NOT ${WAITING_TASK_SQL}` : '') + ' ORDER BY +id LIMIT 1', s.ws,w.role,w.role,parked,...(named ? [now()] : []));
  if (held) return `holds T${held.id} (${held.status})`;
  const read = readHeld(s, w.role, ready);
  if (read) return `has the read of ${read} to give`;
  return undefined;
}

export function idleWorkFinished(s: Store, w: Row): boolean {
  return !idleBlocker(s, w);
}

export function requestIdleShutdown(s: Store, w: Row): void {
  if (w.state !== 'running' || idleAlreadyAsked(s,w) || !idleWorkFinished(s,w)) return;
  const mail = send(s,[w.role],'Your assigned work is complete. Check for new work, save your checkpoint and declare ready for idle shutdown. If work arrived, finish it first.',{handover:true});
  s.event('supervisor-idle',w.role,'requested',{worker_id:w.id,generation:w.generation,message:mail.id});
}

export function idleAlreadyAsked(s: Store, w: Row, now = Date.now()): boolean {
  const asked = s.get("SELECT id,created_at,detail FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id=? AND action='requested' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1", s.ws,w.role,w.id,w.generation);
  if (!asked || !placed(s, w.role)) return !!asked;
  // A placement role: the latest request counts until it is withdrawn, and for an hour after.
  const withdrawn = s.get("SELECT created_at FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='handover-withdrawn' ORDER BY id DESC LIMIT 1", s.ws, JSON.parse(asked.detail).message);
  return !withdrawn || now - Date.parse(withdrawn.created_at) < IDLE_RETRY_MS;
}
