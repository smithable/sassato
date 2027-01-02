import { readIsOf } from './supervisor-reads.js';
import { submissionOf } from './submission.js';
import { claimable, claimedAsSent, claimKindMail, kindDue, noticeUnclaimed, offerKey, sweepClaims, unclaimedNotice } from './kind-mail.js';
import { kindsOf } from './kinds.js';
import { WAKEABLE_TASK_SQL, offeredTask } from './pick.js';
import { delayText, TASK_DUE_SQL } from './task-readiness.js';
import { settingRefusal } from './workers.js';
import { kindRefusal, slotsOf } from './kinds.js';
import { takeRefused } from './placement.js';
import { inLook } from './look.js';
import { gaveLevel, levelSql } from './level-gate.js';
import { currentPing, noticeBody } from './supervisor-notices.js';
import { DIGEST_SETTLE_SECONDS, DIGEST_MAX_SECONDS, DIGEST_LIMIT, DigestWindow, digestText, digestGroup, messageSent, MESSAGE_NOW_SQL, type DigestEntry, type WaitDigest } from './wait-digest.js';
import { releaseLostRunners } from './jobs.js';
import { inspectRecoveryEvidence } from './recovery-evidence.js';
import { holdActive } from './install-hold.js';
import { existsSync } from 'node:fs';

/** The digest window of an agent role settles this long after its first entry (T2619: an urgent confirmation counts it). */
export { DIGEST_SETTLE_SECONDS };
import { resolve } from 'node:path';
import { BEAT_EVERY, touchBeat } from './waiter-beat.js';
import { performance } from 'node:perf_hooks';
import { Store, WATCHERS, type Row, type Param } from './storage.js';
import { AppError, check, integer, now } from './errors.js';
import { send } from './coordination.js';
import { stopFilesOf } from './control.js';
import { DEFAULT_FREE_NUDGE_MINUTES, DEFAULT_FREE_NUDGE_REPEAT_MINUTES, escalateTo, nudgePace, roleWakePolicy, takesOpenWork, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';
import { becameReady, lasted, quietAt, nextLook, tellStalls } from './stalls.js';
import { tickIfDue } from './schedules.js';
import { getNotificationProgress, IDLE_TASK_LIMIT, lastIdleDelivery, scoredDeliveryState, type IdleDelivery, type ScoredDelivery } from './notification-progress.js';
import { effectiveWakePolicy, scoredWake, WORKFLOW_WAKE_POINTS, type ScoredItem, type WakeScore } from './wake-policy.js';

type JobResult={id:string;exit_code:number;reason?:string}|{id:string;released:true};
export const jobSummary=(job:JobResult):string=>'released' in job?'released because the job runner disappeared':`exit ${job.exit_code}${job.reason ? `: ${job.reason}` : ''}`;
export interface WaitResult {
  reason:'upgrade'|'job-finished'|'digest'|'urgent'|'reply-needed'|'own-work'|'open-work'|'spare-work'|'stop'|'timeout'|'answer'|'blocker-resolved'|'blocker-assigned'|'dependency-dropped'|'task-assigned'|'task-ready'|'review-submitted'|'review-approved'|'review-rejected'|'supervisor-ping'|'reminder'|'nudge';
  role:string; cursor:number; message?:Row; stop?:Row;
  question?:string; blocker?:string; task?:string; tasks?:string[];
  job?:JobResult;
  reminder?:{id:string; due_at:string};
  /** Task version recorded by the workflow event, not a substitute for reading current work. */
  version?:number;
  nonce?:string;generation?:number;ping_deadline?:string;checkpoint_requested?:boolean;
  managed_observation?:string;
  digest?:WaitDigest;
  mode?:'scored';
  scored?:ScoredDelivery;
  idle?:IdleDelivery;
  /** T1253: a role that wrote nothing for the workspace's nudge_minutes is asked why. */
  nudge?:{minutes:number;count:number;text:string};
}
export interface WaitClock { now():number; monotonic():number; sleep(ms:number):Promise<void> }
const systemClock:WaitClock={now:Date.now,monotonic:()=>performance.now(),sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms))};
// The same writable wake loops that tick schedules also notice a lost runner.
function runnerPoll(s:Store,clock:WaitClock) {
  let next=0;
  return ()=>{
    if(clock.monotonic()<next)return;
    releaseLostRunners(s);
    next=clock.monotonic()+5000;
  };
}
export interface WaitOptions {
  timeout?:number; stopFile?:string; since?:number; idleMinutes?:number; settle?:number; settleMax?:number;
  defaultIdleMinutes?:number; clock?:WaitClock;
  /** Ask a quiet agent role why (T1253); wake sets it, since the nudge writes its own events. */
  nudge?:boolean;
  onPoll?:()=>void;
  /**
   * Mail to a kind (T4245): a session's own waiter claims it ('claim'); the Codex launcher, which is not the session,
   * only offers it in the digest ('offer') for the session's wake --pending to claim. Unset: kind mail is not looked for.
   */
  kindMail?:'claim'|'offer';
}
const ORDINARY_MAIL_SECONDS=60*60;
const maximum=(s:Store):number=>Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?',s.ws)!.n);
/**
 * The events that can wake a role or join its digest (workflow and extraDuringDigest read nothing else): tasks, questions,
 * this role's pings and reminders, and mail this role received. Every session's own marks (busy, said, heartbeats, wip) are passed over
 * in SQL instead of being read and dropped one by one in each waiter (T3107). Takes the role twice.
 */
export const RELEVANT_EVENTS=`(entity IN ('task','question') OR ((entity='supervisor-ping' OR (entity='reminder' AND action='due') OR (entity='job' AND action='finished')) AND entity_id=?)
  OR (entity='message' AND action IN ('sent','claimed') AND EXISTS (SELECT 1 FROM receipts r WHERE r.workspace_id=events.workspace_id
    AND r.recipient=? AND r.message_id=CAST(substr(events.entity_id,2) AS INTEGER))))`;
/**
 * What another connection has committed, and the newest event, as one cheap read (T3107): while both stay as they were, a
 * pass would read exactly what the last one read, so the waiter only checks its clocks and stop files and sleeps again.
 * The newest event covers the waiter's own writes (a nudge, a schedule's task), which do not move `data_version`.
 */
export function changeMark(s:Store):string {
  return `${Number(s.get('PRAGMA data_version')!.data_version)}:${maximum(s)}`;
}
export function idleOpenWork(s:Store,actor:string,spare=false):string[] {
  const takesOpen=takesOpenWork(workspaceSettings(s),actor)&&!settingRefusal(s,actor)?1:0;
  const rows=s.all(`SELECT t.id,t.for_kind,t.owner,t.status FROM tasks t WHERE t.workspace_id=? AND t.status='open' AND t.kind='work' AND ${WAKEABLE_TASK_SQL} AND ${levelSql(s)} AND t.spare=?
    AND ${TASK_DUE_SQL}
    AND (t.owner IS NULL OR t.owner=?) AND (t.for_role IS NULL OR t.for_role=?)
    AND (t.owner IS NOT NULL OR t.for_role IS NOT NULL OR ?=1) AND (t.human_only=0 OR ?=1)
    AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')
    ORDER BY t.priority DESC,t.id`,s.ws,spare?1:0,now(),actor,actor,takesOpen,s.role(actor).kind==='human'?1:0);
  // T4527: work kept for a kind is ready only for a slot that could take it now, and does not crowd out the rest.
  const ready:string[]=[],limit=spare?SPARE_OFFER_LIMIT:IDLE_TASK_LIMIT;
  for(const t of rows){
    if(ready.length===limit)break;
    if(!t.for_kind||t.owner||!kindRefusal(s,t,actor))ready.push(`T${t.id}`);
  }
  return ready;
}
// Spare work goes only to a role whose provider the human listed (any, when the list is empty), and not at all
// while spare_work is off (T1102).
const SPARE_OFFER_LIMIT=3;
function idleSpareWork(s:Store,actor:string):string[] {
  const settings=workspaceSettings(s),provider=s.role(actor).provider;
  if(!settings.spare_work||settings.spare_providers.length&&!settings.spare_providers.includes(provider))return [];
  return idleOpenWork(s,actor,true);
}
function available(s:Store,actor:string,condition:string,params:Param[],includeDoing=false):string[] {
  // These are the same gates as tasks --available, applied to event candidates only, except that a
  // task neither owned nor routed wakes only the roles that take open work (takesOpenWork).
  const held=settingRefusal(s,actor),takesOpen=takesOpenWork(workspaceSettings(s),actor)&&!held?1:0;
  // One look (T6687): what is the same for every one of them, a ready tier-1 task above all (T6615), is read once.
  return inLook(s,()=>s.all(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.spare=0 AND t.kind='work' AND ${WAKEABLE_TASK_SQL} AND ${levelSql(s)} AND (t.status='open'${includeDoing?" OR (t.status='doing' AND t.owner=?)":''})
    AND ${TASK_DUE_SQL}
    AND (t.owner IS NULL OR t.owner=?) AND (t.for_role IS NULL OR t.for_role=?)
    AND (t.human_only=0 OR ?=1) AND (t.owner IS NOT NULL OR t.for_role IS NOT NULL OR t.for_kind IS NOT NULL OR ?=1)
    AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')
    AND (${condition}) ORDER BY t.id`,s.ws,...(includeDoing?[actor]:[]),now(),actor,actor,s.role(actor).kind==='human'?1:0,takesOpen,...params)
    // T4155: work for a kind wakes only a slot that could take it now.
    .filter(t=>!t.for_kind||t.owner||!kindRefusal(s,t,actor))
    // T6294: nor is open work announced to a role that placement refuses it.
    .filter(t=>t.owner||t.for_role||(!held&&!takeRefused(s,t,actor))).map(t=>`T${t.id}`));
}
function asked(s:Store,id:number,task:Row):string[] {
  const {reviewers:named=[],reviewer_kinds:kinds=[]}=submissionOf(s,`T${id}`)??{};
  // T4155: a kind asked to read wakes its slots; one of them gives the kind's verdict.
  const slots=kinds.flatMap(k=>{try{return slotsOf(s,k).slots;}catch{return [];}});
  if(named.length||slots.length)return [...new Set([...named,...slots])];
  // A creator that is a person runs no waiter, so its tasks stay open to every eligible role.
  return task.creator&&task.creator!==task.owner&&s.role(String(task.creator)).kind!=="human"?[String(task.creator)]:[];
}
/** A task the role's own waiter issued from a schedule (T1805): news to it, unlike its own writes. */
function ownTick(event:Row):boolean {
  if(event.entity!=='task'||event.action!=='created')return false;
  try{return JSON.parse(event.detail).watcher===true;}catch{return false;}
}
function workflow(s:Store,actor:string,event:Row):WaitResult|undefined {
  if(event.entity==='job'&&event.entity_id===actor&&event.action==='finished') {
    const {id,exit_code,released,reason}=JSON.parse(event.detail);
    return {role:actor,cursor:event.id,reason:'job-finished',job:released?{id,released:true}:{id,exit_code,...(typeof reason==='string' && reason ? {reason} : {})}};
  }
  if(event.entity==='reminder'&&event.entity_id===actor&&event.action==='due') {
    if (s.relay) return;
    const {reminder,due_at}=JSON.parse(event.detail);
    return {role:actor,cursor:event.id,reason:'reminder',reminder:{id:reminder,due_at}};
  }
  if(event.entity==='supervisor-ping' && event.entity_id===actor && event.action==='requested') {
    let detail:Row;try{detail=JSON.parse(event.detail);}catch{return undefined;}
    const ping=currentPing(s,actor);
    if(ping && !ping.acknowledged_at && ping.nonce===detail.nonce)return {role:actor,cursor:event.id,reason:'supervisor-ping',nonce:ping.nonce,generation:ping.generation,ping_deadline:ping.deadline,...(detail.checkpoint_requested===true?{checkpoint_requested:true}:{})};
    return undefined;
  }
  // A role already observed its own successful action. Consume its event cursor
  // without waking, while leaving other recipients' independent cursors intact.
  if(event.actor===actor&&!ownTick(event))return undefined;
  const base={role:actor,cursor:event.id};
  let detail:Row;try{detail=JSON.parse(event.detail);}catch{return undefined;}
  if(event.entity==='question'&&event.action==='answered') {
    if(detail.relayed_by===actor)return undefined; // It relayed the answer, so it knows it (T1103).
    const q=s.get("SELECT q.id,q.task_id FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id WHERE q.workspace_id=? AND q.id=? AND q.status='answered' AND (q.asked_by=? OR t.owner=?)",s.ws,Number(String(event.entity_id).slice(1)),actor,actor);
    if(q)return {...base,reason:'answer',question:`H${q.id}`,task:`T${q.task_id}`};
    return undefined;
  }
  if(event.entity==='message'&&event.action==='sent'&&detail.reply===true) {
    // Mail that asks for a reply wakes each recipient once (urgent mail wakes until acknowledged);
    // context lists it until it is acknowledged.
    const message=/^M\d+$/.test(event.entity_id)?s.get("SELECT m.id,m.sender,substr(m.body,1,2000) AS body,length(m.body)>2000 AS truncated FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.message_id=? AND r.recipient=? AND r.state!='done' AND m.reply=1",s.ws,Number(event.entity_id.slice(1)),actor):undefined;
    if(message)return {...base,reason:'reply-needed',message:{id:`M${message.id}`,sender:message.sender,summary:noticeBody(s,message.id,message.body).replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim(),truncated:!!message.truncated,...(message.truncated?{inbox_command:`sassato inbox --peek --as ${actor} --workspace ${s.workspace}`}:{})}};
    return undefined;
  }
  if(event.entity!=='task'||!/^T\d+$/.test(event.entity_id))return undefined;
  const id=Number(event.entity_id.slice(1));
  const reviewUpdate=event.action==='updated'&&detail.after?.reviewed_by===null&&
    !!s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND id=? AND status='review'",s.ws,id);
  const reviewRestored=event.action==='blocker-resolved'&&detail.after?.status==='review';
  if(reviewUpdate||reviewRestored||['submitted','review-approved','review-rejected'].includes(event.action)) {
    const task=s.get('SELECT owner,creator,status,reviewed_by FROM tasks WHERE workspace_id=? AND id=?',s.ws,id);
    if(!task||task.status==='done'||task.status==='dropped')return undefined;
    // A late reader needs the current review transition, not every superseded
    // submission/result. Metadata notes may advance the task version without
    // replacing that transition, so compare workflow events rather than versions.
    const superseded=s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>?
      AND (action IN ('submitted','review-approved','review-rejected','completed','dropped','reopened') OR
        (action='blocker-resolved' AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.after.status')='review' ELSE 0 END) OR
        (?='review' AND action='updated' AND CASE WHEN json_valid(detail) THEN json_type(detail,'$.after.reviewed_by')='null' ELSE 0 END))
      LIMIT 1`,s.ws,event.entity_id,event.id,task.status);
    if(superseded)return undefined;
    const version=Number.isSafeInteger(detail.after?.version)&&detail.after.version>0?detail.after.version:undefined;
    if(event.action==='submitted'||reviewUpdate||reviewRestored) {
      // Reviews are untargeted: use the existing reviewTask eligibility rule. Human
      // operators may review their own work; agents require an independent owner.
      // Updates that clear approval while keeping review open are new review requests.
      // An already settled or withdrawn submission no longer needs a reviewer.
      // Who is asked (T801): the reviewers the latest submission named, else the task's creator
      // when someone other than its owner created it, else every eligible role as before.
      const reviewers=asked(s,id,task);
      if(task.status==='review'&&task.reviewed_by===null&&(task.owner!==actor||s.role(actor).kind==='human')&&
        (!reviewers.length||reviewers.includes(actor))&&!readIsOf(s,event.entity_id,actor,true))
        return {...base,reason:'review-submitted',task:event.entity_id,version};
      // The owner still needs its blocker/answer notification below, even though
      // an agent owner is not an eligible reviewer of the restored submission.
      if(!reviewRestored)return undefined;
    } else {
      if(task.owner!==actor)return undefined;
      if(event.action==='review-approved'&&(task.status!=='review'||task.reviewed_by===null))return undefined;
      if(event.action==='review-rejected'&&(!['doing','blocked'].includes(task.status)||task.reviewed_by!==null))return undefined;
      return {...base,reason:event.action==='review-approved'?'review-approved':'review-rejected',task:event.entity_id,version};
    }
  }
  if(event.action==='blocked') {
    const blocker=/^B\d+$/.test(detail.blocker??'')?Number(detail.blocker.slice(1)):null;
    const waiting=blocker===null?undefined:s.get(`SELECT b.id FROM blockers b JOIN tasks t ON t.workspace_id=b.workspace_id AND t.id=b.task_id
      WHERE b.workspace_id=? AND b.id=? AND b.task_id=? AND b.status='open' AND b.waiting_on=?
      AND b.kind IN ('agent','human') AND t.status NOT IN ('done','dropped')`,s.ws,blocker,id,actor);
    if(waiting)return {...base,reason:'blocker-assigned',blocker:detail.blocker,task:event.entity_id};
    return undefined;
  }
  if(event.action==='dropped') {
    // Cancellation is not successful completion. Notify affected roles to reconcile
    // the dependency, but keep the task unclaimable until its dependency is resolved.
    const tasks=s.all(`SELECT t.id FROM dependencies d
      JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id
      JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on
      WHERE d.workspace_id=? AND d.depends_on=? AND p.status='dropped'
      AND t.status NOT IN ('done','dropped') AND (t.owner=? OR
        (t.owner IS NULL AND (t.for_role IS NULL OR t.for_role=?)))
      AND (t.human_only=0 OR ?=1) ORDER BY t.id`,s.ws,id,actor,actor,s.role(actor).kind==='human'?1:0).map(row=>`T${row.id}`);
    if(tasks.length)return {...base,reason:'dependency-dropped',task:event.entity_id,tasks};
    return undefined;
  }
  if(event.action==='blocker-resolved') {
    const blocker=/^B\d+$/.test(detail.blocker??'')?Number(detail.blocker.slice(1)):null;
    // answerQuestion resolves its blocker first, then emits the canonical answer event
    // in the same transaction. Report that answer once, including answer --close.
    const answer=blocker===null?undefined:s.get("SELECT 1 FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id JOIN events e ON e.workspace_id=q.workspace_id AND e.entity='question' AND e.entity_id='H'||q.id AND e.action='answered' WHERE q.workspace_id=? AND q.blocker_id=? AND q.status='answered' AND (q.asked_by=? OR t.owner=?) AND e.id>? LIMIT 1",s.ws,blocker,actor,actor,event.id);
    if(answer)return undefined;
    const own=s.get("SELECT id FROM tasks WHERE workspace_id=? AND id=? AND owner=? AND status NOT IN ('done','dropped')",s.ws,id,actor);
    if(own)return {...base,reason:'blocker-resolved',blocker:detail.blocker,task:event.entity_id};
    // An unassigned task returning to the pool is not a request to its former blocker.
    const tasks=available(s,actor,`t.id=? AND (t.for_role=? OR NOT EXISTS (
      SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.id=? AND b.waiting_on=?))`,[id,actor,blocker,actor]);
    if(tasks.length)return {...base,reason:'task-ready',blocker:detail.blocker,task:tasks[0],tasks};
    return undefined;
  }
  let reason:WaitResult['reason']='task-ready',tasks:string[]=[];
  if(event.action==='completed'||(event.action==='import-repaired'&&(detail.after?.task?.status??detail.after?.status)==='done')) {
    tasks=available(s,actor,'EXISTS (SELECT 1 FROM dependencies d WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND d.depends_on=?)',[id],true);
  } else {
    // Clearing spare makes the task ready work; marking it spare never wakes anyone (T1102).
    const updated=event.action==='updated'&&(['for_role','human_only','not_before'].some(key=>Object.hasOwn(detail.after??{},key)&&detail.before?.[key]!==detail.after[key])||detail.before?.spare===1&&detail.after?.spare===0);
    // T7350: a level makes a task ready that waited for one.
    const placed=gaveLevel(s,event.entity_id,event.action,event.created_at,detail);
    const repaired=event.action==='import-repaired'&&(detail.after?.task?.status??detail.after?.status)==='open';
    if(!updated&&!placed&&!repaired&&!['created','imported','reopened','released','handed-off','dependency-removed'].includes(event.action))return undefined;
    if(placed||['created','imported','handed-off','updated'].includes(event.action)) {
      const assigned=s.get(`SELECT t.id FROM tasks t WHERE ${WAKEABLE_TASK_SQL} AND ${levelSql(s)} AND workspace_id=? AND id=? AND spare=0 AND kind='work' AND status NOT IN ('done','dropped') AND ${TASK_DUE_SQL} AND (owner IS NULL OR owner=?) AND (for_role IS NULL OR for_role=?) AND (owner=? OR for_role=?)`,s.ws,id,now(),actor,actor,actor,actor);
      if(assigned)return {...base,reason:'task-assigned',task:event.entity_id,tasks:[event.entity_id]};
    }
    tasks=available(s,actor,'t.id=?',[id],event.action==='dependency-removed');
  }
  if(tasks.length)return {...base,reason,task:tasks[0],tasks};
  return undefined;
}
/** What one event would put in a role's digest, as the waiter decides it (for the digest statistics
 * behind digest_skip, T977): a waking kind (ordinary mail too, T1233), an extra entry kind while a digest collects, or nothing. */
export function digestKindOf(s:Store,actor:string,event:Row):{kind:string;wakes:boolean}|undefined {
  const wake=workflow(s,actor,event);
  if(wake)return {kind:wake.message?.reply?'reply-needed':wake.reason,wakes:true};
  const extra=extraDuringDigest(s,actor,event);
  return extra?{kind:extra.kind,wakes:extra.kind==='mail'&&workspaceSettings(s).orchestrator!==actor}:undefined;
}
/** Immediate workflow signals may be behind a full mail page. Deliver them without crossing skipped events. */
function priorityWorkflow(s:Store,actor:string,cursor:number):{wake:WaitResult;event:Row}[] {
  const answer=s.get(`SELECT e.* FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id
    JOIN events e ON e.workspace_id=q.workspace_id AND e.entity='question' AND e.entity_id='H'||q.id AND e.action='answered'
    WHERE q.workspace_id=? AND q.status='answered' AND (q.asked_by=? OR t.owner=?) AND e.id>? AND e.actor!=? AND json_valid(e.detail)
      AND coalesce(json_extract(e.detail,'$.relayed_by'),'')!=? ORDER BY e.id LIMIT 1`,s.ws,actor,actor,cursor,actor,actor);
  const current=currentPing(s,actor);
  const ping=current && !current.acknowledged_at ? s.get(`SELECT * FROM events WHERE workspace_id=? AND entity='supervisor-ping'
    AND entity_id=? AND action='requested' AND id>? AND json_valid(detail) AND json_extract(detail,'$.nonce')=? LIMIT 1`,
    s.ws,actor,cursor,current.nonce) : undefined;
  // Pings have explicit nonce ACKs; a replayed answer must never hide a later ping.
  const result:{wake:WaitResult;event:Row}[]=[];
  for(const event of [ping,answer].filter((event):event is Row=>Boolean(event))) {
    const wake=workflow(s,actor,event);if(wake)result.push({wake,event});
  }
  return result;
}
function entryFor(s:Store,wake:WaitResult,event?:Row):DigestEntry {
  const source=wake.message?messageSent(s,wake.message.id):event;
  const kind=wake.message?.reply?'reply-needed':wake.reason;
  const id=wake.nudge?'nudge':wake.message?.id??wake.question??wake.job?.id??wake.reminder?.id??wake.blocker??wake.task??String(event?.entity_id??'work');
  let summary=wake.message?.summary??wake.nudge?.text,task=wake.task;
  if(wake.job)summary=jobSummary(wake.job);
  if(wake.reminder)summary=`Due at ${wake.reminder.due_at}. Read sassato reminder show ${wake.reminder.id}.`;
  if(!summary&&wake.reason==='supervisor-ping')summary=`generation ${wake.generation}; nonce ${wake.nonce}; deadline ${wake.ping_deadline}${wake.checkpoint_requested?' · save a current checkpoint after reconciling work':''}`;
  if(!summary&&wake.question) {const row=s.get('SELECT question,answer,task_id FROM questions WHERE workspace_id=? AND id=?',s.ws,Number(wake.question.slice(1)));summary=row?`${row.question}: ${row.answer??''}`:wake.question;task??=row?`T${row.task_id}`:undefined;}
  if(!summary&&wake.task)summary=s.get('SELECT title FROM tasks WHERE workspace_id=? AND id=?',s.ws,Number(wake.task.slice(1)))?.title;
  if(!summary)summary=(wake.tasks??[]).join(', ')||wake.reason;
  const unchanged=unchangedIdleText(wake.idle);
  return {id,...(source?{event_id:`E${source.id}`}:{}) ,from:String(wake.message?.sender??source?.actor??wake.role),kind,...(task?{task}:{}),...(wake.tasks?{tasks:wake.tasks}:{}),summary:unchanged??(wake.nudge?wake.nudge.text:digestText(summary)),group:digestGroup(kind),...(unchanged?{unchanged:true}:{})};
}
/** Once a wake is collecting, include relevant ordinary mail and completed work too. */
function extraDuringDigest(s:Store,actor:string,event:Row):DigestEntry|undefined {
  if(event.actor===actor)return undefined;
  if(event.entity==='message'&&event.action==='sent') {
    let detail:Row={};try{detail=JSON.parse(event.detail);}catch{/* no detail */}
    // An answer's notice: its H entry is the delivery (T1099). Notices written before the mark are known by their words.
    if(detail.daily_feedback||detail.answer||detail.workflow_mirror&&/^H\d+ on T\d+ answered by /.test(String(detail.body??'')))return undefined;
    const row=s.get("SELECT m.id,m.sender,m.body,m.task_id FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND m.id=?",s.ws,actor,Number(String(event.entity_id).slice(1)));
    if(row)return {id:`M${row.id}`,event_id:`E${event.id}`,from:row.sender,kind:'mail',...(row.task_id?{task:`T${row.task_id}`}:{}) ,summary:digestText(noticeBody(s,row.id,row.body)),group:'other'};
  }
  if(event.entity==='task'&&event.action==='completed') {
    // A creator who previously held a blocker for another role has no outstanding request.
    const row=s.get(`SELECT title FROM tasks t WHERE workspace_id=? AND id=? AND (owner=? OR
      (creator=? AND (for_role=? OR NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id
        AND b.task_id=t.id AND b.waiting_on=? AND b.status='resolved'))))`,s.ws,Number(String(event.entity_id).slice(1)),actor,actor,actor,actor);
    if(row)return {id:event.entity_id,event_id:`E${event.id}`,from:event.actor,kind:'task-finished',task:event.entity_id,summary:digestText(row.title),group:'finished'};
  }
  // A note, link or question on a topic rides along for its keeper only, never waking anyone (T1419).
  if(event.entity==='task'&&['note','topic-question','topic-linked','topic-unlinked'].includes(event.action)) {
    const row=s.get("SELECT title FROM tasks WHERE workspace_id=? AND id=? AND kind='topic' AND for_role=?",s.ws,Number(String(event.entity_id).slice(1)),actor);
    if(row)return {id:event.entity_id,event_id:`E${event.id}`,from:event.actor,kind:'topic',task:event.entity_id,summary:digestText(`${event.action==='note'?'note':event.action==='topic-question'?'question':'link'} on topic: ${row.title}`),group:'other'};
  }
  return undefined;
}
/** Read-only, non-consuming waiter. Save progress only after handling the returned notification. */
export interface WaitObserver {
  inspect:()=>void;
  deliveredMail:ReadonlySet<string>;
}
export async function waitForWork(s:Store, options:WaitOptions={}, observer?:WaitObserver):Promise<WaitResult> {
  const actor=s.requireActor(),timeout=integer(options.timeout??0,'timeout seconds',0,2_147_483);
  const clock=options.clock??systemClock;
  const settle=integer(options.settle??(s.role(actor).kind==='human'?0:DIGEST_SETTLE_SECONDS),'settle seconds',0,3600),settleMax=integer(options.settleMax??DIGEST_MAX_SECONDS,'settle maximum seconds',1,3600);
  const window=new DigestWindow(settle,settleMax),entries=new Map<string,DigestEntry>();
  const stopFiles=stopFilesOf(options.stopFile,workspaceSettings(s).stop_file),stopHit=()=>stopFiles.find(file=>existsSync(file));
  const initial=s.snapshot(()=>{
    const latest=maximum(s);
    const request=s.get('SELECT id,acknowledged_at FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,actor);
    const first=stopHit(),stopped=first?{file:first}:request?{id:`R${request.id}`,acknowledged:!!request.acknowledged_at}:undefined;
    let cursor:number;
    if(options.since!==undefined) cursor=integer(options.since,'event cursor',0,Number.MAX_SAFE_INTEGER);
    else {
      try {
        const progress=getNotificationProgress(s);
        check(progress || stopped,`No saved notification progress. Read sassato context --as ${actor} --workspace ${s.workspace}, then retain its cursor with wait --since CURSOR after reconciling pending work (or save it with progress save).`);
        cursor=progress?.cursor??0;
      }
      catch(error) {
        // Corrupt progress must not hide STOP. Cursor zero preserves all replayable
        // events and is returned only with STOP, never as a work/recovery fallback.
        if(!stopped || !(error instanceof AppError) || error.code!==4) throw error;
        cursor=0;
      }
    }
    return {latest,cursor,stopped};
  });
  const latest=initial.latest;
  let cursor=initial.cursor,omitted=false;let priority:WaitResult|undefined,idleReceipt:IdleDelivery|undefined;
  const settings=workspaceSettings(s),skip=new Set(settings.digest_skip?.[actor]??[]);
  const collectMail=settings.orchestrator===actor && !skip.has('mail');
  const add=(entry:DigestEntry,urgent=false):boolean=>{
    if(observer?.deliveredMail.has(entry.id))return true;
    // Kinds this role never acts on (digest_skip, T977) are passed over: they neither wake it nor fill its digest.
    if(skip.has(entry.kind))return true;
    const key=entry.id.startsWith('M')?entry.id:entry.event_id??`${entry.id}:${entry.kind}`;
    if(entries.has(key))return true;
    if(entries.size>=DIGEST_LIMIT){omitted=true;return false;}
    entries.set(key,entry);window.add(clock.monotonic(),urgent);return true;
  };
  // The legacy cursor can pass unread mail on timeout. Receipts survive that cursor
  // and a committed wake marks the ordinary messages it delivered as read.
  const deferredMail=(limit:number,timer=false)=>s.all(`SELECT e.id,e.entity,e.entity_id,e.actor,e.action,e.detail,e.created_at
    FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    JOIN events e ON e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent'
    WHERE r.workspace_id=? AND r.recipient=? AND r.state='unread' AND m.sender!=?
      AND m.urgent=0 AND m.reply=0 AND e.id<=? AND json_extract(e.detail,'$.daily_feedback') IS NOT 1
      ${timer?"AND coalesce(m.urgency,1)>0 AND json_extract(e.detail,'$.workflow_mirror') IS NOT 1 AND json_extract(e.detail,'$.answer') IS NOT 1":""}
      AND e.entity_id NOT IN (SELECT value FROM json_each(?))
    ORDER BY e.created_at,e.id LIMIT ?`,s.ws,actor,actor,cursor,JSON.stringify([...(observer?.deliveredMail??[])]),limit);
  let mailDue=collectMail&&settle?0:Infinity;
  const digest=(flush:WaitDigest['flush'],immediate?:WaitResult):WaitResult=>{
    if(collectMail && entries.size && entries.size<DIGEST_LIMIT && immediate?.reason!=='stop') {
      const mail=deferredMail(DIGEST_LIMIT-entries.size);
      for(const event of mail) {
        const entry=extraDuringDigest(s,actor,event);
        if(entry)entries.set(entry.id,entry);
      }
    }
    return {...(immediate??{reason:'digest' as const,role:actor}),cursor,
      ...(idleReceipt&&immediate?.reason!=='stop'?{idle:idleReceipt}:{}),
      ...(entries.size?{digest:{entries:[...entries.values()],total:entries.size,flush,settle,settle_max:settleMax,has_more:omitted||Boolean(priority&&priority.cursor>cursor)}}:{})};
  };
  check(cursor<=latest,`Event cursor ${cursor} is ahead of this workspace's latest event ${latest}; use a cursor from this workspace`,4);
  if(initial.stopped)return {reason:'stop',role:actor,cursor,stop:initial.stopped};
  if(options.settle===undefined&&options.settleMax===undefined&&workspaceSettings(s).wake_mode==='scored')
    return waitForScoredWork(s,actor,cursor,latest,timeout,options,observer);
  const deadline=timeout?clock.monotonic()+timeout*1000:Infinity;
  // --idle-minutes: a role that holds doing tasks and has written nothing for that long is woken
  // with its own work (T660); one with none doing but open tasks of its own (its owner's or for it)
  // that it can take now is woken with those, to take one (T763). Work writes restart the idle period.
  const idle=integer(options.idleMinutes??options.defaultIdleMinutes??0,'idle minutes',0,10_080)*60_000;
  const idleState={next:clock.monotonic()+idle,from:latest};
  let nudgeMinutes=options.nudge&&s.role(actor).kind!=='human'&&!(settings.nudge_off??[]).includes(actor)?nudgePace(settings).minutes:0;
  let stallsNext=options.nudge?nextLook(clock.now()):Infinity;
  // The waiters that look for stalls issue the due schedules too (T1805), from their first look on.
  const ticks=!!options.nudge;
  const checkRunners=runnerPoll(s,clock);let ticksNext=0;
  const nudgeState:NudgeState={next:nudgeMinutes?clock.now():Infinity,start:{id:latest,at:clock.now()},checked:0,answer:0};
  let freeNext=nudgeMinutes?clock.now():Infinity;
  let nudged=false,beatNext=0,seenMark='',scanned:number|undefined;
  // T4245: kind mail is looked at when the database changed or a clock of its own is due (an expiry, a cooldown's end,
  // an unclaimed notice); a look that finds nothing to claim writes nothing.
  const kindMode=options.kindMail;let kindNext=kindMode?0:Infinity;const offered=new Set<string>();
  for(;;) {
    options.onPoll?.();
    priority=undefined;
    // Read once, before every other read of the pass: what is written after it, a claim of its own too, is seen by the next pass (T5100).
    const mark=changeMark(s);
    if(kindMode&&(mark!==seenMark||clock.now()>=kindNext)) {
      const at=clock.now(),look=s.snapshot(()=>({open:claimable(s,actor,at),due:kindDue(s,actor,at)}));
      kindNext=look.due;
      if(kindMode==='offer') {
        // The launcher never claims: at a due it only gives back claims that are over and tells its role's unclaimed mail.
        if(look.due<=at)for(const id of s.tx(()=>{sweepClaims(s,{now:at,kinds:kindsOf(s,actor)});return noticeUnclaimed(s,actor,at);}))
          if(!add({id,from:actor,kind:'unclaimed',summary:unclaimedNotice(actor,s.workspace),group:'other'}))return digest('capacity');
        for(const {m,offer} of s.snapshot(()=>claimable(s,actor,at).map(m=>({m,offer:offerKey(s,Number(m.message_id))})))) {
          const id=`M${m.message_id}`;
          if(offered.has(offer)||observer?.deliveredMail.has(offer))continue;
          offered.add(offer);
          if(!add({id,from:String(m.sender),kind:'kind-mail',summary:`mail to ${m.kind}; this wake claims it for ${actor}`,group:'other',offer},Number(m.urgent)===1))return digest('capacity');
        }
      } else if(look.open.length||look.due<=at) {
        const unclaimed=s.tx(()=>{claimKindMail(s,actor,{now:at});return noticeUnclaimed(s,actor,at);});
        for(const id of unclaimed)if(!add({id,from:actor,kind:'unclaimed',summary:unclaimedNotice(actor,s.workspace),group:'other'}))return digest('capacity');
      }
      // A due the look could not settle (a claim another waiter must sweep) is looked at again in a minute, never at once.
      if(look.due<=at||look.open.length){const next=s.snapshot(()=>kindDue(s,actor,clock.now()));kindNext=next>clock.now()?next:at+60_000;}
    }
    // T2664: the waiters that look for stalls leave a mark that the loop still runs.
    if(options.nudge&&clock.monotonic()>=beatNext){touchBeat(s,actor);beatNext=clock.monotonic()+BEAT_EVERY;}
    const hit=stopHit();
    if(hit)return digest('immediate',{reason:'stop',role:actor,cursor,stop:{file:hit}});
    observer?.inspect();
    let more=false;
    // Nothing committed since the last full pass: its reads would come out the same (T3107).
    const unchanged=mark===seenMark;
    const result=unchanged?undefined:s.snapshot(():WaitResult|undefined=>{
      const stop=s.get('SELECT id,acknowledged_at FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,actor);
      if(stop)return digest('immediate',{reason:'stop',role:actor,cursor,stop:{id:`R${stop.id}`,acknowledged:!!stop.acknowledged_at}});
      // Up to the newest event now: with fewer than a page of relevant events, everything up to it has been looked at.
      const bound=maximum(s);
      // Urgent mail, an answer and a ping each come with an event of their own that concerns this role. With none since the
      // last full pass there is nothing new to read, and the pass ends here (T3107).
      if(scanned!==undefined&&!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND id<=? AND ${RELEVANT_EVENTS} LIMIT 1`,s.ws,scanned,bound,actor,actor)) {
        cursor=Math.max(cursor,bound);scanned=bound;return undefined;
      }
      const immediate=settle?priorityWorkflow(s,actor,cursor):[];priority=immediate[0]?.wake;
      for(const signal of immediate)add(entryFor(s,signal.wake,signal.event));
      const messages=s.all(`SELECT m.id,m.sender,substr(m.body,1,2000) AS body,length(m.body)>2000 AS truncated,m.reply,m.task_id,${MESSAGE_NOW_SQL} AS wake_now
        FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
        WHERE r.workspace_id=? AND r.recipient=? AND r.state IN ('unread','read') AND m.urgent=1 AND m.sender!=?
        ${observer?.deliveredMail.size?"AND m.id NOT IN (SELECT value FROM json_each(?))":""}
        ORDER BY wake_now DESC,m.id LIMIT ?`,s.ws,actor,actor,...(observer?.deliveredMail.size?[JSON.stringify(Array.from(observer.deliveredMail,id=>Number(id.slice(1))))]:[]),DIGEST_LIMIT+1);
      for(const message of messages) {
        const wake:WaitResult={reason:'urgent',role:actor,cursor,...(message.task_id?{task:`T${message.task_id}`}:{}) ,message:{id:`M${message.id}`,sender:message.sender,summary:noticeBody(s,message.id,message.body).replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim(),truncated:!!message.truncated,reply:!!message.reply,now:!!message.wake_now,...(message.truncated?{inbox_command:`sassato inbox --peek --as ${actor} --workspace ${s.workspace}`}:{})}};
        if(!settle)return wake;
        const included=add(entryFor(s,wake),true);
        if(message.wake_now)return digest('immediate',wake);
        if(!included)return priority?digest('immediate',priority):digest('capacity');
      }
      if(entries.size&&window.reason(clock.monotonic())==='max')return priority?digest('immediate',priority):digest('max');
      const events=s.all(`SELECT id,entity,entity_id,actor,action,detail FROM events WHERE workspace_id=? AND id>? AND id<=? AND ${RELEVANT_EVENTS} ORDER BY id LIMIT 200`,s.ws,cursor,bound,actor,actor);
      more=events.length===200;
      for(const raw of events) {
        // A claim of this role's reads as the mail's sent event; another role's claim is passed over (T4245).
        const event=claimedAsSent(s,actor,raw);
        if(!event){cursor=raw.id;continue;}
        const wake=workflow(s,actor,event);
        if(!settle){cursor=event.id;if(wake&&!skip.has(wake.message?.reply?'reply-needed':wake.reason))return wake;continue;}
        // Ordinary mail opens a digest of its own (T1233): before, it joined one only while another entry was
        // open, and otherwise the cursor passed it unseen. Other extra kinds still only join an open digest.
        const entry=wake?entryFor(s,wake,event):entries.size||event.entity==='message'?extraDuringDigest(s,actor,event):undefined;
        if(collectMail && entry?.kind==='mail'){mailDue=0;cursor=event.id;continue;}
        if(entry&&!add(entry)) {
          if(wake&&['answer','supervisor-ping'].includes(wake.reason))return digest('immediate',priority??wake);
          return priority?digest('immediate',priority):digest('capacity'); // Never cross an omitted relevant event.
        }
        cursor=event.id;
        // A ping returns at once; an answer reads on to the end of the events already there, so answers
        // given together come in one digest (T1099).
        if(wake?.reason==='supervisor-ping'||wake?.reason==='reminder'||wake?.reason==='job-finished')return digest('immediate',priority??wake);
        if(wake?.reason==='answer')priority??=wake;
      }
      if(!more){cursor=Math.max(cursor,bound);scanned=bound;}
      // A full page with an answer still ahead goes on to the next page (T2780): returning here put the same answer in each of a
      // fresh role's ~480 pages. It is delivered once, when the scan reaches it or runs out of events.
      return priority&&!(more&&priority.cursor>cursor)?digest('immediate',priority):undefined;
    });
    // Before the return: a waiter that wakes at each mark would otherwise never look.
    if(clock.now()>=stallsNext) {const busy=tellStalls(s,Math.floor(clock.now()))==='busy';stallsNext=busy&&nextLook(clock.now())-clock.now()>20000?clock.now()+10000:nextLook(clock.now());}
    // A schedule or reminder just made is seen at once; one that only came due is seen within five seconds (T5100).
    if(ticks){checkRunners();if(!unchanged||clock.monotonic()>=ticksNext){tickIfDue(s,Math.floor(clock.now()));ticksNext=clock.monotonic()+5000;}}
    if(result)return result;
    // A pass that ran to its end has read everything up to the mark; a full page has more to read at once.
    if(!unchanged)seenMark=more?'':mark;
    if(idle&&!idleReceipt&&clock.monotonic()>=idleState.next) {
      const receipt=s.snapshot(()=>scanIdle(s,actor,clock,idle,idleState,skip,!!nudgeMinutes));
      if(receipt) {
        const wake=idleResult(actor,cursor,receipt);
        if(!settle)return wake;
        if(!add(entryFor(s,wake)))return digest('capacity');
        idleReceipt=receipt;
      }
    }
    if(nudgeMinutes&&!nudged&&clock.now()>=nudgeState.next) {
      // The check and its write share one write transaction, so two waiters or a late answer cannot double it.
      const due=s.tx(()=>{
        // The pace may have changed since the wait began; the interval and the count are read together.
        nudgeMinutes=nudgePace(workspaceSettings(s)).minutes;
        if(!nudgeMinutes)return undefined;
        const found=scanNudge(s,actor,nudgeMinutes,Math.floor(clock.now()),nudgeState);
        if(found?.escalate) {
          const to=escalateTo(workspaceSettings(s),actor);
          // The mail is the role's own write, so the escalation event comes after it and still marks the end.
          const missed=found.count===2?'answered neither of two nudges':found.count===1?'did not answer its nudge':`answered none of ${found.count} nudges`;
          const mail=to?send(s,[to],`${actor} has written nothing for ${nudgeMinutes*(found.count+1)} minutes and ${missed} (an idle reason or a take). No more nudges until it writes.`):undefined;
          s.event('nudge',actor,'escalated',{minutes:nudgeMinutes,to,...(mail?{mail:Number(mail.id.slice(1))}:{})});
        } else if(found) {
          // The text is built before the event, so a nudge is recorded only when it can be delivered.
          const text=nudgeText(s,actor,nudgeMinutes,found.count,found.tasks);
          s.event('nudge',actor,'sent',{minutes:nudgeMinutes,count:found.count,tasks:found.tasks});
          return {...found,text};
        }
        return found;
      });
      if(due&&!due.escalate) {
        const text=due.text!;
        const wake:WaitResult={reason:'nudge',role:actor,cursor,...(due.tasks.length?{tasks:due.tasks}:{}),nudge:{minutes:nudgeMinutes,count:due.count,text}};
        if(!settle)return wake;
        if(!add(entryFor(s,wake)))return digest('capacity');
        nudged=true;
      }
    }
    if(nudgeMinutes&&!nudged&&clock.now()>=freeNext) {
      // T2829: the free nudge, from the busy and free marks, shares the nudge's wake and its one-per-wait rule.
      const free=s.tx(()=>scanFree(s,actor,Math.floor(clock.now())));
      freeNext=free.next;
      if(free.nudge) {
        const wake:WaitResult={reason:'nudge',role:actor,cursor,tasks:free.nudge.tasks,nudge:{minutes:free.nudge.minutes,count:free.nudge.count,text:free.nudge.text}};
        if(!settle)return wake;
        if(!add(entryFor(s,wake)))return digest('capacity');
        nudged=true;
      }
    }
    // Check the deadline even on a quiet database. A read or acknowledgement
    // while asleep may have removed the oldest message.
    if(mailDue<=clock.now()) {
      const due=s.snapshot(()=>{
        const oldest=deferredMail(1,true)[0];
        mailDue=oldest?Date.parse(oldest.created_at)+ORDINARY_MAIL_SECONDS*1000:Infinity;
        if(!oldest || mailDue>clock.now())return;
        const entry=extraDuringDigest(s,actor,oldest);
        if(entry)add(entry);
        return digest('deadline');
      });
      if(due)return due;
    }
    const at=clock.monotonic(),flush=window.reason(at);
    if(entries.size&&flush)return digest(flush);
    const remaining=deadline-at;
    if(remaining<=0)return entries.size?digest('deadline'):{reason:'timeout',role:actor,cursor};
    // A bounded snapshot permits writers and checkpoints between batches and sleeps.
    const idleDelay=idle&&!idleReceipt?idleState.next-at:Infinity;
    const nudgeDelay=nudgeMinutes&&!nudged?Math.max(0,Math.min(nudgeState.next,freeNext)-clock.now()):Infinity;
    await clock.sleep(nextPause(more,remaining,Math.min(window.deadline()-at,idleDelay,nudgeDelay,mailDue-clock.now(),Math.max(0,kindNext-clock.now()))));
  }
}
function idleWork(s:Store,actor:string) {
  const doing=s.all(`SELECT t.id FROM tasks t WHERE t.workspace_id=? AND t.owner=? AND t.status='doing' AND ${TASK_DUE_SQL} ORDER BY t.priority DESC,t.id LIMIT ?`,s.ws,actor,now(),IDLE_TASK_LIMIT).map(r=>`T${r.id}`);
  if(doing.length)return {reason:'own-work' as const,tasks:doing};
  const open=idleOpenWork(s,actor);
  if(open.length)return {reason:'open-work' as const,tasks:open};
  const spare=idleSpareWork(s,actor);
  return spare.length?{reason:'spare-work' as const,tasks:spare}:undefined;
}

const DAY=24*60*60_000;
// A role's own writes; its bookkeeping (checkpoints, progress, its waiter and the nudges it gets) is not work.
const idleActivity=(s:Store,actor:string,since:number)=>s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND id>? AND actor=?
  AND entity NOT IN ('wip','checkpoint','session','notification-progress','wake-enrollment','wake-delivery','watch-dispatch','supervisor-ping','waiter','nudge','stall','check','report','escalation','supervisor','ask-guard')
  AND NOT ${WATCHERS}
  ORDER BY id DESC LIMIT 1`,s.ws,since,actor);

// Only work the role can do warrants a nudge. An explicit assignment does not
// need a free worker slot, and unrelated open tasks cannot crowd it out.
function assignedWork(s: Store, actor: string, limit: number, at = now(), future = false) {
  return s.all(`SELECT t.id,t.status,t.not_before FROM tasks t WHERE t.workspace_id=? AND t.status IN ('open','doing') AND t.kind='work' AND ${WAKEABLE_TASK_SQL} AND ${levelSql(s)} AND t.human_only=0
    AND ${future ? 't.not_before>?' : TASK_DUE_SQL}
    AND ((t.status='doing' AND t.owner=?) OR (t.status='open' AND t.spare=0
      AND (t.owner=? OR (t.owner IS NULL AND t.for_role=?))))
    AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on
      WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')
    ORDER BY t.status='doing' DESC,t.priority DESC,t.id LIMIT ?`,s.ws,at,actor,actor,actor,limit);
}

export function nudgeWork(s: Store, actor: string) {
  const rows=assignedWork(s,actor,IDLE_TASK_LIMIT);
  if(rows.length) return {reason:rows[0].status==='doing'?'own-work' as const:'open-work' as const,
    tasks:rows.filter(r=>r.status===rows[0].status).map(r=>`T${r.id}`)};
  const task=offeredTask(s,actor);
  return task ? {reason:'open-work' as const,tasks:[task], offered:true} : undefined;
}

// Capacity changes have no task event. Persist transitions across waiter re-arms and
// share them between the quiet and free scans. Read-only callers never observe here.
function scanWork(s: Store, actor: string, wall: number) {
  const work = nudgeWork(s, actor);
  if (work && !work.offered) return work;
  const last = s.get(`SELECT action,created_at FROM events WHERE workspace_id=? AND entity='nudge'
    AND entity_id=? AND action IN ('no-work','pick-empty','pick-available') ORDER BY id DESC LIMIT 1`, s.ws, actor);
  if (!work) {
    if (!last || last.action === 'pick-available') s.event('nudge', actor, 'pick-empty');
    return;
  }
  if (!last) return work;
  if (last.action === 'pick-available') return { ...work, since: Date.parse(last.created_at) };
  s.event('nudge', actor, 'pick-available', {}, new Date(wall).toISOString());
  return { ...work, since: wall };
}

// The first reminder needs a full interval with actionable work. An older assignment
// may be hidden by the display limit or by a doing task taking precedence.
function waitedEnough(s: Store, actor: string, work: NonNullable<ReturnType<typeof scanWork>>, cutoff: number): boolean {
  if ('since' in work && work.since > cutoff) return false;
  if (work.tasks.some(id => becameReady(s, id) <= cutoff)) return true;
  // A higher-priority offer can hide an older task that still fits this worker.
  if (work.offered) return !!offeredTask(s, actor, {}, id => becameReady(s, id) <= cutoff);
  if (work.reason === 'open-work' && work.tasks.length < IDLE_TASK_LIMIT) return false;
  return assignedWork(s, actor, -1).some(row => becameReady(s, 'T' + row.id) <= cutoff);
}

// The nudge (T1253). A quiet role with actionable work is asked why; it answers with idle-reason or by taking a task. After an answer it is not nudged again until
// something changes for it (urgent or needs-reply mail, or an event that would wake it: a task assigned or made
// ready, a block resolved), or one hour passes after a plain idle reason (T3054). Ordinary mail is no change
// (T1921). A reason given with hours holds that long whatever
// changes, and the count starts when it runs out. Unanswered, it is nudged once more after the same interval, then the escalation role gets one
// ordinary mail, and the nudges stop until the role writes again.
interface NudgeState {next:number;start:{id:number;at:number};checked:number;answer:number;change?:{id:number;at:number}}
const NUDGE_RECHECK=60_000;
const DEFAULT_IDLE_REASON_MS=60*60_000;
// changeFor and scoredEntries ask workflow about the same task transitions.
// Avoid materializing historical notes, renewals and mail addressed to other roles.
const WORKFLOW_TASK=`(entity='task' AND action IN
        ('created','imported','updated','reassigned','reopened','released','handed-off','dependency-removed','completed',
         'dropped','import-repaired','blocked','blocker-resolved','submitted','review-approved','review-rejected'))`;
function changeFor(s:Store,actor:string,after:number):Row|undefined {
  for(;;) {
    const events=s.all(`SELECT id,entity,entity_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND id>? AND
      (${WORKFLOW_TASK} OR (entity='question' AND action='answered') OR
        (entity='message' AND action='sent' AND EXISTS (SELECT 1 FROM receipts r WHERE r.workspace_id=events.workspace_id
          AND r.recipient=? AND r.message_id=CAST(substr(events.entity_id,2) AS INTEGER))))
      ORDER BY id LIMIT 500`,s.ws,after,actor);
    for(const event of events) {
      if(event.actor===actor&&!ownTick(event))continue;
      if(event.entity==='message'&&event.action==='sent'&&/^M\d+$/.test(event.entity_id)&&
        s.get('SELECT 1 FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.message_id=? AND r.recipient=? AND m.urgent=1',s.ws,Number(event.entity_id.slice(1)),actor))return event;
      if(workflow(s,actor,event))return event;
    }
    if(events.length<500)return undefined;
    after=events[events.length-1].id;
  }
}
/** A role's own write in SQL (T1253): not its bookkeeping, a read, an acknowledgement or a lease renewal. Shared by
 * the nudge and the stats time table, so 'working' there means what the nudge counts. */
export const OWN_WRITE=`entity NOT IN ('wip','checkpoint','session','notification-progress','wake-enrollment','wake-delivery','watch-dispatch','supervisor-ping','waiter','nudge','stall','check','report','escalation','supervisor','ask-guard')
    AND NOT (entity='message' AND action IN ('read','done')) AND NOT (entity='task' AND action='renewed')
    AND NOT ${WATCHERS}`;

// A new commit in the same checkout or a new reported result can show local work.
// Neither a changed recovery narrative nor the cursor, save time or WIP version proves it.
// Walk back across administrative saves to the first baseline outside the interval.
function checkpointWork(s: Store, role: string, started: string, recent: (at: number) => boolean): boolean {
  let repository: Row | undefined, results: string[] | undefined;
  // Bound the look even if a worker saves on every notification. An incomplete
  // comparison cannot establish progress.
  const limit = 32;
  const rows = s.all(`SELECT id,created_at,detail FROM events WHERE workspace_id=? AND entity='checkpoint'
    AND entity_id=? AND actor=? AND action='saved' AND created_at>=? ORDER BY id DESC LIMIT ?`, s.ws, role, role, started, limit);
  for (const row of rows) {
    const baseline = !recent(Date.parse(row.created_at));
    if (baseline && !repository && !results) break;
    let detail: Row;
    try { detail = JSON.parse(row.detail); } catch { continue; }
    const evidence = inspectRecoveryEvidence(detail?.evidence, { role, event_id: row.id }).evidence as Row | null;
    if (!evidence) continue;
    const repo = evidence.observed.repository;
    if (repo.status === 'available' && repo.head) {
      if (repository && repo.git_dir === repository.git_dir && repo.branch === repository.branch && repo.head !== repository.head) return true;
      repository = baseline ? undefined : repo;
    }
    const report = evidence.reported;
    if (report) {
      const prior = [...report.artifacts, ...report.validation.map((v: Row) => JSON.stringify([v.command, v.result]))];
      if (results?.some(result => !prior.includes(result))) return true;
      results = baseline ? undefined : prior;
    }
  }
  return rows.length < limit && !!results?.length;
}

export interface StalledWork { stalled_task?: string; dropped_dependency?: { task: string; prerequisite: string } }

/** A live Codex session can acknowledge every ping without advancing its work.
 * Share the same decision between the supervisor and the next ordinary wake. */
export function stalledWork(s: Store, role: string, now: number): StalledWork | undefined {
  const session = s.get('SELECT provider,started_at,ended_at FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1', s.ws, role);
  const interval = 30 * 60_000;
  if (session?.provider !== 'codex' || session.ended_at || now - Date.parse(session.started_at) < interval) return;
  if (!s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND owner=? AND status='doing' AND kind='work' AND human_only=0", s.ws, role)) return;
  if (s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND (status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]'))", s.ws, role)) return;
  const progress = s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE}
    AND entity!='message' AND NOT (entity='idle' AND action='reason') ORDER BY id DESC LIMIT 1`, s.ws, role);
  const since = Math.max(Date.parse(session.started_at), progress ? Date.parse(progress.created_at) : 0);
  const quiet = quietAt(workspaceSettings(s).quiet_hours);
  const recent = (at: number) => !lasted(at, now, interval, quiet);
  if (quiet(now) || recent(since) || holdActive(s, now)) return;
  // Silence belongs to the existing liveness checks. Require evidence of a response.
  if (!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND actor=? AND id>? AND created_at>=?
    AND ((entity='supervisor-ping' AND action='acknowledged') OR (entity='message' AND action IN ('done','sent') AND NOT ${WATCHERS})
      OR entity='checkpoint' OR (entity='idle' AND action='reason')) LIMIT 1`, s.ws, role, progress?.id ?? 0, session.started_at)) return;
  if (checkpointWork(s, role, session.started_at, recent)) return;
  const [next] = assignedWork(s, role, 1);
  if (next) return { stalled_task: `T${next.id}` };
  // Cancellation never satisfies a prerequisite. Surface the repair separately from ready work.
  const dropped = s.get(`SELECT t.id,p.id AS prerequisite FROM tasks t
    JOIN dependencies d ON d.workspace_id=t.workspace_id AND d.task_id=t.id
    JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on
    WHERE t.workspace_id=? AND t.owner=? AND t.status='doing' AND t.kind='work' AND t.human_only=0 AND p.status='dropped'
      AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
      AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    ORDER BY t.priority DESC,t.id,p.id LIMIT 1`, s.ws, role);
  if (dropped) return { dropped_dependency: { task: `T${dropped.id}`, prerequisite: `T${dropped.prerequisite}` } };
}

const lastEmpty=(s:Store,actor:string)=>s.get("SELECT id,created_at FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action='no-work' ORDER BY id DESC LIMIT 1",s.ws,actor);

function scanNudge(s:Store,actor:string,minutes:number,wall:number,state:NudgeState):{count:number;tasks:string[];escalate?:true;text?:string}|undefined {
  // A write of the role's own, not a read, an acknowledgement or a lease renewal; with none, its first waiter or watch.
  const last=s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE}
    ORDER BY id DESC LIMIT 1`,s.ws,actor)??s.get("SELECT id,created_at FROM events WHERE workspace_id=? AND entity IN ('waiter','wake-enrollment') AND entity_id=? ORDER BY id LIMIT 1",s.ws,actor);
  let base=last?{id:Number(last.id),at:Date.parse(last.created_at)}:state.start;
  // A session that starts or resumes gets the full interval from its start, not from its last write.
  const start=sessionStart(s,actor,minutes);
  if(start&&start.id>base.id)base=start;
  const reason=s.get("SELECT id,created_at,detail FROM events WHERE workspace_id=? AND entity='idle' AND entity_id=? AND action='reason' ORDER BY id DESC LIMIT 1",s.ws,actor);
  const lastNudge=s.get("SELECT id FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action='sent' ORDER BY id DESC LIMIT 1",s.ws,actor);
  const take=lastNudge?s.get("SELECT id FROM events WHERE workspace_id=? AND entity='task' AND action='claimed' AND actor=? AND id>? ORDER BY id LIMIT 1",s.ws,actor,lastNudge.id):undefined;
  const answer=Math.max(Number(reason?.id??0),Number(take?.id??0));
  // A reason with hours (T1921): quiet until it runs out, then the interval counts from there.
  // The window holds even when the role takes a task inside it.
  const until=reason?reasonUntil(reason.detail):undefined;
  const plainUntil=reason&&Number(reason.id)===answer?Date.parse(reason.created_at)+DEFAULT_IDLE_REASON_MS:Infinity;
  if(until!==undefined&&wall<until){state.next=Math.min(until,wall+NUDGE_RECHECK);return undefined;}
  if(until!==undefined&&Number(reason!.id)===answer) {
    base={id:Math.max(base.id,answer),at:base.at};
  } else if(answer) {
    if(answer!==state.answer){state.answer=answer;state.checked=answer;state.change=undefined;}
    if(!state.change) {
      const change=changeFor(s,actor,state.checked);
      if(change)state.change={id:Number(change.id),at:Date.parse(change.created_at)};
      else {
        // Keep the high-water mark even after the reason expires. A new answer resets it above.
        state.checked=maximum(s);
        if(wall<plainUntil){state.next=Math.min(plainUntil,wall+NUDGE_RECHECK);return undefined;}
      }
    }
    if(state.change&&state.change.id>base.id)base=state.change;
  }
  // The interval never counts from inside a window, whichever way the count started.
  if(until!==undefined&&base.at<until)base={id:base.id,at:until};
  // The automatic reason is bookkeeping, never a worker response or a one-hour hold.
  // An empty queue ends the previous run of unanswered nudges.
  const empty=lastEmpty(s,actor);
  const nudges=s.all("SELECT action,created_at FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND id>? ORDER BY id",s.ws,actor,Math.max(base.id,empty?.id??0));
  if(nudges.some(n=>n.action==='escalated')){state.next=wall+NUDGE_RECHECK;return undefined;}
  const sent=nudges.filter(n=>n.action==='sent');
  const intervalDue=(sent.length?Date.parse(sent[sent.length-1].created_at):base.at)+minutes*60_000;
  const due=until===undefined&&Number(reason?.id)===answer&&!state.change?Math.max(intervalDue,plainUntil):intervalDue;
  state.next=Math.min(Math.max(due,wall+1000),wall+NUDGE_RECHECK);
  if(wall<due)return undefined;
  state.next=wall+NUDGE_RECHECK;
  const work=scanWork(s,actor,wall);
  if(!work) {
    if(!empty || nudges.some(n=>n.action==='sent'||n.action==='free') ||
       new Date(empty.created_at).toDateString()!==new Date(wall).toDateString()) {
      const [later] = assignedWork(s, actor, 1, new Date(wall).toISOString(), true);
      const reason = later ? delayText({ task: `T${later.id}`, not_before: later.not_before }) : settingRefusal(s, actor);
      s.event('nudge',actor,'no-work',{reason:reason ?? 'No actionable task held, assigned or offered by the pick.'});
    }
    return undefined;
  }
  if(!sent.length && !waitedEnough(s,actor,work,wall-minutes*60_000))return undefined;
  if(sent.length>=nudgePace(workspaceSettings(s)).nudges)return {count:sent.length,tasks:[],escalate:true};
  return {count:sent.length+1,tasks:work.tasks};
}
/**
 * T2829: a role whose last mark is free, holding a doing task or open tasks, is asked why after free_nudge_minutes (default 12), again every
 * free_nudge_repeat_minutes (10), and the third in a row is one mail to the escalation role. A busy mark ends it. A wait the role recorded with
 * --expect-minutes holds it for those minutes, at most 10; an idle reason holds it as the quiet nudge does (T2903):
 * for its explicit hours, or until one hour or a change for the role. A take or another write holds it one repeat
 * interval. A role that never marks is left to the quiet nudge.
 */
function scanFree(s:Store,actor:string,wall:number):{next:number;nudge?:{minutes:number;count:number;tasks:string[];text:string}} {
  const settings=workspaceSettings(s),first=(settings.free_nudge_minutes??DEFAULT_FREE_NUDGE_MINUTES)*60_000,again=(settings.free_nudge_repeat_minutes??DEFAULT_FREE_NUDGE_REPEAT_MINUTES)*60_000,later=wall+NUDGE_RECHECK;
  const mark=s.get("SELECT id,action,created_at FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action IN ('busy','free') ORDER BY id DESC LIMIT 1",s.ws,actor);
  const work=mark?.action==='free'&&first&&nudgePace(settings).minutes?scanWork(s,actor,wall):undefined;
  if(!mark||!work)return {next:later};
  // A write of its own (a take, an idle reason) is the answer: only the nudges after it count. The busy and free marks a nudged turn writes do not restart the count; once escalated, nothing more until a write.
  const wrote=s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE} ORDER BY id DESC LIMIT 1`,s.ws,actor);
  const after=Math.max(wrote?.id??0,lastEmpty(s,actor)?.id??0);
  if(s.get("SELECT id FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action='free-escalated' AND id>?",s.ws,actor,after))return {next:later};
  const nudges=s.all("SELECT created_at FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action='free' AND id>? ORDER BY id",s.ws,actor,after);
  // A quiet nudge since the mark counts as the last one, so the two never arrive back to back.
  const quiet=s.get("SELECT created_at FROM events WHERE workspace_id=? AND entity='nudge' AND entity_id=? AND action IN ('sent','escalated') AND id>? ORDER BY id DESC LIMIT 1",s.ws,actor,mark.id);
  const armed=s.get("SELECT created_at,detail FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed' ORDER BY id DESC LIMIT 1",s.ws,actor);
  let expect=0;
  try { expect=Number(JSON.parse(armed?.detail??'{}').expect_minutes)>0?Date.parse(armed!.created_at)+Math.min(Number(JSON.parse(armed!.detail).expect_minutes),10)*60_000:0; } catch { /* unreadable */ }
  const free=Date.parse(mark.created_at),count=nudges.length;
  // T2956: the reason is written inside the turn that ends in this free mark (busy, reason, free), so it comes after the busy mark before it, not after the free mark.
  const turnStart=Number(s.get("SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action='busy' AND id<?",s.ws,actor,mark.id)?.n||mark.id);
  // An idle reason answers both kinds of nudge.
  // T3079: a reason with hours holds for them whatever turn it was given in: the busy and free marks of a later turn (a note,
  // a checkpoint) end the turn, not the hours. The quiet nudge reads it the same way.
  const latest=s.get("SELECT id,created_at,detail FROM events WHERE workspace_id=? AND entity='idle' AND entity_id=? AND action='reason' ORDER BY id DESC LIMIT 1",s.ws,actor);
  const held=latest?reasonUntil(latest.detail):undefined;
  if(held!==undefined&&wall<held)return {next:Math.min(Math.max(held,wall+1000),later)};
  // T3243: a reason given since the role took the task it holds in doing answers for that task across later turns too,
  // until something changes for it (as the quiet nudge reads it); one from before it took the task does not. With
  // several held, the earliest of their latest takes bounds it: a write while holding any of them is about that work.
  const doing=work.reason==='own-work'?work.tasks:[];
  // Each held task's latest take by the role (0 when none is recorded, as for an import).
  const takes=new Map<string,number>(doing.map(t=>[t,Number(s.get("SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='claimed' AND actor=?",s.ws,t,actor)?.n??0)]));
  // The earliest recorded take; a task with none (0) does not pull it back to the start.
  const took=Math.min(Infinity,...[...takes.values()].filter(n=>n>0)),from=Number.isFinite(took)?took:0;
  const reason=latest&&Number(latest.id)>(from?Math.min(turnStart,from):0)?latest:undefined;
  const change=reason&&held===undefined?changeFor(s,actor,Number(reason.id)):undefined;
  if(reason&&held===undefined&&!change) {
    const until=Date.parse(reason.created_at)+DEFAULT_IDLE_REASON_MS;
    if(wall<until)return {next:Math.min(until,later)};
  }
  // T3243: a role that wrote on a task it holds in doing since its latest take of that task (a note or any change to it
  // but its making and take, mail naming it), or a checkpoint since the earliest of those takes, inside the quiet nudge's
  // window is at work on it, not free; the quiet nudge still asks after that window.
  const quiet0=nudgePace(settings).minutes*60_000;
  const on=doing.map(()=>"(id>? AND ((entity='task' AND entity_id=? AND action NOT IN ('created','claimed')) OR (entity='message' AND action='sent' AND json_extract(detail,'$.task')=?)))");
  const onIt=doing.length?s.get(`SELECT created_at FROM events WHERE workspace_id=? AND actor=? AND ((entity='checkpoint' AND id>?) OR ${on.join(' OR ')}) ORDER BY id DESC LIMIT 1`,
    s.ws,actor,from,...doing.flatMap(t=>[takes.get(t)??0,t,t])):undefined;
  const busyUntil=onIt?Date.parse(onIt.created_at)+quiet0:0;
  if(wall<busyUntil)return {next:Math.min(Math.max(busyUntil,wall+1000),later)};
  const due=Math.max(count?Date.parse(nudges[count-1].created_at)+again:Math.max(free+first,wrote?Date.parse(wrote.created_at)+again:0),expect,quiet?Date.parse(quiet.created_at)+again:0,change?Date.parse(change.created_at)+again:0);
  if(wall<due)return {next:Math.min(Math.max(due,wall+1000),later)};
  if(!count && !waitedEnough(s,actor,work,wall-first))return {next:later};
  const tasks=work.tasks.slice(0,1),minutes=Math.round((wall-free)/60_000);
  // T5980: in hand is what the role owns; another task is only the first of what it could take.
  const own=s.task(tasks[0]).owner===actor;
  if(count>=2) {
    const to=escalateTo(settings,actor);
    const mail=to?send(s,[to],`${actor} has been free for ${minutes} minutes with ${tasks[0]} ${own?'in hand':'ready for it'} and answered neither of two nudges (an idle reason or a take). No more nudges until it goes busy.`):undefined;
    s.event('nudge',actor,'free-escalated',{minutes,tasks,to,...(mail?{mail:Number(mail.id.slice(1))}:{})});
    return {next:later};
  }
  s.event('nudge',actor,'free',{minutes,count:count+1,tasks});
  const text=`You have been marked free for ${minutes} minutes, ${own?`with ${tasks[0]} in hand`:`and ${tasks[0]} is ready for you`} (nudge ${count+1} of 2, then ${escalateTo(settings,actor)??'the escalation role'} is told). Answer with sassato idle-reason "why" --as ${actor} --workspace ${s.workspace}, or take a task.`;
  return {next:wall+again,nudge:{minutes,count:count+1,tasks,text}};
}
function reasonUntil(detail:string):number|undefined {
  try { const at=Date.parse(JSON.parse(detail).until); return Number.isFinite(at)?at:undefined; } catch { return undefined; }
}
// The latest start of the role's session: its registration, or a waiter armed when the one before it never
// ended (the session died) or ended longer than the nudge interval ago. A re-arm right after a wake is no start.
function sessionStart(s:Store,actor:string,minutes:number):{id:number;at:number}|undefined {
  const at=(row:Row)=>({id:Number(row.id),at:Date.parse(row.created_at)});
  const registered=s.get("SELECT id,created_at FROM events WHERE workspace_id=? AND entity='session' AND action='registered' AND actor=? ORDER BY id DESC LIMIT 1",s.ws,actor);
  const waiters=s.all("SELECT id,action,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action IN ('armed','ended') ORDER BY id DESC LIMIT 200",s.ws,actor);
  let armed:Row|undefined;
  for(let i=0;i<waiters.length&&!armed;i++) {
    if(waiters[i].action!=='armed')continue;
    const before=waiters[i+1];
    if(before?before.action==='armed'||Date.parse(waiters[i].created_at)-Date.parse(before.created_at)>minutes*60_000:waiters.length<200)armed=waiters[i];
  }
  // A launcher's watch that opens is a start too: a watched role arms no waiter of its own.
  const watched=s.get("SELECT id,created_at FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? AND action='opened' ORDER BY id DESC LIMIT 1",s.ws,actor);
  const found=[registered,armed,watched].filter((row):row is Row=>!!row).map(at).sort((x,y)=>y.id-x.id);
  return found[0];
}
function nudgeText(s:Store,actor:string,minutes:number,count:number,tasks:string[]):string {
  const answer=`Answer with sassato idle-reason "why" --as ${actor} --workspace ${s.workspace}, or take a task`;
  const ready=`Ready for you: ${tasks.join(', ')}.`;
  const settings=workspaceSettings(s);
  // At high pace a spare task is named too, unless the ready ones are spare already.
  const spare=settings.pace==='high'?idleSpareWork(s,actor).find(id=>!tasks.includes(id)):undefined;
  return `No write from you for ${minutes} minutes (nudge ${count} of ${nudgePace(settings).nudges}). ${answer}; a plain idle reason holds nudges for up to one hour or until something changes for you. ${ready}${spare?` Spare: ${spare}.`:''}`;
}

// Whether anything since the last idle wake makes the next one news (T1348). For own work, the holder's
// own writes on the listed tasks (a note answering the reminder) are not: the back-off goes on. Another
// role's change to one of them, even one followed by the holder's note, and the holder's writes elsewhere are.
function idleChange(s:Store,actor:string,observed:number,held:string[]):boolean {
  if(!held.length)return Boolean(idleActivity(s,actor,observed));
  const marks=held.map(()=>'?').join(',');
  return Boolean(s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND entity='task' AND entity_id IN (${marks}) AND actor!=? LIMIT 1`,s.ws,observed,...held,actor)||
    s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND actor=?
      AND entity NOT IN ('wip','checkpoint','session','notification-progress','wake-enrollment','wake-delivery','watch-dispatch','supervisor-ping','waiter','nudge','stall','check','report','escalation','supervisor','ask-guard')
      AND NOT ${WATCHERS}
      AND NOT (entity='task' AND entity_id IN (${marks})) LIMIT 1`,s.ws,observed,actor,...held));
}

function scanIdle(s:Store,actor:string,clock:WaitClock,interval:number,state:{next:number;from:number},skip:Set<string>,nudging=false):IdleDelivery|undefined {
  const now=clock.monotonic(), wall=Math.floor(clock.now());
  const activity=idleActivity(s,actor,state.from);
  if(activity) {
    state.from=activity.id;
    const age=Math.max(0,wall-Date.parse(activity.created_at))||0;
    state.next=now+Math.max(0,interval-age);
    if(state.next>now)return undefined;
  }
  state.next=now+interval;
  // An unrelated open task must not wake the same agent through its idle
  // reminder instead. Keep the separately configured spare-work offer.
  const work=nudging ? nudgeWork(s,actor) ?? {reason:'spare-work' as const,tasks:idleSpareWork(s,actor)} : idleWork(s,actor);
  if(!work?.tasks.length||skip.has(work.reason))return undefined;
  const tasks=work.tasks.map(id=>({id,version:Number(s.get('SELECT version FROM tasks WHERE workspace_id=? AND id=?',s.ws,Number(id.slice(1)))!.version)}));
  let previous:IdleDelivery|undefined;
  try {previous=lastIdleDelivery(s,getNotificationProgress(s,actor));}
  catch(error) {
    // An explicit preview can replay even when its stored progress cannot be read.
    if(!(error instanceof AppError)||error.code!==4)throw error;
  }
  if(previous?.kind===work.reason && previous.delivered<=wall && tasks.length===previous.tasks.length &&
    tasks.every(task=>previous.tasks.some(old=>old.id===task.id&&(old.version===task.version||work.reason==='own-work'))) &&
    !idleChange(s,actor,previous.observed,work.reason==='own-work'?work.tasks:[])) {
    const delay=Math.min(DAY,interval*2**Math.min(previous.repeats,16));
    if(wall<previous.delivered+delay) {
      state.next=Math.min(state.next,now+previous.delivered+delay-wall);
      return undefined;
    }
    return {kind:work.reason,tasks,observed:maximum(s),since:previous.since,delivered:wall,repeats:Math.min(previous.repeats+1,16)};
  }
  return {kind:work.reason,tasks,observed:maximum(s),since:wall,delivered:wall,repeats:0};
}

export function unchangedIdleText(idle:IdleDelivery|undefined):string|undefined {
  if(!idle?.repeats)return undefined;
  return `unchanged since ${new Date(idle.since).toISOString()} · ${idle.tasks.map(task=>`${task.id} version ${task.version}`).join(', ')}`;
}

function idleResult(role:string,cursor:number,idle:IdleDelivery):WaitResult {
  const tasks=idle.tasks.map(task=>task.id);
  return {role,cursor,reason:idle.kind,task:tasks[0],tasks,idle};
}

interface ScoredEntry extends ScoredItem {
  entry:DigestEntry;
  signal?:WaitResult;
}

/** Read every eligible obligation in one snapshot, including quiet mail that has no timer. */
/** A message's scored item: its points (or urgency), the orchestrator's deferral, and its age from its sent event. */
function scoredMail(s:Store,actor:string,settings:WorkspaceSettings,skip:Set<string>,event:Row,message:Row,summary?:string):ScoredEntry|undefined {
  let mirror=false;
  try {const audit=JSON.parse(event.detail);if(audit?.daily_feedback)return undefined;mirror=audit?.workflow_mirror===true||typeof audit?.task_id==='string'&&typeof audit?.body==='string';} catch { /* Read the stored message flags if older audit metadata is absent. */ }
  const points=message.urgency??(message.urgent?5:message.reply?3:1);
  const deferred=settings.orchestrator===actor && !mirror && !message.urgent && !message.reply && points===1;
  if(deferred && message.state!=='unread')return undefined;
  const weight=mirror||deferred?0:points;
  const kind=message.reply?'reply-needed':message.urgent||weight>=5?'urgent':'mail';
  if(!message.wake_now&&weight<=1&&skip.has(kind))return undefined;
  // An offer passes its own summary: its body is never read (T4245).
  const entry:DigestEntry={id:event.entity_id,event_id:`E${event.id}`,from:message.sender,kind,group:digestGroup(kind),summary:summary??digestText(noticeBody(s,message.id,message.body)),
    ...(message.task_id?{task:`T${message.task_id}`}:{})};
  return {at:Date.parse(event.created_at),event:event.id,weight,entry,...(deferred?{maxWaitSeconds:ORDINARY_MAIL_SECONDS}:{}),...(message.wake_now?{immediate:'now' as const}:{})};
}
function scoredEntries(s:Store,actor:string,cursor:number,settings:WorkspaceSettings,seen:Set<number>,deliveredMail?:ReadonlySet<string>):ScoredEntry[] {
  const skip=new Set(settings.digest_skip?.[actor]??[]);
  const found:ScoredEntry[]=[];
  const ready=new Set<string>();
  const events=s.all(`SELECT id,entity,entity_id,actor,action,detail,created_at FROM events
    WHERE workspace_id=? AND id>? AND (
      (entity='message' AND action='sent' AND EXISTS (
        SELECT 1 FROM receipts r WHERE r.workspace_id=events.workspace_id AND r.recipient=?
        AND r.state!='done' AND r.message_id=CAST(substr(events.entity_id,2) AS INTEGER)
      )) OR (entity='question' AND action='answered') OR
      (entity='supervisor-ping' AND action='requested') OR (((entity='reminder' AND action='due') OR (entity='job' AND action='finished')) AND entity_id=?) OR ${WORKFLOW_TASK}
      OR (entity='message' AND action='claimed' AND json_valid(detail) AND json_extract(detail,'$.role')=?)
      OR (entity='message' AND action='unclaimed' AND json_valid(detail) AND json_extract(detail,'$.sender')=?))
    ORDER BY id`,s.ws,cursor,actor,actor,actor,actor);
  for(const raw of events) {
    // T4245: a slot's own claim is read as the mail's sent event; one given back or already delivered is passed over.
    const event=raw.action==='claimed'?claimedAsSent(s,actor,raw):raw;
    if(!event)continue;
    if(event.action==='unclaimed') {
      if(seen.has(event.id))continue;
      found.push({at:Date.parse(event.created_at),event:event.id,weight:3,entry:{id:event.entity_id,event_id:`E${event.id}`,from:actor,kind:'unclaimed',group:'other',
        summary:unclaimedNotice(actor,s.workspace)}});
      continue;
    }
    if(event.actor===actor&&event.entity!=='supervisor-ping'&&event.entity!=='reminder'&&event.entity!=='job'&&!ownTick(event))continue;
    const at=Date.parse(event.created_at);
    if(event.entity==='message'){
      if(seen.has(event.id)||deliveredMail?.has(event.entity_id))continue;
      const message=s.get(`SELECT r.state,m.id,m.sender,m.body,m.task_id,m.reply,m.urgent,m.urgency,
        coalesce(m.immediate,${MESSAGE_NOW_SQL}) AS wake_now
        FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
        WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND 'M'||m.id=?`,s.ws,actor,event.entity_id);
      if(!message)continue;
      // T4245: a kind's mail counts once for its claimer, by the claim; the sent event counts for named recipients only.
      if(raw.action==='sent'&&s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=?',s.ws,message.id,actor))continue;
      const item=scoredMail(s,actor,settings,skip,event,message);
      if(item)found.push(item);
      continue;
    }
    let signal=workflow(s,actor,event);
    if(signal&&(signal.reason==='task-assigned'||signal.reason==='task-ready')){
      if(skip.has(signal.reason))continue;
      const tasks=(signal.tasks??[]).filter(task=>{
        const n=Number(task.slice(1));
        if(signal?.reason==='task-ready' && !available(s,actor,'t.id=?',[n],true).length)return false;
        if(signal?.reason==='task-assigned' && s.role(actor).kind!=='human' && s.get(
          'SELECT 1 FROM tasks WHERE workspace_id=? AND id=? AND human_only=1',s.ws,n))return false;
        const later=s.get(`SELECT 1 FROM events e WHERE e.workspace_id=? AND e.id>? AND ((e.entity='task'
          AND e.entity_id=? AND (e.action IN ('reopened','released','handed-off') OR
            (e.action='updated' AND CASE WHEN json_valid(e.detail) THEN
              json_extract(e.detail,'$.before.for_role') IS NOT json_extract(e.detail,'$.after.for_role') OR
              json_extract(e.detail,'$.before.human_only') IS NOT json_extract(e.detail,'$.after.human_only') ELSE 0 END)))
          OR (?='completed' AND e.entity='task' AND e.action='completed' AND EXISTS (
            SELECT 1 FROM dependencies d WHERE d.workspace_id=e.workspace_id AND d.task_id=? AND e.entity_id='T'||d.depends_on))) LIMIT 1`,
          s.ws,event.id,task,event.action,n);
        if(later||ready.has(task))return false;
        ready.add(task);return true;
      });
      if(!tasks.length)continue;
      signal={...signal,task:tasks[0],tasks};
    }
    // Delivered entries still represent their current obligation until the cursor passes them.
    // Superseded transitions above cannot mask a newer assignment or readiness transition.
    if(seen.has(event.id))continue;
    const entry=signal?entryFor(s,signal,event):extraDuringDigest(s,actor,event);
    if(!entry)continue;
    const immediate=signal?.reason==='supervisor-ping'||signal?.reason==='answer'||signal?.reason==='reminder'||signal?.reason==='job-finished'?signal.reason:undefined;
    if(!immediate&&skip.has(entry.kind))continue;
    found.push({at,event:event.id,entry,weight:WORKFLOW_WAKE_POINTS[entry.kind]??0,immediate,signal});
  }
  return found;
}

async function waitForScoredWork(s:Store,actor:string,cursor:number,initialLatest:number,timeout:number,
  options:WaitOptions,observer?:WaitObserver):Promise<WaitResult> {
  const clock=options.clock??systemClock;
  const deadline=timeout?clock.monotonic()+timeout*1000:Infinity;
  const idleOverride=options.idleMinutes===undefined?undefined:integer(options.idleMinutes,'idle minutes',0,10_080);
  const idleState={next:clock.monotonic(),from:initialLatest};
  let previousInterval=0;
  let stallsNext=options.nudge?nextLook(clock.now()):Infinity;
  // The waiters that look for stalls issue the due schedules too (T1805), from their first look on.
  const ticks=!!options.nudge;
  const checkRunners=runnerPoll(s,clock);
  const stopResult=(settings:WorkspaceSettings):WaitResult|undefined=>{
    const file=stopFilesOf(options.stopFile,settings.stop_file).find(path=>existsSync(path));
    if(file)return {reason:'stop',role:actor,cursor,stop:{file}};
    const request=s.get('SELECT id,acknowledged_at FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,actor);
    if(request)return {reason:'stop',role:actor,cursor,stop:{id:`R${request.id}`,acknowledged:!!request.acknowledged_at}};
  };
  let beatNext=0;
  // T4245: the same kind step as the settle waiter. A slot's waiter claims (its claims come back as claimed events); a
  // launcher only offers; both give back claims that are over and tell their role's unclaimed mail (unclaimed events).
  const kindMode=options.kindMail;let kindNext=kindMode?0:Infinity,kindMark='',offers:ScoredEntry[]=[];
  const kindStep=()=>{
    const mark=s.snapshot(()=>changeMark(s));
    if(!kindMode||mark===kindMark&&clock.now()<kindNext)return;
    kindMark=mark;
    const at=clock.now(),look=s.snapshot(()=>({open:claimable(s,actor,at),due:kindDue(s,actor,at)}));
    if(kindMode==='offer') {
      if(look.due<=at)s.tx(()=>{sweepClaims(s,{now:at,kinds:kindsOf(s,actor)});noticeUnclaimed(s,actor,at);});
      // Scored as the same mail named to this role would be (points, urgency, deferral, age from its sending).
      offers=s.snapshot(()=>{
        const settings=workspaceSettings(s),skip=new Set(settings.digest_skip?.[actor]??[]);
        return claimable(s,actor,at).flatMap(m=>{
          const sent=s.get("SELECT id,entity,entity_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent' ORDER BY id LIMIT 1",s.ws,`M${m.message_id}`);
          // Metadata only: an offer never reads the mail's text.
          const message=sent&&s.get(`SELECT 'unread' AS state,m.id,m.sender,m.task_id,m.reply,m.urgent,m.urgency,coalesce(m.immediate,${MESSAGE_NOW_SQL}) AS wake_now
            FROM messages m WHERE m.workspace_id=? AND m.id=?`,s.ws,m.message_id);
          const item=message&&scoredMail(s,actor,settings,skip,sent,message,`mail to ${m.kind}; this wake claims it for ${actor}`);
          return item?[{...item,entry:{...item.entry,kind:'kind-mail',offer:offerKey(s,Number(m.message_id))}}]:[];
        });
      });
    } else if(look.open.length||look.due<=at)s.tx(()=>{claimKindMail(s,actor,{now:at});noticeUnclaimed(s,actor,at);});
    if(look.due<=at||look.open.length){const next=s.snapshot(()=>kindDue(s,actor,clock.now()));kindNext=next>clock.now()?next:at+60_000;}
    else kindNext=look.due;
  };
  for(;;){
    options.onPoll?.();
    const stop=s.snapshot(()=>stopResult(workspaceSettings(s)));
    if(stop)return stop;
    observer?.inspect();
    kindStep();
    if(ticks&&clock.monotonic()>=beatNext){touchBeat(s,actor);beatNext=clock.monotonic()+BEAT_EVERY;}
    if(clock.now()>=stallsNext) {const busy=tellStalls(s,Math.floor(clock.now()))==='busy';stallsNext=busy&&nextLook(clock.now())-clock.now()>20000?clock.now()+10000:nextLook(clock.now());}
    if(ticks){checkRunners();tickIfDue(s,Math.floor(clock.now()));}
    const scan=s.snapshot(()=>{
      const settings=workspaceSettings(s);
      const stop=stopResult(settings);
      if(stop)return {result:stop};
      if(settings.wake_mode==='legacy')return {legacy:true};
      const latest=maximum(s);
      const {seen,through}=scoredDeliveryState(s,actor,cursor);
      const pending=scoredEntries(s,actor,cursor,settings,seen,observer?.deliveredMail);
      // An offer stands for its message, not an event: it never moves the cursor and is not recorded as delivered.
      const offered=offers.filter(item=>!observer?.deliveredMail.has(item.entry.offer!)).map(item=>({...item,event:latest}));
      pending.push(...offered);
      const policy=effectiveWakePolicy(settings.speed,roleWakePolicy(settings,actor));
      const scored=scoredWake(pending,policy,clock.now());
      const idle=(idleOverride??(s.role(actor).kind==='agent'?policy.idle_minutes:0))*60_000;
      if(idle!==previousInterval) {
        idleState.next=previousInterval?idleState.next+idle-previousInterval:clock.monotonic()+idle;
        previousInterval=idle;
      }
      const receipt=idle&&clock.monotonic()>=idleState.next?scanIdle(s,actor,clock,idle,idleState,new Set(settings.digest_skip?.[actor])):undefined;
      const work=receipt?idleResult(actor,cursor,receipt):undefined;
      const cause=scored.reason??(through!==undefined&&pending.some(item=>item.event<=through)?'continuation':work?'idle':undefined);
      if(!cause)return {sleep:Math.min(scored.due-clock.now(),idle?idleState.next-clock.monotonic():Infinity,Math.max(0,kindNext-clock.now()))};
      const order=(item:ScoredEntry)=>item.immediate==='supervisor-ping'?0:item.immediate?1:item===scored.trigger?2:3;
      pending.sort((a,b)=>order(a)-order(b)||b.weight-a.weight||a.at-b.at||a.event-b.event);
      const room=work?DIGEST_LIMIT-1:DIGEST_LIMIT;
      const page=pending.slice(0,room),omitted=pending.slice(room);
      const boundary=omitted.reduce((first,item)=>Math.min(first,item.event-1),latest);
      const signal=scored.trigger?.signal??(work?{reason:work.reason,role:actor,cursor,task:work.task,tasks:work.tasks}:undefined);
      const entries:DigestEntry[]=page.map(item=>({...item.entry,weight:item.weight}));
      if(work)entries.push(entryFor(s,work));
      const score:WakeScore={
        reason:cause,total:scored.total,threshold:scored.threshold,speed:settings.speed,
        ...(scored.trigger?{trigger:scored.trigger.entry.id}:{}),
        ...(scored.trigger?.immediate?{immediate_cause:scored.trigger.immediate}:{}),
        ...(cause==='age'&&scored.trigger?{age_limit_seconds:scored.trigger.maxWaitSeconds??(scored.trigger.weight>=5?policy.urgent_seconds:policy.reply_seconds)}:{}),
      };
      const result:WaitResult={...(signal??{reason:'digest',role:actor}),mode:'scored',cursor:boundary,
        scored:{score,event_ids:page.filter(item=>item.event>boundary&&!item.entry.offer).map(item=>item.event),...(omitted.length?{through:latest}:{}),...(receipt?{idle:receipt}:{})},
        digest:{
          entries,total:entries.length,flush:cause==='immediate'?'immediate':'scored',settle:0,settle_max:0,has_more:!!omitted.length,
          score,
        },
      };
      return {result};
    });
    if(scan.result)return s.snapshot(()=>stopResult(workspaceSettings(s)))??scan.result;
    if(scan.legacy) {
      const remaining=deadline-clock.monotonic();
      if(remaining<=0)return {reason:'timeout',role:actor,cursor,mode:'scored'};
      return waitForWork(s,{...options,since:cursor,timeout:timeout?Math.ceil(remaining/1000):0,
        settle:s.role(actor).kind==='human'?0:120},observer);
    }
    const remaining=deadline-clock.monotonic();
    if(remaining<=0)return {reason:'timeout',role:actor,cursor,mode:'scored'};
    await clock.sleep(nextPause(false,remaining,scan.sleep??Infinity));
  }
}
/** How long the waiter sleeps before looking again: never negative, since a quiet window that
 * ended between two clock reads would make Node warn (TimeoutNegativeWarning, T960). */
export function nextPause(more:boolean,remaining:number,windowLeft:number):number {
  return more?0:Math.max(0,Math.min(500,remaining,windowLeft));
}
/** Backwards-compatible name; now also wakes for relevant workflow events. */
export const waitForUrgent=waitForWork;
