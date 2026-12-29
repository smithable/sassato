import { lstatSync,readdirSync,realpathSync,statSync,type PathLike } from 'node:fs';
import { join,sep } from 'node:path';
import { Store } from './storage.js';
import { timingSafeEqual } from 'node:crypto';
import { check,name } from './errors.js';
import { workerTokenHash,type ManagedCredentials } from './managed-generation.js';
import { workspaceSettings } from './workspace-settings.js';

function launchRoot(database:string):string {
  return `${realpathSync(database)}.launch`;
}
export function launchDirectory(database:string,workspace:string):string {
  return join(launchRoot(database),name(workspace));
}
export function launchLockPath(s:Store,role:string,workspace=s.workspace):string {
  return join(launchDirectory(s.path,workspace),`${name(role)}.lock`);
}
/**
 * A grant for one managed Codex generation's own watch (T2425): made only by the supervisor's start path, for one role and
 * one thread, and checked again at every use. No command line, human or session can make one.
 */
export interface ManagedWatchGrant { readonly role:string;readonly thread:string;readonly generation:number }
const grants=new WeakMap<object,ManagedCredentials>();

/** What stands in the way of a watch on a managed worker: null when it may go on, else the reason. */
function managedWatchRefusal(s:Store,role:string,thread:string|undefined):string|null {
  const w=s.get('SELECT state,external_id FROM managed_workers WHERE role=?',name(role));
  if(!w)return null;
  if(!thread || w.external_id!==thread)return 'the thread is not this managed generation\'s own';
  if(!['running','ready'].includes(w.state))return `the managed worker is ${w.state}, not running or ready`;
  return null;
}
function logAdmission(s:Store,role:string,action:'allowed'|'refused',detail:Record<string,unknown>):void {
  const at=new Date().toISOString(),as={actor:s.actor,workspace:s.workspace,relay:s.relay};
  // Best effort and never waiting: a refusal must not stall behind a writer, and a frozen managed role cannot write, so its line goes to stderr.
  // Written once the caller's transaction has ended: a refusal rolls it back, and it holds the writer lock (T2480).
  s.afterTx(()=>{
    let log:Store|undefined;
    try {log=s.writableFork(250,as);log.event('watch-admission',role,action,detail,at);}
    catch {console.error(JSON.stringify({event:'watch-admission',role,action,...detail}));}
    finally {log?.close();}
  });
}

/**
 * The supervisor's start path asks for the grant, giving the worker's own credentials (the supervisor holds them from the
 * launch): the role's watch writes as the role, and a managed role's writes are authenticated. The controller must be the
 * worker's; the credentials must be the generation's; nothing is printed or stored beyond this process's memory.
 */
export function grantManagedWatch(s:Store,role:string,thread:string,controllerId:string,credentials:ManagedCredentials):ManagedWatchGrant {
  const w=s.get('SELECT controller_id,generation,token_hash FROM managed_workers WHERE role=?',name(role));
  const supplied=Buffer.from(workerTokenHash(String(credentials.token??'')),'hex'),expected=Buffer.from(String(w?.token_hash??''),'hex');
  const why=!w?'the role has no managed worker':w.controller_id!==controllerId?'the caller is not the worker\'s controller'
    :String(w.generation)!==credentials.generation||supplied.length!==expected.length||!timingSafeEqual(supplied,expected)?'the credentials are not this generation\'s'
    :managedWatchRefusal(s,role,thread);
  if(why){logAdmission(s,role,'refused',{thread,reason:why});check(false,`A watch for a managed generation is refused: ${why}`,4);}
  const grant=Object.freeze({role:name(role),thread,generation:Number(w!.generation)});grants.set(grant,{generation:credentials.generation,token:credentials.token});
  logAdmission(s,role,'allowed',{thread,generation:w!.generation,via:'grant'});
  return grant;
}
/** The credentials a grant was made with, for the watch's own store only. */
export function grantCredentials(grant:ManagedWatchGrant):ManagedCredentials {
  const c=grants.get(grant);check(!!c,'Not a managed watch grant',4);return c!;
}

/**
 * Also used for read-only previews; real admission repeats it under BEGIN IMMEDIATE. A role with a managed worker is
 * refused to every ordinary launch. Its own watch passes only with a grant from the supervisor's start path, for this
 * thread, while the worker is running or ready; the grant is checked here again at each use.
 */
export function assertOrdinaryLaunchAllowed(s:Store,role:string,grant?:ManagedWatchGrant):void {
  if(!s.get('SELECT id FROM managed_workers WHERE role=?',name(role)))return;
  const why=!grant||!grants.has(grant)||grant.role!==name(role)?'ordinary launch cannot adopt or bypass it'
    :s.get('SELECT generation FROM managed_workers WHERE role=?',name(role))?.generation!==grant.generation?'the grant is for another generation':managedWatchRefusal(s,role,grant.thread);
  if(why)logAdmission(s,role,'refused',{reason:why,thread:grant?.thread??null});
  check(!why,`Role is reserved by a managed generation; ${why}`,4);
}

/**
 * Who a managed generation's own watch tells (T2425): the watch runs as the worker, with no human operator, so its alerts go to
 * the workspace's default human, and a workspace without one refuses the watch (an unwatched alert path is not allowed). Only for a
 * grant that is valid at this line; without one the caller keeps requiring a human. No command line reaches this.
 */
export function grantedHuman(s:Store,role:string,grant:ManagedWatchGrant):string {
  check(s.actor===name(role),'A managed watch grant is used as the worker itself',4);
  assertOrdinaryLaunchAllowed(s,role,grant);
  const human=workspaceSettings(s).default_human;
  check(!!human && s.role(human).kind==='human','A managed watch needs the workspace default human to tell; none is set',4);
  return human!;
}

/** The enrollment and every later read of a watch already opened: the worker's own thread, running or ready; no grant is needed after the opening. */
export function assertManagedThreadOwn(s:Store,role:string,thread:string|undefined):void {
  if(!s.get('SELECT id FROM managed_workers WHERE role=?',name(role)))return;
  const why=managedWatchRefusal(s,role,thread);
  check(!why,`Role is reserved by a managed generation; ${why}`,4);
}
/** Call inside the same writer transaction that records the managed reservation.
 * Ordinary native admission and terminal dispatch create their lock inside that
 * writer transaction too. Existence, even stale or unreadable, blocks adoption.
 */
export function assertNoOrdinaryLauncher(s:Store,role:string):void {
  check(statSync(s.path).nlink===1,'Hard-linked coordination databases are unsupported for launch admission',4);
  const root=launchRoot(s.path),file=`${name(role)}.lock`;
  const registered=new Set(s.all('SELECT name FROM workspaces ORDER BY name').map(row=>name(row.name)));
  for(const workspace of registered) {
    check(!lockExists(join(root,workspace,file)),`A pending ordinary launcher reserves this role in workspace ${workspace}; reconcile it before managed launch`,4);
  }
  let entries:Buffer[];
  try{entries=readdirSync(root,{encoding:'buffer'});}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
    throw error;
  }
  // Linux permits non-UTF-8 names. Use raw directory bytes for the probe so
  // replacement characters in the diagnostic cannot hide a reservation.
  const prefix=Buffer.from(root+sep),suffix=Buffer.from(sep+file);
  for(const entry of entries) {
    const label=entry.toString('utf8');
    if(registered.has(label)||!lockExists(Buffer.concat([prefix,entry,suffix]),true))continue;
    const location=entry.equals(Buffer.from(label))?JSON.stringify(label):`with filename bytes ${entry.toString('hex')}`;
    check(false,`A pending ordinary launcher reserves this role in unregistered workspace directory ${location}; reconcile it before managed launch`,4);
  }
}
function lockExists(path:PathLike,nonDirectoryIsAbsent=false):boolean {
  try{lstatSync(path);return true;}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='ENOENT'||(nonDirectoryIsAbsent&&code==='ENOTDIR'))return false;
    throw error;
  }
}
