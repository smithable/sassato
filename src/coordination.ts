import { noticeBody } from './supervisor-notices.js';
import { askerRoles } from './supervisor-policy.js';
import { refusalTo } from './handover-route.js';
import { unhandledMail, UNHANDLED_HOURS } from './forgotten.js';
import { holdContext } from './install-hold.js';
import { supersededBy } from './supersede.js';
import { guardWords, guardedFacts, guardReason } from './fact-guards.js';
import { HELD_WORDS, factSource, markWork, openTopicsOf } from './words.js';
import { messageIsNow } from './wait-digest.js';
import { contextDelta,contextLine,paceRow,remainingContextEvents } from './context-brief.js';
import { ruleBrief } from './rules.js';
import { roleNotesPointer } from './role-notes.js';
import { handoversText } from './handover-lines.js';
import { accessSync, constants, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Store, type Row } from './storage.js';
import { AppError, check, id, integer, name, now, text } from './errors.js';
import { workspaceSettings } from './workspace-settings.js';
import { usagePaceContext } from './usage-advisory.js';
import { isRelay } from './said.js';
import { feedbackSummary } from './feedback.js';
import { getCheckpoint } from './checkpoints.js';
import { aged, human } from './tasks.js';
import { topicCounts } from './topics.js';
import { getNotificationProgress } from './notification-progress.js';
import { delayText, TASK_DUE_SQL } from './task-readiness.js';
import { normalizeOption, ROLE_OPTION_KEYS, validateRoleOptions, type RoleOptions } from './role-options.js';
import { closesLine } from './close-confirm.js';
import { levelSql, toPlaceText } from './level-gate.js';
import { acknowledgeClaim, claimKindMail, claimsFor, claimsOf, confirmDelivered, kindOf, kindPool, sweepOwn, visibleReceipt } from './kind-mail.js';
import { isKind, kindValue } from './kinds.js';

function optionalText(value: string | null | undefined, label: string, max = 2_000): string | null {
  if (value === undefined || value === null || value === '') return null;
  return text(value, label, max);
}
function date(value: string, label: string): string {
  check(/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) && Number.isFinite(Date.parse(value)), `${label} must be an ISO date or timestamp`);
  const normalized = new Date(value).toISOString();
  check(normalized.slice(0,10) === value.slice(0,10), `${label} must be a valid UTC calendar date`);
  return normalized;
}
function limit(value: number | undefined, fallback = 20): number { return integer(value ?? fallback, 'limit', 1, 100); }
function publicMessage(row: Row, immediate=false): Row { return { ...row, urgency:row.urgency??(row.urgent?5:row.reply?3:1), now:immediate, urgent:Boolean(row.urgent), reply:Boolean(row.reply), id: `M${row.id}`, task_id: row.task_id === null ? null : `T${row.task_id}` }; }
function publicFact({ words, ...row }: Row): Row { return { ...row, ...(words ? { words: true } : {}), id: `F${row.id}`, expired: factExpired(row), guards: row.guards ? JSON.parse(row.guards) as string[] : [] }; }
// A fact's expiry (T1415): a date alone means the end of that day in UTC; shown as the date when it is one.
export const factExpired = (row: Row, at = now()): boolean => Boolean(row.expires_at && row.expires_at < at);
export const factUntil = (expiresAt: string | null | undefined): string | null => !expiresAt ? null : expiresAt.endsWith('T23:59:59.999Z') ? expiresAt.slice(0,10) : expiresAt;
function expiry(value: string, at: string): string | null {
  if (value === 'none') return null;
  const until = date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value,'--expires');
  check(until >= at,'--expires is in the past: give a later date, or none');
  return until;
}
function externalId(value: string | undefined): string | null {
  if (value === undefined) return null;
  check(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(value), 'Session id must be 1–200 letters, digits, dots, underscores, colons or hyphens');
  return value;
}

export function roles(s: Store): Row[] { return s.all(`SELECT * FROM roles WHERE workspace_id=? AND NOT EXISTS (
  SELECT 1 FROM role_principals p JOIN principal_releases r USING(principal_id)
  WHERE p.workspace_id=roles.workspace_id AND p.role_key=roles.name) ORDER BY name`, s.ws); }
export interface RoleInput extends RoleOptions { kind?: 'human' | 'agent'; provider?: string | null; model?: string | null; working_dir?: string | null; viewer?: boolean }
export function setRole(s: Store, roleName: string, input: RoleInput): Row {
  const role = name(roleName), actor = s.requireActor();
  return s.tx(() => {
    const old = s.get('SELECT * FROM roles WHERE workspace_id=? AND name=?', s.ws, role);
    if (actor !== role || !old || (input.kind !== undefined && input.kind !== old.kind)) s.requireHuman();
    const kind = input.kind ?? old?.kind ?? 'agent';
    check(kind === 'human' || kind === 'agent', 'Role kind must be human or agent');
    // A viewer (T2496) is made by a human, as a new role, and never changes into another kind or back: it reads, it never writes.
    if (input.viewer !== undefined || old?.viewer) {
      s.requireHuman();
      check(input.viewer === undefined || input.viewer === true, 'A viewer role cannot be changed; make a new role', 3);
      check(!old || old.viewer, `A viewer is a new role; ${role} exists and is not one`, 3);
      check(kind === 'agent' && input.provider == null && input.model == null && input.working_dir == null && ROLE_OPTION_KEYS.every(key => input[key] == null), 'A viewer takes no provider, model, directory or launch option', 3);
    }
    if (old?.kind === 'human' && kind !== 'human') {
      check(workspaceSettings(s).default_human!==role,'Change the workspace default human before demoting this role',3);
      check(s.get("SELECT count(*) AS n FROM roles WHERE workspace_id=? AND kind='human'",s.ws)!.n > 1, 'The last human role must remain human',3);
      const work = s.get("SELECT id FROM tasks WHERE workspace_id=? AND human_only=1 AND status NOT IN ('done','dropped') AND (owner=? OR for_role=?) LIMIT 1",s.ws,role,role);
      const waiting = s.get("SELECT id FROM blockers WHERE workspace_id=? AND kind='human' AND waiting_on=? AND status='open' LIMIT 1",s.ws,role);
      check(!work && !waiting, 'Resolve or reassign pending human work before changing this role to an agent',3);
    }
    const provider = input.provider === undefined ? old?.provider ?? null : optionalText(input.provider, 'provider', 40);
    if (provider !== null) name(provider);
    const model = input.model === undefined ? old?.model ?? null : optionalText(normalizeOption(input.model), 'model', 200);
    const launchOptions = Object.fromEntries(ROLE_OPTION_KEYS.map(key => [key,input[key] === undefined ? old?.[key] ?? null : normalizeOption(input[key]) ?? null]));
    for (const key of ['permission_mode','sandbox_mode','approval_policy'] as const) {
      if (launchOptions[key] !== (old?.[key] ?? null)) s.requireHuman();
    }
    validateRoleOptions(provider,launchOptions);
    let workingDir = input.working_dir === undefined ? old?.working_dir ?? null : optionalText(input.working_dir, 'working directory', 4_096);
    if (workingDir !== null) { workingDir = realpathSync(workingDir); check(statSync(workingDir).isDirectory(), 'Working directory must be a directory'); }
    s.run('INSERT INTO roles(workspace_id,name,kind,provider,model,working_dir,reasoning_effort,permission_mode,sandbox_mode,approval_policy) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,name) DO UPDATE SET kind=excluded.kind,provider=excluded.provider,model=excluded.model,working_dir=excluded.working_dir,reasoning_effort=excluded.reasoning_effort,permission_mode=excluded.permission_mode,sandbox_mode=excluded.sandbox_mode,approval_policy=excluded.approval_policy', s.ws,role,kind,provider,model,workingDir,launchOptions.reasoning_effort,launchOptions.permission_mode,launchOptions.sandbox_mode,launchOptions.approval_policy);
    if (input.viewer) s.run('UPDATE roles SET viewer=1 WHERE workspace_id=? AND name=?', s.ws, role);
    const result = s.role(role); s.event('role',role,old ? 'updated' : 'created',{ before: old ?? null, after: result }); return result;
  });
}
export function setUsage(s: Store, usage: string, until?: string): Row {
  const actor = s.requireActor(), value = optionalText(usage, 'usage state');
  const expires = until ? date(until, 'usage until') : null;
  return s.tx(() => {
    s.run('UPDATE roles SET usage=?,usage_until=? WHERE workspace_id=? AND name=?',value,expires,s.ws,actor);
    s.event('role',actor,'usage',{ usage: value, until: expires }); return s.role(actor);
  });
}

/** A recorded start, `boot id:ticks`; its boot id, or null when it is not well formed. */
export const bootOf = (start: unknown) => typeof start === 'string' ? /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):\d+$/.exec(start)?.[1] ?? null : null;
/** Linux process start time plus boot identity: PID reuse and reboots cannot impersonate an old process. */
export function processIdentity(pid: number): string | null {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`,'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X') return null;
    const start = fields[19];
    if (!/^\d+$/.test(start)) return null;
    return `${readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()}:${start}`;
  } catch { return null; }
}
/** The provider's launcher as found first on this process's PATH, with its links resolved; null when absent. */
function launcherPath(provider: string): string | null {
  for (const directory of (process.env.PATH ?? '').split(':')) {
    if (!directory) continue;
    try { const candidate = resolve(directory,provider); accessSync(candidate,constants.X_OK); if (statSync(candidate).isFile()) return realpathSync(candidate); }
    catch { /* Try the next PATH entry. */ }
  }
  return null;
}
const versionName = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
export function providerProcess(pid: number, provider: string): boolean {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0').filter(Boolean);
    // Node-based wrappers may place their executable script in argv[1]. No substring matches.
    if (args.slice(0,2).some(arg => {
      const executable = basename(arg).replace(/\.(?:js|mjs|cjs|exe)$/,'');
      return executable === provider || (provider === 'codex' && executable === 'codex-cli');
    })) return true;
    // A native install runs as the file its launcher links to (Claude Code: ~/.local/bin/claude -> versions/2.1.327),
    // so argv[0] is that file's name. Accept the process's executable when it is the launcher's own file (same device
    // and inode), or a version-named file beside it (the launcher moved to a newer version while this process runs). Whole paths only.
    // The launcher must resolve to the provider's own file, never a shared runtime such as node.
    const launcher = launcherPath(provider);
    if (launcher === null || !(basename(launcher) === provider || versionName.test(basename(launcher)))) return false;
    const running = statSync(`/proc/${pid}/exe`,{ bigint: true });
    const same = (path: string): boolean => { const file = statSync(path,{ bigint: true }); return file.dev === running.dev && file.ino === running.ino; };
    if (same(launcher)) return true;
    // A replaced or deleted file reads as '<path> (deleted)' and fails the name test: fail closed. The sibling is
    // compared as a file in the launcher's folder here, so another mount namespace's same-named path does not count.
    const name = basename(readlinkSync(`/proc/${pid}/exe`));
    return versionName.test(basename(launcher)) && versionName.test(name) && same(join(dirname(launcher),name));
  } catch { return false; }
}
export function sessionState(row: Row): 'ended' | 'running' | 'stale' | 'unknown' {
  // Registry end is intent, not proof of process exit (SessionEnd can run before exit).
  if (!row.pid || !row.process_start) return row.ended_at ? 'ended' : 'unknown';
  const fingerprint = processIdentity(Number(row.pid));
  if (!fingerprint) {
    try { process.kill(Number(row.pid),0); return 'unknown'; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? (row.ended_at ? 'ended' : 'stale') : 'unknown'; }
  }
  if (fingerprint !== row.process_start) return row.ended_at ? 'ended' : 'stale';
  return providerProcess(Number(row.pid),row.provider) ? 'running' : 'unknown';
}
export function sessions(s: Store): Row[] {
  return s.all('SELECT x.* FROM sessions x WHERE x.workspace_id=? AND x.id=(SELECT max(y.id) FROM sessions y WHERE y.workspace_id=x.workspace_id AND y.role=x.role) ORDER BY x.role',s.ws).map(row => ({ ...row, id: `S${row.id}`, state: sessionState(row), heartbeat_stale: Date.now()-Date.parse(row.last_seen_at) > 15*60_000 }));
}
// A process that is not (yet) the provider: a launcher retries this one refusal while its child execs.
export const UNVERIFIED_PROVIDER = 'PID is not a verifiable running process for this provider';
export interface SessionInput { provider: string; external_id?: string; pid?: number; replace?: boolean }
export function registerSession(s: Store, input: SessionInput): Row {
  const actor = s.requireActor(), provider = name(input.provider), external = externalId(input.external_id);
  const pid = input.pid === undefined ? null : integer(input.pid,'pid',1,2**31-1);
  const fingerprint = pid === null ? null : processIdentity(pid);
  if (pid !== null) check(fingerprint && providerProcess(pid,provider), UNVERIFIED_PROVIDER,3);
  return s.tx(() => {
    const latest = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY (ended_at IS NULL) DESC,id DESC LIMIT 1',s.ws,actor);
    const old = latest && (!latest.ended_at || sessionState(latest) === 'running') ? latest : undefined;
    const at = now();
    if (old) {
      const sameProcess = pid !== null && old.pid === pid && old.process_start === fingerprint && old.provider === provider;
      const sameSession = old.external_id === external && old.provider === provider;
      if (!old.ended_at && sameSession && (sameProcess || (pid === null && old.pid === null))) {
        s.run('UPDATE sessions SET last_seen_at=? WHERE id=? AND workspace_id=?',at,old.id,s.ws);
        s.event('session',`S${old.id}`,'heartbeat',{ role: actor });
        return { ...s.get('SELECT * FROM sessions WHERE workspace_id=? AND id=?',s.ws,old.id), id: `S${old.id}`, state: sessionState(old) };
      }
      const state = sessionState(old);
      check(state !== 'running' || sameProcess, 'The role already has a verified running session; do not duplicate it',4);
      check(input.replace || sameProcess, 'An existing session needs explicit --replace (or end it first)',4);
      // Unknown process identity is not proof of exit. Explicit replacement is an operator decision,
      // while a verified live process can never be replaced by a different PID.
      s.run('UPDATE sessions SET ended_at=? WHERE workspace_id=? AND id=?',at,s.ws,old.id);
      s.event('session',`S${old.id}`,'replaced',{ role: actor, previous_external_id: old.external_id });
    }
    const n = s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)',s.ws,actor,provider,external,pid,fingerprint,at,at).lastInsertRowid;
    s.event('session',`S${n}`,'registered',{ role: actor, provider, external_id: external, pid });
    const result = s.get('SELECT * FROM sessions WHERE workspace_id=? AND id=?',s.ws,n)!;
    return { ...result,id:`S${n}`,state:sessionState(result) };
  });
}
function currentSession(s: Store, external?: string): Row {
  const actor = s.requireActor();
  const row = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL',s.ws,actor);
  check(row, 'No active session registered for this role',3);
  if (external !== undefined) check(row.external_id === externalId(external),'Session was replaced; this session may not update its successor',4);
  return row;
}
export function heartbeat(s: Store, external?: string): Row {
  return s.tx(() => {
    const row = currentSession(s,external), at = now();
    s.run('UPDATE sessions SET last_seen_at=? WHERE workspace_id=? AND id=?',at,s.ws,row.id);
    s.event('session',`S${row.id}`,'heartbeat',{ role: row.role });
    return { ...row,id:`S${row.id}`,last_seen_at:at,state:sessionState(row) };
  });
}
export function endSession(s: Store, external?: string): Row {
  return s.tx(() => {
    const row = currentSession(s,external), at = now();
    s.run('UPDATE sessions SET ended_at=? WHERE workspace_id=? AND id=?',at,s.ws,row.id);
    s.event('session',`S${row.id}`,'ended',{ role: row.role });
    return { ...row,id:`S${row.id}`,ended_at:at,state:'ended' };
  });
}

/** A refused ask-human records no question, yet 'H=$(… | tail -1) && send …' goes on to the send, since
 * the pipe's status is tail's. So the role's next send within these two minutes is refused, once. */
const REFUSED_ASK_MS = 120_000;
export function markRefusedAsk(s: Store): void {
  const actor = s.actor;
  if (!actor) return;
  try { if (s.role(actor).kind !== 'human') s.tx(() => s.event('ask-guard', actor, 'ask-refused')); } catch { /* the refusal itself is what the caller reports */ }
}
/** Whether this send is the one held, noted as such; inside the send's transaction. */
function heldAfterRefusedAsk(s: Store, actor: string): boolean {
  const last = s.get("SELECT id, action, created_at FROM events WHERE workspace_id=? AND entity='ask-guard' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, actor);
  if (last?.action !== 'ask-refused' || Date.parse(String(last.created_at)) < Date.now() - REFUSED_ASK_MS) return false;
  // A question recorded since clears it.
  if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND id>? AND actor=? AND entity='question' AND action='asked'", s.ws, last.id, actor)) return false;
  s.event('ask-guard', actor, 'send-held');
  return true;
}
/** T3154: the first line of every request to hand over, and only of those. */
export const HANDOVER_LINE = 'Hand-over request (sassato send --handover).';
export const HANDOVER_START = /^\s*hand-over request \(sassato send --handover\)/i;
/** T3259: words that name a task's hand-off or holder, not a session's replacement. */
export const HANDOFF_WORDS = /\bhand-?off\b|\bholders?\b|\bholds?\s+T\d+/i;
export function send(s: Store, recipients: string[] | 'all', body: string, options: { task?: string; urgent?: boolean; /** T3154: a request to hand over (implies urgent). */ handover?: boolean; needsReply?: boolean; now?: boolean; urgency?: string | number; /** Sent by a role's launcher in its name: not a write of the role's own. */ watcher?: boolean; replacementBlock?: {id:number;role:string}; reason?: string; /** Set by the command line: hold the mail on a fact's guard words. */ guard?: boolean; seenFacts?: string[]; /** T2582: the sender skipped the wait for a receipt; recorded on the mail's event. */ noConfirm?: boolean; /** T3259: a request to hand over whose text names a task's hand-off is meant as one. */ seenSession?: boolean } = {}): Row {
  // T3154: a request to hand over is marked, never read from words. The flag stores it and puts the fixed first line
  // before the text; a text that itself starts with that line, after blanks or in any case, is refused, flag or not.
  // T4245 (T4155 slice 2): one kind (NAME-*) beside named roles; one eligible slot of it claims the mail later.
  const kinds = recipients === 'all' ? [] : [...new Set(recipients.map(r => r.trim()).filter(isKind))];
  check(kinds.length <= 1, `One kind per mail: ${kinds.join(', ')}. Send one mail to each.`, 2);
  const kind = kinds[0] === undefined ? undefined : kindValue(kinds[0]);
  check(!kind || !options.handover, 'A request to hand over names exactly one role, never a kind (send ROLE --handover TEXT)', 2);
  check(!HANDOVER_START.test(body), `A message may not start with '${HANDOVER_LINE}': a request to hand over is sent with --handover, which adds that line itself`, 2);
  const urgentFlag = options.urgent || options.handover;
  // The text is checked before the line goes in front of it, so an empty request is refused as any empty mail is.
  const raw = text(body,'message'), actor = s.requireActor();
  let content = options.handover ? text(`${HANDOVER_LINE}\n${raw}`,'message') : raw;
  // One request asks one generation: never all, never a list.
  check(!options.handover || (recipients !== 'all' && recipients.length === 1), 'A request to hand over names exactly one role (send ROLE --handover TEXT)', 2);
  // T3259 (M12994): --handover sent where a task's holder was to change. A text naming the task hand-off or a holder
  // is refused unless --seen-session says the session's replacement is meant.
  check(!options.handover || options.seenSession || !HANDOFF_WORDS.test(raw), `Not sent: this request to hand over names a task's hand-off or holder (${raw.match(HANDOFF_WORDS)?.[0]}). --handover asks the supervisor to replace ${recipients === 'all' ? 'the' : recipients[0]+'\u2019s'} session, not to change who holds a task: for that, send ordinary mail (sassato handoff moves a task). If the session's replacement is meant, add --seen-session.`, 2);
  const urgency=options.urgency===undefined?(urgentFlag?5:options.needsReply?3:1):integer(options.urgency,'urgency',0,10);
  check(!urgentFlag||urgency===5,`--${options.handover ? 'handover' : 'urgent'} conflicts with --urgency other than 5`);
  const reason=options.reason===undefined?null:text(options.reason,'urgency reason',240).trim();
  check(!reason||!/[\x00-\x1f\x7f]/.test(reason),'urgency reason must fit on one line');
  const sent = s.tx(() => {
    check(urgency<6||reason||s.acts(actor),'Agents must give --reason for urgency 6–10');
    const targets = [...new Set(recipients === 'all' ? roles(s).filter(r => r.kind !== 'human' && !r.viewer && r.name !== actor).map(r => r.name as string) : recipients.filter(r => !isKind(r.trim())).map(r => /^@[a-f0-9]{32}$/.test(r) ? r : name(r)))];
    check(targets.length + (kind ? 1 : 0) > 0 && targets.length <= 100,'Choose 1–100 message recipients');
    // Who may take the kind's copy: its slots but the sender, the named recipients, relays and humans (T4245).
    const pool = kind ? kindPool(s, kind, [actor, ...targets]) : undefined;
    check(!pool || pool.eligible.length > 0, `No role can receive mail for ${kind}: ${pool?.left.map(l => `${l.role} (${l.why})`).join('; ') || 'it has no slot'}`, 2);
    targets.forEach(role => s.workRole(role));
    if(options.handover){
      const allowed=askerRoles(s,targets[0]);
      check(allowed.includes(actor),`Only these roles may ask ${targets[0]} to hand over: ${allowed.join(', ')}`,3);
      // T6254: the controller's own request says who reads a refusal, looked up now: a start prompt can be a day old.
      const told=refusalTo(s,targets[0],actor);
      if(told)content=text(`${content}\nIf a step of it is refused and you cannot put it right, send the refusal to ${told} by urgent mail, not to ${actor}: ${actor} is a program that reads no mail.`,'message');
    }
    if (options.guard && !s.acts(actor)) {
      const relays = workspaceSettings(s).guard_relays;
      if (targets.some(role => relays.includes(role) || s.role(role).kind === 'human')) {
        const facts = guardedFacts(s, `${content}\n${reason ?? ''}`, options.seenFacts);
        check(!facts.length, `Not sent: ${guardReason(facts)}\nIf yours is still needed, repeat it with --seen-facts ${[...(options.seenFacts ?? []), ...facts.map(fact => fact.key)].join(',')}`, 4);
      }
    }
    // T1270: 'send fable hassist TEXT' sent 'hassist TEXT' to fable. A text that starts with another role's bare name
    // is refused; a role may start with its own name, as a signature.
    const first = content.trim().split(/\s+/)[0];
    check(first === actor || !s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=?', s.ws, first),
      `The text starts with '${first}', a role's name: give several recipients comma-separated (send ${[...new Set([...targets, first])].join(',')} TEXT), or start the text another way`);
    const task = options.task ? s.task(options.task).id : null, at = now();
    // After every other check, so that a send refused for itself does not use it up. Returning, not throwing, keeps the note.
    if (options.guard && !options.now && !s.acts(actor) && heldAfterRefusedAsk(s, actor)) return undefined;
    const n = s.run('INSERT INTO messages(workspace_id,sender,body,task_id,created_at,urgent,reply,urgency,urgency_reason,immediate,handover) VALUES(?,?,?,?,?,?,?,?,?,?,?)',s.ws,actor,content,task,at,urgentFlag||options.now?1:0,options.needsReply?1:0,urgency,reason,options.now?1:0,options.handover?1:0).lastInsertRowid;
    for (const recipient of targets) s.run('INSERT INTO receipts(workspace_id,message_id,recipient) VALUES(?,?,?)',s.ws,n,recipient);
    if (kind) s.run('INSERT INTO kind_mail(workspace_id,message_id,kind) VALUES(?,?,?)', s.ws, n, kind);
    s.index('message',`M${n}`,`${actor} → ${[...targets, ...(kind ? [kind] : [])].join(', ')}`,content,{role:actor,updated_at:at});
    s.event('message',`M${n}`,'sent',{ recipients: targets, ...(kind ? { kind } : {}), task: options.task ?? null, urgent:!!(urgentFlag||options.now), reply:!!options.needsReply, now:!!options.now, urgency, reason, ...(options.watcher?{watcher:true}:{}), ...(options.noConfirm?{no_confirm:true}:{}), ...(options.handover?{handover:true}:{}), ...(options.replacementBlock?{replacement_block:options.replacementBlock}:{}) });
    const waits = kind && !pool!.live.length ? `No live ${kind} slot can take it now: ${`M${n}`} waits for the next one; its sender and coordinators see it after ${options.needsReply||urgentFlag||options.now?10:60} minutes unclaimed` : undefined;
    return { id:`M${n}`,sender:actor,recipients:targets,...(kind ? { kind, eligible: pool!.eligible, live: pool!.live, ...(waits ? { warning: waits } : {}) } : {}),urgent:!!(urgentFlag||options.now),reply:!!options.needsReply,now:!!options.now,urgency,urgency_reason:reason,body:content,task_id:options.task ?? null,created_at:at,...(options.handover?{handover:true}:{}) };
  });
  check(sent, 'Not sent: your last ask-human was refused, so it recorded no question and gave no H number. Check what this mail says; if it is still right, send it again.', 4);
  return sent!;
}
/** Recent high scores and repeated bypasses, without exposing message bodies. */
export function wakeAudit(s:Store,count?:number):Row {
  s.requireHuman();
  const cap=limit(count);
  return s.snapshot(()=>({
    high_scores:s.all(`SELECT 'M'||m.id AS message,m.sender,m.urgency,m.urgency_reason AS reason,m.created_at
      FROM messages m WHERE m.workspace_id=? AND m.urgency>=6 ORDER BY m.id DESC LIMIT ?`,s.ws,cap),
    repeated_now:s.all(`SELECT actor AS sender,count(*) AS uses FROM events
      WHERE workspace_id=? AND entity='message' AND action='sent'
      AND CASE WHEN json_valid(detail) THEN json_type(detail,'$.now')='true' ELSE 0 END
      GROUP BY actor HAVING count(*)>1 ORDER BY uses DESC,actor LIMIT ?`,s.ws,cap),
  }));
}
export interface InboxOptions { peek?: boolean; state?: 'unread' | 'read' | 'done' | 'pending' | 'all'; limit?: number }
/** Inbox for a library caller: kind mail it shows counts as delivered at once. The CLI confirms only after its output. */
export function inbox(s: Store, options: InboxOptions = {}): Row[] {
  const out = inboxDelivery(s, options);
  out.commit();
  return out.rows;
}
/**
 * T4245: a non-peek inbox first claims what the role may claim (as its waiter would) and gives back its own claims that
 * are due, then shows mail to a kind only under the caller's own claim. Named mail is marked read in the read itself, as
 * before; kind mail is confirmed delivered, and marked read, by `commit` after the text was written. A peek claims and
 * marks nothing, and shows kind mail only once a wake delivered it to this caller.
 */
export function inboxDelivery(s: Store, options: InboxOptions = {}): { rows: Row[]; commit: () => string[] } {
  const actor = s.requireActor(), count = limit(options.limit), state = options.state ?? 'pending';
  check(['unread','read','done','pending','all'].includes(state),'Invalid inbox state');
  let claims: Record<string, number> = {};
  const read = () => {
    if (!options.peek) {
      if (['pending','unread','all'].includes(state)) claimKindMail(s, actor);
      sweepOwn(s, actor);
    }
    const predicate = state === 'all' ? '1=1' : state === 'pending' ? "r.state IN ('unread','read')" : 'r.state=?';
    const seen = visibleReceipt(s, actor, !!options.peek);
    const params = [...(state === 'all' || state === 'pending' ? [s.ws,actor] : [s.ws,actor,state]), ...seen.params, count];
    const rows = s.all(`SELECT m.*,r.state,r.read_at,r.done_at FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.recipient=? AND ${predicate}${seen.sql} ORDER BY CASE r.state WHEN 'unread' THEN 0 WHEN 'read' THEN 1 ELSE 2 END,m.urgent DESC,m.id DESC LIMIT ?`,...params);
    if (!options.peek) claims = claimsFor(s, actor, rows.map(row => `M${row.id}`));
    if (!options.peek) for (const row of rows) if (row.state === 'unread' && !claims[`M${row.id}`]) {
      row.read_at = now(); row.state = 'read';
      s.run("UPDATE receipts SET state='read',read_at=? WHERE workspace_id=? AND message_id=? AND recipient=? AND state='unread'",row.read_at,s.ws,row.id,actor);
      s.event('message',`M${row.id}`,'read',{ recipient: actor });
    }
    return rows.map(row=>publicMessage({...row,body:noticeBody(s,row.id,row.body)},messageIsNow(s,`M${row.id}`)));
  };
  const rows = options.peek ? s.snapshot(read) : s.tx(read);
  // After the output: kind mail by its exact claim; a claim that changed meanwhile is neither confirmed nor marked read.
  const commit = () => !Object.keys(claims).length ? [] : s.tx(() => {
    const stale = confirmDelivered(s, actor, claims);
    for (const id of Object.keys(claims)) if (!stale.includes(id)) {
      const changed = s.run("UPDATE receipts SET state='read',read_at=? WHERE workspace_id=? AND message_id=? AND recipient=? AND state='unread'",now(),s.ws,Number(id.slice(1)),actor).changes;
      if (changed) s.event('message',id,'read',{ recipient: actor });
    }
    return stale;
  });
  return { rows, commit };
}
export function outbox(s: Store, options: { limit?: number; claims?: boolean } = {}): Row[] {
  const actor = s.requireActor();
  // --claims: only mail to a kind, each with who claimed it, when, and why it came back (T4245).
  const only = options.claims ? ' AND id IN (SELECT message_id FROM kind_mail WHERE workspace_id=messages.workspace_id)' : '';
  return s.snapshot(() => s.all(`SELECT * FROM messages WHERE workspace_id=? AND sender=?${only} ORDER BY id DESC LIMIT ?`,s.ws,actor,limit(options.limit)).map(row => {
    const kind = kindOf(s, Number(row.id));
    const id = `M${row.id}`;
    const event = row.urgent ? s.get(`SELECT action,detail FROM events WHERE workspace_id=? AND entity='message' AND entity_id=?
      AND action IN ('confirmation-started','confirmation-finished') ORDER BY id DESC LIMIT 1`, s.ws, id) : undefined;
    let confirmation: Row | undefined;
    if (event) {
      const { watcher: _watcher, ...detail } = JSON.parse(event.detail);
      if (event.action === 'confirmation-finished') confirmation = detail;
      else confirmation = typeof detail.identity === 'string' && processIdentity(detail.pid) !== detail.identity
        ? { failed: true } : { pending: true };
    }
    return {
      ...publicMessage(row, messageIsNow(s, id)),
      receipts: s.all('SELECT recipient,state,read_at,done_at FROM receipts WHERE workspace_id=? AND message_id=? ORDER BY recipient', s.ws, row.id),
      ...(kind ? { kind, claims: claimsOf(s, Number(row.id)) } : {}),
      ...(confirmation ? { confirmation } : {}),
    };
  }));
}
/** Validate the entire batch before mutating any receipt; retries are idempotent. */
export function acknowledgeMany(s:Store,messageIds:string[]):Row[] {
  const actor=s.requireActor();check(messageIds.length>0&&messageIds.length<=100,'Choose 1–100 message ids');
  const messages=[...new Set(messageIds)].map(messageId=>({messageId,n:id(messageId,'M')}));
  return s.tx(()=>{
    const rows:Row[]=messages.map(({messageId,n})=>{
      // T4245: kind mail the role claimed is acknowledged only through its claim, bound to this generation or session.
      acknowledgeClaim(s,actor,n,now());
      const row=s.get('SELECT * FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?',s.ws,n,actor);
      check(row,`Message ${messageId} is not addressed to this role`,3);return {...row,message_id:messageId,n};
    });
    for(const row of rows)if(row.state!=='done') {
      const at=now();
      s.run("UPDATE receipts SET state='done',read_at=coalesce(read_at,?),done_at=? WHERE workspace_id=? AND message_id=? AND recipient=?",at,at,s.ws,row.n,actor);
      s.event('message',row.message_id,'done',{recipient:actor});
    }
    return rows.map(row=>({...s.get('SELECT * FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?',s.ws,row.n,actor),message_id:row.message_id}));
  });
}
export function acknowledge(s:Store,messageId:string):Row {return acknowledgeMany(s,[messageId])[0];}

function factWordsWriter(s: Store, actor: string, old: Row): boolean {
  if (s.acts(actor) || isRelay(s, actor)) return true;
  return s.get("SELECT actor FROM events WHERE workspace_id=? AND entity='fact' AND entity_id=? ORDER BY id LIMIT 1", s.ws, `F${old.id}`)?.actor === actor;
}
export interface FactInput { words?: boolean; body: string; source: string; checked_at?: string; expected_version?: number; expires?: string; guard?: string }
export function setFact(s: Store, key: string, input: FactInput): Row {
  const actor = s.requireActor(); text(key,'fact key',200);
  const body = text(input.body,'fact'), source = text(input.source,'fact source',4_096), checked = input.checked_at ? date(input.checked_at,'checked date') : now();
  return s.tx(() => {
    const old = s.get('SELECT * FROM facts WHERE workspace_id=? AND key=?',s.ws,key);
    // A fact said to carry a human's words is rewritten by a human, a relay of the workspace, or the role that first wrote it (T2966).
    if (old && Number(old.words) === 1) check(factWordsWriter(s, actor, old), `${key} carries a human's words: only a human, a relay or its writer corrects it`, 3);
    if (old) check(input.expected_version !== undefined && integer(input.expected_version,'expected version',1) === old.version,'Fact changed or expected version missing; read it and retry with --expect',4);
    else check(input.expected_version === undefined || input.expected_version === 0,'Fact does not exist at that version',4);
    // A correction keeps a future expiry; one already past must be restated, so a short-lived fact never turns permanent by accident.
    // One clock reading decides the expiry checks and stamps the change.
    const at = now();
    if (input.expires === undefined && old?.expires_at) check(!factExpired(old, at),`Fact ${key} expired at ${factUntil(old.expires_at)}: say --expires DATE, or --expires none to keep it for good`);
    const expires = input.expires === undefined ? old?.expires_at ?? null : expiry(input.expires, at);
    // A correction without --guard keeps the words.
    const guards = input.guard === undefined ? old?.guards ?? null : guardWords(input.guard);
    check(!guards || !key.includes(','),'A fact with guard words needs a key without a comma, so --seen-facts can name it');
    s.run('INSERT INTO facts(workspace_id,key,body,source,checked_at,updated_by,updated_at,expires_at,guards) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,key) DO UPDATE SET body=excluded.body,source=excluded.source,checked_at=excluded.checked_at,updated_by=excluded.updated_by,updated_at=excluded.updated_at,expires_at=excluded.expires_at,guards=excluded.guards,version=facts.version+1',s.ws,key,body,source,checked,actor,at,expires,guards);
    const carries=input.words||!!old?.words;
    if(carries)s.run('UPDATE facts SET words=1 WHERE workspace_id=? AND key=?',s.ws,key);
    const result=s.get('SELECT * FROM facts WHERE workspace_id=? AND key=?',s.ws,key)!;
    // Said to be a human's words now, or such words corrected: the open work of its topics is marked.
    if(input.words||(carries&&old!.body!==body))markWork(s,openTopicsOf(s,`fact:${key}`),factSource(result));
    s.index('fact',`F${result.id}`,key,`${body}\nSource: ${source}\nChecked: ${checked}${expires ? `\nUntil: ${factUntil(expires)}` : ''}`,{role:actor,updated_at:at});
    s.event('fact',`F${result.id}`,old ? 'corrected' : 'created',{ before:old ?? null, after:result });
    return publicFact(result);
  });
}
export function facts(s: Store, options: { key?: string; limit?: number } = {}): Row[] {
  return (options.key === undefined ? s.all('SELECT * FROM facts WHERE workspace_id=? ORDER BY id DESC LIMIT ?',s.ws,limit(options.limit)) : s.all('SELECT * FROM facts WHERE workspace_id=? AND key=?',s.ws,options.key)).map(row => { const by = supersededBy(s,`fact:${row.key}`); return { ...publicFact(row), ...(by ? { superseded_by: by } : {}) }; });
}
export function factHistory(s: Store, key: string): Row[] {
  const fact = s.get('SELECT id FROM facts WHERE workspace_id=? AND key=?',s.ws,key);
  check(fact,'Fact not found',3);
  return s.all("SELECT * FROM events WHERE workspace_id=? AND entity='fact' AND entity_id=? ORDER BY id",s.ws,`F${fact.id}`).map(row => ({ ...row,id:`E${row.id}`,detail:JSON.parse(row.detail) }));
}
export interface WipInput { current?: string; next?: string; notes?: string; expected_version?: number }
export function setWip(s: Store, input: WipInput): Row { return setWipEvent(s,input).wip; }
/** setWip, also giving the id of the wip event it wrote (T2718: a checkpoint refers to it instead of copying the text). */
export function setWipEvent(s: Store, input: WipInput): { wip: Row; event: number } {
  const actor = s.requireActor();
  for (const value of [input.current,input.next,input.notes]) if (value !== undefined && value !== '') text(value,'WIP entry',10_000);
  return s.tx(() => {
    const old = s.get('SELECT * FROM wip WHERE workspace_id=? AND role=?',s.ws,actor);
    if (old) check(input.expected_version !== undefined && integer(input.expected_version,'expected version',0) === old.version,`WIP changed or expected version missing; current version is ${old.version}. Read it and retry with --expect ${old.version}`,4);
    else check(input.expected_version === undefined || input.expected_version === 0,'WIP does not exist at that version',4);
    const at = now(), current = input.current ?? old?.current ?? '', next = input.next ?? old?.next ?? '', notes = input.notes ?? old?.notes ?? '';
    s.run('INSERT INTO wip(workspace_id,role,current,next,notes,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,role) DO UPDATE SET current=excluded.current,next=excluded.next,notes=excluded.notes,updated_at=excluded.updated_at,version=wip.version+1',s.ws,actor,current,next,notes,at);
    const result = s.get('SELECT * FROM wip WHERE workspace_id=? AND role=?',s.ws,actor)!;
    s.index('wip',actor,`${actor} WIP`,`${current}\n${next}\n${notes}`,{role:actor,updated_at:at});
    // T2609: an update keeps no 'before' (the old text is the previous event's 'after'); a first write keeps its null.
    const event = s.event('wip',actor,old ? 'updated' : 'created',old ? { after:result } : { before:null, after:result }); return { wip:result, event };
  });
}
export function getWip(s: Store, role?: string): Row {
  const target = role && role !== s.actor ? name(role) : s.requireActor(); s.role(target);
  return s.get('SELECT * FROM wip WHERE workspace_id=? AND role=?',s.ws,target) ?? {role:target,current:'',next:'',notes:'',version:0};
}

const clip = (value: unknown, max = 160): string => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').slice(0,max);
export interface ContextData {
  workspace: string; role: string; permissions: string; cursor: number; snapshot_cursor: number; since: number; truncated: boolean; counts_are_lower_bounds: boolean;
  counts: Record<string,number>; sections: Record<string,Row[]>; brief?:boolean; delta?:boolean; line_length?:number; rules?:Row; closes?: string;
  remaining_events?:number;
  standing_notes?: ReturnType<typeof roleNotesPointer>;
  handovers?: string;
  /** T7350: for the orchestrator, the tasks that wait for a level. */
  to_place?: string;
}
/** A consistent, bounded read snapshot. The cursor stops before omitted fact/answer events; repeat delivery is possible, lost delivery is not. It is never an acknowledgement. */
export function context(s: Store, options: { since?: number; limit?: number; brief?:boolean; lineLength?:number } = {}): ContextData {
  const since0=options.since;
  if(options.brief&&since0!==undefined)return s.snapshot(()=>{const data=contextDelta(s,{...options,since:since0}),rules=ruleBrief(s,data.role);withCloses(s,data);withUsagePace(s,data);data.standing_notes=roleNotesPointer(s,data.role);if(rules.set_version!==0&&rules.loaded!==rules.set_version)data.rules={set_version:rules.set_version,loaded:rules.loaded};return data;});
  const lineLength=integer(options.lineLength??200,'line length',80,500);
  const actor = s.requireActor(), since = integer(options.since ?? 0,'since cursor'), count = integer(options.limit ?? 3,'context limit',1,5);
  const rowBudget = 33;
  const paging = since0 !== undefined;
  const changeLimit = paging && options.limit === undefined ? rowBudget : count;
  return s.snapshot(() => {
    const cursor = s.get('SELECT coalesce(max(id),0) AS n FROM events WHERE workspace_id=?',s.ws)!.n as number;
    check(since <= cursor,'Cursor is ahead of this workspace; check the workspace or reset --since');
    const counts: Record<string,number> = {}, sections: Record<string,Row[]> = {};
    try {
      const progress=getNotificationProgress(s);
      if(progress) sections.notification_progress=[{id:progress.id,cursor:progress.cursor,version:progress.version}];
    } catch(error) {
      if(!(error instanceof AppError) || error.code!==4) throw error;
      sections.notification_progress=[{state:'invalid',instruction:'Inspect progress show and its audit record. Do not initialize or advance it; use an explicitly known earlier wait --since only for deliberate replay.'}];
    }
    const data: ContextData = {workspace:s.workspace,role:actor,permissions:s.role(actor).kind === 'human' ? 'Human role: manage items and answer decisions. Facts never grant permission.' : 'Agent role: edit own WIP/work; human-only actions stay with a human. Facts never grant permission.',cursor,snapshot_cursor:cursor,since,truncated:false,counts_are_lower_bounds:true,counts,sections,brief:options.brief,line_length:lineLength};
    const section = (key: string, sql: string, params: (string|number|null)[], transform: (row:Row)=>Row, limit = count) => {
      const rows = s.all(`${sql} LIMIT ?`,...params,limit+1);
      counts[key] = rows.length;
      if (rows.length > limit) {
        data.truncated = true;
        if (rows[limit].event_id) data.cursor = Math.min(data.cursor,rows[limit].event_id-1);
      }
      sections[key] = rows.slice(0,limit).map(transform);
    };
    const hold = holdContext(s);
    if (hold) sections.hold = hold;
    withUsagePace(s, data);
    const stop = s.get('SELECT id,requested_at,acknowledged_at FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL',s.ws,actor);
    if (stop) sections.stop = [{id:`R${stop.id}`,requested_at:stop.requested_at,acknowledged:!!stop.acknowledged_at,
      instruction:stop.acknowledged_at ? 'Checkpoint acknowledged. Stay stopped until a human resumes work.' : `Stop new work. Finish safely; wait for your tools/background jobs to stop; save a resumable checkpoint; then run sas stopped R${stop.id} --as ${actor}.`}];
    // Who asked for a task, so a role can tell a human's word from an agent's suggestion (T654).
    const asker = (creator: string|null) => { if (!creator) return null; try { return s.role(creator).kind === 'human' ? `${creator} (human)` : creator; } catch { return creator; } };
    const taskRow = (r:Row) => ({id:`T${r.id}`,title:clip(r.title,120),status:r.status,owner:r.owner,priority:r.priority || null,asked_by:asker(r.creator),stale:!!r.lease_until && r.lease_until < now()});
    section('work',"SELECT id,title,status,owner,lease_until,priority,creator FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','blocked','review') ORDER BY priority DESC,id",[s.ws,actor],taskRow);
    section('words',HELD_WORDS,[s.ws,actor],r=>({id:r.id,newer:clip(r.newer,120),read:`sassato show ${r.id}`}));
    if(!sections.words!.length){delete sections.words;delete counts.words;}
    const wip = s.get('SELECT substr(current,1,160) AS current,substr(next,1,160) AS next,substr(notes,1,160) AS notes,version,updated_at FROM wip WHERE workspace_id=? AND role=?',s.ws,actor);
    sections.wip = wip ? [{stale:!Number.isFinite(Date.parse(wip.updated_at))||Date.now()-Date.parse(wip.updated_at)>24*60*60_000,updated_at:wip.updated_at,version:wip.version,current:clip(wip.current),next:clip(wip.next),notes:clip(wip.notes)}] : [];
    const checkpoint = getCheckpoint(s,actor);
    if (checkpoint) sections.checkpoint = [{id:checkpoint.id,state:checkpoint.state,stale:checkpoint.state!=='current',saved_at:checkpoint.saved_at,own_changes_since:checkpoint.own_changes_since||null,read:'sassato checkpoint show'}];
    const openTasks = `SELECT t.id,t.title,t.status,t.owner,t.lease_until,t.priority,t.creator,t.not_before FROM tasks t WHERE t.workspace_id=? AND t.status='open' AND t.kind='work' AND t.spare=0${human(s) ? '' : ` AND ${levelSql(s)}`} AND (t.owner IS NULL OR t.owner=?) AND (t.for_role IS NULL OR t.for_role=?) AND (t.human_only=0 OR ?='human') AND NOT EXISTS(SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open') AND NOT EXISTS(SELECT 1 FROM dependencies d JOIN tasks dep ON dep.workspace_id=d.workspace_id AND dep.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND dep.status!='done')`;
    const openParams = [s.ws,actor,actor,s.role(actor).kind,now()];
    section('available', `${openTasks} AND ${TASK_DUE_SQL} ORDER BY t.priority DESC,t.id`, openParams, taskRow);
    section('deferred', `${openTasks} AND t.not_before>? ORDER BY t.not_before,t.id`, openParams, r => ({ id: `T${r.id}`, not_before: r.not_before }));
    if (!sections.deferred!.length) { delete sections.deferred; delete counts.deferred; }
    section('reviews',"SELECT id,title,status,owner,lease_until,priority,creator FROM tasks WHERE workspace_id=? AND status='review' AND reviewed_by IS NULL AND (owner IS NULL OR owner!=? OR ?='human') ORDER BY priority DESC,id",[s.ws,actor,s.role(actor).kind],taskRow);
    // T4245: a kind's mail is previewed only once a wake delivered it to this caller.
    const seen = visibleReceipt(s, actor, true);
    const inboxCounts = s.all(`SELECT state,count(*) AS n FROM receipts r WHERE workspace_id=? AND recipient=?${seen.sql} GROUP BY state`,s.ws,actor,...seen.params);
    for (const row of inboxCounts) counts[`inbox_${row.state}`] = row.n;
    // Mail that asks for a reply stays here, read or not, until it is acknowledged (T715).
    section('replies',"SELECT m.id,m.sender,m.urgent,substr(m.body,1,180) AS body,m.task_id,r.state FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND m.reply=1"+seen.sql+" ORDER BY m.urgent DESC,m.id",[s.ws,actor,...seen.params],r=>({id:`M${r.id}`,from:r.sender,urgent:!!r.urgent,state:r.state,text:clip(r.body,160),task:r.task_id ? `T${r.task_id}` : null,ack:`sassato ack M${r.id}`}));
    section('inbox',"SELECT m.id,m.sender,m.urgent,substr(m.body,1,180) AS body,m.task_id,r.state FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id WHERE r.workspace_id=? AND r.recipient=? AND r.state!='done' AND m.reply=0"+seen.sql+" ORDER BY CASE r.state WHEN 'unread' THEN 0 ELSE 1 END,m.urgent DESC,m.id",[s.ws,actor,...seen.params],r=>({id:`M${r.id}`,from:r.sender,urgent:!!r.urgent,state:r.state,text:clip(r.body,160),task:r.task_id ? `T${r.task_id}` : null}));
    // Read and then left: ordinary mail wakes nobody and inbox marks it read, so the start says it again (T2283).
    const left = unhandledMail(s,actor);
    if (left.length) {
      counts.unhandled = left.length;
      sections.unhandled = [{id:`${left.length} mail read ${UNHANDLED_HOURS}+ h ago, not handled`,newest:left.slice(-10).reverse().map(m=>`M${m.id}`).join(' ')+(left.length>10?` and ${left.length-10} older`:''),
        then:'act, then ack or answer naming it; all: sassato forgotten --section unhandled'}];
    }
    section('blockers',"SELECT b.id,b.task_id,b.waiting_on,substr(b.body,1,180) AS body FROM blockers b JOIN tasks t ON t.workspace_id=b.workspace_id AND t.id=b.task_id WHERE b.workspace_id=? AND b.status='open' AND t.status NOT IN ('done','dropped') AND (t.owner=? OR b.waiting_on=?) ORDER BY b.id",[s.ws,actor,actor],r=>({id:`B${r.id}`,task:`T${r.task_id}`,waits_on:r.waiting_on,text:clip(r.body,160)}));
    section('dependencies',"SELECT t.id,d.depends_on,p.title,p.owner,p.status FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=? AND (t.owner=? OR p.owner=?) AND t.status NOT IN ('done','dropped') AND p.status!='done' ORDER BY t.id,p.id",[s.ws,actor,actor],r=>({task:`T${r.id}`,waits_on:`T${r.depends_on}`,owner:r.owner,status:r.status,title:clip(r.title,100)}));
    section('questions',"SELECT q.id,q.task_id,b.waiting_on AS for_role,substr(q.question,1,160) AS question,q.created_at,max(q.created_at,t.updated_at) AS touched FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id WHERE q.workspace_id=? AND q.status='pending' AND t.status NOT IN ('done','dropped') AND (q.asked_by=? OR t.owner=? OR ?='human') ORDER BY t.priority DESC,q.id",[s.ws,actor,actor,s.role(actor).kind],r=>{const {age_days,untouched}=aged({},r.created_at,r.touched);return {id:`H${r.id}`,task:`T${r.task_id}`,for_role:r.for_role,age_days,untouched,question:clip(r.question,140)};});
    // The numeric id lets SQLite look the row up; on the prefixed text alone it compares every event with every row.
    section('answers',"SELECT q.id,q.task_id,substr(q.answer,1,180) AS answer,e.id AS event_id FROM events e JOIN questions q ON q.id=CAST(substr(e.entity_id,2) AS INTEGER) AND q.workspace_id=e.workspace_id AND e.entity_id='H'||q.id JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id WHERE e.workspace_id=? AND e.id>? AND e.entity='question' AND e.action='answered' AND (q.asked_by=? OR t.owner=?) ORDER BY e.id",[s.ws,since,actor,actor],r=>({id:`H${r.id}`,task:`T${r.task_id}`,answer:clip(r.answer,160),event_id:r.event_id}),changeLimit);
    // An agent sees only its own stale work; a human role keeps the whole workspace in view.
    section('stale',"SELECT id,title,status,owner,lease_until,priority,creator FROM tasks WHERE workspace_id=? AND lease_until<? AND status IN ('doing','blocked','review') AND (owner=? OR ?='human') ORDER BY lease_until,id",[s.ws,now(),actor,s.role(actor).kind],taskRow);
    section('facts',"SELECT f.id,f.key,substr(f.body,1,160) AS body,substr(f.source,1,120) AS source,f.checked_at,f.version,f.expires_at,min(e.id) AS event_id FROM events e JOIN facts f ON f.id=CAST(substr(e.entity_id,2) AS INTEGER) AND f.workspace_id=e.workspace_id AND e.entity_id='F'||f.id WHERE e.workspace_id=? AND e.id>? AND e.entity='fact' AND (f.expires_at IS NULL OR f.expires_at>=?) GROUP BY f.id ORDER BY event_id",[s.ws,since,now()],r=>({id:`F${r.id}`,key:clip(r.key,80),text:clip(r.body,140),until:factUntil(r.expires_at),source:clip(r.source,90),checked_at:r.checked_at,version:r.version,event_id:r.event_id}),changeLimit);
    const feedback = feedbackSummary(s,actor);
    if (feedback) sections.feedback = [feedback];
    const pace = paceRow(s);
    if (pace) sections.pace = [pace];
    const session = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL',s.ws,actor);
    const role = s.role(actor);
    sections.session = [{state:session ? sessionState(session) : 'unregistered',provider:session?.provider ?? role.provider,usage:clip(role.usage,120),usage_until:role.usage_until,last_seen_at:session?.last_seen_at ?? null}];
    Object.assign(data.counts,topicCounts(s));
    withCloses(s,data);
    data.standing_notes = roleNotesPointer(s, actor);
    // Bound JSON as well as terminal output, preserving counts and lookup IDs for omitted rows.
    // Reserve room in the JSON budget for the remaining-events count.
    while (JSON.stringify(data).length > 5_770 || Object.values(sections).reduce((n,rows)=>n+rows.length,0) > rowBudget) {
      // Keep delta notifications ahead of snapshots: a bounded snapshot must not prevent the
      // next cursor from making progress, nor hide a returned delta in terminal rendering.
      const delta = (key: string) => key === 'facts' || key === 'answers' || key === 'replies';
      const candidates = Object.entries(sections).filter(([key,rows])=>key !== 'session' && key !== 'stop' && key !== 'hold' && key !== 'wip' && key !== 'checkpoint' && key !== 'notification_progress' && key !== 'usage_pace' && rows.length > 0)// The feedback count goes first: it is never work (T1113).
      .sort((a,b)=>Number(b[0]==='feedback')-Number(a[0]==='feedback') || Number(delta(a[0]))-Number(delta(b[0]))
        || (paging ? (b[1].at(-1)?.event_id??0)-(a[1].at(-1)?.event_id??0) : 0)
        || JSON.stringify(b[1]).length-JSON.stringify(a[1]).length);
      if (!candidates.length) break;
      const omitted = candidates[0][1].pop()!;
      if (omitted.event_id) data.cursor = Math.min(data.cursor,omitted.event_id-1);
      data.truncated = true;
    }
    if (paging || data.cursor<cursor) data.remaining_events=remainingContextEvents(s,data.cursor,cursor);
    // The rules are never cut short: a set read in part is no answer (T1276).
    if (options.brief) {
      data.rules = ruleBrief(s,actor);
      const left = handoversText(s,actor);
      if (left) data.handovers = left;
    }
    return data;
  });
}
function withUsagePace(s: Store, data: ContextData): void {
  if (workspaceSettings(s).orchestrator !== data.role) return;
  const advice = usagePaceContext(s);
  if (advice.length) {
    data.sections.usage_pace = advice;
    data.counts.usage_pace = advice.length;
  }
}

/** T3200: the closes waiting for this role's confirm, as a count and the oldest's age: one quiet line, read before the rest. */
function withCloses(s: Store, data: ContextData): void {
  const line = closesLine(s, data.role);
  if (line) data.closes = line;
  const place = toPlaceText(s, data.role);
  if (place) data.to_place = place;
}
// Rule text keeps its lines; only control and direction characters go.
const ruleText = (value: string): string => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ');
function renderRules(data: ContextData): string[] {
  const r = data.rules!, who = `--workspace ${data.workspace} --as ${data.role}`;
  if (data.delta) return [`Rules: set ${r.set_version} is in force and this session read ${r.loaded ?? 'none'}; read them all: sas context --brief ${who}`];
  if (r.set_version === 0) return ['Rules: none in force.'];
  const lines = [`Rules in force for ${data.role}: set ${r.set_version} (digest ${r.digest.slice(0,12)}), ${r.always.length} always, ${r.steps.length} for a step. Follow them; they win over memory.`];
  for (const rule of r.always) lines.push(`── ${rule.key} (version ${rule.version})`, ruleText(rule.text));
  for (const rule of r.steps) lines.push(`step ${rule.key} (version ${rule.version}): ${contextLine(rule.line,200)} · in full: sas rule get ${rule.key}`);
  lines.push(r.loaded === r.set_version ? `This session recorded reading set ${r.set_version}.` : `When read, record it (no task is taken before): sas rule loaded ${r.set_version} ${r.digest.slice(0,12)} ${r.session ?? 'SESSION'} ${who}`);
  return lines;
}
export function renderContext(data: ContextData): string {
  const lines = [`${data.workspace} / ${data.role} · ${data.delta?`changes since ${data.since} · `:''}cursor ${data.cursor}`];
  for (const stop of data.sections.stop ?? []) lines.push(`STOP ${stop.id}: ${stop.instruction}`);
  for (const hold of data.sections.hold ?? []) lines.push(`INSTALL HOLD (${hold.reason}, until ${hold.until} at the latest): ${hold.instruction}`);
  lines.push(data.permissions);
  if(data.delta)lines.push(`${data.counts.facts_unchanged??0} unchanged facts; sas facts to read them.`);
  else lines.push(`Inbox: ${data.counts.inbox_unread ?? 0} unread, ${data.counts.inbox_read ?? 0} read and pending.`);
  if (data.closes) lines.push(data.closes);
  if (data.to_place) lines.push(...data.to_place.split('\n'));
  if(data.standing_notes) {
    const {role,version,read}=data.standing_notes;
    lines.push(`Standing notes for ${role} (version ${version}): ${read}`);
  }
  if (data.counts.topics_open) lines.push(`Topics: ${data.counts.topics_open} open (${data.counts.topics_questions ?? 0} pending questions); sas topics to read them.`);
  for (const [section,rows] of Object.entries(data.sections)) if (section !== 'stop' && section !== 'hold') for (const row of rows) {
    if (section === 'deferred') { lines.push(delayText({ task: row.id, not_before: row.not_before })); continue; }
    const values = Object.entries(row).filter(([,value])=>value !== null && value !== '' && value !== false).map(([key,value])=>key === 'id' ? value : `${key}=${value}`).join(' · ');
    lines.push(`${section}: ${clip(values,300)}`);
  }
  if (data.remaining_events) lines.push(`${data.remaining_events} audit events remain; continue: sas context ${data.brief?'--brief ':''}--since ${data.cursor} --workspace ${data.workspace} --as ${data.role}`);
  else {
    const snapshotHint = data.truncated?'More items exist; use tasks, inbox, blockers, humans or facts for details.':'';
    const end = [data.remaining_events===0?'0 audit events remain.':'',snapshotHint].filter(Boolean).join(' ');
    if (end) lines.push(end);
  }
  lines.push(data.brief?'Full records: sas show ID. Context does not mark mail read; ack finishes mail.':'Context does not mark mail read. Keep this cursor for --since; use inbox to read, ack to finish.');
  if(data.brief)return [...lines.map(line=>contextLine(line,data.line_length??200)),...(data.handovers?[data.handovers]:[]),...(data.rules?renderRules(data):[])].join('\n');
  let result = lines.slice(0,39).join('\n');
  if (lines.length > 39 || result.length > 5_900) result = `${result.slice(0,5_850)}\n[Truncated; use detailed commands.]`;
  return result;
}
