import { isAbsolute, normalize } from 'node:path';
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
import { assistantWords } from './workspace-settings.js';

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
 * The keys of a recorded configuration that differ from what is there now (T3196), compared by their full path,
 * role_settings key by key. Each is named; a value is shown for the provider's version alone, and then only the dotted
 * number in it (0.171.0 -> 0.177.3), never the rest of what was printed. No other value is shown: nothing in the form
 * of a model name or a setting tells it from a token. A key name of another form than a plain word prints as "a key".
 */
export function configurationDifference(recorded:Row,now:Row):string[] {
  const entries=(o:Row):[string[],unknown][]=>Object.entries(o??{}).flatMap(([k,v]):[string[],unknown][]=>
    k==='role_settings'&&v&&typeof v==='object'&&!Array.isArray(v)?Object.entries(v as Row).map(([n,w]):[string[],unknown]=>[[k,n],w]):[[[k],v]]);
  const a=new Map(entries(recorded).map(([path,v])=>[JSON.stringify(path),v])),b=new Map(entries(now).map(([path,v])=>[JSON.stringify(path),v]));
  // The version's text is bounded before it is read, and read only for that key.
  const word=/^[a-z][a-z0-9_]{0,40}$/,number=(v:unknown)=>typeof v==='string'&&v.length<=200?/\d{1,9}(?:\.\d{1,9}){1,5}/.exec(v)?.[0]:undefined;
  return [...new Set([...a.keys(),...b.keys()])].sort()
    .filter(k=>a.has(k)!==b.has(k)||supervisorDigest(a.get(k))!==supervisorDigest(b.get(k)))
    .map(k=>{
      const path=JSON.parse(k) as string[];if(!path.every(part=>word.test(part)))return 'a key';
      const name=path.join('.');if(name!=='version')return name;
      const before=number(a.get(k)),after=number(b.get(k));
      return before&&after&&before!==after?`version ${before} -> ${after}`:name;
    });
}
/** Only the two bounded version numbers may leave the snapshot comparison. */
export interface ProviderUpdate { from: string; to: string }
function release(provider: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 200) return;
  const pattern = provider === 'claude'
    ? /^(\d{1,9}(?:\.\d{1,9}){1,5})(?: \(Claude Code\))?$/
    : /^(?:codex-cli )?(\d{1,9}(?:\.\d{1,9}){1,5})$/;
  return pattern.exec(value)?.[1];
}

/** Both paths come from realpath. Only the version slot may move, never the root, target or platform. */
function releaseSlot(provider: string, path: string, version: string): string | undefined {
  if (!isAbsolute(path) || normalize(path) !== path) return;
  const match = provider === 'claude'
    ? /^(.*\/claude\/versions\/)([^/]+)$/.exec(path)
    : /^(.*\/\.?codex\/packages\/standalone\/releases\/)([^/-]+)(-[a-zA-Z0-9_-]+\/bin\/codex)$/.exec(path);
  if (match && match[2] === version) return match[1] + (match[3] ?? '');
}

export function supervisedUpdate(recorded: Row, current: Row): ProviderUpdate | undefined {
  const {provider, executable, version} = current;
  if (recorded.evidence_kind !== SUPERVISED || !['claude','codex'].includes(provider) ||
      typeof executable !== 'string' || typeof recorded.executable !== 'string') return;
  if (supervisorDigest({...recorded, executable, version}) !== supervisorDigest(current)) return;
  const from = release(provider, recorded.version), to = release(provider, version);
  if (!from || !to || from === to) return;
  if (executable !== recorded.executable) {
    const slot = releaseSlot(provider, recorded.executable, from);
    if (!slot || slot !== releaseSlot(provider, executable, to)) return;
  }
  return {from, to};
}

/** The named difference between a role's recorded configuration and its configuration now, or undefined when there is none. */
export function configurationChangeNow(s:Store,role:string,configuration:Row,handover=false):string|undefined {
  const now=recaptureConfiguration(s,role,configuration);
  if(supervisorDigest(configuration)===supervisorDigest(now) || (handover && supervisedUpdate(configuration,now)))return undefined;
  return configurationDifference(configuration,now).join('; ')||'its digest';
}
export const configurationChanged=(role:string,difference:string)=>`Effective configuration changed for ${role} (${difference}); human reconciliation is required: once ${role}'s session has ended, a human runs 'sassato supervise retire ${role} --reason TEXT'`;
export function captureSupervisorSnapshot(s:Store,role:string,checkout:string,directory:string,configuration:Row):Row {
  return capture(s,role,checkout,directory,configuration).snapshot;
}
export function captureHandoverSnapshot(s:Store,role:string,launched:Row,purpose:'ready'|'handover') {
  return capture(s,role,launched.checkout_id,launched.working_dir,launched.configuration,purpose);
}
function capture(s:Store,role:string,checkout:string,directory:string,configuration:Row,purpose?:'ready'|'handover') {
  const identity=inspectCheckout(s,checkout,directory),manifest=dirtyManifest(identity.checkout_root);
  const cwd=statSync(identity.working_dir,{bigint:true});
  const task_versions=s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id",s.ws,role);
  check(task_versions.length<=100,'Too many tasks for a bounded handoff');
  const progress=getNotificationProgress(s,role);check(progress,'Worker must retain its handled notification cursor before managed launch or handoff',4);
  const current=recaptureConfiguration(s,role,configuration);
  const update=purpose && supervisedUpdate(configuration,current);
  if(!update && supervisorDigest(configuration)!==supervisorDigest(current)){
    const difference=configurationDifference(configuration,current).join('; ')||'its digest';
    check(false,purpose==='ready'
      ? `Effective configuration changed for ${role} (${difference}). Idle shutdown and replacement both require human reconciliation. Save your checkpoint, tell ${assistantWords(s)} and stay in this session. Do not retry ready. An authorized human must end the session first, then run 'sassato supervise retire ${role} --reason TEXT'. Retire starts nothing.`
      : configurationChanged(role,difference),4);
  }
  const second=inspectCheckout(s,checkout,directory);
  const after=statSync(identity.working_dir,{bigint:true});
  check(cwd.dev===after.dev && cwd.ino===after.ino && supervisorDigest(identity)===supervisorDigest(second) && supervisorDigest(manifest)===supervisorDigest(dirtyManifest(identity.checkout_root)),'Files changed during supervisor snapshot capture',4);
  const snapshot:Row={checkout_id:checkout,working_dir:identity.working_dir,cwd_device:String(cwd.dev),cwd_inode:String(cwd.ino),identity,manifest,manifest_digest:supervisorDigest(manifest),task_versions,notification_progress:progress,configuration,configuration_digest:supervisorDigest(configuration)};
  return {snapshot,update,current};
}
/** The held tasks without their versions (T3159). */
const held=(rows:unknown)=>Array.isArray(rows)?rows.map((r:Row)=>({id:r.id,status:r.status,owner:r.owner})):rows;
export function assertSupervisorSnapshot(s:Store,role:string,expected:Row,handover=false) {
  const observed=capture(s,role,expected.checkout_id,expected.working_dir,expected.configuration,handover?'handover':undefined);
  const current=observed.snapshot;
  // Tasks by which are held and in what state, not by version: another role's note after ready changes a version and
  // nothing the next generation takes over (T3159, as the replacement read since T3136).
  const expectedFields=Object.fromEntries(Object.keys(current).map(key=>[key,key==='task_versions'?held(expected[key]):expected[key]]));
  check(supervisorDigest({...current,task_versions:held(current.task_versions)})===supervisorDigest(expectedFields),'Repository, dirty files, settings, tasks or notification progress changed; reconcile before lifecycle work',4);
  return observed;
}
export function assertSupervisorReservation(s:Store,role:string,expected:Row):void {
  assertPhysicalIdentity(expected.identity);const cwd=statSync(expected.working_dir,{bigint:true});
  check(String(cwd.dev)===expected.cwd_device && String(cwd.ino)===expected.cwd_inode,'Working directory identity changed',4);
  const tasks=s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id",s.ws,role);
  check(supervisorDigest(held(tasks))===supervisorDigest(held(expected.task_versions)) && supervisorDigest(getNotificationProgress(s,role))===supervisorDigest(expected.notification_progress) && supervisorDigest(s.role(role))===supervisorDigest(expected.configuration.role_settings),'Tasks, progress or role configuration changed during capture',4);
}
