import { sessionRoleGrant, type SessionRoleGrant } from './session-roles.js';
import { type Store, type Row } from './storage.js';
import { check, name, text } from './errors.js';
import { WAKE_SPEEDS, validateRoleWakePolicy, type RoleWakePolicy, type WakeMode, type WakeSpeed } from './wake-policy.js';
import { validateBusyChecks, type BusyCheck } from './busy-checks.js';
import { mergeProviders, type Provider, type ProvidersSetting, validateProviders } from './providers.js';
import { mergeModels, type Models, type ModelsSetting, validateModels } from './models.js';

type Names = Pick<WorkspaceSettings, 'orchestrator' | 'assistant'>;
/** Whether this is the role a human named to install, hold the machine for an install and record provider shortages. Nobody is until then. */
export const isAssistant = (s: Store, role: string | null | undefined): role is string => Boolean(role) && role === workspaceSettings(s).assistant;
/** The roles that coordinate (T4181): the workspace's orchestrator and its assistant. */
export const coordinators = (settings: Names): string[] => [settings.orchestrator, settings.assistant].filter((role): role is string => Boolean(role));
/** The assistant's name for a message, or how to name one when the workspace has none. */
export const assistantWords = (s: Store): string => workspaceSettings(s).assistant ?? 'the assistant role (workspace set --assistant ROLE)';

/** What a category means to the rules: building, light enough for a loaded machine, critical, or nothing special. */
export const CATEGORY_KINDS = ['build', 'light', 'critical', 'plain'] as const;
export type CategoryKind = typeof CATEGORY_KINDS[number];
export const DEFAULT_CATEGORIES: Record<string, CategoryKind> = { engine: 'build', studio: 'build', service: 'build', scripts: 'plain', sassato: 'critical', docs: 'light', review: 'light', diagnosis: 'plain', research: 'light', design: 'light' };
export const categoriesOf = (settings: WorkspaceSettings): Record<string, CategoryKind> => settings.categories ?? DEFAULT_CATEGORIES;
/** A review is always light: the supervisor weighs its reads as one, whatever the list says. */
export const categoryKind = (settings: WorkspaceSettings, category: unknown): CategoryKind => {
  const kinds = categoriesOf(settings), name = String(category);
  return name === 'review' ? 'light' : Object.hasOwn(kinds, name) ? kinds[name] : 'plain';
};
export const lightCategories = (settings: WorkspaceSettings): string[] => [...new Set(['review', ...Object.keys(categoriesOf(settings))])].filter(name => categoryKind(settings, name) === 'light');
/** 'api=build,docs=light,ops' to the setting; a name alone is plain. */
export function parseCategories(value: string): Record<string, CategoryKind> {
  const pairs = value.split(',').map(part => part.trim().split('=').map(word => word.trim()));
  check(pairs.every(pair => pair.length <= 2) && new Set(pairs.map(pair => pair[0])).size === pairs.length, '--categories takes different names, each with =build, =light, =critical or nothing, such as api=build,docs=light,ops', 2);
  return Object.fromEntries(pairs.map(([key, kind]) => [key, (kind ?? 'plain') as CategoryKind]));
}
function validateCategories(value: unknown): Record<string, CategoryKind> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), 'categories maps each name to a kind');
  const entries = Object.entries(value as object);
  check(entries.length > 0 && entries.length <= 32, 'categories takes 1 to 32 names');
  for (const [key, kind] of entries) {
    check(/^[a-z][a-z0-9-]{0,31}$/.test(key) && !['none', 'unset'].includes(key), `A category is one lowercase word of at most 32 characters, and not none or unset: ${key}`);
    check(CATEGORY_KINDS.includes(kind), `The kind of category ${key} is one of: ${CATEGORY_KINDS.join(', ')}`);
    check(key !== 'review' || kind === 'light', 'The category review is always light');
  }
  return Object.fromEntries(entries);
}

const REPOSITORY = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

export interface WorkspaceSettings { orchestrator?: string | null; assistant?: string; categories?: Record<string, CategoryKind>; models?: ModelsSetting; providers?: ProvidersSetting; release_repositories?: string[]; remote_repository?: string; checks?: boolean; default_human: string | null; import_timezone: string; stop_file: string | null; busy_checks:BusyCheck[]; import_answer_markers:string[]; import_role_aliases:Record<string,string>; import_timezone_aliases:Record<string,string>; open_work_roles:string[]|null; digest_skip:Record<string,string[]>; autocompact:Record<string,number>; advisor:Record<string,string>; wake_mode:WakeMode; speed:WakeSpeed; wake_roles:Record<string,RoleWakePolicy>; codex_versions:string[]; spare_work:boolean; spare_providers:string[]; feedback_closers:string[]; close_confirmers:string[]; rule_relays:string[]; guard_relays:string[]; said_relays:string[]; said_viewers?:string[]; question_viewers?:Record<string,string[]>; changes_viewers?:string[]; stats_viewers?:string[]; release_evidence?:string; answer_line?:string; said_importers?:string[]; session_role_grant?:SessionRoleGrant; human_relays:Record<string,string[]>; pull_repositories:Record<string,string>; nudge_minutes:number; nudge_escalate:string|null; nudge_chain?:string[]; supervised_roles?:string[];urgent_confirm_seconds?:number;busy_cap_minutes?:number;free_nudge_minutes?:number;free_nudge_repeat_minutes?:number;replace_roles?:string[];real_roles?:string[]; finish_roles?:string[]; pick_start_roles?:string[]; placement_roles?:string[]; placement_start_roles?:string[]; restart_roles?:string[]; end_silent_roles?:string[]; actuate_roles?:string[]; handover_askers?:string[];
  /** T4155: roles never counted as slots of a kind, besides the orchestrator, coordinators, controller and askers; and whether a slot named without --context is refused (warn by default). */
  named_roles?:string[]; slot_context?:'warn'|'refuse'; replace_tells?:string[]; nudge_off:string[]; pace:Pace; pace_setters:string[]; quiet_hours:QuietHours|null;
  /** T4725: how many workers may run per model, in order of preference (docs/workers-per-model.md), and the roles that may change a number. */
  workers?:WorkerEntry[]; workers_setters?:string[];
  /** T4727: the names a human has moved under the setting: for these it decides, for every other name the lists above do. */
  workers_names?:string[] }
/** reviews_only (T4727): its workers are started for reads, never for build tasks. */
export interface WorkerEntry { model:string; advisor:string|null; number:number; reviews_only?:true }
/** The most a policy allows workers, so the most one number can be. */
export const MAX_WORKERS=32;
/** How hard quiet work is chased (T1800): the nudge's interval (null: nudge_minutes) and count, and the hours after
 * which a doing task with no write counts as standing still. Not the wake mode's speed. */
export const PACES={low:{minutes:30,nudges:1,stallHours:8},normal:{minutes:null,nudges:2,stallHours:4},high:{minutes:5,nudges:3,stallHours:2}} as const;
export type Pace=keyof typeof PACES;
/** The hours of the day nothing is counted as standing still, in an IANA zone. */
export interface QuietHours {from:string;to:string;zone:string}
const isPace=(value:unknown):value is Pace=>typeof value==='string'&&Object.hasOwn(PACES,value);
const CLOCK_TIME=/^([01][0-9]|2[0-3]):[0-5][0-9]$/;
function quietHours(value:unknown):QuietHours|null {
  if(value===null)return null;
  const quiet=value as Partial<QuietHours>;
  check(typeof quiet==='object'&&[quiet.from,quiet.to].every(time=>typeof time==='string'&&CLOCK_TIME.test(time))&&quiet.from!==quiet.to,'quiet_hours takes from and to as two different times such as 02:00 and 08:00, and a zone');
  return {from:quiet.from!,to:quiet.to!,zone:validateTimezone(quiet.zone)};
}
function standardTimezone(zone:string):boolean {
  try {new Intl.DateTimeFormat('en',{timeZone:zone});return true;} catch {return false;}
}
function aliases(value:unknown,label:string,validate:(key:string,target:string)=>void):Record<string,string> {
  check(value!==null&&typeof value==='object'&&!Array.isArray(value),`${label} must be an object`);
  const entries=Object.entries(value);check(entries.length<=32,`${label} must have at most 32 entries`);
  const seen=new Set<string>();
  return Object.fromEntries(entries.map(([key,value])=>{
    check(!/[\u0000-\u001f\u007f]/.test(key),`${label} keys must be single-line labels without control characters`);
    const alias=text(key,label+' key',100).trim().toLowerCase(),target=text(value,label+' target',100);
    check(!seen.has(alias),`${label} contains duplicate aliases`);seen.add(alias);validate(alias,target);return [alias,target];
  }));
}
export function validateTimezone(value: unknown): string {
  const zone = text(value,'import time zone',100);
  try {new Intl.DateTimeFormat('en',{timeZone:zone});} catch {check(false,'Use an IANA import time zone such as UTC or America/New_York');}
  return zone;
}
export function validateSettings(s: Store, input: Row): WorkspaceSettings {
  const wakeMode=input.wake_mode??'legacy',speed=input.speed??'normal',wakeRoles=input.wake_roles??{};
  check(wakeMode==='legacy'||wakeMode==='scored','Wake mode must be legacy or scored');
  check(WAKE_SPEEDS.some(profile=>profile===speed),'Workspace speed must be slow, normal or fast');
  check(wakeRoles&&typeof wakeRoles==='object'&&!Array.isArray(wakeRoles)&&Object.keys(wakeRoles).length<=64,'wake_roles must map up to 64 role names to settings');
  const wake_roles=Object.fromEntries(Object.entries(wakeRoles).map(([role,value])=>{
    s.role(name(role));return [role,validateRoleWakePolicy(value)];
  }));
  const human = input.default_human ?? null;
  if (human !== null) check(s.role(name(human)).kind === 'human','Default decision recipient must be a human role',3);
  const markers=input.import_answer_markers??[];
  check(Array.isArray(markers)&&markers.length<=32,'import_answer_markers must be an array of at most 32 strings');
  const roleAliases=aliases(input.import_role_aliases??{},'import_role_aliases',(key,target)=>{
    s.role(name(target));
    check(!s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND name!=?',s.ws,key,target),'An import alias cannot override another configured role');
  });
  const timezoneAliases=aliases(input.import_timezone_aliases??{},'import_timezone_aliases',(key,target)=>{
    check(/^[a-z][a-z _-]*$/.test(key)&&key!=='z'&&!standardTimezone(key),'Time zone aliases must be labels, not standard zones or offsets');validateTimezone(target);
  });
  const orchestrator=input.orchestrator==null?null:name(input.orchestrator);
  if(orchestrator!==null)check(s.workRole(orchestrator).kind==='agent','The orchestrator must be an agent role');
  const assistant=input.assistant==null?null:name(input.assistant);
  if(assistant!==null)check(s.workRole(assistant).kind==='agent','The assistant must be an agent role');
  const categories=input.categories==null?null:validateCategories(input.categories);
  const models=input.models==null?null:validateModels(input.models);
  const providers=input.providers==null?null:validateProviders(input.providers);
  const releaseRepositories=input.release_repositories??null;
  check(releaseRepositories===null||Array.isArray(releaseRepositories)&&releaseRepositories.length>0&&releaseRepositories.length<=8&&releaseRepositories.every(r=>typeof r==='string'&&REPOSITORY.test(r)&&r===r.toLowerCase())&&new Set(releaseRepositories).size===releaseRepositories.length,'release_repositories lists 1 to 8 different repositories as owner/name, in lower case');
  const remoteRepository=input.remote_repository??null;
  check(remoteRepository===null||typeof remoteRepository==='string'&&REPOSITORY.test(remoteRepository),'remote_repository takes one repository as OWNER/NAME, or none');
  const openWork=input.open_work_roles??null;
  if(openWork!==null) {
    check(Array.isArray(openWork)&&openWork.length<=64,'open_work_roles must be null or an array of at most 64 role names');
    for(const role of openWork)s.role(name(role));
  }
  // digest_skip (T977): per role, the digest entry kinds that role never acts on; they do not wake it.
  const skip=input.digest_skip??{};
  check(skip&&typeof skip==='object'&&!Array.isArray(skip)&&Object.keys(skip).length<=64,'digest_skip must be an object of role names to arrays of entry kinds');
  for(const [role,kinds] of Object.entries(skip)) {
    s.role(name(role));
    check(Array.isArray(kinds)&&kinds.length<=32&&kinds.every(k=>typeof k==='string'&&DIGEST_SKIPPABLE.includes(k)),`digest_skip.${role} must list kinds among: ${DIGEST_SKIPPABLE.join(', ')}`);
  }
  // autocompact (T980): per Claude role, the auto-compact window launch passes as --autocompact; unset means
  // Claude Code's own default. Set by a human (role set ROLE --autocompact N|auto).
  const compact=input.autocompact??{};
  check(compact&&typeof compact==='object'&&!Array.isArray(compact)&&Object.keys(compact).length<=64,'autocompact must be an object of role names to token counts');
  // An entry for a role that is no longer a Claude role (or no longer exists) is dropped, never a reason to
  // refuse an unrelated settings change; setRoleAutocompact refuses setting one for a non-Claude role.
  const claude=new Set(s.all("SELECT name FROM roles WHERE workspace_id=? AND provider='claude'",s.ws).map(r=>String(r.name)));
  const kept:Record<string,number>={};
  for(const [role,tokens] of Object.entries(compact)) {
    if(!claude.has(role))continue;
    check(validCompact(tokens),`autocompact.${role} must be a whole number of tokens from 100000 to 10000000`);
    kept[role]=tokens as number;
  }
  // advisor (T1224): per Claude role, the advisor model launch passes as --advisor; unset means none. A human
  // sets it (role set ROLE --advisor MODEL|off). Entries for roles that are not Claude roles are dropped.
  const advice=input.advisor??{};
  check(advice&&typeof advice==='object'&&!Array.isArray(advice)&&Object.keys(advice).length<=64,'advisor must be an object of role names to model names');
  const advisor:Record<string,string>={};
  for(const [role,model] of Object.entries(advice)) {
    if(!claude.has(role))continue;
    check(validAdvisor(model),`advisor.${role} must be a model name such as claude-opus-5-6`);
    advisor[role]=model as string;
  }
  // codex_versions (T1098): the Codex CLI versions a human has marked tested; a record only since T1193.
  const codex=input.codex_versions??DEFAULT_CODEX_VERSIONS;
  check(Array.isArray(codex)&&codex.length>=1&&codex.length<=16&&codex.every(v=>typeof v==='string'&&CODEX_VERSION.test(v)),'codex_versions must list 1 to 16 exact versions such as 0.167.0');
  // Spare tasks (T1102): offered to an idle role when spare_work is on, only to providers in spare_providers (empty: any).
  const spareWork=input.spare_work??true,spareProviders=input.spare_providers??[];
  check(typeof spareWork==='boolean','spare_work must be true or false');
  check(Array.isArray(spareProviders)&&spareProviders.length<=8&&spareProviders.every(p=>typeof p==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(p)),'spare_providers must list at most 8 provider names such as codex');
  // feedback_closers (T1113): the roles besides humans that close feedback; set by a human.
  const closers=input.feedback_closers??[];
  check(Array.isArray(closers)&&closers.length<=16,'feedback_closers must list at most 16 role names');
  for(const role of closers)s.role(name(role));
  // close_confirmers (T3105, H422): none, or two agent roles. The first confirms the close of any other role's task;
  // the second the first's own and a human-only task's. Empty, a done closes at once, as before. Set by a human.
  const confirmers=input.close_confirmers??[];
  check(Array.isArray(confirmers)&&(confirmers.length===0||confirmers.length===2),'close_confirmers names two roles (the one that confirms the others\' closes, then the one that confirms its own), or none');
  for(const role of confirmers)check(s.role(name(role)).kind!=='human','close_confirmers names agent roles: a human may always confirm');
  check(confirmers.length===0||confirmers[0]!==confirmers[1],'close_confirmers names two different roles');
  // rule_relays (T1276): the roles that relay a human's answer to a rule proposal; any other relay is refused.
  const relays=input.rule_relays??[];
  check(Array.isArray(relays)&&relays.length<=8,'rule_relays must list at most 8 role names');
  for(const role of relays)check(s.role(name(role)).kind!=='human','rule_relays lists the agent roles that relay a human\'s answer, not humans');
  // guard_relays (T1959): agent roles that put things to a human; mail to them is held on facts' guard words.
  const guardRelays=input.guard_relays??[];
  check(Array.isArray(guardRelays)&&guardRelays.length<=8,'guard_relays must list at most 8 role names');
  for(const role of guardRelays)check(s.role(name(role)).kind!=='human','guard_relays lists agent roles; mail to a human is always held');
  // said_relays: agent roles, besides guard_relays, whose chat with a human `said` records; set by a human.
  const saidRelays=input.said_relays??[];
  check(Array.isArray(saidRelays)&&saidRelays.length<=8,'said_relays must list at most 8 role names');
  for(const role of saidRelays)check(s.role(name(role)).kind!=='human','said_relays lists agent roles, not humans');
  // said_viewers (T3649): the viewer roles that may run said page, the messages with their replies; set by a human, none until then.
  const saidViewers=input.said_viewers??[];
  check(Array.isArray(saidViewers)&&saidViewers.length<=4,'said_viewers must list at most 4 role names');
  for(const role of saidViewers)check(s.role(name(role)).viewer===1,'said_viewers lists viewer roles only (role set NAME --viewer)');
  // question_viewers (T3787): per viewer role, the humans whose pending questions it may read; set by a human, none until then.
  const questionViewers:Record<string,string[]>=input.question_viewers??{};
  check(questionViewers!==null&&typeof questionViewers==='object'&&!Array.isArray(questionViewers)&&Object.keys(questionViewers).length<=4,'question_viewers must map at most 4 viewer roles to the humans whose questions they read');
  for(const [viewer,list] of Object.entries(questionViewers)){check(s.role(name(viewer)).viewer===1,'question_viewers is keyed by viewer roles only (role set NAME --viewer)');check(Array.isArray(list)&&list.length>=1&&list.length<=4&&new Set(list).size===list.length,'question_viewers names 1 to 4 humans per viewer, each once');for(const human of list)check(s.role(name(human)).kind==='human','question_viewers names humans, not agent roles');}
  // changes_viewers (T3798): the viewer roles that may run changes-page; release_evidence: the file the release timer writes. Both set by a human, none until then.
  // stats_viewers (T3799): the same for stats-page.
  const changesViewers=input.changes_viewers??[],statsViewers=input.stats_viewers??[],releaseEvidence=input.release_evidence??null;
  check(Array.isArray(changesViewers)&&changesViewers.length<=4,'changes_viewers must list at most 4 role names');
  for(const role of changesViewers)check(s.role(name(role)).viewer===1,'changes_viewers lists viewer roles only (role set NAME --viewer)');
  check(Array.isArray(statsViewers)&&statsViewers.length<=4,'stats_viewers must list at most 4 role names');
  for(const role of statsViewers)check(s.role(name(role)).viewer===1,'stats_viewers lists viewer roles only (role set NAME --viewer)');
  // answer_line (T5315): what the web view's questions page says about how the human answers; the terminal line until a human sets one.
  const answerLine=input.answer_line??null;
  check(answerLine===null||typeof answerLine==='string'&&answerLine.trim().length>0&&answerLine.length<=200&&!/[\u0000-\u001f\u007f]/.test(answerLine),'answer_line takes one line of at most 200 characters, or none');
  check(releaseEvidence===null||typeof releaseEvidence==='string'&&releaseEvidence.length<=1000&&releaseEvidence.startsWith('/')&&!/[\u0000-\u001f\u007f]/.test(releaseEvidence),'release_evidence takes the absolute path of the file the release timer writes, or none');
  // said_importers (T3649): the agent roles whose session may run said replies, which reads a transcript; set by a human, none until then.
  const saidImporters=input.said_importers??[];
  check(Array.isArray(saidImporters)&&saidImporters.length<=4,'said_importers must list at most 4 role names');
  for(const role of saidImporters){const row=s.role(name(role));check(row.kind!=='human'&&row.viewer!==1,'said_importers lists agent roles that are no viewers');}
  // session_role_grant (T3822): the one role, day and time zone session-roles answers for, until a time; set by a human, none until then.
  const sessionRoles=sessionRoleGrant(s,input.session_role_grant);
  // human_relays (T2950): per human, the agent roles whose session may write as that human; set by a human, empty until then.
  const humanRelays=input.human_relays??{};
  check(humanRelays!==null&&typeof humanRelays==='object'&&!Array.isArray(humanRelays)&&Object.keys(humanRelays).length<=8,'human_relays must map at most 8 humans to their relays');
  for(const [human,list] of Object.entries(humanRelays)){check(s.role(name(human)).kind==='human',`human_relays is keyed by humans; ${human} is not one`);check(Array.isArray(list)&&list.length<=8,'human_relays lists at most 8 relays per human');for(const role of list)check(s.role(name(role)).kind!=='human','human_relays lists agent roles, not humans');}
  // pull_repositories: short names for the repositories whose pull requests task text names; set by a human.
  const repositories=input.pull_repositories??{};
  check(repositories!==null&&typeof repositories==='object'&&!Array.isArray(repositories)&&Object.keys(repositories).length<=16,'pull_repositories must map at most 16 short names to owner/repo');
  for(const [short,repo] of Object.entries(repositories))check((short==='#'||/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(short))&&typeof repo==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(repo),'pull_repositories must map short names (or "#", the default) to owner/repo');
  // nudge_minutes (T1253): a role that has written nothing for this long is asked why, apart from the waiter's
  // --idle-minutes; 0 turns it off. nudge_chain (T2227): the roles told in order, each the next when one does not
  // answer; nudge_escalate is its first (null: nobody) and stays what older records and callers set.
  const nudge=input.nudge_minutes??DEFAULT_NUDGE_MINUTES,chain=input.nudge_chain??(input.nudge_escalate?[input.nudge_escalate]:[]);
  check(Array.isArray(chain)&&chain.length<=8&&chain.every(r=>typeof r==="string")&&new Set(chain).size===chain.length,"the nudge chain lists at most 8 different role names");
  const escalate=chain[0]??null;
  check(Number.isSafeInteger(nudge)&&nudge>=0&&nudge<=1440,'nudge_minutes must be a whole number of minutes from 0 (off) to 1440');
  for(const role of chain)s.role(name(role));
  // supervised_roles (T2228): the roles the local supervisor service watches; a human enrolls them, one by one by name.
  const supervised=input.supervised_roles??[];
  check(Array.isArray(supervised)&&supervised.length<=16&&supervised.every(r=>typeof r==="string")&&new Set(supervised).size===supervised.length,"supervised_roles lists at most 16 different role names");
  for(const role of supervised)check(s.role(name(role)).kind==="agent","supervised_roles lists agent roles only");
  // replace_roles (T2228 step 2a): the supervised roles whose same-role replacement is READ and logged ("would replace"); a human
  // enrolls them apart from supervision, which never implies replacement. Step 2a acts on nothing.
  const replace=input.replace_roles??[];
  check(Array.isArray(replace)&&replace.every(r=>typeof r==="string"&&supervised.includes(r))&&new Set(replace).size===replace.length,"replace_roles lists only supervised roles, each once");
  // actuate_roles (T2228 step 2b-ii): the roles among those whose replacement is also CARRIED OUT, for fixture providers only.
  const actuate=input.actuate_roles??[];
  check(Array.isArray(actuate)&&actuate.every(r=>typeof r==="string"&&replace.includes(r))&&new Set(actuate).size===actuate.length,"actuate_roles lists only roles in replace_roles, each once");
  // real_roles (T2228 slice 3): the roles among those where the replacement may touch a REAL provider. Empty by default.
  const real=input.real_roles??[];
  check(Array.isArray(real)&&real.every(r=>typeof r==="string"&&actuate.includes(r))&&new Set(real).size===real.length,"real_roles lists only roles in actuate_roles, each once");
  // Persistent roles stay running unless a human explicitly opts them into idle shutdown.
  const finish=input.finish_roles??[];
  check(Array.isArray(finish)&&finish.every(r=>typeof r==="string"&&real.includes(r))&&new Set(finish).size===finish.length,"finish_roles lists only roles in real_roles, each once");
  // pick_start_roles (T3577): the roles among those that are started afresh on the pick's next task once finished. Empty by default.
  const pickStart=input.pick_start_roles??[];
  check(Array.isArray(pickStart)&&pickStart.every(r=>typeof r==="string"&&finish.includes(r))&&new Set(pickStart).size===pickStart.length,"pick_start_roles lists only roles in finish_roles, each once");
  // placement_roles (T4227): the roles whose live generation the supervisor's placement step may give or queue ready work.
  // placement_start_roles: the roles among those it may also start afresh, from no generation, for a ready task. Both are a
  // human's, empty by default, and independent of finish_roles and pick_start_roles.
  const placement=input.placement_roles??[];
  check(Array.isArray(placement)&&placement.every(r=>typeof r==="string"&&real.includes(r))&&new Set(placement).size===placement.length,"placement_roles lists only roles in real_roles, each once");
  const placementStart=input.placement_start_roles??[];
  check(Array.isArray(placementStart)&&placementStart.every(r=>typeof r==="string"&&placement.includes(r))&&new Set(placementStart).size===placementStart.length,"placement_start_roles lists only roles in placement_roles, each once");
  // restart_roles (T2425 slice 3): the roles among those whose generation, found dead, the supervisor starts again by itself
  // (at most three tries). Empty by default; a human turns it on role by role.
  const restart=input.restart_roles??[];
  check(Array.isArray(restart)&&restart.every(r=>typeof r==="string"&&real.includes(r))&&new Set(restart).size===restart.length,"restart_roles lists only roles in real_roles, each once");
  // end_silent_roles (T2425 slice 3 B): the roles among those whose live generation, silent past an unanswered ping and half an
  // hour, the supervisor ends by TERM so that the restart takes over. Empty by default; on only after a human's answer (H433).
  const silentEnd=input.end_silent_roles??[];
  check(Array.isArray(silentEnd)&&silentEnd.every(r=>typeof r==="string"&&restart.includes(r))&&new Set(silentEnd).size===silentEnd.length,"end_silent_roles lists only roles in restart_roles, each once");
  // replace_tells (T2228 step 2b-ii): who is told when a replacement stops, the first urgently; else the nudge chain.
  const askers=input.handover_askers;
  if(askers!==undefined){
    check(Array.isArray(askers)&&askers.every(r=>typeof r==='string')&&new Set(askers).size===askers.length,'handover_askers lists distinct agent roles');
    for(const role of askers)check(s.workRole(name(role)).kind==='agent','handover_askers lists only agent roles');
  }
  const tells=input.replace_tells??[];
  check(Array.isArray(tells)&&tells.length<=8&&tells.every(r=>typeof r==="string")&&new Set(tells).size===tells.length,"replace_tells lists at most 8 different role names");
  for(const role of tells)s.role(name(role));
  // T4155: kept out of every kind (NAME-*) by a human; and a slot named without --context warns, or with refuse is refused.
  const named=input.named_roles??[];
  check(Array.isArray(named)&&named.length<=64&&named.every(r=>typeof r==='string')&&new Set(named).size===named.length,'named_roles lists at most 64 distinct role names');
  for(const role of named)s.role(name(role));
  const slotContext=input.slot_context??'warn';
  check(slotContext==='warn'||slotContext==='refuse','slot_context is warn or refuse');
  // nudge_off (T1539): roles never nudged, such as a role on demand for a human; a human sets it (role set ROLE
  // --nudge off). An entry for a role that no longer exists is dropped.
  const off=input.nudge_off??[];
  check(Array.isArray(off)&&off.length<=64&&off.every(r=>typeof r==='string'),'nudge_off must list at most 64 role names');
  const roleNames=new Set(s.all('SELECT name FROM roles WHERE workspace_id=?',s.ws).map(r=>String(r.name)));
  // pace (T1800): set by a human or a role in pace_setters; the setters and the quiet hours by a human.
  const pace=input.pace??'normal',setters=input.pace_setters??[];
  check(isPace(pace),'pace must be low, normal or high');
  check(Array.isArray(setters)&&setters.length<=16,'pace_setters must list at most 16 role names');
  for(const role of setters)s.role(name(role));
  // workers (T4725): the list and its setters by a human, a number by a role in workers_setters too (workers.ts reads the names).
  const workers=input.workers??[],workersSetters=input.workers_setters??[];
  check(Array.isArray(workers)&&workers.length<=MAX_WORKERS&&workers.every(e=>e&&typeof e==='object'&&validAdvisor(e.model)&&(e.advisor===null||validAdvisor(e.advisor))&&Number.isSafeInteger(e.number)&&e.number>=0&&e.number<=MAX_WORKERS&&(e.reviews_only===undefined||e.reviews_only===true)),`workers lists at most ${MAX_WORKERS} models, each with a number from 0 to ${MAX_WORKERS}`);
  check(new Set(workers.map(e=>JSON.stringify([e.model,e.advisor]))).size===workers.length,'workers lists each model once');
  check(Array.isArray(workersSetters)&&workersSetters.length<=16&&workersSetters.every(r=>typeof r==='string')&&new Set(workersSetters).size===workersSetters.length,'workers_setters lists at most 16 distinct role names');
  for(const role of workersSetters)s.role(name(role));
  // workers_names (T4727): a human's list, never a pattern. A coordinator, a named role and a person stay outside whatever they are called.
  const workersNames=input.workers_names??[],apart=new Set([...coordinators({orchestrator,assistant:assistant??undefined}),...named]);
  check(Array.isArray(workersNames)&&workersNames.length<=64&&workersNames.every(r=>typeof r==='string')&&new Set(workersNames).size===workersNames.length,'workers_names lists at most 64 distinct role names');
  for(const role of workersNames)check(s.role(name(role)).kind==='agent'&&!apart.has(role),`workers_names lists only workers; ${role} is a person, a coordinator or a named role`);
  // checks (docs/session-checks.md): off until a human turns it on.
  const checks=input.checks??false;
  check(typeof checks==='boolean','checks must be true or false');
  return {...(orchestrator?{orchestrator}:{}),...(assistant?{assistant}:{}),...(categories?{categories}:{}),...(models?{models}:{}),...(providers?{providers}:{}),...(releaseRepositories?{release_repositories:[...releaseRepositories]}:{}),...(remoteRepository?{remote_repository:remoteRepository}:{}),...(named.length?{named_roles:[...named]}:{}),...(slotContext==='refuse'?{slot_context:'refuse' as const}:{}),...(workers.length?{workers:workers.map(({model,advisor,number,reviews_only})=>({model,advisor,number,...(reviews_only?{reviews_only}:{})}))}:{}),...(workersNames.length?{workers_names:[...workersNames]}:{}),...(workersSetters.length?{workers_setters:[...workersSetters]}:{}),checks,pace,pace_setters:[...new Set(setters as string[])],quiet_hours:quietHours(input.quiet_hours??null),pull_repositories:{...repositories},nudge_minutes:nudge,nudge_escalate:escalate,...(chain.length>1?{nudge_chain:[...chain]}:{}),...(supervised.length?{supervised_roles:[...supervised]}:{}),...(input.urgent_confirm_seconds===undefined?{}:{urgent_confirm_seconds:urgentSeconds(input.urgent_confirm_seconds)}),...(input.busy_cap_minutes===undefined?{}:{busy_cap_minutes:busyCapMinutes(input.busy_cap_minutes)}),...(input.free_nudge_minutes===undefined?{}:{free_nudge_minutes:freeNudgeMinutes(input.free_nudge_minutes,'free_nudge_minutes',0)}),...(input.free_nudge_repeat_minutes===undefined?{}:{free_nudge_repeat_minutes:freeNudgeMinutes(input.free_nudge_repeat_minutes,'free_nudge_repeat_minutes',1)}),...(replace.length?{replace_roles:[...replace]}:{}),...(actuate.length?{actuate_roles:[...actuate]}:{}),...(real.length?{real_roles:[...real]}:{}),...(finish.length?{finish_roles:[...finish]}:{}),...(pickStart.length?{pick_start_roles:[...pickStart]}:{}),...(placement.length?{placement_roles:[...placement]}:{}),...(placementStart.length?{placement_start_roles:[...placementStart]}:{}),...(restart.length?{restart_roles:[...restart]}:{}),...(silentEnd.length?{end_silent_roles:[...silentEnd]}:{}),...(askers!==undefined?{handover_askers:[...askers]}:{}),...(tells.length?{replace_tells:[...tells]}:{}),nudge_off:[...new Set((off as string[]).filter(r=>roleNames.has(r)))],feedback_closers:[...new Set(closers as string[])],close_confirmers:[...confirmers as string[]],rule_relays:[...new Set(relays as string[])],guard_relays:[...new Set(guardRelays as string[])],said_relays:[...new Set(saidRelays as string[])],...(saidViewers.length?{said_viewers:[...new Set(saidViewers as string[])]}:{}),...(Object.keys(questionViewers).length?{question_viewers:Object.fromEntries(Object.entries(questionViewers).map(([viewer,list])=>[viewer,[...list]]))}:{}),...(changesViewers.length?{changes_viewers:[...new Set(changesViewers as string[])]}:{}),...(statsViewers.length?{stats_viewers:[...new Set(statsViewers as string[])]}:{}),...(releaseEvidence===null?{}:{release_evidence:releaseEvidence}),...(answerLine===null?{}:{answer_line:answerLine}),...(saidImporters.length?{said_importers:[...new Set(saidImporters as string[])]}:{}),...(sessionRoles?{session_role_grant:sessionRoles}:{}),human_relays:Object.fromEntries(Object.entries(humanRelays as Record<string,string[]>).map(([human,list])=>[human,[...new Set(list)]])),spare_work:spareWork,spare_providers:[...new Set(spareProviders as string[])],codex_versions:[...new Set(codex as string[])],wake_mode:wakeMode,speed,wake_roles,autocompact:kept,advisor,digest_skip:Object.fromEntries(Object.entries(skip).map(([role,kinds])=>[role,[...new Set(kinds as string[])]])),open_work_roles:openWork===null?null:[...new Set((openWork as unknown[]).map(String))],default_human:human,import_timezone:validateTimezone(input.import_timezone ?? 'UTC'),stop_file:input.stop_file == null ? null : text(input.stop_file,'stop file',4096),busy_checks:validateBusyChecks(input.busy_checks??[]),import_answer_markers:markers.map(marker=>text(marker,'import answer marker',200)),import_role_aliases:roleAliases,import_timezone_aliases:timezoneAliases};
}
/** Digest entries a role may choose not to be woken by. Urgent mail, replies, answers, blockers, reviews and
 * stops are never skippable: they always need the role. */
// Never skippable either: task-ready and dependency-dropped, since both can concern the role's own work.
const validCompact=(tokens:unknown):boolean=>Number.isSafeInteger(tokens)&&(tokens as number)>=100_000&&(tokens as number)<=10_000_000;
/** A Claude role's auto-compact window (T980): a number of tokens, or 'auto' to clear it. A human sets it; the
 * map is read and written in one transaction, so changes for different roles never overwrite each other. */
export function setRoleAutocompact(s:Store,role:string,value:string):number|null {
  check(value==='auto'||/^[0-9]+$/.test(value),'--autocompact takes a number of tokens (at least 100000) or auto');
  const tokens=value==='auto'?null:Number(value);
  check(tokens===null||validCompact(tokens),'--autocompact must be a whole number of tokens from 100000 to 10000000');
  return s.tx(()=>{
    s.requireHuman();
    check(tokens===null||s.role(name(role)).provider==='claude',`autocompact is for Claude roles; ${role} is not one`);
    const compact={...(workspaceSettings(s).autocompact??{})};
    if(tokens===null)delete compact[role];else compact[role]=tokens;
    setWorkspaceSettings(s,{autocompact:compact});
    return tokens;
  });
}
/** Whether a role is nudged when quiet (T1539): on by default, off for a role a human exempts. */
export function setRoleNudge(s:Store,role:string,value:string):boolean {
  check(value==='on'||value==='off','--nudge takes on or off');
  return s.tx(()=>{
    s.requireHuman(); s.role(name(role));
    const off=new Set(workspaceSettings(s).nudge_off??[]);
    if(value==='off')off.add(role);else off.delete(role);
    setWorkspaceSettings(s,{nudge_off:[...off]});
    return value==='on';
  });
}
export const roleNudged=(settings:WorkspaceSettings,role:string):boolean=>!(settings.nudge_off??[]).includes(role);
/** A model name for --advisor: letters, digits and . _ : [ ] -, never starting with a dash (so never a flag). */
export const validAdvisor=(model:unknown):boolean=>typeof model==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,199}$/.test(model);
/** A Claude role's advisor model (T1224): a model name, or 'off' to clear it. A human sets it. */
export function setRoleAdvisor(s:Store,role:string,value:string):string|null {
  check(value==='off'||validAdvisor(value),'--advisor takes a model name such as claude-opus-5-6 (a launch needs a full id), or off');
  const model=value==='off'?null:value;
  return s.tx(()=>{
    s.requireHuman();
    check(model===null||s.role(name(role)).provider==='claude',`advisor is for Claude roles; ${role} is not one`);
    writeRoleAdvisor(s,role,model);
    return model;
  });
}
/** For setRoleAdvisor, and for a change a human stored for the role's next start (role-next.ts). */
export function writeRoleAdvisor(s:Store,role:string,model:string|null):void {
  const advisor={...(workspaceSettings(s).advisor??{})};
  if(model===null)delete advisor[role];else advisor[role]=model;
  saveSettings(s,{advisor});
}
export const roleAdvisor=(settings:WorkspaceSettings,role:string):string|null=>settings.advisor&&Object.hasOwn(settings.advisor,role)?settings.advisor[role]:null;
/** Own entries only: a role named like an Object property never inherits a value. */
export const roleAutocompact=(settings:WorkspaceSettings,role:string):number|null=>settings.autocompact&&Object.hasOwn(settings.autocompact,role)?settings.autocompact[role]:null;
/** The Codex CLI version every build before T1098 pinned: the list until a human accepts another. */
export const DEFAULT_CODEX_VERSIONS:readonly string[]=['0.167.0'];
const CODEX_VERSION=/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;
/** A human accepts a Codex CLI version (adds it, or with replace makes it the only one); the change is a
 * settings-updated event like any other, so the history shows who accepted what and when. */
export function acceptCodexVersion(s:Store,version:string,replace=false):string[] {
  check(CODEX_VERSION.test(version),'Give an exact Codex version such as 0.168.0');
  return s.tx(()=>{
    check(s.acts(s.requireActor()),'Only a human accepts a Codex version',3);
    const before=workspaceSettings(s).codex_versions;
    return setWorkspaceSettings(s,{codex_versions:replace?[version]:before.includes(version)?before:[...before,version]}).codex_versions;
  });
}
/** The oldest Codex CLI launch and launch-watch start on (T664); any newer one starts silently, without a list to
 * pass (T1193, decisions.codex-version-policy). */
export const MIN_CODEX_VERSION='0.167.0';
const versionParts=(version:string)=>version.split('.').map(Number);
const atLeast=(version:string,floor:string)=>{
  const a=versionParts(version),b=versionParts(floor);
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
  return true;
};
/** Reads a Codex CLI's --version output: one older than MIN_CODEX_VERSION is refused, any other starts. codex_versions
 * stays a record of the versions a human marked tested; it no longer gates or warns (T1193). */
export function checkCodexVersion(output:string):{version:string} {
  // A prerelease or build suffix (0.172.0-alpha.1, 0.171.0+abc) is kept in the name; the floor reads the three numbers.
  const [,version,core]=/^codex(?:-cli)? (([0-9]+\.[0-9]+\.[0-9]+)(?:[-+][0-9A-Za-z.+-]{1,64})?)$/.exec(output.trim())??[];
  check(version!==undefined,`Cannot read the Codex CLI version from "${output.trim().slice(0,80)}"`,4);
  check(atLeast(core!,MIN_CODEX_VERSION),`Codex CLI ${version} is older than ${MIN_CODEX_VERSION}, the oldest sassato starts`,4);
  return {version:version!};
}
/** The nudge's default interval (T1253): the rules' fifteen minutes. */
export const DEFAULT_NUDGE_MINUTES=15;
/** T2582: how long an urgent send waits to see the mail received; the urgent wake limit is 120 s. */
export const DEFAULT_URGENT_CONFIRM_SECONDS=180;
/** T2764: how long a busy mark excuses an unread urgent mail; an older mark is stale. */
export const DEFAULT_BUSY_CAP_MINUTES=45;
/** T2829: the free nudge. A role marked free this long, holding work, is asked why; it repeats at the second interval, and the third in a row is mail to the escalation role. */
export const DEFAULT_FREE_NUDGE_MINUTES=12,DEFAULT_FREE_NUDGE_REPEAT_MINUTES=10;
export function freeNudgeMinutes(v:unknown,name:string,min:number):number{check(typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=1440,`${name} must be a whole number of minutes from ${min}${min?'':' (0 turns it off)'} to 1440`);return v as number;}
export function busyCapMinutes(v:unknown):number{check(typeof v==='number'&&Number.isSafeInteger(v)&&v>=1&&v<=1440,'busy_cap_minutes must be a whole number of minutes from 1 to 1440');return v as number;}
export function urgentSeconds(v:unknown):number{check(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=3600,'urgent_confirm_seconds must be a whole number of seconds from 0 (no wait) to 3600');return v as number;}
export const DIGEST_SKIPPABLE=['own-work','open-work','spare-work','task-finished','mail'];
// Fresh objects on each call, since callers may change what they are given.
const defaults=():Omit<WorkspaceSettings,'default_human'|'import_timezone'|'stop_file'>=>({busy_checks:[],import_answer_markers:[],import_role_aliases:{},import_timezone_aliases:{},open_work_roles:null,digest_skip:{},autocompact:{},advisor:{},wake_mode:'legacy',speed:'normal',wake_roles:{},codex_versions:[...DEFAULT_CODEX_VERSIONS],spare_work:true,spare_providers:[],rule_relays:[],guard_relays:[],human_relays:{},said_relays:[],pull_repositories:{},feedback_closers:[],close_confirmers:[],nudge_minutes:DEFAULT_NUDGE_MINUTES,nudge_escalate:null,nudge_off:[],pace:'normal',pace_setters:[],quiet_hours:null,checks:false});
/** Workspace configuration is recorded in its existing append-only audit history. */
export function workspaceSettings(s: Store): WorkspaceSettings {
  return held?.s===s&&held.ws===s.ws?held.settings:readSettings(s);
}
let held:{s:Store;ws:number;settings:WorkspaceSettings}|undefined;
const frozen=<T>(value:T):T=>{if(value&&typeof value==='object'){Object.values(value).forEach(frozen);Object.freeze(value);}return value;};
/** T5100: many readings that write nothing, with the settings read once for all of them. They are frozen: nobody changes what others read. */
export const settingsNow=(s:Store):WorkspaceSettings=>frozen(readSettings(s));
export function withSettings<T>(s:Store,settings:WorkspaceSettings,fn:()=>T):T {
  const before=held;held={s,ws:s.ws,settings};
  try{return fn();}finally{held=before;}
}
function readSettings(s: Store): WorkspaceSettings {
  const event=s.get("SELECT actor,detail FROM events WHERE workspace_id=? AND entity='workspace' AND action IN ('created','settings-updated') ORDER BY id DESC LIMIT 1",s.ws);
  if (!event) return {default_human:null,import_timezone:'UTC',stop_file:null,...defaults()};
  const detail=JSON.parse(event.detail);
  if (detail.settings) {
    // Older builds allowed aliases such as EST/CET. Ignore those overrides on
    // read so standard meanings win and unrelated settings remain editable.
    const settings={...defaults(),...detail.settings};
    settings.import_timezone_aliases=Object.fromEntries(Object.entries(settings.import_timezone_aliases).filter(([key])=>!standardTimezone(key)));
    return settings;
  }
  // Preserve the recorded bootstrap human; unconfigured imports use generic UTC.
  const human=s.get("SELECT name FROM roles WHERE workspace_id=? AND name=? AND kind='human'",s.ws,event.actor)?.name ?? null;
  return {default_human:human,import_timezone:'UTC',stop_file:null,...defaults()};
}
export function setWorkspaceSettings(s: Store, patch: Partial<WorkspaceSettings>): WorkspaceSettings {
  return s.tx(()=>{s.requireHuman();return saveSettings(s,patch);});
}
/** The write itself. Its caller has a human's word for it and is in a transaction. */
function saveSettings(s: Store, patch: Partial<WorkspaceSettings>): WorkspaceSettings {
    check(Object.keys(patch).length,'Provide a workspace setting');
    const before=workspaceSettings(s),merged:Partial<WorkspaceSettings>&Record<string,unknown>={...before,...patch};
    // The chain and its first role are one setting: whichever the patch names decides the other (T2227).
    if("nudge_chain" in patch&&!("nudge_escalate" in patch))merged.nudge_escalate=patch.nudge_chain?.[0]??null;
    if("nudge_escalate" in patch&&!("nudge_chain" in patch))delete merged.nudge_chain;
    const settings=validateSettings(s,merged);
    s.event('workspace',s.workspace,'settings-updated',{before,settings});return settings;
}

/** The pace, by a human or one of the roles a human named in pace_setters. */
export function setPace(s:Store,value:string):Pace {
  check(isPace(value),'pace is low, normal or high');
  return s.tx(()=>{
    const actor=s.requireActor(),before=workspaceSettings(s);
    check(s.acts(actor)||(before.pace_setters??[]).includes(actor),'Only a human or a role in pace_setters sets the pace',3);
    s.event('workspace',s.workspace,'settings-updated',{before,settings:validateSettings(s,{...before,pace:value})});
    return value;
  });
}
/** The numbers of workers.ts's setWorkers, by a human or one of the roles a human named in workers_setters. In its transaction. */
export function saveWorkers(s:Store,workers:WorkerEntry[]):void {
  const actor=s.requireActor(),before=workspaceSettings(s);
  check(s.acts(actor)||(before.workers_setters??[]).includes(actor),'Only a human or a role in workers_setters sets a number of workers',3);
  s.event('workspace',s.workspace,'settings-updated',{before,settings:validateSettings(s,{...before,workers})});
}
/** T4727: whether a human has moved this name under the workers setting: it then leaves finish_roles, pick_start_roles,
 * placement_roles and placement_start_roles, wherever they are read, and the setting decides in their place. The lists
 * that let the supervisor act on a role at all (supervised, replace, actuate, real) and its restart lists still hold. */
export const underWorkers=(s:Store,role:string):boolean=>!!workspaceSettings(s).workers_names?.includes(role);
/** The roles told, in order (T2227): nudge_chain, else the one in nudge_escalate. */
export const nudgeChain=(settings:WorkspaceSettings):string[]=>settings.nudge_chain??(settings.nudge_escalate?[settings.nudge_escalate]:[]);
/** Who hears of `subject` standing still: the first role in the chain that is not the subject (T2227). */
export const escalateTo=(settings:WorkspaceSettings,subject?:string):string|undefined=>nudgeChain(settings).find(r=>r!==subject);
/** The nudge as the pace has it: nudge_minutes 0 stays off at every pace. */
export function nudgePace(settings:WorkspaceSettings):{minutes:number;nudges:number} {
  const pace=PACES[settings.pace]??PACES.normal;
  return {minutes:settings.nudge_minutes?pace.minutes??settings.nudge_minutes:0,nudges:pace.nudges};
}
export function roleWakePolicy(settings:WorkspaceSettings,role:string):RoleWakePolicy {
  return Object.hasOwn(settings.wake_roles,role)?settings.wake_roles[role]:{};
}
/** The families of models as the workspace has them. */
export const modelsOf = (s: Store): Models => mergeModels(workspaceSettings(s).models);
export const providersOf = (s: Store): Record<string, Provider> => mergeProviders(workspaceSettings(s).providers);
