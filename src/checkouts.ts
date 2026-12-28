import { randomUUID } from 'node:crypto';
import { realpathSync,statSync } from 'node:fs';
import { isAbsolute,resolve } from 'node:path';
import { type Store, type Row } from './storage.js';
import { check, id, name, now, text } from './errors.js';
import { assertWorkAllowed } from './control.js';
import { sessionState } from './coordination.js';
import { checkGeminiWorkerReviewer, checkGeminiWorkerTask } from './gemini-worker-task-admission.js';
import { listBlockers, taskId } from './tasks.js';
import type { CaptureBudget } from './capture-budget.js';
import { probeRepositoryIdentity, repositoryFingerprint, checkoutFingerprint, insideCheckout, assertPhysicalIdentity, type RepositoryIdentity } from './repository-identity.js';

export const CHECKOUT_REBIND = 'supervisor-checkout-rebind';

export function registerCheckout(s:Store,directory:string):Row {
  const actor=s.requireActor(),identity=probeRepositoryIdentity(directory);
  return s.tx(()=>{
    assertWorkAllowed(s,actor);
    // Check again under the registry write lock; folder replacement cannot silently
    // retarget an existing identity. No Git refs or worktree registration are mutated.
    assertPhysicalIdentity(identity);
    let project=s.get('SELECT * FROM registry_projects WHERE workspace_id=?',s.ws);
    if(!project) {project={id:randomUUID()};s.run('INSERT INTO registry_projects VALUES(?,?)',project.id,s.ws);}
    let repository=s.get('SELECT * FROM registry_repositories WHERE common_dir=?',identity.git_common_dir);
    const repositoryKey=repositoryFingerprint(identity),checkoutKey=checkoutFingerprint(identity);
    check(!repository || repository.fingerprint===repositoryKey,'Registered repository was replaced; explicit rebind is required',4);
    if(!repository) {
      repository={id:randomUUID()};
      s.run('INSERT INTO registry_repositories VALUES(?,?,?,?,?)',repository.id,repositoryKey,identity.git_common_dir,JSON.stringify(identity),now());
    }
    let checkout=s.get('SELECT * FROM registry_checkouts WHERE superseded_at IS NULL AND (root=? OR git_dir=?)',identity.checkout_root,identity.git_dir);
    check(!checkout || checkout.fingerprint===checkoutKey,'Registered checkout moved or was replaced; explicit rebind is required',4);
    if(!checkout) {
      checkout={id:randomUUID()};
      s.run('INSERT INTO registry_checkouts(id,repository_id,fingerprint,root,git_dir,identity,created_at) VALUES(?,?,?,?,?,?,?)',checkout.id,repository.id,checkoutKey,identity.checkout_root,identity.git_dir,JSON.stringify(identity),now());
    }
    const linked=s.run('INSERT OR IGNORE INTO project_checkouts VALUES(?,?)',project.id,checkout.id);
    if(linked.changes)s.event('checkout',checkout.id,'registered',{project_id:project.id,repository_id:repository.id,identity});
    return {project_id:project.id,repository_id:repository.id,checkout_id:checkout.id,identity};
  });
}
export function registeredCheckout(s:Store,checkoutId:string):Row {
  const row=s.get('SELECT c.*,p.id AS project_id FROM registry_checkouts c JOIN project_checkouts pc ON pc.checkout_id=c.id JOIN registry_projects p ON p.id=pc.project_id WHERE p.workspace_id=? AND c.id=?',s.ws,text(checkoutId,'checkout id',100));
  check(row,'Checkout is not registered in this project',3);
  const {superseded_at, ...checkout}=row;
  check(!superseded_at,'Checkout was superseded; use its replacement ID from checkout list',4);
  return checkout;
}
export function inspectCheckout(s:Store,checkoutId:string,directory?:string,budget?:CaptureBudget):RepositoryIdentity {
  const row=registeredCheckout(s,checkoutId),identity=probeRepositoryIdentity(directory??row.root,budget);
  check(checkoutFingerprint(identity)===row.fingerprint,'Checkout identity changed; explicit rebind is required',4);
  return identity;
}
export function listCheckouts(s:Store):Row[] {
  return s.all('SELECT p.id AS project_id,c.id AS checkout_id,c.repository_id,c.root,c.git_dir,c.fingerprint,c.created_at FROM registry_checkouts c JOIN project_checkouts pc ON pc.checkout_id=c.id JOIN registry_projects p ON p.id=pc.project_id WHERE p.workspace_id=? AND c.superseded_at IS NULL ORDER BY c.root LIMIT 1000',s.ws);
}
export interface BindCheckoutInput {checkout:string;directory:string;task:string;provider:string;session:string;mode?:'coding'|'review'}
export function isOwnedUnblockedOpenTask(s:Store,task:Row,role:string):boolean {
  return task.status==='open' && task.owner===role && !task.human_only && (!task.not_before || task.not_before<=now()) && !listBlockers(s,{task:taskId(task),limit:1}).length;
}
/** A first supervised reconciliation may bind owned work. A supervised reader binds only its assigned checkout. */
export function bindCheckout(s:Store,input:BindCheckoutInput,admission?:'first-supervised-reconcile'|'supervised-read'):Row {
  return reserveCheckout(s,input,admission??'owned');
}

/** Used by the Gemini launcher inside the transaction that registers its verified reviewer. */
export function bindGeminiReviewerCheckout(s:Store,input:Omit<BindCheckoutInput,'mode'|'provider'>,version:number):Row {
  return reserveCheckout(s,{...input,provider:'gemini',mode:'review'},{version});
}

function reserveCheckout(s:Store,input:BindCheckoutInput,admission:'owned'|'first-supervised-reconcile'|'supervised-read'|{version:number}):Row {
  const actor=s.requireActor(),provider=name(input.provider),session=text(input.session,'provider session id',200),mode=input.mode??'coding';
  check(['coding','review'].includes(mode),'Binding mode must be coding or review');
  const identity=inspectCheckout(s,input.checkout,input.directory);
  return s.tx(()=>{
    assertWorkAllowed(s,actor);
    const task=s.task(input.task);
    const role=s.role(actor);
    if(typeof admission==='object') {
      check(role.kind==='agent' && !role.viewer && role.provider==='gemini' &&
        role.working_dir===identity.working_dir && identity.working_dir===identity.checkout_root,
        'Gemini reviewer requires its configured checkout',4);
      checkGeminiWorkerTask(s,task,admission.version);
      checkGeminiWorkerReviewer(s,actor,task);
    } else {
      const launched=admission==='supervised-read'?s.get('SELECT context FROM managed_workers WHERE workspace_id=? AND role=? AND checkout_id=?',s.ws,actor,input.checkout):undefined;
      const reads=!!launched && mode==='review' && ((c:Row)=>!!c.read && c.task_id===taskId(task))(JSON.parse(launched.context));
      check(reads || task.owner===actor && ['doing','review'].includes(task.status) ||
        admission==='first-supervised-reconcile' && isOwnedUnblockedOpenTask(s,task,actor),'Only the current active task owner can bind its checkout',3);
    }
    check(!task.human_only || s.acts(actor),'Human-only work cannot be bound by an agent',3);
    const configured=role.provider;
    check(configured===null || configured===provider,'Provider differs from the configured role',4);
    assertPhysicalIdentity(identity);
    const managed=s.get('SELECT role,workspace_id FROM managed_workers WHERE checkout_id=?',input.checkout);
    check(!managed || managed.role===actor && managed.workspace_id===s.ws,'Checkout is reserved by a durable managed launch, including uncertain or cancelled startup',4);
    const ownManaged=s.get('SELECT checkout_id FROM managed_workers WHERE role=?',actor);
    check(!ownManaged || ownManaged.checkout_id===input.checkout,'Managed worker must retain its reserved checkout',4);
    const runtime=s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND provider=? AND external_id=? AND ended_at IS NULL',s.ws,actor,provider,session);
    check(runtime && runtime.pid && runtime.process_start && sessionState(runtime)==='running','Binding requires the current verified provider session with PID/start identity; register it first',4);
    const cwd=statSync(identity.working_dir,{bigint:true});
    const prior=s.get('SELECT * FROM checkout_bindings WHERE role=? AND released_at IS NULL',actor);
    if(prior) {
      const workspace=s.get('SELECT name FROM workspaces WHERE id=?',prior.workspace_id)!.name;
      check(prior.workspace_id===s.ws && prior.task_id===task.id && prior.checkout_id===input.checkout && prior.working_dir===identity.working_dir && prior.provider===provider && prior.provider_session_id===session && prior.mode===mode && prior.session_row_id===runtime.id && prior.cwd_device===String(cwd.dev) && prior.cwd_inode===String(cwd.ino),`Role already has an active checkout reservation in workspace ${workspace}`,4);
      return prior;
    }
    check(!s.get('SELECT id FROM checkout_bindings WHERE checkout_id=? AND released_at IS NULL',input.checkout),'Checkout already has an active worker; use a separate checkout',4);
    const binding={id:randomUUID(),workspace_id:s.ws,task_id:task.id,role:actor,checkout_id:input.checkout,working_dir:identity.working_dir,cwd_device:String(cwd.dev),cwd_inode:String(cwd.ino),session_row_id:runtime.id,provider,provider_session_id:session,mode,created_at:now(),released_at:null};
    s.run('INSERT INTO checkout_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',binding.id,s.ws,task.id,actor,input.checkout,binding.working_dir,binding.cwd_device,binding.cwd_inode,runtime.id,provider,session,mode,binding.created_at,null);
    s.event('checkout-binding',binding.id,'reserved',{...binding,identity});return binding;
  });
}
export function currentBinding(s:Store,task?:string):Row {
  const row=s.get('SELECT * FROM checkout_bindings WHERE workspace_id=? AND role=? AND released_at IS NULL'+(task?' AND task_id=?':''),s.ws,s.requireActor(),...(task?[id(task,'T')]:[]));
  check(row,'No active checkout binding for this role/task',3);
  assertBindingDirectory(row);
  return row;
}
export function assertBindingDirectory(row: Row): void {
  const cwd=statSync(row.working_dir,{bigint:true});
  check(String(cwd.dev)===row.cwd_device && String(cwd.ino)===row.cwd_inode && realpathSync(row.working_dir)===row.working_dir,'Bound working directory was replaced or moved; explicit reconciliation is required',4);
}
export function resolveWorkerPath(s:Store,relativePath:string,task?:string):Row {
  const binding=currentBinding(s,task),identity=inspectCheckout(s,binding.checkout_id,binding.working_dir);
  text(relativePath,'repository relative path',4096);
  check(!isAbsolute(relativePath),'Path must be repository relative');
  check(!relativePath.split(/[\\/]/).some(part=>part.toLowerCase()==='.git'),'Git metadata paths are not worker files',3);
  const path=realpathSync(resolve(identity.checkout_root,relativePath));
  check(insideCheckout(identity.checkout_root,path),'Resolved path escapes the registered checkout',3);
  check(!path.split(/[\\/]/).some(part=>part.toLowerCase()==='.git'),'Git metadata paths are not worker files',3);
  check(!insideCheckout(identity.git_dir,path)&&!insideCheckout(identity.git_common_dir,path),'Git metadata paths are not worker files',3);
  return {path,project_id:registeredCheckout(s,binding.checkout_id).project_id,repository_id:registeredCheckout(s,binding.checkout_id).repository_id,checkout_id:binding.checkout_id,head:identity.head,working_dir:identity.working_dir};
}
export function releaseCheckout(s:Store):Row {
  return s.tx(()=>{
    const row=currentBinding(s);
    const sessions=s.all('SELECT * FROM sessions WHERE role=? ORDER BY id DESC',s.requireActor());
    const matching=sessions.find(session=>session.id===row.session_row_id);
    check(matching && matching.external_id===row.provider_session_id && matching.provider===row.provider && matching.pid && matching.process_start && ['ended','stale'].includes(sessionState(matching)) && sessions.every(session=>session.id===matching.id || (session.id<matching.id && session.ended_at && !session.pid && !session.process_start) || (session.pid && session.process_start && ['ended','stale'].includes(sessionState(session)))),'A live or unknown session still owns this reservation; verified retirement is required',4);
    check(!s.get("SELECT id FROM jobs WHERE role=? AND status IN ('waiting','running')",s.requireActor()),'Settle owned jobs before releasing the checkout',4);
    const at=now();s.run('UPDATE checkout_bindings SET released_at=? WHERE id=? AND released_at IS NULL',at,row.id);
    s.event('checkout-binding',row.id,'released',{});return {...row,released_at:at};
  });
}
