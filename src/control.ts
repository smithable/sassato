import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store, type Row } from './storage.js';
import { check, id, name, now, text } from './errors.js';
import { processIdentity, sessionState } from './coordination.js';
import { workspaceSettings } from './workspace-settings.js';
import { launchLockPath } from './launch-admission.js';

export type StopState = 'acknowledged' | 'exited' | 'inactive' | 'waiting';
export interface StopRequest {
  id: string;
  workspace_id: number;
  role: string;
  requested_at: string;
  requested_by: string;
  acknowledged_at: string | null;
  cleared_at: string | null;
  state: StopState;
  session_id: string | null;
  session_state: ReturnType<typeof sessionState> | null;
  pid: number | null;
  process_start: string | null;
  pending_work: number;
  launcher_pending: boolean;
}
export interface SelectionOptions { all?: boolean }
function selectedRoles(s: Store, selected: string[], options: SelectionOptions, requesting: boolean): string[] {
  check(!(options.all && selected.length), 'Choose named roles or --all');
  const selectedNames = selected.length ? selected.map(name) : requesting
    ? s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name",s.ws).map(r=>r.name as string)
    : s.all('SELECT role FROM stop_requests WHERE workspace_id=? AND cleared_at IS NULL ORDER BY role',s.ws).map(r=>r.role as string);
  check(new Set(selectedNames).size === selectedNames.length, 'A role was selected twice');
  for (const role of selectedNames) {
    const config = s.role(role);
    if (requesting) check(config.kind === 'agent', `Stop requests apply to agent roles, not ${role}`);
  }
  return selectedNames;
}
/** `unreadable`: what a lock that cannot be read or checked counts as; true for the stop views (never imply inactivity), false for the stall warning (T2474: a corrupt lock is no watch). */
export function pendingLauncher(s: Store, role: string, unreadable = true): boolean {
  if (s.path === ':memory:') return false;
  const path = launchLockPath(s,role);
  let lock: {pid?: unknown; identity?: unknown};
  try { lock = JSON.parse(readFileSync(path,'utf8')); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' && unreadable; }
  // A launcher owns this lock before spawning and until cleanup. Its provider may not yet
  // be in the session registry, so unreadable/unverifiable locks must not imply inactivity.
  if (!lock || !Number.isSafeInteger(lock.pid) || Number(lock.pid) < 1 || Number(lock.pid) > 2**31-1 ||
      typeof lock.identity !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$/i.test(lock.identity)) return unreadable;
  const pid = Number(lock.pid), identity = processIdentity(pid);
  if (identity) return identity === lock.identity;
  // Identity unreadable: a live pid may be a reused one, so it is unverified like an unreadable lock.
  try { process.kill(pid,0); return unreadable; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' && unreadable; }
}
function view(s: Store, row: Row): StopRequest {
  const history = s.all('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC',s.ws,row.role);
  const evaluated = history.map(session => ({session,state:sessionState(session)}));
  // A newer exit record must not hide an older provider that still runs. Historical ended
  // no-PID hints are not exit evidence, but need not block a later verified session's exit.
  const running = evaluated.find(entry => entry.state === 'running');
  const uncertain = evaluated.find(entry => entry.state === 'unknown' && (!entry.session.ended_at || (entry.session.pid && entry.session.process_start)));
  const selected = running ?? uncertain ?? evaluated[0];
  const session = selected?.session;
  const currentState = selected?.state ?? null;
  const pending = Number(s.get("SELECT count(*) AS n FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','blocked','review')",s.ws,row.role)!.n);
  // An end marker alone does not prove exit: an identified PID must be verified gone/reused.
  const verifiedExit = !!session?.pid && !!session?.process_start && (currentState === 'stale' || currentState === 'ended');
  const launcherPending = pendingLauncher(s,row.role);
  // Tasks survive sessions and are not evidence of a running worker. Unknown
  // registrations still require acknowledgement or verified exit.
  const state: StopState = row.acknowledged_at ? 'acknowledged' : launcherPending ? 'waiting' : verifiedExit ? 'exited' : !session ? 'inactive' : 'waiting';
  return {
    id:`R${row.id}`,workspace_id:row.workspace_id,role:row.role,requested_at:row.requested_at,requested_by:row.requested_by,
    acknowledged_at:row.acknowledged_at,cleared_at:row.cleared_at,state,
    session_id:session ? `S${session.id}` : null,session_state:currentState,
    pid:session?.pid ?? null,process_start:session?.process_start ?? null,pending_work:pending,launcher_pending:launcherPending
  };
}
/** Request a durable cooperative checkpoint. Repeating an active request preserves its generation. */
export function requestStop(s: Store, selected: string[] = [], options: SelectionOptions = {}): StopRequest[] {
  return s.tx(() => {
    const actor = s.requireHuman(), roles = selectedRoles(s,selected,options,true), at = now();
    return roles.map(role => {
      const existing = s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,role);
      if (existing) return view(s,existing);
      const n = s.run('INSERT INTO stop_requests(workspace_id,role,requested_at,requested_by) VALUES(?,?,?,?)',s.ws,role,at,actor).lastInsertRowid;
      s.event('stop',`R${n}`,'requested',{role});
      return view(s,s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND id=?',s.ws,n)!);
    });
  });
}
/** Active requests only. A missing captured request ID means it was cleared, not acknowledged. */
export function stopStatus(s: Store, selected: string[] = []): StopRequest[] {
  return s.snapshot(() => {
    const roles = selectedRoles(s,selected,{},false);
    return roles.flatMap(role => {
      const row = s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,role);
      return row ? [view(s,row)] : [];
    });
  });
}
/** T2967 L9: a stop file the caller names adds to the workspace's own; it never replaces it. */
export function stopFilesOf(given:string|null|undefined,configured:string|null|undefined):string[] {
  return [...new Set([given,configured].filter((path):path is string=>typeof path==='string'&&path!=='').map(path=>resolve(path)))];
}
/** Scriptable stop intent includes acknowledged requests until a human resumes work. */
export function activeStop(s:Store,selected:string[]=[],stopFile?:string):boolean {
  const active=stopStatus(s,selected).length>0;
  if(active)return true;
  let failure:unknown;
  for(const path of stopFilesOf(stopFile,workspaceSettings(s).stop_file))try{statSync(text(path,'stop file',4096));return true;}catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')failure??=error;
  }
  if(failure)throw failure;
  return false;
}
/** A role confirms it has saved a resumable checkpoint; it must name this exact active generation. */
export function acknowledgeStop(s: Store, requestId: string): StopRequest {
  const requestNumber = id(requestId,'R');
  return s.tx(() => {
    const actor = s.requireActor();
    const request = s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND id=? AND cleared_at IS NULL',s.ws,requestNumber);
    check(request, 'Stop request is absent, cleared or belongs to another workspace',4);
    check(request.role === actor, 'Only the requested role may acknowledge its stop',3);
    if (!request.acknowledged_at) {
      const at = now();
      s.run('UPDATE stop_requests SET acknowledged_at=? WHERE workspace_id=? AND id=?',at,s.ws,requestNumber);
      s.event('stop',requestId,'acknowledged',{role:actor});
    }
    return view(s,s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND id=?',s.ws,requestNumber)!);
  });
}
/** Use the requester's role when the stop was ordered, even if the role later changed kind. */
function agentStop(s: Store, request: Row): boolean {
  const requestId = `R${request.id}`;
  const order = s.get("SELECT id FROM events_all WHERE workspace_id=? AND entity='stop' AND entity_id=? AND action='requested' LIMIT 1",s.ws,requestId);
  const boundary = order ? 'id>?' : 'created_at>=?';
  const change = s.get(`SELECT created_at, json_extract(detail,'$.before.kind') AS previous_kind
    FROM events_all WHERE workspace_id=? AND entity='role' AND entity_id=? AND action='updated' AND ${boundary}
    AND json_extract(detail,'$.before.kind') IS NOT json_extract(detail,'$.after.kind') ORDER BY id LIMIT 1`,
    s.ws,request.requested_by,order?.id ?? request.requested_at);
  // A raw request with no audit event cannot be ordered against a role change in the same millisecond.
  if (!order && change?.created_at === request.requested_at) return false;
  return (change ? change.previous_kind : s.role(request.requested_by).kind) === 'agent';
}

/** Clear stop intent without starting a provider or changing its tasks. */
export function resumeWork(s: Store, selected: string[] = [], options: SelectionOptions = {}): StopRequest[] {
  return s.tx(() => {
    s.requireHuman(true);
    const roles = selectedRoles(s,selected,options,false);
    const requests = roles.map(role => s.get('SELECT * FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,role))
      .filter(request => request !== undefined);
    if (s.relay) {
      const protectedStops = requests.filter(request => !agentStop(s,request));
      const approval = s.approvedRelay();
      if (approval?.stop) check(requests.length === 1 && `R${requests[0].id}` === approval.stop, 'The stop changed after the approval was reserved', 4);
      const named = new Set(approval?.words.match(/\bR[1-9][0-9]*\b/g) ?? []);
      const needsApproval = protectedStops.filter(request => approval?.human !== request.requested_by || !named.has(`R${request.id}`));
      check(!needsApproval.length, `Only a human at their own terminal or their relay with an approval naming the stop may clear these stop requests: ${needsApproval.map(request => `R${request.id} (${request.role}, requested by ${request.requested_by})`).join(', ')}`,3);
    }
    const at = now();
    return requests.map(request => {
      s.run('UPDATE stop_requests SET cleared_at=? WHERE workspace_id=? AND id=?',at,s.ws,request.id);
      s.event('stop',`R${request.id}`,'cleared',{role:request.role});
      return view(s,{...request,cleared_at:at});
    });
  });
}
/** Call inside the transaction that claims/launches new work so a stop cannot race the check. */
export function assertWorkAllowed(s: Store, role: string): void {
  const target = name(role);s.role(target);
  const request = s.get('SELECT id FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,target);
  check(!request, `Stop requested for ${target}${request ? ` (R${request.id})` : ''}; save current work and wait for a human to resume it`,4);
}
