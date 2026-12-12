import { createHash } from 'node:crypto';
import { readFileSync,realpathSync,statSync } from 'node:fs';
import type { Store,Row } from './storage.js';
import { check,safe } from './errors.js';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { getNotificationProgress } from './notification-progress.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import { providerConfigurationNow } from './provider-configuration.js';
import { allowedKind,SUPERVISED } from './supervisor-kind.js';

export const supervisorDigest=(value:unknown):string=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function captureFixtureConfiguration(s:Store,role:string,program:string,files:string[]=[]):Row {
  const paths=[...new Set([program,...files].map(path=>realpathSync(path)))];check(paths.length<=16,'Too many fixture configuration files');
  const records=paths.map(path=>{const bytes=readFileSync(path);check(bytes.length<=1_048_576,'Fixture configuration file exceeds its bound');safe(bytes.toString('utf8'));return {path,sha256:createHash('sha256').update(bytes).digest('hex')};});
  return {evidence_kind:'fixture-only',provider:s.role(role).provider,executable:realpathSync(process.execPath),version:process.version,argv:[realpathSync(program)],files:records,role_settings:s.role(role),environment_provenance:['fixture test process; not a real provider configuration proof']};
}
export function recaptureFixtureConfiguration(s:Store,role:string,configuration:Row):Row {
  check(configuration.evidence_kind==='fixture-only' && Array.isArray(configuration.argv) && Array.isArray(configuration.files),'Only explicit fixture configurations use this protocol',4);
  return captureFixtureConfiguration(s,role,configuration.argv[0],configuration.files.map((file:Row)=>file.path));
}
/** A supervised record's provider is asked for its version only for a role a human has in real_roles now. */
function recaptureConfiguration(s:Store,role:string,configuration:Row):Row {
  if(configuration.evidence_kind!==SUPERVISED)return recaptureFixtureConfiguration(s,role,configuration);
  check(allowedKind(s,role,{evidence_kind:SUPERVISED,configuration}),'Real provider management is disabled',4);
  return {...providerConfigurationNow(s,role,configuration),role_settings:s.role(role)};
}
/**
 * The only keys whose old and new values may be shown, each with the form its value must have: the full key, never a
 * suffix, and a value that does not have that form is not shown either (a token where a version should be stays hidden).
 * Every other key is named alone, and a key name of another form as "a key".
 */
const NAME=/^[A-Za-z0-9_-]{1,40}$/,SETTING=/^[A-Za-z0-9_.:-]{1,40}$/;
const SHOWN:Record<string,RegExp>={
  provider:NAME,model:SETTING,effort:NAME,sandbox:NAME,approval:NAME,permission_mode:NAME,
  // A version is what the provider printed: a dotted number, with at most a short name or note around it.
  version:/^(?=.*\d+\.\d+)[A-Za-z0-9 ._()+-]{1,64}$/,
  'role_settings.provider':NAME,'role_settings.model':SETTING,'role_settings.reasoning_effort':NAME,'role_settings.sandbox_mode':NAME,
  'role_settings.approval_policy':NAME,'role_settings.permission_mode':NAME,
};
const ABSENT=Symbol('absent');
const valueOf=(key:string,value:unknown)=>value===ABSENT?'absent':value===null?'null':typeof value==='string'&&SHOWN[key]?.test(value)?JSON.stringify(value):undefined;
const keyName=(key:string)=>/^[a-z][a-z0-9_]{0,40}(\.[a-z][a-z0-9_]{0,40})?$/.test(key)?key:'a key';
/**
 * Which keys of a recorded configuration differ from what is there now (T3196), role_settings key by key: each named,
 * with its old and new value only where that is a short setting such as the provider's version or the model.
 */
export function configurationDifference(recorded:Row,now:Row):string[] {
  const flat=(o:Row,prefix=''):Row=>Object.fromEntries(Object.entries(o??{}).flatMap(([k,v])=>prefix===''&&k==='role_settings'&&v&&typeof v==='object'&&!Array.isArray(v)?Object.entries(flat(v as Row,'role_settings.')):[[prefix+k,v]]));
  const a=flat(recorded),b=flat(now),keys=[...new Set([...Object.keys(a),...Object.keys(b)])].sort();
  const at=(o:Row,k:string)=>Object.hasOwn(o,k)?o[k]:ABSENT,same=(x:unknown,y:unknown)=>x===ABSENT||y===ABSENT?x===y:supervisorDigest(x)===supervisorDigest(y);
  return keys.filter(k=>!same(at(a,k),at(b,k))).map(k=>{
    const name=keyName(k);if(name!==k)return name;
    const before=valueOf(k,at(a,k)),after=valueOf(k,at(b,k));
    return before!==undefined && after!==undefined && SHOWN[k]?`${k} ${before} -> ${after}`:k;
  });
}
/** The named difference between a role's recorded configuration and its configuration now, or undefined when there is none. */
export function configurationChangeNow(s:Store,role:string,configuration:Row):string|undefined {
  const now=recaptureConfiguration(s,role,configuration);
  if(supervisorDigest(configuration)===supervisorDigest(now))return undefined;
  return configurationDifference(configuration,now).join('; ')||'its digest';
}
export const configurationChanged=(role:string,difference:string)=>`Effective configuration changed for ${role} (${difference}); human reconciliation is required: once ${role}'s session has ended, a human runs 'sassato supervise retire ${role} --reason TEXT'`;
export function captureSupervisorSnapshot(s:Store,role:string,checkout:string,directory:string,configuration:Row):Row {
  const identity=inspectCheckout(s,checkout,directory),manifest=dirtyManifest(identity.checkout_root);
  const cwd=statSync(identity.working_dir,{bigint:true});
  const task_versions=s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id",s.ws,role);
  check(task_versions.length<=100,'Too many tasks for a bounded handoff');
  const progress=getNotificationProgress(s,role);check(progress,'Worker must retain its handled notification cursor before managed launch or handoff',4);
  const current=recaptureConfiguration(s,role,configuration);
  if(supervisorDigest(configuration)!==supervisorDigest(current))check(false,configurationChanged(role,configurationDifference(configuration,current).join('; ')||'its digest'),4);
  const second=inspectCheckout(s,checkout,directory);
  const after=statSync(identity.working_dir,{bigint:true});
  check(cwd.dev===after.dev && cwd.ino===after.ino && supervisorDigest(identity)===supervisorDigest(second) && supervisorDigest(manifest)===supervisorDigest(dirtyManifest(identity.checkout_root)),'Files changed during supervisor snapshot capture',4);
  return {checkout_id:checkout,working_dir:identity.working_dir,cwd_device:String(cwd.dev),cwd_inode:String(cwd.ino),identity,manifest,manifest_digest:supervisorDigest(manifest),task_versions,notification_progress:progress,configuration,configuration_digest:supervisorDigest(configuration)};
}
/** The held tasks without their versions (T3159). */
const held=(rows:unknown)=>Array.isArray(rows)?rows.map((r:Row)=>({id:r.id,status:r.status,owner:r.owner})):rows;
export function assertSupervisorSnapshot(s:Store,role:string,expected:Row):void {
  const current=captureSupervisorSnapshot(s,role,expected.checkout_id,expected.working_dir,expected.configuration);
  // Tasks by which are held and in what state, not by version: another role's note after ready changes a version and
  // nothing the next generation takes over (T3159, as the replacement read since T3136).
  const expectedFields=Object.fromEntries(Object.keys(current).map(key=>[key,key==='task_versions'?held(expected[key]):expected[key]]));
  check(supervisorDigest({...current,task_versions:held(current.task_versions)})===supervisorDigest(expectedFields),'Repository, dirty files, settings, tasks or notification progress changed; reconcile before lifecycle work',4);
}
export function assertSupervisorReservation(s:Store,role:string,expected:Row):void {
  assertPhysicalIdentity(expected.identity);const cwd=statSync(expected.working_dir,{bigint:true});
  check(String(cwd.dev)===expected.cwd_device && String(cwd.ino)===expected.cwd_inode,'Working directory identity changed',4);
  const tasks=s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id",s.ws,role);
  check(supervisorDigest(held(tasks))===supervisorDigest(held(expected.task_versions)) && supervisorDigest(getNotificationProgress(s,role))===supervisorDigest(expected.notification_progress) && supervisorDigest(s.role(role))===supervisorDigest(expected.configuration.role_settings),'Tasks, progress or role configuration changed during capture',4);
}
