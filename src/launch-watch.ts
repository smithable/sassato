// An explicit human enrollment of an already-attached Codex thread. No provider launch,
// transcript access, approval forwarding or automatic re-enrollment.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { check, name } from './errors.js';
import { sessionState, send } from './coordination.js';
import { acquireLaunchLock, resolveExecutable } from './launch.js';
import { assertOrdinaryLaunchAllowed, assertManagedThreadOwn, grantCredentials, grantedHuman, type ManagedWatchGrant } from './launch-admission.js';
import { stalledWork, waitForWork } from './mail-wait.js';
import { getNotificationProgress } from './notification-progress.js';
import { enrollPendingWake, enrollment, closePendingWake, pendingStop, stagePendingWake } from './pending-wake.js';
import { queueClient } from './queue-client.js';
import { Store } from './storage.js';
import { workspaceSettings, checkCodexVersion } from './workspace-settings.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const deadlineMs=300_000;
// While a wake waits for its receipt, how often the app server is asked whether it still answers (T1191).
const probeEveryMs=10_000,probeTimeoutMs=2_000;
// A queue call on a loaded machine (a gate running) can take more than ten seconds: wait up to 30, and after a
// timeout try once more after a short pause (T663). A timed-out call may still have queued its line; a second
// "run sas wake --pending" line is harmless, since the pending result is consumed once.
const queueTimeoutMs=30_000,retryPauseMs=2_000;
// Mail and status carry a fixed reason only, never provider output: the full error stays in the launcher's terminal.
// Each pattern is anchored at the start of sassato's own message, so quoted provider output cannot pick a reason.
const reasons:[RegExp,string][]=[
  [/^Cannot read the Codex CLI version/,'Codex CLI version unreadable'],
  [/^Codex CLI [0-9.]+ is older than/,'Codex CLI older than the oldest supported version'],
  [/^Required Codex queue interface unavailable/,'Codex queue interface unavailable'],
  [/^Watcher session, endpoint or configuration changed/,'session, endpoint or configuration changed'],
  [/^Close the existing waiter enrollment/,'an earlier enrollment is still open'],
  [/^Reconcile the role’s notification progress/,'notification progress missing'],
  [/^Queue delivery is uncertain/,'queue delivery uncertain'],
  [/^Five minutes elapsed/,'no worker receipt within five minutes'],
  [/^Watch requires the live registered Codex remote TUI/,'the Codex window is gone'],
  [/^The Codex app server/,'the Codex app server is gone'],
];
/** The only reasons a watcher event carries; status shows any other stored text as the last one. */
export const WATCH_REASONS=new Set([...reasons.map(([,reason])=>reason),'interrupted','see the launcher terminal']);
const reasonOf=(error:unknown)=>{
  const text=String(error instanceof Error?error.message:error);
  return reasons.find(([pattern])=>pattern.test(text))?.[1]??'see the launcher terminal';
};

// Every folder from this one up to the root is the user's or root's, and only those can replace its entries:
// not writable by group or others unless sticky (as /tmp is).
function guarded(dir:string,uid:number|undefined):boolean {
  const st=statSync(dir,{bigint:true});
  const safe=(Number(st.uid)===uid || st.uid===0n) && ((st.mode & 0o022n)===0n || (st.mode & 0o1000n)!==0n);
  return safe && (dir==='/' || guarded(dirname(dir),uid));
}

/** The settings the watched window starts with (#69); the watcher accepts them in front of the attach form. */
export const WINDOW_SETTINGS: readonly string[] = Object.freeze(['-c', 'check_for_update_on_startup=false']);

function session(s: Store, thread: string, remote: string, grant?: ManagedWatchGrant) {
  const role=s.requireActor();
  // The first read of a watch is admitted by the supervisor's grant; every later read by the managed worker's own thread.
  if(grant)assertOrdinaryLaunchAllowed(s,role,grant);else assertManagedThreadOwn(s,role,thread);
  const config=s.role(role);
  check(config.provider==='codex' && config.kind==='agent','Watch requires a Codex agent role',3);
  const row=s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1',s.ws,role);
  check(row?.provider==='codex' && !row.ended_at && row.external_id===thread && sessionState(row)==='running',
    'Watch requires the live registered Codex remote TUI',4);
  // Only /proc's closing NUL is dropped: an empty argument is an argument and keeps the forms exact.
  const args=readFileSync(`/proc/${row.pid}/cmdline`,'utf8').replace(/\0$/,'').split('\0');
  // Accept the documented explicit attach forms only. Do not infer a selected thread from a picker.
  let tail=args.slice(/^(?:node|nodejs)$/.test(args[0].split('/').at(-1)??'')?2:1);
  if(JSON.stringify(tail.slice(0,WINDOW_SETTINGS.length))===JSON.stringify(WINDOW_SETTINGS))tail=tail.slice(WINDOW_SETTINGS.length);
  check(JSON.stringify(tail)===JSON.stringify(['--remote',remote,'resume',thread]) ||
    JSON.stringify(tail)===JSON.stringify(['resume',thread,'--remote',remote]),
    'Expected a Codex TUI attached with --remote ENDPOINT resume UUID',4);
  // Codex 0.167 links the given path to its real socket. Follow the user's own link only through folders no one
  // else can change, bind the identity to the socket itself, and send the queue calls to that resolved path.
  const given=remote.slice(7),uid=process.getuid?.();
  // A link (Codex 0.167 and later) can outlive its socket: missing at either end is the server gone.
  const present=<T>(read:()=>T):T|undefined=>{
    try {return read();}
    catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  };
  const link=present(()=>lstatSync(given,{bigint:true}));
  const target=link&&present(()=>realpathSync(given)),endpoint=target&&present(()=>statSync(target,{bigint:true}));
  check(!!link&&!!target&&!!endpoint,'The Codex app server’s socket is missing',4);
  check(Number(link!.uid)===uid && endpoint!.isSocket() && Number(endpoint!.uid)===uid &&
    guarded(realpathSync(dirname(given)),uid) && guarded(dirname(target!),uid),
    'Expected a local Unix socket owned by the current user, in a folder only that user can change',4);
  return {session:row.id as number,thread,pid:row.pid,start:row.process_start,
    socket:`${endpoint.dev}:${endpoint.ino}:${endpoint.ctimeNs}`,endpoint:`unix://${target}`,cwd:realpathSync(config.working_dir),
    policy:JSON.stringify([config.model,config.reasoning_effort,config.sandbox_mode,config.approval_policy,config.permission_mode,workspaceSettings(s).stop_file])};
}

/** False only when nothing listens on the socket any more; a slow or busy server counts as alive. */
function answers(path:string):Promise<boolean> {
  return new Promise(done=>{
    const socket=connect({path});
    const end=(alive:boolean)=>{clearTimeout(timer);socket.destroy();done(alive);};
    const timer=setTimeout(()=>end(true),probeTimeoutMs);
    socket.once('connect',()=>end(true));
    socket.once('error',(error:NodeJS.ErrnoException)=>end(!['ECONNREFUSED','ENOENT'].includes(error.code??'')));
  });
}

/** Report only durable identifiers. An open epoch survives a crashed watcher. */
export function watchStatus(s:Store,role:string) {
  s.role(name(role));
  const latest=(entity:string)=>s.get('SELECT id,action,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1',s.ws,entity,role);
  const registration=latest('wake-enrollment');
  const epoch=registration?.action==='opened'?registration.id:null;
  const result=latest('wake-delivery');
  const pending=epoch && result?.action==='pending' && JSON.parse(result.detail).epoch===epoch ? result.id:null;
  return {role,epoch,pending,progress:getNotificationProgress(s,role)?.cursor??null};
}

/** Closes one open enrollment, keeping the worker's progress. The caller holds the role's launch lock, so no watcher uses it. */
export function closeEnrollment(operator:Store,role:string,epoch:number) {
  const worker=new Store(operator.path,role);
  try {worker.use(operator.workspace);closePendingWake(worker,epoch);}
  finally {worker.close();}
  operator.event('watch',role,'reconciled',{epoch});
}

export function reconcileWatch(operator:Store,role:string,epoch:number) {
  operator.requireHuman(true);name(role);
  const release=acquireLaunchLock(operator,role);
  try {closeEnrollment(operator,role,epoch);return {closed:epoch,progress:'preserved'};}
  finally {release();}
}

export async function launchWatch(operator:Store,role:string,remote:string,thread:string,clock=()=>performance.now(),timing={queueTimeoutMs,retryPauseMs},grant?:ManagedWatchGrant) {
  name(role);
  const human=grant?grantedHuman(operator,role,grant):operator.requireHuman();
  // Every refused start past this point is recorded and mailed (T663).
  const refused=(error:unknown)=>{
    const reason=reasonOf(error);
    record(operator,role,'refused',{reason});
    warnHuman(operator,human,`The Codex waiter for ${role} did not start: ${reason}.`);
    return error;
  };
  let release:()=>void,lockStore:Store|undefined;
  try {
    check(uuid.test(thread),'A registered Codex thread UUID is required');
    check(/^unix:\/\/\/[^\s\0]+$/.test(remote),'Use an explicit local unix:///absolute/path endpoint');
    // A ready generation is frozen for ordinary writes, and the lock's release is one: a granted watch takes and gives the lock in the stop-acknowledge mode.
    if(grant){lockStore=new Store(operator.path,role,{onBusy:operator.onBusy,managedCredentials:grantCredentials(grant),managedWriteMode:'stop-ack'});lockStore.use(operator.workspace);}
    release=acquireLaunchLock(lockStore??operator,role,{managed:grant});
  } catch(error) {lockStore?.close();throw refused(error);}
  try {
    let s:Store;
    try {s=new Store(operator.path,role,grant?{onBusy:operator.onBusy,managedCredentials:grantCredentials(grant)}:undefined);} catch(error) {throw refused(error);}
    try {
      try {s.use(operator.workspace);} catch(error) {throw refused(error);}
      return await observe(s,human,remote,thread,clock,timing,refused,grant);
    } finally {s.close();}
  } finally {try {release();} finally {lockStore?.close();}}
}

// One urgent mail to the workspace's default human (else the human who started the watch): fixed text, the role
// and the reason only, so a watcher that stops is seen by someone and not only in a terminal tab (T663).
/** Thrown by the watch's own inspection when its generation has declared itself ready to be replaced (T2425). */
class HandedOver extends Error {}

/**
 * Whether the worker generation this watch serves has written its ready record: the managed worker is `ready` on this
 * thread and its `supervised-ready` event is later than this enrollment. An older generation's ready never counts.
 */
export function handedOver(s:Store,role:string,thread:string,epoch:number):{generation:number;event:number}|null {
  const w=s.get("SELECT id,generation,state,external_id FROM managed_workers WHERE workspace_id=? AND role=?",s.ws,role);
  if(!w || w.state!=='ready' || w.external_id!==thread)return null;
  const e=s.get("SELECT e.id FROM events e JOIN managed_transitions m ON m.id=e.entity_id WHERE e.workspace_id=? AND e.entity='managed-transition' AND e.action='supervised-ready' AND m.worker_id=? AND m.generation=? AND e.id>? ORDER BY e.id DESC LIMIT 1",s.ws,w.id,w.generation,epoch);
  return e?{generation:w.generation as number,event:e.id as number}:null;
}

/** A watcher event on a failure path: a failed write (a busy database) must not replace the failure or stop the mail. */
function record(s:Store,role:string,action:string,detail:Record<string,unknown>) {
  try {s.event('watch-dispatch',role,action,detail);}
  catch(error) {console.error(`Could not record the watcher's ${action}: ${error instanceof Error?error.message:error}`);}
}
function warnHuman(s:Store,human:string,text:string) {
  try {send(s,[workspaceSettings(s).default_human??human],text,{urgent:true,watcher:true});}
  catch(error) {console.error(`Could not send the urgent mail: ${error instanceof Error?error.message:error}`);}
}

async function observe(s:Store,human:string,remote:string,thread:string,clock:()=>number,timing:{queueTimeoutMs:number;retryPauseMs:number},refused:(error:unknown)=>unknown,grant?:ManagedWatchGrant) {
  const role=s.requireActor();
  let bound:ReturnType<typeof session>,client:string,pinned:string,options:{cwd:string},epoch:number;
  const clientIdentity=()=>{const st=statSync(client,{bigint:true});return [st.dev,st.ino,st.ctimeNs].join(':');};
  const identity=()=>check(pinned===clientIdentity() && JSON.stringify(session(s,thread,remote))===JSON.stringify(bound),
    'Watcher session, endpoint or configuration changed',4);
  try {
    bound=session(s,thread,remote,grant);client=realpathSync(resolveExecutable('codex',true));
    pinned=clientIdentity();options={cwd:bound.cwd};
    // A notice on stderr (an update hint) is accepted for these two reads when the exit and the answer are right;
    // the queue call itself stays strict (T664).
    const version=await queueClient(client,['--version'],options);
    check(version.code===0 && !version.timedOut,'Cannot read the Codex CLI version',4);
    checkCodexVersion(version.stdout);
    const help=await queueClient(client,['queue','--help'],options);
    check(help.code===0 && !help.timedOut && ['thread','message','resume','remote'].every(flag=>new RegExp(`--${flag}\\b`).test(help.stdout)),'Required Codex queue interface unavailable',4);
    identity();
    check(getNotificationProgress(s),'Reconcile the role’s notification progress before enrollment',4);
    epoch=enrollPendingWake(s,{session:bound.session,thread},grant);
  } catch(error) {throw refused(error);}
  console.error(`Watching ${role} (enrollment E${epoch}). Interrupt to suspend; reconcile explicitly before restarting.`);
  const controller=new AbortController(),cancel=()=>controller.abort();
  process.on('SIGTERM',cancel);process.on('SIGINT',cancel);
  const messages=new Map<string,{at:number;reported:boolean}>(),deliveredMail=new Set<string>();
  const alert=(message:string)=>send(s,[human],`Waiter for ${role}, enrollment E${epoch}: ${message}`,{watcher:true});
  const exited=(error:unknown)=>{
    const reason=reasonOf(error);
    record(s,role,'exited',{epoch,reason});
    warnHuman(s,human,`The Codex waiter for ${role} stopped: ${reason}. Nothing wakes ${role} until it is started again; sassato watch-status ${role} shows enrollment E${epoch}.`);
  };
  const inspect=()=>{
    controller.signal.throwIfAborted();identity();
    if(pendingStop(s))return;
    enrollment(s,epoch);
    if(handedOver(s,role,thread,epoch))throw new HandedOver();
    if(!messages.size)return;
    const unhandled=new Set(s.all(`SELECT message_id FROM receipts WHERE workspace_id=? AND recipient=? AND state!='done'
      AND message_id IN (SELECT value FROM json_each(?))`,s.ws,role,JSON.stringify(Array.from(messages.keys(),id=>Number(id.slice(1)))))
      .map(row=>'M'+row.message_id));
    const overdue:string[]=[];
    for(const [id,status] of messages) {
      if(!unhandled.has(id)){messages.delete(id);deliveredMail.delete(id);}
      else if(!status.reported && clock()-status.at>=deadlineMs){overdue.push(id);status.reported=true;}
    }
    if(overdue.length)alert(`acknowledgements outstanding: ${overdue.length}. See ${overdue.slice(0,12).join(', ')}.`);
  };
  const consumed=(pending:number)=>{
    const last=s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='wake-delivery' AND entity_id=? ORDER BY id DESC LIMIT 1",s.ws,role);
    return last?.action==='consumed' && JSON.parse(last.detail).pending===pending;
  };
  const queue=async(stopping:boolean,pending?:number)=>{
    identity();controller.signal.throwIfAborted();
    if(!stopping && pendingStop(s))return false;
    if(!stopping)enrollment(s,epoch);
    let hint = '';
    if (!stopping) {
      // Only the optional reminder may fail. Keep all delivery and STOP checks outside this catch.
      try {
        const work = stalledWork(s, role, Date.now());
        if (work?.stalled_task) hint = ` After handling the wake, check ${work.stalled_task} and continue work in this turn. If it only waits, record the blocker and run sas pick for actionable work.`;
        else if (work?.dropped_dependency) {
          const { task, prerequisite } = work.dropped_dependency;
          hint = ` After handling the wake, check ${task}. Dropped prerequisite ${prerequisite} still blocks it. Ask for reconciliation and run sas pick for actionable work.`;
        }
      } catch { /* Deliver the ordinary wake without a task hint. */ }
    }
    const message=stopping?`Check Sassato STOP for ${role}. Run sas context --as ${role} --workspace ${s.workspace}; follow the stop instructions and do not re-arm.`:
      `Run sas wake --pending --as ${role} --workspace ${s.workspace}. Your launcher does the waiting: arm no waiter.` +
      hint;
    const args=['queue','--thread',thread,'--remote',bound.endpoint,'--message',message,'--resume'];
    // Staging is the durable intent for work. Record STOP intent too, before crossing processes.
    if(stopping)s.event('watch-dispatch',role,'stop-intent',{epoch});
    let result=await queueClient(client,args,{...options,signal:controller.signal,timeoutMs:timing.queueTimeoutMs});
    // One retry, for work only and only after a silent hang: a STOP notice is never sent twice, and a call that
    // printed anything is uncertain as it stands. Eligibility is checked again before the second call. A hung first
    // call may still have queued its line; the worker then reads the result once and the second line finds
    // "No pending wake", which changes nothing (T663 accepts this for a watcher that keeps going under load).
    if(result.timedOut && !stopping && pending!==undefined && !controller.signal.aborted && !result.stdout.trim() && !result.stderr.trim()){
      s.event('watch-dispatch',role,'retry',{epoch});
      await delay(timing.retryPauseMs,undefined,{signal:controller.signal});
      identity();
      if(pendingStop(s))return false;
      enrollment(s,epoch);
      if(consumed(pending))return true;
      result=await queueClient(client,args,{...options,signal:controller.signal,timeoutMs:timing.queueTimeoutMs});
    }
    const receipt=new RegExp(`^Queued message ([a-f0-9-]+) for thread ${thread}\\.$`,'i').exec(result.stdout.trim());
    const confirmed=!!receipt && uuid.test(receipt[1]) && !result.stderr.trim() && result.code===0 && !result.timedOut;
    s.event('watch-dispatch',role,'returned',{epoch,stop:stopping,code:result.code,confirmed});
    check(confirmed,
      'Queue delivery is uncertain; inspect the worker and pending result before re-enrolling',4);
    return true;
  };
  let stopping=false,overdueSaid=false;
  const stop=async()=>{
    stopping=true;
    // Fence outstanding work before the external STOP notice can block or fail.
    s.tx(()=>{
      const last=s.get("SELECT id FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1",s.ws,role);
      if(last?.id===epoch)closePendingWake(s,epoch);
    });
    const request=s.get('SELECT acknowledged_at FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,role);
    if(!request?.acknowledged_at)await queue(true);
    return {role,epoch,reason:'stopped'};
  };
  try {
    for(;;){
      if(pendingStop(s))return await stop();
      inspect();
      const progress=getNotificationProgress(s)!;
      const result=await waitForWork(s,{since:progress.cursor,defaultIdleMinutes:50,nudge:true,kindMail:'offer'},{inspect,deliveredMail});
      if(result.reason==='stop' || pendingStop(s))return await stop();
      inspect();
      const pending=stagePendingWake(s,epoch,progress,result);
      if(pendingStop(s))return await stop();
      // Only offers another slot took meanwhile: nothing was staged; wait again (they are no longer claimable).
      if(!pending)continue;
      inspect();
      if(!await queue(false,pending))return await stop();
      // A queued line reaches the window only when its current turn ends, which can take far longer than five
      // minutes (T1191). Keep the one queued wake and wait for its receipt while the window and the app server
      // live: past the deadline, say so once per enrollment; leave only when one of them is gone.
      const deadline=clock()+deadlineMs;let probed=clock();
      for(;;){
        if(pendingStop(s))return await stop();
        inspect();
        if(consumed(pending))break;
        if(clock()-probed>=probeEveryMs){
          probed=clock();
          check(await answers(bound.endpoint.slice(7)),'The Codex app server no longer answers on its socket',4);
        }
        if(!overdueSaid && clock()>=deadline){
          overdueSaid=true;
          record(s,role,'overdue',{epoch,pending});
          try {alert(`wake ${pending} has had no receipt for five minutes; ${role} is probably in a long turn. It stays queued and the watch keeps waiting while the window and the app server live. Said once per enrollment.`);}
          catch(alertError) {console.error(`Could not send the alert: ${alertError instanceof Error?alertError.message:alertError}`);}
        }
        await delay(500);
      }
      const ids=(result.digest?.entries??[]).filter(entry=>entry.id.startsWith('M') &&
        ['urgent','reply-needed'].includes(entry.kind)).map(entry=>entry.id);
      if(result.message)ids.push(String(result.message.id));
      for(const id of ids){messages.set(id,{at:clock(),reported:false});deliveredMail.add(id);}
      // T4245: an offer is made once per enrollment; claimed, it is the session's mail, else it waits for another slot.
      // Kept by its claim cycle: once someone claims and gives it back, this enrollment offers it again.
      for(const entry of result.digest?.entries??[])if(entry.kind==='kind-mail'&&entry.offer)deliveredMail.add(entry.offer);
    }
  } catch(error) {
    // The generation said it is done (its own ready record): close the enrollment, say so, and end clean. A failure
    // between seeing the record and writing `ended` falls through to the ordinary exit, which is "gone", never "ready".
    if(error instanceof HandedOver){
      // A generation that is ready is frozen for ordinary writes; the watch's closing writes use the stop-acknowledge mode, which a ready worker may use.
      let h:Store|undefined;
      try {
        check(!!grant,'A watch without a grant cannot end a managed generation',4);
        h=new Store(s.path,role,{onBusy:s.onBusy,managedCredentials:grantCredentials(grant!),managedWriteMode:'stop-ack'});h.use(s.workspace??undefined);
        const seen=handedOver(h,role,thread,epoch);check(!!seen,'The ready record is no longer readable',4);
        record(h,role,'handover-seen',{epoch,generation:seen!.generation,ready_event:seen!.event});
        closePendingWake(h,epoch);
        h.event('watch-dispatch',role,'ended',{epoch,reason:'handover',generation:seen!.generation,ready_event:seen!.event});
        return {role,epoch,reason:'handover'};
      } catch(endError) {error=endError;} finally {h?.close();}
    }
    // An interrupt is the human's own act at the terminal: recorded, not mailed, whatever was under way.
    const interrupted=()=>{s.event('watch-dispatch',role,'suspended',{epoch,reason:'interrupted'});};
    if(controller.signal.aborted){interrupted();throw error;}
    // Preserve intent, epoch and cursor on unknown delivery. A human may still have the worker consume it.
    if(!stopping && pendingStop(s)){
      try {return await stop();}
      catch(stopError){
        if(controller.signal.aborted){interrupted();throw stopError;}
        alert('STOP observed. Enrollment closed; confirm the worker saw STOP.');throw stopError;
      }
    }
    if(stopping){alert('STOP observed. Verify the worker saw STOP and check enrollment status.');throw error;}
    exited(error);
    try {alert(`automatic dispatch suspended. Inspect the terminal and pending result; explicitly reconcile epoch ${epoch} before restarting.`);}
    catch(alertError) {console.error(`Could not send the alert: ${alertError instanceof Error?alertError.message:alertError}`);}
    throw error;
  } finally {process.off('SIGTERM',cancel);process.off('SIGINT',cancel);}
}
