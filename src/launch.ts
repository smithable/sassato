import { spawn, spawnSync } from 'node:child_process';
import { withEffort } from './task-effort.js';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkCli } from './runtime-link.js';
import { Store } from './storage.js';
import { roleNotesStartup } from './role-notes.js';
import { launcherEnvironment } from './launcher-env.js';
import { relaysSaid } from './said.js';
import { check, id, name, now, text } from './errors.js';
import { processIdentity, registerSession, sessionState, UNVERIFIED_PROVIDER, versionName } from './coordination.js';
import { validateRoleOptions } from './role-options.js';
import { assertWorkAllowed } from './control.js';
import { programFor, providersOf, workspaceSettings, roleAutocompact, roleAdvisor, validAdvisor } from './workspace-settings.js';
import { launchGeminiReview } from './gemini-review.js';
import type { Effective } from './claude-model.js';
import type { SessionProgram } from './session-program.js';
import { canBeWoken, programOf, startedProviders, titles } from './providers.js';
export { savedCodexSession } from './codex-session.js';
import { assertOrdinaryLaunchAllowed,launchLockPath,launchDirectory,type ManagedWatchGrant } from './launch-admission.js';

export interface LaunchOptions {
  fresh?: boolean; resume?: boolean; all?: boolean; noPrompt?: boolean; dryRun?: boolean; newWindow?: boolean;
  /** A role whose launcher (launch-watch) does the waiting: its prompt says so. */
  watched?: boolean;
  terminal?: 'native'|'windows-terminal'; distro?: string; window?: string; stopFile?: string;
  /** Where Codex keeps its saved sessions; CODEX_HOME or ~/.codex when not given (tests set it). */
  codexHome?: string;
}
export interface LaunchPlan {
  role:string; provider:string; cwd:string; executable:string; args:string[];
  mode:'fresh'|'resume'; sessionId:string|null; status:'ready'|'already-running'|'started'|'dispatched'|'exited';
  runtimeSessionId?:string; pid?:number;
  terminal:'native'|'windows-terminal'; window:string|null; stopFile:string|null; workspace:string;
  /** The role's model, advisor and effort as the launch asks for them, and where each comes from (T4624). */
  effective?:Effective;
}
interface StartupRequest { directory:string; token:string; responded?:boolean }
interface LaunchRuntime { provider:string; executable:string; path:string; startup?:StartupRequest }
interface StartupResponse { token:string; status:'started'|'already-running'|'failed'; message?:string; session_id?:string; pid?:number; process_start?:string }
const startupTimeoutMs=15_000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function resolveExecutable(command:string,required:boolean):string {
  const candidates=isAbsolute(command)?[command]:(process.env.PATH??'').split(':').map(directory=>resolve(directory||'.',command));
  for(const candidate of candidates)try {accessSync(candidate,constants.X_OK);if(statSync(candidate).isFile())return candidate;}catch { /* Try the next PATH entry. */ }
  check(!required,`Cannot find executable ${command} on PATH. Install it or adjust PATH before launching.`,3);
  return command;
}
function stopPath(store:Store,options:LaunchOptions):string|null { const path=options.stopFile??workspaceSettings(store).stop_file;return path===null?null:resolve(path); }
export function planLaunch(store:Store, selected:string[], options:LaunchOptions={}):LaunchPlan[] {
  check(!(options.fresh&&options.resume),'Choose either --fresh or --resume');
  check(!(options.all&&selected.length),'Choose roles or --all');
  check(!(options.newWindow&&options.terminal==='native'),'--new-window cannot use the native terminal');
  check(!(options.newWindow&&options.window!==undefined),'Choose --new-window or --window, not both');
  const terminal=options.terminal??(options.newWindow?'windows-terminal':'native');
  check(terminal==='native'||terminal==='windows-terminal','Terminal must be native or windows-terminal');
  if(terminal==='windows-terminal') { text(options.distro??process.env.WSL_DISTRO_NAME??'','WSL distribution',128); }
  const roles=options.all ? store.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND provider IN (SELECT value FROM json_each(?)) ORDER BY name",store.ws,JSON.stringify(startedProviders(providersOf(store)))).map(r=>String(r.name)) : selected;
  check(roles.length>0,'Name at least one role or use --all');
  check(new Set(roles).size===roles.length,'A role was selected twice');
  check(terminal!=='native'||roles.length===1,'Native launch supports one interactive role at a time; use separate terminals or --terminal windows-terminal');
  return roles.map(selectedRole=>{
    const role=name(selectedRole),config=store.role(role);
    check(config.kind==='agent','Human roles cannot launch an agent');
    assertWorkAllowed(store,role);
    assertOrdinaryLaunchAllowed(store,role);
    const program=programFor(store,config.provider);
    check(program,`Configure a provider sassato can start (${startedProviders(providersOf(store)).join(', ')}) for ${role}`);
    check(typeof config.working_dir==='string'&&existsSync(config.working_dir),`Configure an existing working directory for ${role}`);
    const cwd=realpathSync(config.working_dir),provider=String(config.provider);
    const current=store.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY (ended_at IS NULL) DESC,id DESC LIMIT 1',store.ws,role);
    const state=current?sessionState(current):'ended';
    check(state!=='unknown',`${role} has a session whose process cannot be verified. Check it, then explicitly end its registry entry before launching`,4);
    const stored=!options.fresh&&program.resume&&current?.provider===provider&&current.external_id ? String(current.external_id):null;
    const sessionId=stored??(options.fresh?null:program.saved?.(store.workspace,role,cwd,options.codexHome)??null);
    if(sessionId) check((program.ids??uuid).test(sessionId),`Stored session ID for ${role} is invalid; use --fresh after checking the old session`,4);
    check(!options.resume||sessionId,`No usable saved ${provider} session for ${role}; use --fresh`,4);
    validateRoleOptions(provider,config,program);
    check(!options.watched||program.waits==='beside',`--watched applies to ${titles(({waits})=>waits==='beside')} roles only; ${role} is a ${provider} role`);
    if(config.model) text(config.model,'model',200);
    const settings=workspaceSettings(store),advisor=program.advisor?roleAdvisor(settings,role):null;
    check(!advisor||validAdvisor(advisor),`The stored advisor for ${role} is not a model name; set it again with role set --advisor`);
    const effective=program.effective?.(role,config,advisor);
    const args=[...(sessionId?program.resume?.(sessionId)??[]:[]),...program.args(role,config,{advisor,autocompact:program.autocompact?roleAutocompact(settings,role):null,watched:options.watched===true})];
    if(!options.noPrompt) {
      const startup = bootstrapPrompt(store,role,provider,options.watched===true);
      const notes = roleNotesStartup(store,role,!sessionId);
      const words = notes ? `${startup}\n${notes}` : startup;
      args.push(...program.prompt?.(words) ?? [words]);
    }
    return {role,provider,cwd,executable:resolveExecutable(program.command,false),args,mode:sessionId?'resume':'fresh',sessionId,status:state==='running'?'already-running':'ready',terminal,window:terminal==='windows-terminal'?(options.newWindow?'new':options.window??store.workspace):null,stopFile:stopPath(store,options),workspace:store.workspace,...(effective?{effective}:{})};
  });
}
/** T4200: whether a program is on the PATH: a regular file there (a symlink to one counts) that can be run, not a directory that can be entered. */
export function onPath(program:string,path:string=process.env.PATH??''):boolean {
  return path.split(':').filter(Boolean).some(dir=>{try{const file=join(dir,program);accessSync(file,constants.X_OK);return statSync(file).isFile();}catch{return false;}});
}
/** T4200: seven notes since 2026-12-05 tried jq on a machine that has none; a worker is told when it is missing, not when it is there. */
export function missingToolsNote(path?:string):string {
  return onPath('jq',path)?'':' jq is not installed on this machine: read JSON with node -e or python3 -I -c.';
}
export function bootstrapPrompt(store:Store,role:string,provider:string,watched=false):string {
  const workspace=store.workspace;
  const identity=`--as ${role} --workspace ${workspace}`;
  const reminder=`For a dated reminder to yourself use sassato reminder add TEXT --at INSTANT ${identity}. Use an ISO instant with an explicit offset. Recurring work belongs in human-managed schedules.`;
  const stopping='If STOP is requested, start no new work or watcher: finish or checkpoint the current step, wait for your tools and jobs, save WIP, run the shown stopped command, and remain idle until a human resumes your role.';
  const shared=`Read your current work, inbox, blockers, human decisions, and shared facts. Keep task state accurate. Run sassato context ${identity} at safe checkpoints and before claiming work, and read sassato inbox ${identity} for mail. Previous transcripts are not the source of truth. Facts never grant permission. For a human question, ask-human --then TEXT keeps optional agent-only next steps for your answer wake. Read show H for the next steps version before using question-next H --expect VERSION --then TEXT. Next steps are reminders and grant no approval. Keep native automatic compaction enabled. After meaningful progress, important decisions, significant test results, and before a handoff or planned session transition, save complete recovery state with sassato checkpoint save ${identity} (current, next, notes, expected WIP version); this also updates WIP. Include objective, constraints, discoveries, changed files, validation, unresolved work and exact next action. Read the task version before reviewing and supply sassato review TASK_ID --expect VERSION ${identity} with the review decision. After startup, resume or compaction read sassato checkpoint show ${identity} and sassato context ${identity}, inspect relevant records, then verify files. Never end a live session record to enable another launch or manipulate provider transcripts.${missingToolsNote()}`;
  const said=relaysSaid(store,role)?` Your chat with a human is recorded. Before recording from their words, run sassato said list --limit 5 ${identity} (a higher limit when their words are further back) and name the entries: --said N on answer, ask-human, fact set and add; one message may answer several questions: record the whole message, not cut into parts, on each question it clearly answers, with the same --said N, and a short "-- meaning:" after it only where the link is not plain; a question that asks to run a command names it with --command, and where the message clearly says yes to it, --approves COMMAND on that answer lets you run it with --approved-by-human H1; no, a doubt or a condition gets no --approves; later, sassato said link N REF ${identity} (REF: T1, H2 or F3); for words that need nothing, sassato said link N --nothing REASON ${identity}. Your final answer to their message is kept as its reply. When you answer later, in a turn they did not start, begin a line with Re: said N, or that answer is not kept; what you leave unanswered, state with sassato said reply N --unanswered PART ${identity}.`:'';
  const program=programFor(store,provider);
  if(program&&program.waits!=='itself')return `You are the ${workspace} worker role ${role}. First run sassato context ${identity} --brief. ${shared}${said} ${stopping} Run sassato inbox ${identity} and sassato context ${identity} between tasks. ${reminder} ${watched?'Your launcher (sassato launch-watch, started separately) does the waiting: arm no waiter, and handle each wake it queues.':'No launcher waits for you: do not arm a background waiter.'}`;
  const scored=workspaceSettings(store).wake_mode==='scored';
  const idleFlag=scored?'':' --idle-minutes 50';
  const idleHelp=scored?'The workspace speed profile sets the idle interval.':'The 50 minute idle interval keeps the one-hour prompt cache warm.';
  return [
    `You are the ${workspace} worker role ${role}.`,
    `First run sassato context --json ${identity}. Read its STOP status. If notification_progress is invalid, inspect the audit record and do not initialize or advance it. Otherwise use sections.notification_progress[0].cursor as CURSOR when present, preserving existing progress. Read sassato progress show ${identity} for its version. If progress is absent and STOP is not active, retain this initial context's cursor as BOOTSTRAP_CURSOR, never snapshot_cursor or a later context cursor. Before initializing, read the full inbox with sassato inbox ${identity} and relevant task, review, blocker, question and answer records; inspect omitted snapshot items and page any truncated context delta with sassato context --since CURSOR ${identity}. Safely handle or record unresolved pending items in durable task/WIP state; reading context alone is not handling them. Retain the initial bounded cursor even after further reads. Only after this reconciliation succeeds, initialize with sassato progress save --cursor BOOTSTRAP_CURSOR --expect 0 ${identity} and use its cursor as CURSOR. On failure or incomplete handling, leave progress absent and do not start a waiter from a newer cursor.`,
    stopping,
    `Otherwise, BEFORE beginning work or going idle, start exactly one native ${program?.product??program?.title??provider} background tool-task running: sassato wake --since CURSOR${idleFlag} ${identity}. ${idleHelp} Replace CURSOR with the saved notification cursor, never a new context snapshot cursor. If one waiter is already active, keep it instead of creating a duplicate.`,
    'Use the native background tool-task option so its completion wakes this session. Never use a foreground wait, shell &, nohup, or an outer shell loop.',
    'The waiter reports unacknowledged urgent mail, human answers, assigned or resolved blockers, dropped dependencies, assignments or handoffs, newly ready tasks, and review submissions or results; ordinary mail does not wake it.',
    `When notified, read the wake's output: it holds everything to act on (STOP, each entry with its full text, mail still to acknowledge), it has already saved the notification cursor, and it ends with the exact re-arm command. Run sassato show only for an entry it marks as cut. Handle the items; put your writes (notes, replies, one sassato checkpoint save ${identity}) in one command; then, in the same response, re-arm with the printed command, the cursor returned by the wake, not a newer context cursor, adding --ack for the urgent mail you handled (reading alone does not acknowledge it). An item you cannot finish now goes on its task (a note or a block), since the cursor has moved past it. After a restart, read the reviews, replies and blockers sections of sassato context, because the cursor no longer marks what was handled. A quiet wake prints one line: re-arm with it. If the wake says the cursor was NOT saved, read sassato progress show ${identity} before re-arming. On STOP, do not rearm until a human resumes your role.`,
    shared+said,
    reminder,
  ].join('\n');
}
function nativeOptions(options:LaunchOptions):LaunchOptions {
  const result={...options,all:false,terminal:'native' as const};
  delete result.newWindow; delete result.window;
  return result;
}
/** Build one Windows Terminal invocation. A target of 'new' creates a separate window per role. */
export function windowsTerminalArgs(store:Store,plan:LaunchPlan,options:LaunchOptions={},runtime?:LaunchRuntime):string[] {
  check(plan.terminal==='windows-terminal'&&plan.window!==null,'Expected a Windows Terminal launch plan');
  check(plan.status==='ready','Session is already active or launch already dispatched',4);
  const distro=text(options.distro??process.env.WSL_DISTRO_NAME??'','WSL distribution',128);
  // The child supervises one native provider. Terminal-only switches must not reach it.
  const token=Buffer.from(JSON.stringify({db:store.path,workspace:store.workspace,role:plan.role,actor:store.actor,options:nativeOptions(options),runtime})).toString('base64url');
  const module=fileURLToPath(import.meta.url);
  const args=['-w',plan.window,'new-tab','--title',plan.role,'wsl.exe','-d',distro,'--exec',process.execPath,module,'--run-token',token];
  check(args.every(a=>!/[;\r\n\0"]/.test(a)),'Windows Terminal arguments cannot contain semicolons, quotes or control characters');
  return args;
}
function startupRequest(store:Store,role:string):StartupRequest {
  const base=dirname(lockPath(store,role));mkdirSync(base,{recursive:true,mode:0o700});
  const directory=mkdtempSync(join(base,`.startup-${role}-`)),token=randomUUID();
  writeFileSync(join(directory,'request.json'),JSON.stringify({token,parent_pid:process.pid,parent_identity:processIdentity(process.pid)}),{mode:0o600,flag:'wx'});
  return {directory,token};
}
function checkStartup(request:StartupRequest):void {
  const current=JSON.parse(readFileSync(join(request.directory,'request.json'),'utf8'));
  check(current.token===request.token&&current.parent_identity&&processIdentity(current.parent_pid)===current.parent_identity,'Launch request expired or its parent stopped; provider startup cancelled',4);
}
function notifyStartup(runtime:LaunchRuntime|undefined,response:Omit<StartupResponse,'token'>):void {
  const request=runtime?.startup;if(!request||request.responded)return;
  checkStartup(request);
  const temporary=join(request.directory,`response-${request.token}.tmp`);
  writeFileSync(temporary,JSON.stringify({...response,token:request.token}),{mode:0o600,flag:'wx'});
  renameSync(temporary,join(request.directory,'response.json'));request.responded=true;
}
function startedResponse(store:Store,role:string,status:'started'|'already-running',sessionId?:number):Omit<StartupResponse,'token'> {
  const row=sessionId?store.get('SELECT * FROM sessions WHERE workspace_id=? AND id=?',store.ws,sessionId):store.all('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC',store.ws,role).find(row=>sessionState(row)==='running');
  check(row&&sessionState(row)==='running','Provider exited before startup could be confirmed',4);
  return {status,session_id:`S${row.id}`,pid:row.pid,process_start:row.process_start};
}
async function awaitStartup(store:Store,role:string,request:StartupRequest,terminal:ReturnType<typeof spawn>):Promise<StartupResponse> {
  const deadline=Date.now()+startupTimeoutMs;
  while(Date.now()<deadline) {
    if(terminal.exitCode!==null&&terminal.exitCode!==0)throw new Error(`Windows Terminal exited with ${terminal.exitCode} before provider startup. Check wt.exe and the WSL distribution.`);
    const path=join(request.directory,'response.json');
    if(existsSync(path)) {
      const response:StartupResponse=JSON.parse(readFileSync(path,'utf8'));
      check(response.token===request.token,'Invalid terminal startup acknowledgement',4);
      check(response.status!=='failed',response.message??'Provider startup failed in the terminal',4);
      check(response.status==='started'||response.status==='already-running','Unknown terminal startup acknowledgement',4);
      const row=store.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND id=?',store.ws,role,id(response.session_id??'','S'));
      check(row&&row.pid===response.pid&&row.process_start===response.process_start&&sessionState(row)==='running','Provider exited or changed before startup confirmation; inspect the new terminal',4);
      return response;
    }
    await new Promise(resolveDelay=>setTimeout(resolveDelay,50));
  }
  let adopted=false;
  try {
    const lock=readLaunchLock(lockPath(store,role));
    adopted=lock.token===request.token&&lock.phase==='native';
  }catch { /* A missing or unverifiable lock cannot establish adoption. */ }
  const detail=adopted?' A native launcher adopted the reservation and may still be active.':'';
  throw new Error(`No verified startup acknowledgement for ${role} within ${startupTimeoutMs/1000} seconds.${detail} Check the new terminal and sassato sessions before retrying.`);
}
function runtimeEnvironment(store:Store,role:string,parentPath:string):{directory:string;env:NodeJS.ProcessEnv} {
  const directory=mkdtempSync(join(dirname(lockPath(store,role)),`.runtime-${role}-`));
  try{linkCli(directory,['sassato','sas'],parentPath);}
  catch(error){rmSync(directory,{recursive:true,force:true});throw error;}
  return {directory,env:{...launcherEnvironment(),PATH:[directory,dirname(process.execPath),parentPath].join(':'),SASSATO_DB:store.path,SASSATO_WORKSPACE:store.workspace,SASSATO_ROLE:role}};
}
const lockPath=launchLockPath;
function readLaunchLock(path:string):{token?:string;phase?:string;pid?:number;identity?:string} {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    check(stat.isFile()&&stat.size<=64_000,'Unverifiable launch lock; leaving it intact',4);
    let lock;
    try{lock=JSON.parse(readFileSync(fd,'utf8'));}
    catch{check(false,'Unverifiable launch lock; leaving it intact',4);}
    check(lock&&typeof lock==='object'&&!Array.isArray(lock),'Unverifiable launch lock; leaving it intact',4);
    return lock;
  }finally{closeSync(fd);}
}
function finishLaunch(cleanup:()=>void,failed:boolean):void {
  try{cleanup();}
  catch(error){
    if(!failed)throw error;
    // Keep the original launch exception and exit status.
    console.error(`Launch cleanup also failed: ${error instanceof Error?error.message:String(error)}`);
  }
}
// A launch lock records its launcher as boot_id:start. One written before the machine last booted
// cannot belong to a living launcher (a WSL restart ends them all), so it is stale beyond doubt.
// That holds because launch locks sit beside one machine's database (one host, one boot id).
// Anything else stays for a human: unreadable, malformed, or a launcher that died this boot.
const BOOT_IDENTITY=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):\d+$/;
function earlierBootLock(path:string):{pid:number;identity:string}|null {
  if(process.platform!=='linux')return null;
  try {
    const lock=JSON.parse(readFileSync(path,'utf8'));
    const match=typeof lock.identity==='string'?BOOT_IDENTITY.exec(lock.identity):null;
    if(!Number.isInteger(lock.pid)||lock.pid<1||!match)return null;
    const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    return BOOT_IDENTITY.test(`${boot}:0`)&&match[1]!==boot?lock:null;
  } catch {return null;}
}
function lockHeld(path:string,role:string):Error {
  let detail='Another launcher may be active. Use launch-unlock only after checking it has stopped.';
  try {
    const lock=JSON.parse(readFileSync(path,'utf8'));
    if(process.platform==='linux'&&Number.isInteger(lock.pid)&&lock.pid>0&&typeof lock.identity==='string'
      &&(!existsSync(`/proc/${lock.pid}`)||(processIdentity(lock.pid)??lock.identity)!==lock.identity))
      detail=`Its launcher (pid ${lock.pid}) has exited, so it is stale: a human clears it with launch-unlock ${role}.`;
  } catch {}
  return new Error(`Launch lock exists for ${role}. ${detail}`);
}
export function acquireLaunchLock(store:Store,role:string,options:{dispatch?:StartupRequest;adopt?:StartupRequest;managed?:ManagedWatchGrant}={}):()=>void {
  const path=lockPath(store,role),token=options.adopt?.token??options.dispatch?.token??randomUUID(),identity=processIdentity(process.pid);
  // Serialize both acquiring and explicitly removing locks with SQLite's same writer lock.
  // Otherwise two stale-unlock calls could remove a new launcher's replacement lock.
  store.tx(()=>{
    assertWorkAllowed(store,role);
    assertOrdinaryLaunchAllowed(store,role,options.managed);
    check(statSync(store.path).nlink===1,'Hard-linked coordination databases are unsupported for launch admission',4);
    if(options.adopt) {
      checkStartup(options.adopt);
      const request=JSON.parse(readFileSync(join(options.adopt.directory,'request.json'),'utf8'));
      const lock=JSON.parse(readFileSync(path,'utf8'));
      check(lock.token===token && lock.phase==='dispatch' && lock.pid===request.parent_pid && lock.identity===request.parent_identity,
        'Terminal launch reservation is missing, changed or already adopted',4);
      // Transfer to exactly one native child without removing the reservation.
      const temporary=`${path}.${randomUUID()}.tmp`,fd=openSync(temporary,'wx',0o600);
      try{writeFileSync(fd,JSON.stringify({pid:process.pid,identity,token,phase:'native',created_at:lock.created_at}));fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(temporary,path);return;
    }
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    let fd:number;
    try {fd=openSync(path,'wx',0o600);} catch(error) {
      if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
      const stale=earlierBootLock(path);
      if(!stale) throw lockHeld(path,role);
      try {unlinkSync(path);fd=openSync(path,'wx',0o600);} catch {throw lockHeld(path,role);}
      store.event('launch-lock',role,'cleared-after-reboot',{pid:stale.pid,identity:stale.identity});
    }
    try {writeFileSync(fd,JSON.stringify({pid:process.pid,identity,token,phase:options.dispatch?'dispatch':'native',created_at:now()}));fsyncSync(fd);} finally {closeSync(fd);}
  });
  return ()=>store.tx(()=>{
    // Not existsSync: it follows a link, so a dangling one would pass for a released lock.
    const entry=lstatSync(path,{throwIfNoEntry:false});
    if(!entry)return;
    check(entry.isFile(),'Launch lock was externally replaced; leaving the replacement intact',4);
    const lock=readLaunchLock(path);
    check(lock.token===token,'Launch lock was externally replaced; leaving the replacement intact',4);
    if(options.dispatch && (lock.pid!==process.pid || lock.identity!==identity))return;
    check(lock.pid===process.pid && lock.identity===identity,'Only the current launcher can release its reservation',4);
    unlinkSync(path);
  });
}
export function unlockLaunch(store:Store,roles:string[]):{unlocked:string[]} {
  store.requireHuman(true);check(roles.length>0,'Name a role to unlock');
  return store.tx(()=>{
    const unlocked:string[]=[];
    for(const role of roles) {
      store.role(role);const path=lockPath(store,role),entry=lstatSync(path,{throwIfNoEntry:false});
      if(!entry)continue;
      check(entry.isFile(),`Launch lock for ${role} is not a plain file; inspect ${path} manually`,4);
      let lock:{pid?:number;identity?:string};
      try{lock=JSON.parse(readFileSync(path,'utf8'));}catch{throw new Error(`Unreadable launch lock for ${role}; inspect ${path} manually`);}
      check(Number.isInteger(lock.pid)&&!!lock.identity,`Unverifiable lock for ${role}; inspect ${path} manually`,4);
      check(processIdentity(lock.pid!)!==lock.identity,`Launcher for ${role} is still running`,4);
      unlinkSync(path);unlocked.push(role);
      if(store.relay)store.event('launch-lock',role,'unlocked',{pid:lock.pid,identity:lock.identity});
    }
    return {unlocked};
  });
}
// A provider that is only slow to answer under load (a busy machine, a cold disk) is not missing: wait long
// enough for it, since a launch that waits a little longer costs less than a refused one (T1057).
const VERSION_PROBE_MS=30_000,REGISTER_WINDOW_MS=10_000;
function verifyExecutable(plan:LaunchPlan,env:NodeJS.ProcessEnv):void {
  const executable=plan.executable;
  const result=spawnSync(executable,['--version'],{encoding:'utf8',timeout:VERSION_PROBE_MS,killSignal:'SIGKILL',stdio:['ignore','pipe','pipe'],shell:false,env});
  check(!result.error&&result.status===0,`Cannot run ${executable}. Install it or use launch --dry-run. ${result.error?.message??''}`,3);
  // Any version from the program's floor up starts, silently; an older one is refused (T664, T1193).
  programOf(plan.provider)?.checkVersion?.(String(result.stdout));
  verifyOptions(plan,executable,env);
}
const usesNewerOptions=({provider,args}:Pick<LaunchPlan,'provider'|'args'>)=>!!programOf(provider)?.newerOptions?.some(option=>args.includes(option));
/**
 * A supervised start's final arguments, with the effort decided for it, against its recorded program (T4624):
 * one that does not take an option is refused before the start is begun or the predecessor signalled.
 */
export function verifySupervisedOptions(configuration:{provider?:unknown;executable?:unknown;argv_template?:unknown;model?:unknown;effort?:unknown},effort:string|null|undefined):void {
  const provider=String(configuration.provider),args=withEffort(provider,(configuration.argv_template??[]) as string[],effort??null,configuration);
  verifyOptions({provider,args},String(configuration.executable),process.env);
}
/** A program that does not list an option the launch passes would not run what was asked (T4624). */
function verifyOptions(plan:Pick<LaunchPlan,'provider'|'args'>,executable:string,env:NodeJS.ProcessEnv,helps?:Map<string,string>):void {
  if(!usesNewerOptions(plan))return;
  const program=programOf(plan.provider)!;
  const known=helps?.get(executable);
  if(known!==undefined){program.checkOptions?.(known,plan.args);return;}
  const help=spawnSync(executable,['--help'],{encoding:'utf8',timeout:VERSION_PROBE_MS,killSignal:'SIGKILL',stdio:['ignore','pipe','pipe'],shell:false,env:{...env,NO_COLOR:'1',FORCE_COLOR:'0'}});
  check(!help.error&&help.status===0,`Cannot read the options of ${executable}. ${help.error?.message??String(help.stderr??'').trim().slice(0,300)}`,3);
  helps?.set(executable,String(help.stdout));
  program.checkOptions?.(String(help.stdout),plan.args);
}
/** The file of a program, refused where providerProcess could not tell its sessions from other processes. */
export function recognisedProgram(provider:string,program:SessionProgram):string {
  const executable=realpathSync(resolveExecutable(program.command,true)),file=basename(executable);
  const script=()=>{const fd=openSync(executable,'r');try{const head=Buffer.alloc(2);readSync(fd,head,0,2,0);return head.toString()==='#!';}finally{closeSync(fd);}};
  check(file.replace(/\.(?:js|mjs|cjs|exe)$/,'')===provider||program.command===provider&&(versionName.test(file)||script()),`${program.command} leads to ${executable}: its sessions would not be recognised. Give that file the name ${provider}`,4);
  return executable;
}
/** Asks a program its version, which every start needs. */
export function checkProgram(provider:string,program:SessionProgram):{executable:string;version:string;supervised:boolean} {
  const executable=recognisedProgram(provider,program);
  const result=spawnSync(executable,['--version'],{encoding:'utf8',timeout:VERSION_PROBE_MS,killSignal:'SIGKILL',stdio:['ignore','pipe','pipe'],shell:false});
  check(!result.error&&result.status===0&&result.stdout.trim(),`${executable} --version does not print a version`,4);
  program.checkVersion?.(result.stdout);
  return {executable,version:result.stdout.trim().slice(0,200),supervised:canBeWoken(program)};
}
async function terminateUnconfirmed(child:ReturnType<typeof spawn>,exited:Promise<unknown>):Promise<void> {
  child.kill('SIGTERM');
  let timer:ReturnType<typeof setTimeout>|undefined;
  const gone=await Promise.race([exited.then(()=>true),new Promise<boolean>(resolveDelay=>{timer=setTimeout(()=>resolveDelay(false),500);})]);
  if(timer)clearTimeout(timer);
  if(!gone){child.kill('SIGKILL');await exited;}
}
async function runNative(store:Store,plan:LaunchPlan,options:LaunchOptions,runtime?:LaunchRuntime):Promise<void> {
  check(store.path!==':memory:','Launching requires a persistent database');
  check(process.platform==='linux','Verified native launch currently requires Linux/WSL. On other systems, launch the provider manually and run sassato context.',3);
  const release=acquireLaunchLock(store,plan.role,{adopt:runtime?.startup});
  let environment:ReturnType<typeof runtimeEnvironment>|undefined,failed=false;
  try {
    check(!plan.stopFile||!existsSync(plan.stopFile),`Stop signal exists at ${plan.stopFile}; leave it intact until the operator clears it`,4);
    // Re-plan inside the role lock: two concurrent launchers cannot both pass this check.
    const fresh=planLaunch(store,[plan.role],nativeOptions(options))[0];
    // A fresh conversation gets its ID here where its program takes one, so the registration records it and a later
    // --resume finds it. Only this spawn gets it: previews and templates stay without.
    const program=programFor(store,fresh.provider);
    if(program?.begin&&fresh.mode==='fresh'){fresh.sessionId=randomUUID();fresh.args.unshift(...program.begin(fresh.sessionId));}
    if(fresh.status==='already-running') {plan.status='already-running';notifyStartup(runtime,startedResponse(store,plan.role,'already-running'));return;}
    // The role as it is under the lock: a model changed since the preview is checked again (T4624).
    check(!fresh.effective?.problems.length,fresh.effective?.problems.join(' ')??'',4);
    if(runtime?.startup)checkStartup(runtime.startup);
    check(!runtime||runtime.provider===fresh.provider,'Provider configuration changed during launch; retry the preview',4);
    fresh.executable=resolveExecutable(runtime?.executable??fresh.executable,true);plan.executable=fresh.executable;
    environment=runtimeEnvironment(store,plan.role,runtime?.path??process.env.PATH??'');
    verifyExecutable(fresh,environment.env);
    const child=store.tx(()=>{
      assertWorkAllowed(store,fresh.role);
      assertOrdinaryLaunchAllowed(store,fresh.role);
      if(runtime?.startup)checkStartup(runtime.startup);
      if(store.relay)store.event('launch',fresh.role,'requested',{terminal:'native'});
      return spawn(fresh.executable,fresh.args,{cwd:fresh.cwd,stdio:'inherit',shell:false,env:{...environment!.env,...program?.environment?.(fresh.args)}});
    });
    const exited=new Promise<{code:number|null;error?:Error}>(resolveExit=>{
      child.once('exit',code=>resolveExit({code}));child.once('error',error=>resolveExit({code:null,error}));
    });
    await new Promise<void>((resolveSpawn,reject)=>{child.once('spawn',()=>resolveSpawn());child.once('error',reject);});
    const onInterrupt=()=>{child.kill('SIGINT');},onTerminate=()=>{child.kill('SIGTERM');};
    process.on('SIGINT',onInterrupt);process.on('SIGTERM',onTerminate);
    let registered:number|undefined;
    try {
      // spawn fires before a script's interpreter has necessarily finished exec, and under load that can
      // take seconds (T1057). Only register a provider-verified process, retrying that one refusal for a
      // bounded time and noticing immediate exits; any other error ends the attempts at once.
      let registrationError:unknown;const registerBy=performance.now()+REGISTER_WINDOW_MS;
      for(let attempt=0;(attempt===0||performance.now()<registerBy)&&child.exitCode===null&&child.signalCode===null;attempt++) {
        const previousActor=store.actor;store.actor=fresh.role;
        try {
          registered=store.tx(()=>{
            const current=store.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL',store.ws,fresh.role);
            const external=current&&current.pid===child.pid&&current.provider===fresh.provider&&current.external_id ? String(current.external_id) : fresh.sessionId??undefined;
            return id(registerSession(store,{provider:fresh.provider,external_id:external,pid:child.pid,replace:true}).id,'S');
          });
          break;
        }catch(error){registrationError=error;if(!(error instanceof Error&&error.message===UNVERIFIED_PROVIDER))break;}
        finally{store.actor=previousActor;}
        await new Promise(resolveDelay=>setTimeout(resolveDelay,20));
      }
      if(!registered&&child.exitCode===null&&child.signalCode===null) {
        await terminateUnconfirmed(child,exited);
        throw registrationError??new Error('Could not register the newly started provider');
      }
      if(registered) {
        plan.runtimeSessionId=`S${registered}`;plan.pid=child.pid;
        try {if(runtime?.startup)notifyStartup(runtime,startedResponse(store,plan.role,'started',registered));}
        catch(error) {
          await terminateUnconfirmed(child,exited);
          throw error;
        }
      }
      const result=await exited;
      if(registered) store.tx(()=>{
        // SessionStart may replace the row after /clear. End only this child's currently
        // registered row, using PID plus fingerprint so no successor process can be touched.
        const row=store.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL',store.ws,fresh.role);
        const original=store.get('SELECT process_start FROM sessions WHERE workspace_id=? AND id=?',store.ws,registered!);
        if(row&&row.pid===child.pid&&row.process_start===original?.process_start) {
          store.run('UPDATE sessions SET ended_at=?,last_seen_at=? WHERE workspace_id=? AND id=?',now(),now(),store.ws,row.id);
          store.event('session',`S${row.id}`,'launcher-exited',{role:fresh.role,exit_code:result.code});
        }
      });
      plan.status='exited';
      check(!result.error&&result.code===0,`${fresh.provider} exited with ${result.code??'a signal'}. The role's work is intact; check its saved session or use --fresh.`,4);
    }finally{process.off('SIGINT',onInterrupt);process.off('SIGTERM',onTerminate);}
  }catch(error){failed=true;throw error;}
  finally {
    finishLaunch(()=>{
      try{if(environment)rmSync(environment.directory,{recursive:true,force:true});}
      finally{release();}
    },failed);
  }
}
export function geminiReview(store:Store, role:string, file:string, digest:string, live=false, grant?:string) {
  return launchGeminiReview(store, role, file, digest, acquireLaunchLock, live, grant);
}
export async function launch(store:Store,roles:string[],options:LaunchOptions={}):Promise<LaunchPlan[]> {return launchInternal(store,roles,options);}
async function launchInternal(store:Store,roles:string[],options:LaunchOptions,runtime?:LaunchRuntime):Promise<LaunchPlan[]> {
  const plans=planLaunch(store,roles,options);
  if(options.dryRun)return plans;
  store.requireHuman(true);
  // Before anything starts (T4624): a STOP first, then no role of the launch may leave its model to its program
  // or pass an option its program does not take. Each role's own start checks them again.
  for(const plan of plans) if(plan.status!=='already-running') {
    check(!plan.stopFile||!existsSync(plan.stopFile),`Stop signal exists at ${plan.stopFile}; the launcher never removes it`,4);
    check(!plan.effective?.problems.length,plan.effective?.problems.join(' ')??'',4);
  }
  // Under the launcher's own PATH; a provider changed since the preview is left to the role's start, which refuses it.
  const helps=new Map<string,string>();
  for(const plan of plans) if(plan.status!=='already-running'&&usesNewerOptions(plan)&&(!runtime||runtime.provider===plan.provider))
    verifyOptions(plan,resolveExecutable(runtime?.executable??plan.executable,true),{...process.env,PATH:runtime?.path??process.env.PATH},helps);
  for(const plan of plans) {
    if(plan.status==='already-running'){notifyStartup(runtime,startedResponse(store,plan.role,'already-running'));continue;}
    check(!plan.stopFile||!existsSync(plan.stopFile),`Stop signal exists at ${plan.stopFile}; the launcher never removes it`,4);
    if(plan.terminal==='native') await runNative(store,plan,options,runtime);
    else {
      check(process.platform==='linux'&&!!process.env.WSL_DISTRO_NAME,'Windows Terminal launch must run inside WSL',3);
      plan.executable=resolveExecutable(plan.executable,true);
      const startup=startupRequest(store,plan.role);
      let release:(()=>void)|undefined,failed=false;
      try {
        // Reserve before dispatch, not only when the terminal's native child starts.
        release=acquireLaunchLock(store,plan.role,{dispatch:startup});
        // Transport a resolved provider and the caller's PATH through an encoded payload.
        // wsl.exe --exec need not load a login shell and no path becomes shell source.
        const childRuntime:LaunchRuntime={provider:plan.provider,executable:plan.executable,path:process.env.PATH??'',startup};
        const args=windowsTerminalArgs(store,plan,options,childRuntime);
        const child=store.tx(()=>{
          assertWorkAllowed(store,plan.role);
          assertOrdinaryLaunchAllowed(store,plan.role);
          checkStartup(startup);
          if(store.relay)store.event('launch',plan.role,'requested',{terminal:'windows-terminal'});
          return spawn('wt.exe',args,{stdio:'ignore',shell:false});
        });
        await new Promise<void>((res,rej)=>{child.once('spawn',()=>res());child.once('error',rej);});
        child.unref();
        const response=await awaitStartup(store,plan.role,startup,child);
        plan.status=response.status as 'started'|'already-running';plan.runtimeSessionId=response.session_id;plan.pid=response.pid;
      }catch(error){failed=true;throw error;}
      finally {
        finishLaunch(()=>{
          try{release?.();}
          finally{rmSync(startup.directory,{recursive:true,force:true});}
        },failed);
      }
    }
  }
  return plans;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--run-token') {
  let store:Store|undefined,runtime:LaunchRuntime|undefined;
  try {
    check(process.argv[3]?.length<=64_000,'Invalid launch payload');
    const payload=JSON.parse(Buffer.from(process.argv[3],'base64url').toString('utf8'));
    const db=text(payload.db,'database'),workspace=name(payload.workspace),role=name(payload.role),candidate:LaunchRuntime=payload.runtime;
    check(candidate&&typeof candidate.provider==='string'&&isAbsolute(candidate.executable),'Missing resolved provider in terminal launch payload');
    check(typeof candidate.path==='string'&&candidate.path.length<=32_000&&!candidate.path.includes('\0'),'Invalid launch PATH');
    const startup=candidate.startup;
    check(startup&&uuid.test(startup.token)&&dirname(resolve(startup.directory))===launchDirectory(db,workspace)&&basename(startup.directory).startsWith(`.startup-${role}-`),'Invalid startup acknowledgement path');
    runtime=candidate;checkStartup(startup);process.env.PATH=runtime.path;
    store=new Store(db,name(payload.actor));store.use(workspace);
    await launchInternal(store,[role],nativeOptions({...payload.options,dryRun:false}),runtime);
  }catch(error){
    const message=error instanceof Error?error.message:'Launch failed';
    try{notifyStartup(runtime,{status:'failed',message});}catch { /* Parent already exited or timed out. */ }
    console.error(message);process.exitCode=2;
  }finally{store?.close();}
}
