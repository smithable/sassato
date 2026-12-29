import { createHash } from 'node:crypto';
import { WATCHERS, type Store, type Row } from './storage.js';
import { name } from './errors.js';
import { inspectRecoveryEvidence } from './recovery-evidence.js';

export const CHECKPOINT_FORMAT=3;
/** T2718: a checkpoint keeps its wip's version, the lengths of its three texts and the wip event that holds them; the texts are written once, in that event. Older checkpoints carry the texts themselves. */
export function checkpointWip(wip: Row, event: number): Row {
  return { version:wip.version, lengths:{ current:String(wip.current??'').length, next:String(wip.next??'').length, notes:String(wip.notes??'').length }, event };
}
// Recovery metadata does not change the durable-input algorithm used by format 2.
const FINGERPRINT_FORMAT=2;

/** Compare durable recovery inputs, not provider history or estimated token usage. */
export function checkpointFingerprint(s: Store, role: string): string {
  const tasks = s.all('SELECT id,version FROM tasks WHERE workspace_id=? AND (owner=? OR for_role=?) ORDER BY id',s.ws,role,role);
  const blockers = s.all('SELECT b.id,b.status FROM blockers b JOIN tasks t ON t.workspace_id=b.workspace_id AND t.id=b.task_id WHERE b.workspace_id=? AND (t.owner=? OR t.for_role=? OR b.waiting_on=?) ORDER BY b.id',s.ws,role,role,role);
  const questions = s.all('SELECT q.id,q.status,q.answer FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id WHERE q.workspace_id=? AND (t.owner=? OR t.for_role=? OR q.asked_by=?) ORDER BY q.id',s.ws,role,role,role);
  const dependencies = s.all('SELECT d.task_id,p.id,p.version FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=? AND (t.owner=? OR t.for_role=?) ORDER BY d.task_id,p.id',s.ws,role,role);
  const mail = s.all("SELECT message_id,state FROM receipts WHERE workspace_id=? AND recipient=? AND state!='done' ORDER BY message_id",s.ws,role);
  const shared = s.get("SELECT coalesce(max(id),0) AS cursor FROM events WHERE workspace_id=? AND (entity='workspace' OR (entity='role' AND entity_id=? AND action IN ('created','updated')))",s.ws,role);
  const wip = s.get('SELECT version FROM wip WHERE workspace_id=? AND role=?',s.ws,role);
  return `v${FINGERPRINT_FORMAT}:`+createHash('sha256').update(JSON.stringify({tasks,blockers,questions,dependencies,mail,shared,wip})).digest('hex');
}

// A checkpoint behind its role's own writes is what an unplanned stop loses: flag it once
// there are this many, or once the first is this old (T674).
const OWN_CHANGES_MAX=10, OWN_CHANGES_MINUTES=30;

/** A role's own writes: not reads, acks, lease renewals, heartbeats, progress, WIP, its waiter, its nudges, standing notes or the ask guard's marks. */
const OWN_WRITE=`entity NOT IN ('checkpoint','notification-progress','session','wip','stop','waiter','nudge','stall','escalation','check','report','ask-guard','role-notes') AND NOT (entity='message' AND action IN ('read','done')) AND NOT (entity='task' AND action='renewed') AND NOT ${WATCHERS}`;
export interface OwnChanges { count: number; first: string }

/** The role's own writes after a checkpoint event. */
export function ownChangesSince(s: Store, role: string, eventId: number): OwnChanges {
  const row=s.get(`SELECT count(*) AS n,min(created_at) AS first FROM events WHERE workspace_id=? AND id>? AND actor=? AND ${OWN_WRITE}`,s.ws,eventId,role)!;
  return {count:Number(row.n),first:String(row.first??'')};
}

/** T6711: the same for many roles, each since its newest checkpoint, in one pass over the events after the oldest of them. */
export function ownChangesOf(s: Store, roles: string[]): (s: Store, role: string, eventId: number) => OwnChanges {
  const since=new Map(roles.flatMap(role=>{
    const id=s.get("SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='checkpoint' AND entity_id=? AND action='saved'",s.ws,role)?.id;
    return id?[[role,Number(id)] as const]:[];
  }));
  const found=since.size?s.all(`SELECT actor,count(*) AS n,min(created_at) AS first FROM events WHERE workspace_id=? AND id>? AND id>CASE actor ${'WHEN ? THEN ? '.repeat(since.size)}END AND ${OWN_WRITE} GROUP BY actor`,
    s.ws,Math.min(...since.values()),...[...since].flat()):[];
  const by=new Map(found.map(row=>[row.actor,{count:Number(row.n),first:String(row.first??'')}]));
  return (store,role,eventId)=>since.get(role)===eventId?by.get(role)??{count:0,first:''}:ownChangesSince(store,role,eventId);
}

/** The texts a newer checkpoint refers to: the wip event's own record, only when its version and lengths are the ones the checkpoint saved. */
function referencedWip(s: Store, role: string, ref: Row, checkpointEvent: number): Row {
  if (!Number.isSafeInteger(ref.event) || ref.event<=0 || ref.event>=checkpointEvent) return {version:ref.version};
  const e=s.get("SELECT detail FROM events_all WHERE workspace_id=? AND id=? AND entity='wip' AND entity_id=?",s.ws,ref.event,role);
  let after:Row={};
  try { const parsed=e?JSON.parse(e.detail)?.after:null; after=parsed && typeof parsed==='object' && !Array.isArray(parsed)?parsed:{}; } catch { after={}; }
  const lengths=ref.lengths && typeof ref.lengths==='object'?ref.lengths:{};
  const same=after.version===ref.version && ['current','next','notes'].every(k=>typeof after[k]==='string' && after[k].length===lengths[k]);
  return same?{version:after.version,current:after.current,next:after.next,notes:after.notes}:{version:ref.version};
}

export function getCheckpoint(s: Store, target?: string, changesSince = ownChangesSince): Row | null {
  const role=target && target !== s.actor ? name(target) : s.requireActor();s.role(role);
  return s.snapshot(()=>{
    const event=s.get("SELECT id,created_at,detail FROM events WHERE workspace_id=? AND entity='checkpoint' AND entity_id=? AND action='saved' ORDER BY id DESC LIMIT 1",s.ws,role);
    if (!event) return null;
    let detail:Row;
    try { const parsed=JSON.parse(event.detail); detail=parsed && typeof parsed==='object' && !Array.isArray(parsed)?parsed:{}; } catch { detail={}; }
    const supported=detail.format===2 || detail.format===CHECKPOINT_FORMAT, reasons:string[]=[];
    const evidence=detail.format===CHECKPOINT_FORMAT?inspectRecoveryEvidence(detail.evidence,{role,event_id:event.id}):{evidence:null,missing:['This older checkpoint has no structured repository, task, validation, job or notification evidence.'],malformed:false};
    if (supported && evidence.malformed) reasons.push('Checkpoint recovery evidence is malformed or unsupported; review and save a new checkpoint.');
    if (!supported) reasons.push(`Checkpoint format ${detail.format??'unknown'} is unsupported; review and save a new checkpoint in format ${CHECKPOINT_FORMAT}.`);
    if (supported && detail.fingerprint!==checkpointFingerprint(s,role)) reasons.push('Saved work, mail, decisions or configuration changed since the checkpoint.');
    if (!Number.isFinite(Date.parse(event.created_at)) || Date.now()-Date.parse(event.created_at)>24*60*60_000) reasons.push('Checkpoint is older than 24 hours; review and refresh it.');
    const since=changesSince(s,role,event.id);
    if (since.count>=OWN_CHANGES_MAX || (since.count>0 && Date.now()-Date.parse(since.first)>OWN_CHANGES_MINUTES*60_000))
      reasons.push(`${since.count} of your own changes (sent mail, tasks, reviews, facts) since the checkpoint, the first at ${since.first}; save a new checkpoint.`);
    let wip:Row=detail.wip && typeof detail.wip==='object' && !Array.isArray(detail.wip)?detail.wip:{};
    if ('event' in wip) wip=referencedWip(s,role,wip,event.id);
    const version=Number.isSafeInteger(wip.version) && wip.version>0?wip.version:null;
    const recovery=(key:string):string|null=>typeof wip[key]==='string'?wip[key]:null;
    const current=recovery('current'), next=recovery('next'), notes=recovery('notes');
    if (supported && (version===null || current===null || next===null || notes===null)) reasons.push('Checkpoint recovery fields are incomplete or malformed; review and save a new checkpoint.');
    return {id:`E${event.id}`,role,format:detail.format??null,saved_at:event.created_at,wip_version:version,current,next,notes,evidence:evidence.evidence,missing_evidence:evidence.missing,own_changes_since:since.count,state:!supported?'unsupported':reasons.length?'stale':'current',reasons};
  });
}
