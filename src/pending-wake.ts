// Enrollment and delivery are separate generations. A fresh enrollment invalidates the old
// observer without advancing the worker's notification cursor. Only the launcher owns enrollment.
import { callerBinding, claimKindMail, offersStanding, type Binding as KindBinding } from './kind-mail.js';
import { currentPing, deliverPing, noticeBody, showPing } from './supervisor-notices.js';
import { activeStop, stopStatus } from './control.js';
import { assertOrdinaryLaunchAllowed, assertManagedThreadOwn, type ManagedWatchGrant } from './launch-admission.js';
import { check } from './errors.js';
import { kindRefusal } from './kinds.js';
import { getNotificationProgress, saveNotificationProgress, type NotificationProgress } from './notification-progress.js';
import type { Store } from './storage.js';
import type { WaitResult } from './mail-wait.js';
import { workspaceSettings } from './workspace-settings.js';

interface Binding { session: number; thread: string }
interface Pending { epoch: number; progress: NotificationProgress; result: WaitResult }
const latest = (s: Store, entity: string) => s.get(
  'SELECT id,action,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1',
  s.ws, entity, s.requireActor());

function bound(s: Store, binding: Binding, grant?: ManagedWatchGrant): void {
  const role = s.requireActor();
  // Opening an enrollment on a managed role needs the supervisor's grant; every later use only the worker's own thread.
  if (grant) assertOrdinaryLaunchAllowed(s, role, grant); else assertManagedThreadOwn(s, role, binding.thread);
  const row = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1', s.ws, role);
  check(row && !row.ended_at && row.id === binding.session && row.provider === 'codex' && binding.thread &&
    row.external_id === binding.thread, 'Codex wake session binding changed', 4);
}

export function pendingStop(s: Store): WaitResult | undefined {
  const role = s.requireActor();
  const request = stopStatus(s,[role])[0];
  const stop = request ? { id: request.id } : activeStop(s,[role]) ? { file: workspaceSettings(s).stop_file } : null;
  if (stop) return { role, reason: 'stop', cursor: getNotificationProgress(s)?.cursor ?? 0, stop };
}

/** Latch an observed file stop for the enrolled caller, even if the file is later removed. */
export function workerStop(s: Store, thread: string | undefined): WaitResult | undefined {
  const stop=pendingStop(s);
  if (stop?.stop?.file) {
    const row=latest(s,'wake-enrollment');
    if (row?.action==='opened' && JSON.parse(row.detail).thread===thread)
      closePendingWake(s,row.id);
  }
  return stop;
}

export function enrollPendingWake(s: Store, binding: Binding, grant?: ManagedWatchGrant): number {
  return s.tx(() => {
    assertOrdinaryLaunchAllowed(s, s.requireActor(), grant);
    check(!grant||grant.thread===binding.thread,'The watch is for a thread the grant does not name',4);
    bound(s,binding,grant);
    check(!pendingStop(s),'STOP prevents waiter enrollment',4);
    const previous = latest(s,'wake-enrollment');
    check(!previous || previous.action === 'closed','Close the existing waiter enrollment before replacing it',4);
    // T4245: the generation (or session) this enrollment wakes; offered kind mail is claimed only for that one.
    return s.event('wake-enrollment',s.requireActor(),'opened',{...binding,stopGeneration:lastStop(s),target:enrollmentTarget(s,binding,grant)});
  });
}

function enrollmentTarget(s: Store, binding: Binding, grant?: ManagedWatchGrant): KindBinding | null {
  const role = s.requireActor();
  if (grant) {
    const w = s.get('SELECT id FROM managed_workers WHERE workspace_id=? AND role=? AND generation=?', s.ws, role, grant.generation);
    return w ? { worker_id: String(w.id), generation: grant.generation } : null;
  }
  if (s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)) return null;
  const row = s.get('SELECT started_at FROM sessions WHERE workspace_id=? AND id=? AND role=?', s.ws, binding.session, role);
  return row ? { session_started: String(row.started_at) } : null;
}

/**
 * Claims the kind mail a staged wake offers, inside wake --pending's writer transaction, for the enrollment's own target
 * only: the caller must prove that generation (or be that session). Offers claimed become ordinary mail entries; the rest
 * leave the digest without their text being read.
 */
export function claimOffers(s: Store, epoch: number, result: WaitResult): string[] {
  const entries = result.digest?.entries ?? [];
  const offers = entries.filter(entry => entry.kind === 'kind-mail').map(entry => entry.id);
  if (!offers.length) return [];
  const role = s.requireActor();
  const row = latest(s,'wake-enrollment');
  check(row?.id === epoch && row.action === 'opened','Waiter enrollment changed',4);
  const target: KindBinding | null = JSON.parse(row.detail).target ?? null;
  const binding = callerBinding(s, role);
  const same = !!target && !!binding && target.worker_id === binding.worker_id && target.generation === binding.generation && target.session_started === binding.session_started;
  const claimed = new Set(same ? claimKindMail(s, role, { only: offers.map(id => Number(id.slice(1))), binding }).map(c => String(c.message)) : []);
  result.digest!.entries = entries.filter(entry => entry.kind !== 'kind-mail' || claimed.has(entry.id))
    .map(entry => entry.kind === 'kind-mail' ? { ...entry, kind: 'mail' } : entry);
  result.digest!.total = result.digest!.entries.length;
  return [...claimed];
}

function lastStop(s: Store): number {
  return Number(s.get('SELECT coalesce(max(id),0) AS id FROM stop_requests WHERE workspace_id=? AND role=?',
    s.ws,s.requireActor())?.id);
}

export function enrollment(s: Store, epoch: number): Binding {
  const row = latest(s,'wake-enrollment');
  check(row?.id === epoch && row.action === 'opened','Waiter enrollment changed',4);
  const binding: Binding & {stopGeneration:number} = JSON.parse(row.detail);
  check(lastStop(s)===binding.stopGeneration,'STOP invalidated this enrollment; reconcile before re-enrolling',4);
  bound(s,binding);
  return binding;
}

export function closePendingWake(s: Store, epoch: number): void {
  s.tx(() => {
    const row=latest(s,'wake-enrollment');
    check(row?.id===epoch && row.action==='opened','Waiter enrollment changed',4);
    s.event('wake-enrollment',s.requireActor(),'closed',{epoch});
  });
}

function originalProgress(s: Store, progress: NotificationProgress): void {
  const current=getNotificationProgress(s);
  check(current && current.version===progress.version && current.cursor===progress.cursor,
    'Pending wake progress changed; reconcile from saved progress',4);
}

/** Stages a wake; 0 when its only content was offers another slot took meanwhile (nothing is staged then). */
export function stagePendingWake(s: Store, epoch: number, progress: NotificationProgress, result: WaitResult): number {
  return s.tx(() => {
    enrollment(s,epoch);
    originalProgress(s,progress);
    check(!pendingStop(s),'STOP prevents staging a work digest',4);
    check(result.role===s.requireActor() && result.reason!=='timeout' && result.reason!=='stop' &&
      result.cursor>=progress.cursor && Number.isSafeInteger(result.cursor) &&
      result.cursor<=Number(s.get('SELECT max(id) AS id FROM events WHERE workspace_id=?',s.ws)?.id),'Invalid pending wake',4);
    const previous=latest(s,'wake-delivery');
    check(previous?.action!=='pending' || JSON.parse(previous.detail).epoch!==epoch,'A wake is already pending',4);
    // T4245: offers are checked again under this write; one another slot took meanwhile leaves, and a wake left with
    // nothing at all is not staged (the launcher waits again). Unrelated entries stay.
    let current=result;
    const offers=result.digest?.entries.filter(entry=>entry.kind==='kind-mail')??[];
    if(offers.length) {
      const standing=offersStanding(s,s.requireActor(),offers);
      const entries=result.digest!.entries.filter(entry=>entry.kind!=='kind-mail'||standing.has(entry.id));
      if(!entries.length&&!result.message&&result.reason==='digest'&&!result.idle&&!result.scored?.idle)return 0;
      current={...result,digest:{...result.digest!,entries,total:entries.length}};
    }
    // Message text stays in the messages table. Store just the routing and ordering metadata.
    const stored={...current};
    if (current.message) {
      const {summary: _text,...message}=current.message;
      stored.message=message;
    }
    if (current.digest) stored.digest={...current.digest,entries:current.digest.entries.map(entry=>
      entry.id.startsWith('M') ? {...entry,summary:''} : entry)};
    return s.event('wake-delivery',current.role,'pending',{epoch,progress,result:stored});
  });
}

// A staged digest may outlive its request. Preserve its cursor and unrelated
// entries, leaving any newer request for the next delivery.
function refreshPing(s: Store, result: WaitResult): void {
  const entries = result.digest?.entries.filter(entry => entry.kind === 'supervisor-ping') ?? [];
  if (!entries.length && result.reason !== 'supervisor-ping') return;
  const ping = currentPing(s, result.role);
  const nonce = ping && !ping.acknowledged_at ? ping.nonce : undefined;
  const summary = 'Overtaken: this ping no longer needs acknowledgement.';
  for (const entry of entries) {
    if (nonce && entry.event_id && s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id=? AND entity='supervisor-ping'
      AND entity_id=? AND action='requested' AND json_extract(detail,'$.nonce')=?`, s.ws, Number(entry.event_id.slice(1)), result.role, nonce)) continue;
    entry.kind = 'overtaken';
    entry.summary = summary;
  }
  if (result.reason !== 'supervisor-ping' || (nonce && nonce === result.nonce)) return;
  delete result.nonce;
  delete result.generation;
  delete result.ping_deadline;
  delete result.checkpoint_requested;
  result.reason = 'digest';
  result.digest ??= { entries: [{ id: result.role, from: 'supervisor', kind: 'overtaken', summary, group: 'other' }],
    total: 1, settle: 0, settle_max: 0, has_more: false, flush: 'immediate' };
}

/**
 * T4315: a task-ready entry staged while a slot could take its kind task is judged again when it is delivered: a slot that
 * took other work since is refused by the fresh-session rule, so the digest must not advertise the task. The entry stays
 * (cursor and delivered-entry bookkeeping are unchanged), marked overtaken; a wake naming only tasks says it in a digest.
 */
function refreshTaskReady(s: Store, result: WaitResult): void {
  const stale = (task: string): boolean => {
    const row = s.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(task.slice(1)));
    return !!row && !!row.for_kind && !row.owner && row.status === 'open' && !!kindRefusal(s, row, result.role);
  };
  for (const entry of result.digest?.entries.filter(e => e.kind === 'task-ready') ?? []) {
    const ids = entry.tasks?.length ? entry.tasks : [entry.task ?? entry.id];
    const gone = ids.filter(stale);
    if (!gone.length) continue;
    const kept = ids.filter(id => !gone.includes(id));
    // The entry is shown under its id (a task's, for task-ready): it follows the first task still takeable.
    if (kept.length) { entry.tasks = kept; if (entry.task && gone.includes(entry.task)) entry.task = kept[0]; if (gone.includes(entry.id)) entry.id = kept[0]; continue; }
    entry.kind = 'overtaken';
    entry.summary = `Overtaken: ${gone.join(', ')} is for a kind and this slot can no longer take it (it took other work since).`;
  }
  if (result.reason !== 'task-ready' || result.digest || !result.tasks?.length) return;
  const gone = result.tasks.filter(stale), kept = result.tasks.filter(t => !gone.includes(t));
  if (!gone.length) return;
  result.tasks = kept;
  if (kept.length) { result.task = kept[0]; return; }
  result.reason = 'digest';
  result.digest = { entries: [{ id: result.role, from: 'supervisor', kind: 'overtaken', group: 'other',
    summary: `Overtaken: ${gone.join(', ')} is for a kind and this slot can no longer take it (it took other work since).` }],
    total: 1, settle: 0, settle_max: 0, has_more: false, flush: 'immediate' };
}

export function readPendingWake(s: Store, thread: string | undefined) {
  return s.snapshot(() => {
    const row=latest(s,'wake-delivery');
    check(row?.action==='pending','No pending wake for this role',4);
    const pending: Pending=JSON.parse(row.detail);
    if (pending.result.message) {
      const message=pending.result.message;
      const id=Number(String(message.id).slice(1));
      message.summary=noticeBody(s,id,s.get('SELECT substr(body,1,2000) AS body FROM messages WHERE workspace_id=? AND id=?',
        s.ws,id)?.body ?? '');
    }
    refreshPing(s,pending.result);const given=Date.now();showPing(s,pending.result,given);
    refreshTaskReady(s,pending.result);
    const checkBinding=()=>check(enrollment(s,pending.epoch).thread===thread,'Pending wake belongs to a different Codex thread',4);
    checkBinding();
    originalProgress(s,pending.progress);
    const commit=(delivered:string[],claims?:Record<string,number>)=>s.tx(()=>{
      checkBinding();
      check(latest(s,'wake-delivery')?.id===row.id,'Pending wake already consumed or replaced',4);
      originalProgress(s,pending.progress);
      if (workerStop(s,thread)) return {saved:false,line:'STOP requested during delivery; checkpoint and do not start work.'};
      saveNotificationProgress(s,{cursor:pending.result.cursor,expected_version:pending.progress.version,scored:pending.result.scored,idle:pending.result.idle,delivered,claims});
      s.event('wake-delivery',s.requireActor(),'consumed',{epoch:pending.epoch,pending:row.id});
      deliverPing(s,pending.result,given);
      return {saved:true,line:`Cursor ${pending.result.cursor} saved. Pending wake consumed.`};
    });
    return {...pending,commit};
  });
}
