import { releaseWait } from './supervisor-release.js';
import { verifyReservations, type Observation } from './supervisor-isolation.js';
import type { Asked } from './supervisor-start.js';
// Experimental fixture protocol only. No CLI path supplies a real-provider
// adapter here; production providers remain observe-only until independently gated.
import { randomBytes,randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename,dirname,resolve } from 'node:path';
import type { Store,Row } from './storage.js';
import { check,now,text } from './errors.js';
import { activeStop,stopStatus } from './control.js';
import { processIdentity,sessionState } from './coordination.js';
import { isOwnedUnblockedOpenTask, registeredCheckout } from './checkouts.js';
import { assertGenerationPlacement, assertRead, assertRecordedPlacement, type ReadRef } from './supervisor-reads.js';
import { workerTokenHash } from './managed-generation.js';
import { getSupervisorPolicy,type SupervisorPolicy } from './supervisor-policy.js';
import { requireSupervisorLease,type SupervisorLease } from './supervisor-locks.js';
import { captureHandoverSnapshot,captureSupervisorSnapshot,assertSupervisorSnapshot,assertSupervisorReservation,supervisorDigest,configurationChangeNow,configurationChanged } from './supervisor-snapshot.js';
import { allowedKind,FIXTURE,SUPERVISED } from './supervisor-kind.js';
import {parentOf} from './supervised-launch.js';
import { workspaceSettings } from './workspace-settings.js';
import { observeBusyChecks } from './busy-checks.js';
import { firstBusyJob,settleOrphans,type LifecycleJobTarget } from './jobs.js';
import { positivelyGone } from './supervisor-monitor.js';
import { assertNoOrdinaryLauncher } from './launch-admission.js';
import { getNotificationProgress,seedFirstLaunchProgress } from './notification-progress.js';
import { launchesOn, noPlace, openStart, takesPlace } from './supervisor-start.js';
import { WORKERS_BY } from './supervisor-next.js';
import { movedFolder } from './supervisor-placement.js';
import { applyNext,configurationWith,remoteControlNow } from './role-next.js';
import { startEffort } from './task-effort.js';

const canonicalLock=(path:string)=>resolve(realpathSync(dirname(path)),basename(path));
export interface FixtureLaunch {role:string;task:string;checkout:string;directory:string;configuration:Row;idempotency_key:string;start_request?:number;/** T4727: the read this start is for, as its request has it */read?:ReadRef}
export interface FixtureLaunchSecret {worker_id:string;transition_id:string;generation:number;new_intent:boolean;worker_token?:string;launch_token?:string}
// Supplied only by a deterministic fixture adapter. This is never real-provider
// containment evidence and cannot enable a production adapter or signaling path.
export interface FixtureScopeObservation {kind:'fixture-only'|'supervised';worker_id:string;generation:number;pid:number;process_start:string;descendants:'empty'|'running'|'unknown'}

/** Workers left untouched by the most recent takeover, excluding completed follow-up checks. */
export function pendingStoppedRecovery(s:Store,controller:string):string[] {
  const last=s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='managed-controller' AND entity_id=? AND action='fixture-reconciled' ORDER BY id DESC LIMIT 1",s.ws,controller);
  if(!last)return [];
  const workers=JSON.parse(last.detail).workers as Row[];
  const pending=workers.filter(worker=>worker.stopped).map(worker=>worker.role as string);
  if(!pending.length)return [];
  const completed=new Set(s.all("SELECT json_extract(detail,'$.role') role FROM events_all WHERE workspace_id=? AND entity='managed-controller' AND entity_id=? AND action='resumed-reconciled' AND id>?",s.ws,controller,last.id).map(row=>row.role));
  return pending.filter(role=>!completed.has(role) && s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND controller_id=? AND role=?',s.ws,controller,role));
}

export class FixtureController {
  private readonly policy:SupervisorPolicy;
  private recoveryPending=false;
  get needsRecovery():boolean { return this.recoveryPending; }
  private existingIntent(transition:Row):FixtureLaunchSecret {
    return {worker_id:transition.worker_id,transition_id:transition.id,generation:transition.generation,new_intent:false};
  }
  /** The worker's own record and the transition's must name one kind, and both be allowed. */
  private allowedRecords(worker:Row,context:Row):boolean {
    const own=JSON.parse(worker.context) as Row;
    return allowedKind(this.s,worker.role,own) && allowedKind(this.s,worker.role,context) && own.evidence_kind===context.evidence_kind;
  }
  /** What moved a live generation's assignment from under it, if anything: its task closed, handed on or made human-only. */
  private assignmentMoved(worker:Row,context:Row):string|undefined {
    // T4727: a reader's assignment is a submission, which its author's later steps on the task do not move.
    if(context.read)return undefined;
    const task=this.s.task(context.task_id);
    if(task.owner===worker.role && ['doing','review'].includes(task.status) && !task.human_only)return undefined;
    return `${worker.role}'s task T${task.id} is ${task.status}${task.owner===worker.role?'':`, owned by ${task.owner??'nobody'}`}${task.human_only?', human-only':''}`;
  }
  private refreshActiveContext(worker:Row,context:Row):Row {
    const moved=this.assignmentMoved(worker,context);
    check(!moved,`Active assignment changed (${moved}); human reconciliation is required: once the role's session has ended, a human runs 'sassato supervise retire ${worker.role} --reason TEXT'`,4);
    return {...captureHandoverSnapshot(this.s,worker.role,context,'handover').snapshot,task_id:context.task_id,evidence_kind:context.evidence_kind,...(context.read?{read:context.read}:{})};
  }
  constructor(private readonly s:Store,private readonly controllerLease:SupervisorLease) {
    const policy=getSupervisorPolicy(s);check(policy,'A human must configure bounded supervisor policy first',3);this.policy=policy;
    this.authorize(undefined,true);
    s.tx(()=>{
      const prior=s.get('SELECT * FROM managed_controllers WHERE id=?',policy.controller_id);
      check(!prior || prior.workspace_id===s.ws && prior.role===s.requireActor() && prior.lock_path===controllerLease.path,'Controller identity is bound to another policy',4);
      if(prior && (prior.pid!==process.pid || prior.process_start!==processIdentity(process.pid))) {
        check(prior.pid && prior.process_start && positivelyGone(prior.pid,prior.process_start),'Previous controller identity is live or uncertain; the OS lock alone does not grant takeover',4);
        this.recoveryPending=!!s.get("SELECT id FROM managed_workers WHERE controller_id=? LIMIT 1",policy.controller_id);
      }
      // A partial recovery belongs to just the first start under these leases. The next
      // controller, even in this process, must reconcile again before any lifecycle work.
      if(prior && !this.recoveryPending){
        const last=s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='managed-controller' AND entity_id=? AND action='fixture-reconciled' ORDER BY id DESC LIMIT 1",s.ws,policy.controller_id);
        this.recoveryPending=!!last && JSON.parse(last.detail).workers.some((worker:Row)=>worker.reserved);
      }
      if(!prior)s.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,pid,process_start,created_at) VALUES(?,?,?,?,?,?,?)',policy.controller_id,s.ws,s.requireActor(),controllerLease.path,process.pid,processIdentity(process.pid),now());
      else if(!this.recoveryPending)s.run('UPDATE managed_controllers SET pid=?,process_start=? WHERE id=?',process.pid,processIdentity(process.pid),policy.controller_id);
    });
  }
  private authorize(maintenance?:SupervisorLease,recovery=false):void {
    requireSupervisorLease(this.controllerLease,'exclusive');
    check(this.controllerLease.path===canonicalLock(this.policy.controller_lock),'Controller lock differs from human policy',4);
    check(this.s.requireActor()===this.policy.controller_role && this.s.role(this.s.requireActor()).kind==='agent','Only the configured controller reporting role may drive fixtures',3);
    check(supervisorDigest(getSupervisorPolicy(this.s))===supervisorDigest(this.policy),'Supervisor policy changed; reacquire and reconcile',4);
    check(!this.recoveryPending || recovery,'Controller recovery must reconcile existing generations before lifecycle work',4);
    if(maintenance) {requireSupervisorLease(maintenance,'exclusive');check(maintenance.path===canonicalLock(this.policy.maintenance_lock),'Maintenance lock differs from human policy',4);}
  }
  async reconcileController(maintenance:SupervisorLease,resumedRole?:string,first?:{role:string;request:Asked;io:Observation}):Promise<Row[]> {
    const takeover=resumedRole===undefined;
    this.authorize(maintenance,takeover);
    const actor=this.s.requireActor();
    check(!activeStop(this.s,[actor]),`STOP covers the controller ${actor}`,4);
    const workers=this.s.all('SELECT * FROM managed_workers WHERE workspace_id=? AND controller_id=? AND (? IS NULL OR role=?) ORDER BY role',this.s.ws,this.policy.controller_id,resumedRole??null,resumedRole??null);
    check(workers.map(w=>w.role as string).filter(takesPlace(this.s)).length<=this.policy.maximum_workers,'Existing worker count exceeds human policy',4);
    const reserved=first && takeover ? verifyReservations(this.s,first.role,first.request,first.io) : [];
    const observations:Row[]=[];
    const stopped=new Set<string>();
    const skipStopped=(role:string):boolean=>{
      if(!stopStatus(this.s,[role]).length)return false;
      stopped.add(role);
      return true;
    };
    for(const worker of workers) {
      check(this.policy.worker_roles.includes(worker.role),'Existing role is outside human policy',4);
      // Its role and checkout stay reserved. Recovery for other roles must leave this generation alone.
      if(skipStopped(worker.role))continue;
      if(reserved.some(r=>r.worker===worker.id))continue;
      const transition=this.s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY created_at DESC,rowid DESC LIMIT 1',worker.id,worker.generation);
      check(transition,'Generation has no durable transition; ownership is unproven',4);
      const payload=JSON.parse(transition.payload),effectiveState=payload.suspended_from??worker.state;
      const prior=payload.ready_context??JSON.parse(worker.context);
      // Before the refresh, which asks a supervised record's provider for its version.
      check(this.allowedRecords(worker,prior),'Real provider reattachment is disabled',4);
      // T3151: a live generation whose task moved on is left as recorded, for a human, instead of holding up recovery
      // for every role. Its process is still checked below; each step that acts on it checks its snapshot and refuses,
      // and its record keeps its role and checkout from any launch.
      // T3151 and T3196: a record whose task moved on, or that was recorded under another configuration (a provider
      // setting changed since), is left as recorded, for a human, named, instead of holding up recovery
      // for every role. That holds in every state, a ready record with no process as much as a live one (T3196): the
      // recovery only reads it, and every step that would act on it (its drain, its retirement, its release) runs its own
      // snapshot check and refuses with the same named message, while its record keeps its role and checkout from any launch.
      // A supervised version update keeps the original launch evidence until generation advance.
      const active=['running','draining'].includes(effectiveState),moved=this.assignmentMoved(worker,prior);
      const handover=active || ['ready','retiring','exited'].includes(effectiveState);
      const changed=moved?undefined:configurationChangeNow(this.s,worker.role,prior.configuration,handover);
      const held=moved??(changed?configurationChanged(worker.role,changed):undefined);
      const context=active && !held?this.refreshActiveContext(worker,prior):prior;
      check(allowedKind(this.s,worker.role,context),'Real provider reattachment is disabled',4);
      this.permitted(worker.role,context.checkout_id);if(!held)assertSupervisorSnapshot(this.s,worker.role,context,handover);
      const pid=effectiveState==='starting'?transition.bootstrap_pid:worker.pid,start=effectiveState==='starting'?transition.bootstrap_start:worker.process_start;
      check(pid && start,'Uncertain spawn has no registered identity; reconcile manually without another spawn',4);
      const live=processIdentity(pid)===start,gone=positivelyGone(pid,start);
      check(live || gone,'Recorded process ownership/exit is uncertain',4);
      if(effectiveState==='starting')check(['starting','blocked','stopped'].includes(transition.state) && !transition.bootstrap_released_at && transition.launch_token_hash,'Startup intent is inconsistent',4);
      else {
        const launch=this.s.get('SELECT id FROM managed_transitions WHERE worker_id=? AND generation=? AND bootstrap_pid=? AND bootstrap_start=? AND bootstrap_released_at IS NOT NULL',worker.id,worker.generation,pid,start);
        check(launch,'Live process is not tied to this controller launch token and release',4);
        // A record already left for a human (held above) is only read: a process of it that ended is theirs to reconcile too,
        // and does not hold up the other roles. Whether it is gone or the same live process is still checked, above and below.
        check(live || held || ['retiring','exited','blocked','stopped'].includes(worker.state),'Post-release process failure requires human reconciliation',4);
      }
      observations.push({worker_id:worker.id,role:worker.role,transition_id:transition.id,generation:worker.generation,state:worker.state,pid,process_start:start,live,exited:gone,context,refresh:active && !held,...(moved?{assignment_moved:moved}:{}),...(changed?{configuration_changed:configurationChanged(worker.role,changed)}:{}),evidence_kind:context.evidence_kind});
    }
    // Recovery itself performs the same nonblocking maintenance and positive-idle
    // checks as an ordinary action. No recovered observation authorizes a spawn.
    const checks=workspaceSettings(this.s).busy_checks;check(checks.length>0,'Positive protected-job checks are required',4);
    const blockingJob=this.s.tx(()=>{
      this.authorize(maintenance,takeover);
      check(!activeStop(this.s,[actor]),`STOP covers the controller ${actor}`,4);
      settleOrphans(this.s,{watcher:true});
      return firstBusyJob(this.s);
    });
    check(!blockingJob,`Running or unknown jobs block controller recovery (${blockingJob})`,4);
    check((await observeBusyChecks(checks)).every(row=>row.state==='idle'),'Busy or unknown checks block controller recovery',4);
    return this.s.tx(()=>{
      this.authorize(maintenance,takeover);
      check(!activeStop(this.s,[actor]),`STOP covers the controller ${actor}`,4);
      const blockingJob=firstBusyJob(this.s);
      check(!blockingJob,`Running or unknown jobs block controller recovery (${blockingJob})`,4);
      const recovered:Row[]=[];
      for(const observation of observations) {
        const current=this.worker(observation.worker_id);
        if(skipStopped(current.role))continue;
        this.permitted(current.role,observation.context.checkout_id);
        check(allowedKind(this.s,current.role,observation.context),'Real provider reattachment is disabled',4);
        check(current.generation===observation.generation && current.state===observation.state,'Generation changed during controller recovery',4);
        if(!observation.assignment_moved && !observation.configuration_changed)assertSupervisorReservation(this.s,current.role,observation.context);
        check(observation.live?processIdentity(observation.pid)===observation.process_start:positivelyGone(observation.pid,observation.process_start),'Process changed during controller recovery',4);
        if(observation.refresh){
          this.s.run('UPDATE managed_workers SET context=?,updated_at=? WHERE id=?',JSON.stringify(observation.context),now(),current.id);
          const row=this.transition(observation.transition_id),payload=JSON.parse(row.payload);
          this.s.run('UPDATE managed_transitions SET payload=?,updated_at=? WHERE id=?',JSON.stringify({...payload,context:observation.context}),now(),row.id);
        }
        const {context,...rest}=observation;
        recovered.push(rest);
      }
      if(first && takeover)verifyReservations(this.s,first.role,first.request,first.io,reserved);
      const workers=[...recovered,...reserved.map(r=>({...r,reserved:true})), ...Array.from(stopped,role=>({role,stopped:true}))];
      const evidence_kind=!reserved.length && recovered.every(o=>o.evidence_kind===FIXTURE)?FIXTURE:SUPERVISED;
      if(takeover){
        this.s.run('UPDATE managed_controllers SET pid=?,process_start=? WHERE id=?',process.pid,processIdentity(process.pid),this.policy.controller_id);
        this.s.event('managed-controller',this.policy.controller_id,'fixture-reconciled',{workers,evidence_kind});
        this.recoveryPending=false;
      }else if(!stopped.has(resumedRole)){
        this.s.event('managed-controller',this.policy.controller_id,'resumed-reconciled',{role:resumedRole,workers,evidence_kind});
      }
      return workers;
    });
  }
  private worker(id:string):Row {
    const worker=this.s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND controller_id=? AND id=?',this.s.ws,this.policy.controller_id,id);
    check(worker && this.policy.worker_roles.includes(worker.role),'Worker is not owned by this controller policy',3);return worker;
  }
  private transition(id:string):Row {
    const row=this.s.get('SELECT * FROM managed_transitions WHERE id=?',text(id,'transition id',100));
    check(row,'Transition not found',3);const worker=this.worker(row.worker_id);
    check(row.generation===worker.generation,'Transition generation is stale',4);return row;
  }
  private permitted(role:string,checkout:string):void {
    check(this.policy.worker_roles.includes(role) && this.s.role(role).kind==='agent','Role is outside human policy',3);
    check(this.policy.repository_ids.includes(registeredCheckout(this.s,checkout).repository_id),'Repository is outside human policy',3);
    check(!activeStop(this.s,[role,this.s.requireActor()]),'STOP prevents fixture lifecycle work',4);
  }
  /** `start` is the human start command: without it only a fixture generation is ever launched first. */
  /** Observe after the final await, then validate inside the intent transaction. */
  async beginLaunch(input:FixtureLaunch,maintenance:SupervisorLease,start=false,observe?:()=>()=>void):Promise<FixtureLaunchSecret> {
    this.authorize(maintenance);this.permitted(input.role,input.checkout);text(input.idempotency_key,'idempotency key',200);
    const kind=input.configuration.evidence_kind,permittedKind=()=>check(kind===FIXTURE || start && allowedKind(this.s,input.role,{evidence_kind:kind,configuration:input.configuration}),'Real providers have no enabled management adapter',4);
    permittedKind();
    const task=this.s.task(input.task),open=start && kind===SUPERVISED && isOwnedUnblockedOpenTask(this.s,task,input.role);
    // T4727: a read is started on the request that names its submission, never on the ownership of the task.
    const reading=()=>{
      const request=start && kind===SUPERVISED && input.read?openStart(this.s,input.role):undefined;
      if(!request?.read || request.id!==input.start_request || request.task!==input.task || request.read.submission!==input.read!.submission || request.read.kind!==input.read!.kind)return false;
      assertRead(this.s,input.role,input.task,request.read,{model:request.model??null,advisor:request.advisor??null,effort:request.effort??null});return true;
    };
    check(input.read?reading():open || task.owner===input.role && ['doing','review'].includes(task.status) && !task.human_only,'Launch must preserve an existing agent-owned assignment',3);
    const humanStart=()=>{
      if(!start || kind!==SUPERVISED || input.start_request===undefined)return false;
      const request=openStart(this.s,input.role);
      if(request?.id!==input.start_request || request.task!==input.task || request.checkout!==input.checkout)return false;
      // T6717: for a name that has never run, a human's `workers move` is the word for the setting's start in the folder it recorded.
      return request.by===WORKERS_BY && movedFolder(this.s,input.role)===input.checkout ||
        !!this.s.get("SELECT 1 FROM events e JOIN roles r ON r.workspace_id=e.workspace_id AND r.name=e.actor WHERE e.workspace_id=? AND e.id=? AND r.kind='human'",this.s.ws,request.id);
    };
    const capture=():Row=>({...captureSupervisorSnapshot(this.s,input.role,input.checkout,input.directory,input.configuration),task_id:input.task,evidence_kind:kind,...(input.read?{read:input.read}:{})});
    const needsSeed=humanStart() && !getNotificationProgress(this.s,input.role) && !this.s.get('SELECT 1 FROM sessions WHERE role=? LIMIT 1',input.role);
    let context=needsSeed?null:capture();
    const target = { role: input.role, checkout: input.checkout };
    await this.assertIdle(input.role,maintenance,target);
    const still=observe?.();
    return this.s.tx(()=>{
      this.authorize(maintenance);this.permitted(input.role,input.checkout);permittedKind();still?.();
      this.assertJobInventory(target);
      if(context)assertSupervisorReservation(this.s,input.role,context);
      if(input.read)check(reading(),'The read this start was asked for is no longer the one requested',4);
      else if(open)check(isOwnedUnblockedOpenTask(this.s,this.s.task(input.task),input.role),'The open task is no longer available for first launch',4);
      const existing=this.s.get('SELECT * FROM managed_workers WHERE role=?',input.role);
      if(existing){
        const prior=this.s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND idempotency_key=?',existing.id,input.idempotency_key);
        check(existing.workspace_id===this.s.ws && existing.controller_id===this.policy.controller_id && prior && prior.generation===existing.generation,'Role already has a durable generation; reconcile it instead of relaunching',4);
        const previous=JSON.parse(prior.payload);
        check(context && previous.operation==='launch' && previous.context.task_id===input.task && previous.context.checkout_id===input.checkout && previous.context.working_dir===context.working_dir && previous.context.configuration_digest===context.configuration_digest,'Idempotency key belongs to a different operation',4);
        return this.existingIntent(prior);
      }
      check(!this.s.get('SELECT id FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)',input.role,input.checkout),'Existing checkout/worker reservation blocks launch',4);
      check(!this.s.get('SELECT id FROM managed_workers WHERE checkout_id=?',input.checkout),'Checkout is already reserved by a durable managed launch',4);
      assertNoOrdinaryLauncher(this.s,input.role);
      const sessions=this.s.all('SELECT * FROM sessions WHERE role=?',input.role);
      check(sessions.every(row=>row.pid && row.process_start && ['ended','stale'].includes(sessionState(row))),'Existing live or unknown terminals are observe-only',4);
      const full=noPlace(this.s,input.role);check(!full,`Human worker limit reached: ${full}`,4);
      if(!context){
        const fresh=this.s.task(input.task);
        // A read's task stays its author's; that the read still stands is asked above.
        check((input.read || fresh.owner===input.role) && fresh.status===task.status && !fresh.human_only,'Launch assignment changed during idle checks',4);
        check(humanStart(),'Human first-start request changed during idle checks',4);
        seedFirstLaunchProgress(this.s,input.role,input.start_request!);
        context=capture();
        assertSupervisorReservation(this.s,input.role,context);
      }
      const secret={worker_id:randomUUID(),transition_id:randomUUID(),generation:1,new_intent:true,worker_token:randomBytes(32).toString('hex'),launch_token:randomBytes(32).toString('hex')},at=now();
      this.s.run('INSERT INTO managed_workers(id,workspace_id,role,controller_id,binding_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,checkout_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',secret.worker_id,this.s.ws,input.role,this.policy.controller_id,null,1,workerTokenHash(secret.worker_token),'starting',input.configuration.provider,context.configuration_digest,at,JSON.stringify(context),input.checkout);
      this.s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,launch_token_hash,retry_count,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?)',secret.transition_id,secret.worker_id,1,input.idempotency_key,'starting',JSON.stringify(context.task_versions),workerTokenHash(secret.launch_token),0,at,at,JSON.stringify({operation:'launch',context,bootstrap_deadline:new Date(Date.now()+120000).toISOString(),initial_launch:true}));
      this.s.event('managed-transition',secret.transition_id,'launch-intent',{worker_id:secret.worker_id,generation:1,evidence_kind:kind});return secret;
    });
  }
  private assertJobInventory(target?: LifecycleJobTarget): void {
    check(!firstBusyJob(this.s,target),'Running or unknown job inventory blocks lifecycle work',4);
  }
  async assertIdle(role:string,maintenance:SupervisorLease,target?:LifecycleJobTarget):Promise<void> {
    this.authorize(maintenance);check(!activeStop(this.s,[role,this.s.requireActor()]),'STOP prevents fixture lifecycle work',4);
    this.assertJobInventory(target);
    const checks=workspaceSettings(this.s).busy_checks;
    check(checks.length>0,'Positive protected-job checks are required; missing configuration is not idle',4);
    const observations=await observeBusyChecks(checks);
    // The log line names each check that did not read idle: an unreadable one counts as busy.
    const not=observations.filter(row=>row.state!=='idle').map(row=>`${row.name} ${row.state}: ${row.reason}`).join('; ');
    check(observations.length===checks.length && !not,`Busy or unknown protected-job checks block lifecycle work${not?` (${not})`:''}`,4);
    this.authorize(maintenance);check(!activeStop(this.s,[role,this.s.requireActor()]),'STOP arrived during idle checks',4);
  }
  requestDrain(workerId:string,generation:number,idempotencyKey:string):Row {
    this.authorize();text(idempotencyKey,'idempotency key',200);
    return this.s.tx(()=>{
      this.authorize();const worker=this.worker(workerId),context=JSON.parse(worker.context);
      this.permitted(worker.role,context.checkout_id);
      check(worker.generation===generation,'Drain generation is stale',4);
      const previous=this.s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND idempotency_key=?',workerId,idempotencyKey);
      if(previous){const payload=JSON.parse(previous.payload);check(previous.generation===generation && payload.operation==='drain' && payload.requested_generation===generation,'Idempotency key belongs to a different operation or generation',4);return previous;}
      check(worker.state==='running' && !this.s.get("SELECT id FROM managed_transitions WHERE worker_id=? AND state NOT IN ('complete','blocked','stopped')",workerId),'Worker already has an active transition',4);
      const id=randomUUID(),at=now(),payload={operation:'drain',requested_generation:generation,context,drain_nonce:randomUUID(),evidence_kind:context.evidence_kind};
      check(allowedKind(this.s,worker.role,context),'Real provider drain remains disabled',4);
      this.s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,retry_count,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)',id,workerId,generation,idempotencyKey,'draining',JSON.stringify(context.task_versions),0,at,at,JSON.stringify(payload));
      this.s.run("UPDATE managed_workers SET state='draining',updated_at=? WHERE id=?",at,workerId);
      this.s.event('managed-transition',id,'drain-requested',{generation,evidence_kind:context.evidence_kind});return this.transition(id);
    });
  }
  async prepareFixtureRetirement(id:string,maintenance:SupervisorLease):Promise<Row> {
    this.authorize(maintenance);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    const permittedKind=()=>check(allowedKind(this.s,worker.role,payload.ready_context),'Real provider retirement is disabled',4);
    const unready='A complete fixture readiness barrier, or a supervised declaration, is required before retirement';
    check(['ready','retiring'].includes(transition.state) && ['ready','retiring'].includes(worker.state) && transition.brief_id && payload.ready_context,unready,4);
    permittedKind();
    // A fixture proves a barrier; a supervised worker has none and only declares (docs/supervisor.md section 3).
    const settledBy=payload.ready_context?.evidence_kind===SUPERVISED?payload.ready_declaration?.worker_declared===true:payload.ready_barrier?.tool_start_blocked===true && payload.ready_barrier?.inventory_complete===true && payload.ready_barrier?.active_jobs?.length===0;
    check(settledBy,unready,4);
    const target = payload.resumed_from_suspension ? undefined :
      { role: worker.role, checkout: payload.ready_context.checkout_id, worker: worker.id };
    const {update}=assertSupervisorSnapshot(this.s,worker.role,payload.ready_context,true);await this.assertIdle(worker.role,maintenance,target);
    return this.s.tx(()=>{
      this.authorize(maintenance);const fresh=this.transition(id),current=this.worker(worker.id);
      this.assertJobInventory(target);
      check(['ready','retiring'].includes(fresh.state) && ['ready','retiring'].includes(current.state) && current.pid && processIdentity(current.pid)===current.process_start,'Fixture process identity or readiness changed',4);
      this.permitted(worker.role,payload.ready_context.checkout_id);permittedKind();assertSupervisorReservation(this.s,worker.role,payload.ready_context);
      const at=now();this.s.run("UPDATE managed_workers SET state='retiring',updated_at=? WHERE id=?",at,worker.id);
      const latest=JSON.parse(fresh.payload);
      if(update)latest.provider_updates={...latest.provider_updates,retirement:update};
      this.s.run("UPDATE managed_transitions SET state='retiring',payload=?,updated_at=? WHERE id=?",JSON.stringify(latest),at,id);
      this.s.event('managed-transition',id,'fixture-retirement-requested',{generation:worker.generation,signaled:false,provider_update:update,evidence_kind:payload.ready_context.evidence_kind});return this.transition(id);
    });
  }
  async recordFixtureExit(id:string,scope:FixtureScopeObservation,maintenance:SupervisorLease):Promise<Row> {
    this.authorize(maintenance);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    const permittedKind=()=>check(allowedKind(this.s,worker.role,payload.ready_context),'Only a ready, retiring fixture can record exit',4);
    check(transition.state==='retiring' && worker.state==='retiring','Only a ready, retiring fixture can record exit',4);permittedKind();
    check(scope.kind===payload.ready_context.evidence_kind && scope.worker_id===worker.id && scope.generation===worker.generation && scope.pid===worker.pid && scope.process_start===worker.process_start && scope.descendants==='empty','Complete matching fixture scope evidence is required; unknown descendants block',4);
    check(positivelyGone(worker.pid,worker.process_start),'Recorded fixture PID has not conclusively exited',4);
    const target = payload.resumed_from_suspension ? undefined :
      { role: worker.role, checkout: payload.ready_context.checkout_id, worker: worker.id };
    const {update}=assertSupervisorSnapshot(this.s,worker.role,payload.ready_context,true);await this.assertIdle(worker.role,maintenance,target);
    return this.s.tx(()=>{
      this.authorize(maintenance);const current=this.worker(worker.id);this.permitted(current.role,payload.ready_context.checkout_id);permittedKind();
      this.assertJobInventory(target);
      check(current.state==='retiring' && this.transition(id).state==='retiring' && current.pid===scope.pid && current.process_start===scope.process_start && positivelyGone(current.pid,current.process_start),'Fixture exit identity changed or is uncertain',4);
      assertSupervisorReservation(this.s,current.role,payload.ready_context);
      if(update)payload.provider_updates={...payload.provider_updates,exit:update};
      const at=now();this.s.run("UPDATE managed_workers SET state='exited',updated_at=? WHERE id=?",at,worker.id);
      this.s.run("UPDATE managed_transitions SET state='exited',payload=?,updated_at=? WHERE id=?",JSON.stringify({...payload,exit_observation:{...scope,observed_at:at,real_provider_proof:false}}),at,id);
      this.s.event('managed-transition',id,'fixture-exited',{generation:worker.generation,provider_update:update,real_provider_proof:false});return this.transition(id);
    });
  }
  async startReplacement(id:string,maintenance:SupervisorLease):Promise<FixtureLaunchSecret> {
    this.authorize(maintenance);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    if(payload.previous_generation && ['starting','reconciling','complete'].includes(transition.state) && ['starting','reconciling','running'].includes(worker.state))return this.existingIntent(transition);
    check(transition.state==='exited' && worker.state==='exited' && payload.exit_observation && payload.exit_observation.kind===payload.ready_context?.evidence_kind && payload.exit_observation.descendants==='empty','Verified fixture exit is required before generation advance',4);
    return this.nextFixtureGeneration(id,payload.ready_context,maintenance,false);
  }
  async retryUnreleasedStartup(id:string,maintenance:SupervisorLease):Promise<FixtureLaunchSecret> {
    this.authorize(maintenance);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    check(transition.state==='starting' && worker.state==='starting' && !transition.bootstrap_released_at && transition.retry_count===0 && transition.bootstrap_pid && transition.bootstrap_start && positivelyGone(transition.bootstrap_pid,transition.bootstrap_start),'Only one conclusively exited startup before release may retry; uncertain or post-release failure requires a human',4);
    return this.nextFixtureGeneration(id,payload.context,maintenance,true);
  }
  blockTransition(id:string,reason:string,maintenance:SupervisorLease):Row {
    return this.suspendTransition(id,reason,maintenance,false);
  }
  cancelUnreleasedIntent(id:string,reason:string,maintenance:SupervisorLease):Row {
    // Cancellation revokes both gates even when spawn identity is uncertain. It
    // authorizes no retry or generation advance; unproven scope stays human-blocked.
    return this.suspendTransition(id,reason,maintenance,true);
  }
  private suspendTransition(id:string,reason:string,maintenance:SupervisorLease,cancel:boolean):Row {
    try {
      this.authorize(maintenance,true);text(reason,'block reason',2000);
      return this.s.tx(()=>{
        this.authorize(maintenance,true);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
        check(!['complete','exited'].includes(transition.state),'Completed or exited work cannot be blocked as an active transition',4);
        if(cancel)check(transition.state==='starting' && !transition.bootstrap_released_at,'Only an unreleased startup intent may be cancelled',4);
        const state=activeStop(this.s,[worker.role,this.s.requireActor()])?'stopped':'blocked',at=now();
        this.s.run('UPDATE managed_transitions SET state=?,reason=?,payload=?,updated_at=? WHERE id=?',state,reason,JSON.stringify({...payload,suspended_from:payload.suspended_from??transition.state,...(cancel?{cancelled:true}:{} )}),at,id);
        this.s.run('UPDATE managed_workers SET state=?,updated_at=? WHERE id=?',state,at,worker.id);
        if(cancel){
          this.s.run('UPDATE managed_transitions SET launch_token_hash=NULL WHERE id=?',id);
          this.s.run('UPDATE managed_workers SET token_hash=? WHERE id=?',workerTokenHash(randomBytes(32).toString('hex')),worker.id);
        }
        this.s.event('managed-transition',id,state,{reason,generation:worker.generation,evidence_kind:JSON.parse(worker.context).evidence_kind});return this.transition(id);
      });
    } finally {maintenance.close();}
  }
  async resumeFixtureTransition(id:string,maintenance:SupervisorLease):Promise<Row> {
    this.authorize(maintenance);const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload),prior=payload.ready_context??payload.context;
    check(this.allowedRecords(worker,prior),'Real provider management is disabled',4);
    const context=payload.suspended_from==='draining'?this.refreshActiveContext(worker,prior):prior;
    check(['blocked','stopped'].includes(transition.state) && worker.state===transition.state && ['starting','reconciling','draining','ready','retiring'].includes(payload.suspended_from),'No suspended fixture transition can resume',4);
    check(!payload.cancelled,'Cancelled uncertain intent remains blocked for human scope reconciliation; never respawn it automatically',4);
    const permittedKind=()=>check(allowedKind(this.s,worker.role,context),'Real provider management is disabled',4);
    permittedKind();
    this.permitted(worker.role,context.checkout_id);assertSupervisorSnapshot(this.s,worker.role,context,!!payload.ready_context || payload.suspended_from==="draining");await this.assertIdle(worker.role,maintenance);
    return this.s.tx(()=>{
      this.authorize(maintenance);this.permitted(worker.role,context.checkout_id);permittedKind();const fresh=this.transition(id),current=this.worker(worker.id);
      this.assertJobInventory();
      check(fresh.state===transition.state && current.state===worker.state,'Blocked state changed during reconciliation',4);
      if (['starting','reconciling'].includes(payload.suspended_from)) assertRecordedPlacement(this.s,current.role,{id:current.id,generation:current.generation},context);
      assertSupervisorReservation(this.s,worker.role,context);
      if(payload.suspended_from==='starting')check(!fresh.bootstrap_released_at,'A released bootstrap cannot return to startup',4);
      else check(current.pid && processIdentity(current.pid)===current.process_start,'Post-release worker failure requires a human; it cannot resume automatically',4);
      const at=now(),{suspended_from,...rest}=payload;
      this.s.run('UPDATE managed_transitions SET state=?,reason=NULL,payload=?,updated_at=? WHERE id=?',suspended_from,JSON.stringify({...rest,context,resumed_from_suspension:true}),at,id);
      this.s.run('UPDATE managed_workers SET state=?,context=?,updated_at=? WHERE id=?',suspended_from,JSON.stringify(context),at,worker.id);
      this.s.event('managed-transition',id,'fixture-resumed',{generation:worker.generation,state:suspended_from,evidence_kind:context.evidence_kind});return this.transition(id);
    });
  }
  private async nextFixtureGeneration(id:string,context:Row,maintenance:SupervisorLease,retry:boolean):Promise<FixtureLaunchSecret> {
    const transition=this.transition(id),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    const permittedKind=()=>check(allowedKind(this.s,worker.role,context),'Real providers remain observe-only',4);
    permittedKind();
    const {update,current:observed}=assertSupervisorSnapshot(this.s,worker.role,context,!retry);
    // Only the successor may adopt the new executable. The predecessor's brief and ready_context stay intact.
    if(update){
      context={...context,configuration:observed,configuration_digest:supervisorDigest(observed)};
      payload.provider_updates={...payload.provider_updates,replacement:update};
    }
    const target = retry || payload.resumed_from_suspension ? undefined : { role: worker.role, checkout: context.checkout_id, worker: worker.id };
    await this.assertIdle(worker.role,maintenance,target);
    return this.s.tx(()=>{
      this.authorize(maintenance);const fresh=this.transition(id),current=this.worker(worker.id);this.permitted(worker.role,context.checkout_id);permittedKind();
      this.assertJobInventory(target);
      check(!releaseWait(this.s),'Supervisor build changed before generation advance',4);
      check(fresh.state===transition.state && current.state===worker.state && fresh.retry_count===transition.retry_count && fresh.bootstrap_released_at===transition.bootstrap_released_at,'Transition changed before generation advance',4);
      check(retry?fresh.bootstrap_pid && fresh.bootstrap_start && positivelyGone(fresh.bootstrap_pid,fresh.bootstrap_start):current.pid && current.process_start && positivelyGone(current.pid,current.process_start),'Old process exit is no longer conclusive',4);
      assertSupervisorReservation(this.s,worker.role,context);
      // T4672: a change a human stored for the next start. Every check above was made with the role as it was.
      const settings=retry?undefined:applyNext(this.s,worker.role,{worker_id:worker.id,generation:worker.generation+1});
      const settled=settings?configurationWith(this.s,worker.role,context.configuration,settings):context.configuration;
      const configuration=retry?settled:remoteControlNow(this.s,worker.role,settled);
      if (context.evidence_kind === SUPERVISED) {
        const role = this.s.role(worker.role);
        const effort = startEffort(this.s, worker.role, context.task_id, { ...role, model: configuration.model }, !!context.read).effort;
        const runs = launchesOn(configuration, effort);
        assertGenerationPlacement(this.s, worker.role, context, { ...runs, effort });
      }
      if(configuration!==context.configuration){
        context={...context,configuration,configuration_digest:supervisorDigest(configuration)};
      }
      const secret={worker_id:worker.id,transition_id:id,generation:worker.generation+1,new_intent:true,worker_token:randomBytes(32).toString('hex'),launch_token:randomBytes(32).toString('hex')},at=now();
      this.s.run("UPDATE managed_workers SET generation=?,token_hash=?,state='starting',pid=NULL,process_start=NULL,context=?,configuration_digest=?,updated_at=? WHERE id=?",secret.generation,workerTokenHash(secret.worker_token),JSON.stringify(context),context.configuration_digest,at,worker.id);
      const {ready_context,ready_barrier,ready_declaration,exit_observation,drain_nonce,holder_pid,holder_start,...rest}=payload;
      this.s.run("UPDATE managed_transitions SET generation=?,state='starting',launch_token_hash=?,bootstrap_pid=NULL,bootstrap_start=NULL,bootstrap_released_at=NULL,retry_count=?,payload=?,updated_at=? WHERE id=?",secret.generation,workerTokenHash(secret.launch_token),retry?1:0,JSON.stringify({...rest,context,previous_handoff:payload.previous_handoff??(ready_context?{ready_context,ready_barrier,ready_declaration,exit_observation,drain_nonce}:undefined),bootstrap_deadline:new Date(Date.now()+120000).toISOString(),previous_generation:worker.generation}),at,id);
      this.s.event('managed-transition',id,retry?'fixture-startup-retry-intent':'fixture-replacement-intent',{generation:secret.generation,previous_generation:worker.generation,provider_update:update,...(settings?{settings:{from:settings.from,to:settings.to}}:{}),evidence_kind:context.evidence_kind});return secret;
    });
  }
  async releaseBootstrap(transitionId:string,maintenance:SupervisorLease):Promise<Row> {
    this.authorize(maintenance);const transition=this.transition(transitionId),worker=this.worker(transition.worker_id),payload=JSON.parse(transition.payload);
    check(transition.state==='starting' && worker.state==='starting','Bootstrap is not awaiting release',4);
    // Before the snapshot, which asks a supervised record's provider for its version.
    check(allowedKind(this.s,worker.role,payload.context),'Real provider release is disabled',4);
    const target = transition.retry_count || payload.resumed_from_suspension ? undefined :
      { role: worker.role, checkout: payload.context.checkout_id, worker: worker.id };
    assertSupervisorSnapshot(this.s,worker.role,payload.context);await this.assertIdle(worker.role,maintenance,target);
    return this.s.tx(()=>{
      this.authorize(maintenance);const fresh=this.transition(transitionId);
      this.assertJobInventory(target);
      check(!releaseWait(this.s),'Supervisor build changed before bootstrap release',4);
      assertSupervisorReservation(this.s,worker.role,payload.context);
      check(allowedKind(this.s,worker.role,payload.context),'Real provider release is disabled',4);
      check(fresh.state==='starting' && fresh.bootstrap_pid && fresh.bootstrap_start && processIdentity(fresh.bootstrap_pid)===fresh.bootstrap_start,'Bootstrap self-registration is missing or uncertain; do not spawn another',4);
      if(payload.context.evidence_kind===SUPERVISED) {
        const held=JSON.parse(fresh.payload);
        check(held.holder_pid && held.holder_start && processIdentity(held.holder_pid)===held.holder_start && parentOf(fresh.bootstrap_pid)===held.holder_pid,'The terminal holder is gone or is not the parent of the registered bootstrap',4);
      }
      assertRecordedPlacement(this.s,worker.role,{id:worker.id,generation:fresh.generation},payload.context);
      check(Date.now()<=Date.parse(payload.bootstrap_deadline) && !activeStop(this.s,[worker.role,this.s.requireActor()]),'Bootstrap deadline or STOP prevents release',4);
      const at=now();this.s.run("UPDATE managed_transitions SET bootstrap_released_at=?,state='reconciling',updated_at=? WHERE id=? AND state='starting'",at,at,transitionId);
      this.s.run("UPDATE managed_workers SET state='reconciling',pid=?,process_start=?,updated_at=? WHERE id=?",fresh.bootstrap_pid,fresh.bootstrap_start,at,worker.id);
      this.s.event('managed-transition',transitionId,'bootstrap-released',{generation:worker.generation,evidence_kind:payload.context.evidence_kind});return this.transition(transitionId);
    });
  }
}
