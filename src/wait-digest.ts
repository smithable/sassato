import type { WakeScore } from './wake-policy.js';
import type { Row, Store } from './storage.js';

export const DIGEST_LIMIT=100;
export const DIGEST_SETTLE_SECONDS=120;
export const DIGEST_MAX_SECONDS=600;
export const DIGEST_GROUPS=['needs-a-decision','review-requested','finished','other'] as const;
export type DigestGroup=typeof DIGEST_GROUPS[number];
export interface DigestEntry {id:string;event_id?:string;from:string;kind:string;task?:string;tasks?:string[];summary:string;group:DigestGroup;weight?:number;unchanged?:boolean;offer?:string;}
export interface WaitDigest {entries:DigestEntry[];total:number;flush:'quiet'|'max'|'deadline'|'capacity'|'immediate'|'scored';settle:number;settle_max:number;has_more:boolean;score?:WakeScore;}
export const digestText=(value:unknown):string=>Array.from(String(value??'').replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim()).slice(0,160).join('');
/** Monotonic quiet/max policy shared by the runtime and timestamp replay. */
export class DigestWindow {
  first:number|undefined;last:number|undefined;
  private urgentLimit=Infinity;
  constructor(readonly settle:number,readonly maximum:number){}
  add(at:number,urgent=false):void {
    this.first??=at;
    this.last=at;
    // The first urgent entry bounds the default window even if later mail keeps it busy.
    if(urgent && this.urgentLimit===Infinity && this.settle===DIGEST_SETTLE_SECONDS && this.maximum===DIGEST_MAX_SECONDS)
      this.urgentLimit=at+DIGEST_SETTLE_SECONDS*1000;
  }
  deadline():number {return this.first===undefined?Infinity:Math.min(this.last!+this.settle*1000,this.first+this.maximum*1000,this.urgentLimit);}
  reason(at:number):'quiet'|'max'|undefined {
    if(this.first===undefined)return undefined;
    if(at>=this.first+this.maximum*1000)return 'max';
    if(at>=this.last!+this.settle*1000)return 'quiet';
    return at>=this.urgentLimit?'max':undefined;
  }
}
/** New flags live beside recipients in the immutable canonical send audit event. */
export function messageSent(s:Store,messageId:string):Row|undefined {
  return s.get("SELECT id,actor,detail,created_at FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent' ORDER BY id LIMIT 1",s.ws,messageId);
}
export function messageIsNow(s:Store,messageId:string):boolean {
  const event=messageSent(s,messageId);if(!event)return false;
  try{return JSON.parse(event.detail).now===true;}catch{return false;}
}
export function digestGroup(kind:string):DigestGroup {
  if(['answer','reply-needed','blocker-assigned','dependency-dropped','nudge'].includes(kind))return 'needs-a-decision';
  if(kind==='review-submitted')return 'review-requested';
  if(['job-finished','task-finished','review-approved','blocker-resolved'].includes(kind))return 'finished';
  return 'other';
}
export function formatDigest(digest:WaitDigest,cursor:number):string {
  const lines=[`Work digest: ${digest.total} notifications (${digest.flush}) · cursor ${cursor}`];
  if(digest.score) {
    lines.push(scoreExplanation(digest.score));
    for(const entry of digest.entries)lines.push(`${entry.event_id??entry.id} ${entry.id} · from ${entry.from} · ${entry.kind}${entry.weight===undefined?'':` · ${entry.weight} points`} · ${entry.summary}`);
  } else for(const group of DIGEST_GROUPS) {
    const entries=digest.entries.filter(entry=>entry.group===group);if(!entries.length)continue;
    lines.push(group+':');
    for(const entry of entries)lines.push(`${entry.event_id??entry.id} ${entry.id} · from ${entry.from} · ${entry.kind}${entry.task?' · '+entry.task:''} · ${entry.summary}`);
  }
  if(digest.flush==='capacity'||digest.has_more)lines.push('More notifications remain; handle these entries, save this cursor, then wait again for the remainder.');
  lines.push('Read full records by id; receipts and notification progress are unchanged.');
  return lines.join('\n');
}

export function scoreExplanation(score:NonNullable<WaitDigest['score']>):string {
  const reason=score.immediate_cause??(score.age_limit_seconds===undefined?score.reason:`age limit ${score.age_limit_seconds}s`);
  return `Wake reason: ${reason}${score.trigger?' ('+score.trigger+')':''} · ${score.total}/${score.threshold} points · ${score.speed}`;
}

/** Indexed by the public message id; legacy/imported sends without the flag are false. */
export const MESSAGE_NOW_SQL=`coalesce((SELECT CASE WHEN json_valid(e.detail) THEN json_type(e.detail,'$.now')='true' ELSE 0 END
  FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent' ORDER BY e.id LIMIT 1),0)`;
