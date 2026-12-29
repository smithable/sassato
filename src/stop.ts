import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Store, type Row } from './storage.js';
import { integer } from './errors.js';
import { processIdentity, sessionState } from './coordination.js';
import { positivelyGone } from './supervisor-monitor.js';
import { requestStop, stopStatus, type StopRequest } from './control.js';
import { workspaceSettings } from './workspace-settings.js';
import { observeBusyChecks, type BusyStatus } from './busy-checks.js';

export interface StopOptions {
  all?:boolean; force?:boolean; noWait?:boolean; timeout?:number;
  signal?:AbortSignal;
  onProgress?:(statuses:StopRequest[],checks:BusyStatus[])=>void;
}
export interface StopSignal {
  role:string; session_id:string|null; pid:number|null; process_start:string|null;
  status:'sent'|'refused'; reason:string; signal:'SIGTERM'|'SIGKILL';
}
export interface StopResult {
  requests:StopRequest[]; statuses:StopRequest[]; complete:boolean; timed_out:boolean;
  interrupted:boolean; force:boolean; signals:StopSignal[]; limitations:string[];
  busy_checks:BusyStatus[]; machine_quiet:boolean|null;
}
const finished=new Set(['acknowledged','exited','inactive']);
const forceLimitations=[
  'Force signals only verified registered Claude/Codex provider PIDs. Descendant jobs and unrelated terminal processes are not guaranteed to stop.',
  'Signal delivery is not acknowledgement or confirmed exit. Use stop-status to inspect the result.',
];
function ancestors():Set<number>|null {
  if(process.platform!=='linux')return null;
  const protectedPids=new Set<number>([process.pid,process.ppid,1]);
  let pid=process.pid;
  try {
    for(let depth=0;depth<128;depth++) {
      if(pid<=1)return protectedPids;
      const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
      const parent=Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[1]);
      if(!Number.isSafeInteger(parent)||parent<0||parent===pid)return null;
      if(parent===0)return protectedPids;
      protectedPids.add(parent);pid=parent;
    }
  }catch{return null;}
  return null;
}
function forceSignals(store:Store,requested:StopRequest[],signal:'SIGTERM'|'SIGKILL',targets?:Set<string>):StopSignal[] {
  const protectedPids=ancestors(),signals:StopSignal[]=[],handled=new Set<string>();
  const capturedRequests=new Map(requested.map(r=>[r.role,r.id]));
  for(const request of requested) {
    const rows=store.all('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC',store.ws,request.role);
    let considered=false;
    const result=(row:Row|undefined,status:StopSignal['status'],reason:string)=>{
      signals.push({role:request.role,session_id:row?`S${row.id}`:null,pid:row?.pid??null,process_start:row?.process_start??null,status,reason,signal});
    };
    for(const row of rows) {
      const state=sessionState(row),identity=row.pid?processIdentity(Number(row.pid)):null;
      const reused=identity!==null&&identity!==row.process_start;
      // Historical ended registrations can still own a live process. Inspect every row,
      // but do not turn harmless archived/dead rows into force-stop failures.
      const key=`${row.pid}:${row.process_start}`;
      if(targets&&!targets.has(key))continue;
      // A SIGTERM target can be older than the newest registration. Report it even if its identity went unreadable.
      const reportUnverified=targets!==undefined||row.id===rows[0].id;
      if(state!=='running'&&!(reportUnverified&&(state==='unknown'||reused)))continue;
      considered=true;
      if(handled.has(key))continue;
      handled.add(key);
      if(targets&&!identity) {result(row,'refused','Process exit is uncertain after SIGTERM. Cannot verify identity for SIGKILL.');continue;}
      if(!protectedPids) {result(row,'refused','Cannot establish this CLI process ancestry safely');continue;}
      if(!row.pid||protectedPids.has(Number(row.pid))) {result(row,'refused','Refusing to signal this CLI, its ancestors, or a missing PID');continue;}
      if(row.provider!=='claude'&&row.provider!=='codex') {result(row,'refused','Only registered Claude/Codex providers support force stop');continue;}
      if(state!=='running'||!row.process_start||identity!==row.process_start) {result(row,'refused','Process identity is absent, reused, or not the registered provider');continue;}
      store.tx(()=>{
        if(!stopStatus(store,[request.role]).some(active=>active.id===request.id)) {
          result(row,'refused','Stop request was cleared or replaced before signalling');return;
        }
        const shared=store.all('SELECT * FROM sessions WHERE pid=?',row.pid).find(other=>{
          if(other.process_start!==row.process_start||sessionState(other)!=='running')return false;
          if(other.workspace_id!==store.ws)return true;
          const captured=capturedRequests.get(other.role);
          // Each live role sharing this provider must still have its captured stop generation.
          // Being selected earlier is insufficient if another operator resumed it meanwhile.
          return !captured||!stopStatus(store,[other.role]).some(active=>active.id===captured);
        });
        if(shared) {result(row,'refused','Provider PID also belongs to an unselected role or workspace');return;}
        // Re-read registration and re-verify boot/start fingerprint plus provider argv directly
        // before kill. Keep the request-generation check and signal under the writer lock so
        // resume-work cannot commit between those actions.
        const current=store.get('SELECT * FROM sessions WHERE workspace_id=? AND id=?',store.ws,row.id);
        if(!current||current.pid!==row.pid||current.process_start!==row.process_start||sessionState(current)!=='running'||processIdentity(Number(current.pid))!==current.process_start) {
          result(row,'refused','Process changed before signalling; no signal sent');return;
        }
        try {
          process.kill(Number(current.pid),signal);
        }catch(error) {
          const code=(error as NodeJS.ErrnoException).code;
          result(row,'refused',code==='ESRCH'?'Process exited before the signal could be delivered':`Signal could not be delivered${code?` (${code})`:''}`);
          return;
        }
        result(row,'sent',`${signal} sent to the verified registered provider`);
        try {store.event('session',`S${row.id}`,'force-stop-signal',{role:request.role,pid:row.pid,request_id:request.id,signal});}
        catch {signals[signals.length-1].reason+='; audit could not be recorded (signal was delivered)';}
      });
    }
    if(!targets&&!considered&&request.state==='waiting')result(rows[0],'refused','No verifiable registered provider process is available to signal');
  }
  return signals;
}
/** Persist requests first. Waiting observes cooperative acknowledgement or verified exit. */
export async function stop(store:Store,selected:string[],options:StopOptions={}):Promise<StopResult> {
  store.requireHuman(true);
  const timeout=integer(options.timeout??0,'timeout seconds',0,2_147_483);
  const deadline=timeout?performance.now()+timeout*1000:Infinity;
  const checks=options.all||selected.length===0?workspaceSettings(store).busy_checks:[];
  const requests=requestStop(store,selected,{all:options.all});
  const roles=requests.map(r=>r.role),ids=new Map(requests.map(r=>[r.role,r.id]));
  let statuses=stopStatus(store,roles);
  let checkedAfterStopped=false;
  const result:StopResult={requests,statuses,complete:false,timed_out:false,interrupted:false,force:!!options.force,signals:[],limitations:options.force?[...forceLimitations]:[],busy_checks:checks.map(check=>({name:check.name,state:'unknown',reason:'Not checked'})),machine_quiet:null};
  const update=()=>{
    result.statuses=statuses;
    result.interrupted=!!options.signal?.aborted||requests.some(request=>!statuses.some(row=>row.role===request.role&&row.id===ids.get(request.role)));
    const rolesFinished=statuses.length===requests.length&&statuses.every(row=>finished.has(row.state));
    if(!rolesFinished)checkedAfterStopped=false;
    result.complete=!result.interrupted&&rolesFinished&&(options.noWait||options.force||!checks.length||(checkedAfterStopped&&result.busy_checks.every(check=>check.state==='idle')));
    result.machine_quiet=options.force||options.noWait||!(options.all||selected.length===0)?null:result.complete;
  };
  const refreshChecks=async()=>{
    // Shutdown can start new jobs after an early idle observation. Require a full
    // round begun after the final role stops, then retry only non-idle checks.
    const afterStopped=statuses.length===requests.length&&statuses.every(row=>finished.has(row.state));
    if(afterStopped&&!checkedAfterStopped)result.busy_checks=checks.map(check=>({name:check.name,state:'unknown',reason:'Awaiting observation after all roles stopped'}));
    const pending=checks.filter((_,index)=>(afterStopped&&!checkedAfterStopped)||result.busy_checks[index].state!=='idle');
    const observations=new Map((await observeBusyChecks(pending,deadline,options.signal)).map(row=>[row.name,row]));
    result.busy_checks=result.busy_checks.map(row=>observations.get(row.name)??row);
    if(afterStopped)checkedAfterStopped=pending.every(check=>observations.has(check.name));
  };
  update();options.onProgress?.(statuses,result.busy_checks);
  if(options.signal?.aborted){update();return result;}
  if(options.force) {
    result.signals=forceSignals(store,requests,'SIGTERM');
    // Capture the identities actually signalled; never escalate to a replacement
    // provider that registered during the grace period.
    const targets=new Set<string>(),pending=new Map<number,string>();
    for(const sent of result.signals.filter(row=>row.status==='sent')) {
      if(sent.pid&&sent.process_start){targets.add(`${sent.pid}:${sent.process_start}`);pending.set(sent.pid,sent.process_start);}
    }
    const graceDeadline=Math.min(deadline,performance.now()+1000);
    while(pending.size&&!options.signal?.aborted&&performance.now()<graceDeadline) {
      for(const [pid,identity] of pending)if(positivelyGone(pid,identity)){pending.delete(pid);targets.delete(`${pid}:${identity}`);}
      if(!pending.size)break;
      await new Promise<void>(resolveDelay=>{
        const done=()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',done);resolveDelay();};
        const timer=setTimeout(done,Math.min(50,Math.max(0,graceDeadline-performance.now())));
        options.signal?.addEventListener('abort',done,{once:true});if(options.signal?.aborted)done();
      });
    }
    if(pending.size&&!options.signal?.aborted)result.signals.push(...forceSignals(store,requests,'SIGKILL',targets));
    statuses=stopStatus(store,roles);update();
    // Signal delivery alone is not a cooperative stop acknowledgement.
    // update() uses fresh observed statuses: a verified exit during grace may
    // complete the request, while a delivered signal alone never does.
    return result;
  }
  if(options.noWait||result.interrupted)return result;
  if(checks.length){await refreshChecks();statuses=stopStatus(store,roles);update();options.onProgress?.(statuses,result.busy_checks);}
  let previous=JSON.stringify([statuses,result.busy_checks]);
  while(!result.complete&&!result.interrupted) {
    const remaining=deadline-performance.now();
    if(remaining<=0) {result.timed_out=true;break;}
    await new Promise<void>(resolveDelay=>{
      const done=()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',done);resolveDelay();};
      const timer=setTimeout(done,Math.min(250,remaining));
      options.signal?.addEventListener('abort',done,{once:true});
      if(options.signal?.aborted)done();
    });
    statuses=stopStatus(store,roles);update();
    if(!result.interrupted&&checks.length){await refreshChecks();statuses=stopStatus(store,roles);update();}
    const next=JSON.stringify([statuses,result.busy_checks]);
    if(next!==previous) {options.onProgress?.(statuses,result.busy_checks);previous=next;}
  }
  return result;
}
