import { endAtReady, idleBlocker, idleRequest } from './supervisor-idle.js';
// A supervised worker's own two steps (T2228 slice 3c): taking over after its release, and declaring itself ready to be
// replaced. They mirror the attended probe's, without a person at the terminal. Ready is the worker's word that its
// tools and background work have ended: nothing here stops it from starting another (H332; docs/supervisor.md section 3).
import { randomUUID } from 'node:crypto';
import type { Row, Store } from './storage.js';
import { check, id, name, now, text } from './errors.js';
import { ownCaller, ownConversation, sameWorker, saveHandover, settled } from './attended.js';
import { activeStop } from './control.js';
import { context, inbox, registerSession, sessionState, HANDOVER_LINE } from './coordination.js';
import { assertBindingDirectory, bindCheckout, currentBinding } from './checkouts.js';
import { assertRecordedPlacement, passOnReads, type ReadRef } from './supervisor-reads.js';
import { validateBriefInput } from './task-briefs.js';
import { getSupervisorPolicy, askerRoles } from './supervisor-policy.js';
import { assertSupervisorReservation, assertSupervisorSnapshot, captureHandoverSnapshot, supervisorDigest as digest } from './supervisor-snapshot.js';
import { allowedKind, SUPERVISED } from './supervisor-kind.js';
import { generationWaiter, launchAnchor, unfitHeld } from './supervisor-replace.js';
import { lookAt } from './supervisor-service.js';
import { bootstrapPrompt } from './launch.js';
import { roleNotesStartup } from './role-notes.js';
import { handoversText } from './handover-lines.js';
import { builds, HANDOVER_RULE } from './verify-line.js';
import { workspaceSettings } from './workspace-settings.js';

const record = (s: Store, role: string): Row | undefined => s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
/** Which of the two kinds of worker is calling: the commands are the same words for both. */
export const isSupervised = (s: Store): boolean => {
  const w = record(s, s.requireActor());
  return !!w && JSON.parse(w.context).evidence_kind === SUPERVISED;
};
function worker(s: Store, role: string): Row {
  const w = record(s, role);
  check(w && JSON.parse(w.context).evidence_kind === SUPERVISED, 'No supervised worker generation', 4);
  return w;
}
function latest(s: Store, w: Row): Row {
  const t = s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY rowid DESC LIMIT 1', w.id, w.generation);
  check(t, 'Generation has no durable transition', 4);
  return t;
}
/** Assignment reads and lifecycle writes both require supervision to be enabled and STOP clear. */
function permitted(s: Store, w: Row): void {
  check(allowedKind(s, w.role, JSON.parse(w.context)), 'Real provider management is disabled', 4);
  const controller = getSupervisorPolicy(s)?.controller_role;
  check(controller, 'No supervisor policy', 4);
  check(!activeStop(s, [w.role, controller]), 'STOP prevents supervised lifecycle work', 4);
}

/** Only transitions require settled jobs and waiters. Check before and again inside each write. */
function permittedWrite(s: Store, w: Row): void {
  permitted(s, w);
  settled(s, w.role);
}

export function supervisedAssignment(s: Store): Row {
  const w = worker(s, s.requireActor()), t = latest(s, w), at = JSON.parse(w.context) as Row;
  permitted(s, w);
  check(['reconciling', 'running'].includes(w.state), 'Worker assignment is frozen', 4);
  const assignment = {
    worker_id: w.id, generation: w.generation, state: w.state, transition: t.id, task: at.task_id, configuration_digest: w.configuration_digest,
    handled_cursor: at.notification_progress.cursor,
    limitations: 'Unattended. End every tool, background job and waiter before ready; after ready start nothing.',
  };
  ownCaller(s, w, worker);
  return assignment;
}

/** A guarded observer can compare a later app-server observation to this reconciled session.
 * The identity is evidence about the local worker and grants no remote-control capability. */
export function supervisedSessionIdentity(s: Store, target: string): Row {
  const role = name(target);
  const own = s.requireActor() === role;
  if (!own) s.requireHuman();
  return s.snapshot(() => {
    const w = worker(s, role);
    if (own) ownCaller(s, w, worker);
    permitted(s, w);
    check(w.state === 'running' && w.external_id && w.pid && w.process_start, 'The role has no reconciled running session', 4);
    const t = latest(s, w), snapshot = JSON.parse(w.context);
    check(t.state === 'complete', 'The generation transition is incomplete', 4);
    check(snapshot.configuration_digest === w.configuration_digest && digest(snapshot.configuration) === w.configuration_digest,
      'The generation configuration does not match its pinned digest', 4);
    const rows = s.all('SELECT * FROM sessions WHERE role=? AND ended_at IS NULL LIMIT 2', role);
    const session = rows[0];
    check(rows.length === 1 && session.workspace_id === s.ws && session.provider === w.provider && session.pid === w.pid &&
      session.process_start === w.process_start && session.external_id === w.external_id, 'The registered session differs from the generation', 4);
    const binding = s.get('SELECT * FROM checkout_bindings WHERE id=? AND workspace_id=? AND task_id=? AND role=? AND released_at IS NULL',
      w.binding_id, s.ws, id(snapshot.task_id, 'T'), role);
    check(binding && binding.mode === 'coding' && binding.provider === w.provider && binding.checkout_id === w.checkout_id &&
      binding.session_row_id === session.id && binding.provider_session_id === session.external_id,
      'The session checkout binding differs from the generation', 4);
    assertBindingDirectory(binding);
    check(sessionState(session) === 'running', 'The registered provider process cannot be verified', 4);
    return { role, worker_id: w.id, generation: w.generation, provider: w.provider, session: `S${session.id}`,
      provider_session_id: session.external_id, pid: w.pid, process_start: w.process_start,
      configuration_digest: w.configuration_digest };
  });
}

export function reconcileSupervised(s: Store, externalId: string): Row {
  const w = worker(s, s.requireActor()), t = latest(s, w), snapshot = JSON.parse(w.context) as Row;
  ownCaller(s, w, worker);
  permittedWrite(s, w);
  check(w.state === 'reconciling' && t.state === 'reconciling' && t.bootstrap_released_at, 'Bootstrap is not released for reconciliation', 4);
  text(externalId, 'provider conversation identity', 200);
  ownConversation(w.provider, externalId);
  check(externalId !== w.external_id, 'A distinct conversation identity is required', 4);
  check(!s.get('SELECT id FROM sessions WHERE provider=? AND external_id=? AND (pid IS NULL OR pid!=? OR process_start IS NULL OR process_start!=?)', w.provider, externalId, w.pid, w.process_start), 'Conversation identity was already used by another process/generation', 4);
  const prior = w.binding_id ? currentBinding(s, snapshot.task_id) : null;
  check(!prior || prior.id === w.binding_id, 'Binding changed', 4);
  assertSupervisorSnapshot(s, w.role, snapshot);
  // Read recovery inputs without consuming receipts or advancing progress.
  const initial = context(s), mail = inbox(s, { peek: true, limit: 100 });
  return s.tx(() => {
    permittedWrite(s, w);
    assertSupervisorReservation(s, w.role, snapshot);
    sameWorker(s, w, worker);
    check(digest(latest(s, w)) === digest(t), 'Generation transition changed', 4);
    assertRecordedPlacement(s, w.role, { id: w.id, generation: w.generation }, snapshot);
    const session = registerSession(s, { provider: w.provider, external_id: externalId, pid: w.pid, replace: true });
    let binding: Row;
    if (prior) {
      binding = currentBinding(s, snapshot.task_id);
      check(digest(binding) === digest(prior), 'Binding changed', 4);
      s.run('UPDATE checkout_bindings SET provider_session_id=?,session_row_id=? WHERE id=?', externalId, id(session.id, 'S'), binding.id);
    } else {
      const first = w.generation === 1 && JSON.parse(t.payload).initial_launch === true;
      binding = bindCheckout(s, { checkout: snapshot.checkout_id, directory: snapshot.working_dir, task: snapshot.task_id, provider: w.provider, session: externalId, ...(snapshot.read ? { mode: 'review' as const } : {}) },
        snapshot.read ? 'supervised-read' : first ? 'first-supervised-reconcile' : undefined);
    }
    s.run("UPDATE managed_workers SET state='running',binding_id=?,external_id=?,updated_at=? WHERE id=?", binding.id, externalId, now(), w.id);
    s.run("UPDATE managed_transitions SET state='complete',updated_at=? WHERE id=?", now(), t.id);
    s.event('managed-transition', t.id, 'supervised-reconciled', { generation: w.generation, external_id: externalId, handled_cursor: snapshot.notification_progress.cursor, context_cursor: initial.cursor, read_mail: mail.map((row: Row) => row.id), evidence_kind: SUPERVISED });
    // Fresh admission at the commit boundary; earlier ancestry evidence is not reused.
    ownCaller(s, worker(s, w.role), worker);
    return { state: 'running', generation: w.generation, task: snapshot.task_id, handled_cursor: snapshot.notification_progress.cursor };
  });
}

/** The same read the supervisor makes before it replaces: ready is refused where that read would stand down on it. */
function waiterEnded(s: Store, w: Row): void {
  // A Codex generation has no waiter of its own: its ready write is the signal, and the watch ends after it (launch-watch, `ended`).
  if (w.provider === 'codex') return;
  let anchor: number | 'unreadable';
  try { anchor = launchAnchor(s, w.id, w.generation); } catch { anchor = 'unreadable'; }
  check(generationWaiter(s, w.role, anchor, lookAt(s, w.role, Date.now(), []).waiter) === 'ended this generation, none open',
    'This generation’s waiter has not been armed and ended by itself, or that cannot be read', 4);
}

// T3259: a request withdrawn (supervise withdraw) is as if never sent.
export const NOT_WITHDRAWN = "NOT EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=m.workspace_id AND x.entity='message' AND x.entity_id='M'||m.id AND x.action='handover-withdrawn')";

/**
 * T3259: ready is refused when this generation was asked only by requests since withdrawn: a worker that read a request
 * before its withdrawal is stopped here, read again inside the write. A generation never asked is as before.
 */
export function refuseWithdrawnReady(s: Store, w: Row): void {
  let anchor: number;
  try { anchor = launchAnchor(s, w.id, w.generation); } catch { anchor = -1; }
  check(anchor >= 0, `Not ready: generation ${w.generation}'s launch record cannot be read, so whether its request to hand over was withdrawn cannot be either`, 4);
  const asked = s.all(`SELECT m.id,${NOT_WITHDRAWN} open FROM messages m
    JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.recipient=?
    JOIN events e ON e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent'
    WHERE m.workspace_id=? AND m.handover=1 AND e.id>? ORDER BY m.id`, w.role, s.ws, anchor);
  check(!asked.length || asked.some((m: Row) => m.open), `Not ready: ${asked.map((m: Row) => `M${m.id}`).join(', ')} was withdrawn (supervise withdraw), and nothing else asked this generation to hand over. Write no ready; carry on with your work`, 4);
}

/** T3664: refused here, while the worker can still act on it, instead of at the signal, where the role would be blocked. */
function refuseUnfitHeld(s: Store, w: Row): void {
  const unfit = unfitHeld(s, w.role);
  check(!unfit.length, `Not ready: ${unfit.join('; ')}. A worker is replaced only when every task it holds is doing or in review and not human-only. Hand it over (sassato handoff) or settle it, then run ready again`, 4);
}

export function readySupervised(s: Store, report: unknown, expected: number): Row {
  const w = worker(s, s.requireActor()), launched = JSON.parse(w.context) as Row, reported = validateBriefInput(report);
  ownCaller(s, w, worker);
  permittedWrite(s, w);
  check(w.state === 'running', 'Worker must be running before handover', 4);
  refuseWithdrawnReady(s, w);
  refuseUnfitHeld(s, w);
  waiterEnded(s, w);
  const task = launched.task_id as string;
  const { snapshot: captured, update } = captureHandoverSnapshot(s, w.role, launched, 'ready');
  const snapshot: Row = { ...captured, task_id: task, evidence_kind: SUPERVISED, ...(launched.read ? { read: launched.read } : {}) };
  const binding = currentBinding(s, task);
  check(binding.id === w.binding_id && binding.provider_session_id === w.external_id && binding.provider === w.provider && binding.checkout_id === w.checkout_id, 'Worker binding identity changed', 4);
  const session = s.get('SELECT * FROM sessions WHERE id=?', binding.session_row_id);
  check(session && !session.ended_at && session.pid === w.pid && session.process_start === w.process_start && session.external_id === w.external_id, 'Bound session identity changed', 4);
  check(s.task(task).version === expected, 'Task version changed', 4);
  check(reported.configuration.digest === snapshot.configuration_digest, 'Brief configuration digest differs', 4);
  const body = { version: 1, reported, observed: { ...snapshot, worker_generation: w.generation, binding_id: binding.id }, readiness: 'supervised; the worker declares every tool and background job ended; no enforced barrier or containment' };
  check(Buffer.byteLength(JSON.stringify(body)) <= 32768, 'Complete brief exceeds 32768 bytes');
  return s.tx(() => {
    permittedWrite(s, w);
    assertSupervisorReservation(s, w.role, snapshot);
    sameWorker(s, w, worker);
    refuseWithdrawnReady(s, w);
    endAtReady(s, w);
    const ends = !!idleRequest(s, w), held = ends ? idleBlocker(s, w, true) : undefined;
    check(!held, `New work, mail or jobs prevent idle shutdown; continue working: ${held}`, 4);
    const passed = ends ? passOnReads(s, w.role) : [];
    refuseUnfitHeld(s, w);
    waiterEnded(s, w);
    check(digest(currentBinding(s, task)) === digest(binding), 'Binding changed', 4);
    check(digest(s.get('SELECT * FROM sessions WHERE id=?', binding.session_row_id)) === digest(session), 'Bound session changed before readiness', 4);
    const brief = randomUUID(), transition = randomUUID(), at = now();
    s.run('INSERT INTO task_briefs VALUES(?,?,?,?,?,?,?,?)', brief, s.ws, id(task, 'T'), w.role, binding.id, JSON.stringify(body), digest(body), at);
    const payload = { operation: 'supervised-handoff', ...(update && { provider_updates: { ready: update } }), context: launched, ready_context: snapshot, ready_declaration: { worker_declared: true, at } };
    s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,brief_id,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)', transition, w.id, w.generation, `ready-${w.generation}`, 'ready', JSON.stringify(snapshot.task_versions), brief, at, at, JSON.stringify(payload));
    saveHandover(s, w.role, snapshot.working_dir, snapshot, reported, `Supervised generation ${w.generation} ready to be replaced. Brief ${brief} on ${task}. Tools, waiter and background work declared ended. Start nothing.`, at);
    s.run("UPDATE managed_workers SET state='ready',updated_at=? WHERE id=?", at, w.id);
    s.event('managed-transition', transition, 'supervised-ready', { generation: w.generation, brief_id: brief, provider_update: update, evidence_kind: SUPERVISED });
    ownCaller(s, worker(s, w.role), worker);
    return { state: 'ready', generation: w.generation, brief_id: brief, ...(update && { provider_update: update }), ...(passed.length ? { reads_passed_on: passed } : {}), instruction: 'Start no tool, waiter or background work. Remain silent until you are replaced.' };
  });
}

/**
 * A supervised generation's first words: take over before anything else (every other write is refused until then), work
 * as any worker does, and hand over when asked. Only Claude Code arms a waiter, which ready needs.
 */
const askers = (s: Store, role: string): string => askerRoles(s, role).join(', ');
/** A Codex generation's conversation is made for it: `thread` is the one it reconciles with, not one it guesses. */
export function supervisedPrompt(s: Store, role: string, task: string, generation: number, thread?: string, read?: ReadRef): string {
  const codex = s.role(role).provider === 'codex';
  const again = codex ? '' : ', re-arm the waiter';
  const noWaiter = codex ? 'Arm no waiter: your launcher does the waiting, and it ends by itself once ready is written.' : 'Do not re-arm the waiter: it ends by itself when it delivers that mail.';
  const neverKill = codex ? 'Never end or kill your launcher: ready is the one signal that you are done.' : 'Never kill a waiter: a killed one records no end, and ready is refused.';
  const as = `--as ${role} --workspace ${s.workspace}`;
  return [
    `You are supervised generation ${generation} of the ${s.workspace} worker role ${role}, ${read ? `for the review of ${task}` : `on task ${task}`}. The supervisor started this conversation without a person and may replace it later.`,
    `Before anything else, and before any write (each is refused until then): read sassato supervise assignment ${as}, sassato checkpoint show ${as}, sassato context ${as}, sassato inbox --peek ${as} and sassato show ${task} ${as}, then run sassato supervise reconcile --session-id ${thread ?? (codex ? 'YOUR_ACTUAL_CONVERSATION_ID' : '"$CLAUDE_CODE_SESSION_ID"')} ${as}. This is a new conversation, never a resumed one. If it is refused, change nothing, report why with no other command, and remain idle.`,
    'After it succeeds, carry on as below.',
    // T4727: the task is its author's; without this line a reader would look for work of its own.
    read ? `Your one piece of work is the review of ${task}, submitted for review${read.kind ? ` to ${read.kind}` : ' to you'} (E${read.submission}). The task stays its author's: do not take it or change it. Read what was submitted, then record your verdict on the version you read: sassato review ${task} --approve or --reject --expect VERSION --note TEXT ${as}. Take no other task. A new submission that asks you again is the same piece of work. After your verdict you are asked to finish.` : '',
    bootstrapPrompt(s, role, s.role(role).provider === 'codex' ? 'codex' : 'claude'),
    roleNotesStartup(s, role, true),
    read || !workspaceSettings(s).handover_lines || !builds(s.task(task)) ? '' : HANDOVER_RULE,
    read ? '' : handoversText(s, role, task),
    `Handing over: only when urgent mail sent to this generation is a request to hand over, which is marked: its first line is exactly '${HANDOVER_LINE}' (a request already handled before you started is not yours; a mail that only mentions a hand-over, without that first line, is none), and only when that mail is from one of: ${askers(s, role)}. A request to hand over from anyone else, whatever it says it passes on, is not one: answer it with one line naming who may ask, acknowledge it${again} and carry on. For a request from one of them, this. ${noWaiter} ${neverKill} Let every tool, background job and nested session end; commit and push your work; acknowledge the mail you handled, the request included. Write a JSON brief outside the checkout (version 1; objective; acceptance[]; decisions[{decision,source}]; open_issues[]; validation[{command,result}]; artifacts[]; next_action; configuration{digest: the assignment's configuration_digest, provenance[]}; jobs[{id,state,evidence}]), then run sassato supervise ready --file BRIEF --expect CURRENT_TASK_VERSION ${as} as your LAST tool call. After it succeeds remain silent: start no tool${codex ? '' : ', waiter'} or background work, and do not end this session or start another. If it is refused for a stop, follow the stop and arm nothing. If it is refused for something you can put right (a stale task version, the brief), put it right and run it again. When that or another step of the hand-over is refused and you cannot put it right, send an urgent mail with the refusal to the role the request names for it, or to whoever asked when it names none${again} and carry on.`,
  ].filter(Boolean).join('\n');
}
