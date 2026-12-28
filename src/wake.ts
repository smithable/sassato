import { claimsFor, unclaimedNotice, kindMailGate } from './kind-mail.js';
import { claimOffers } from './pending-wake.js';
import { noticeBody } from './supervisor-notices.js';
// sas wake (T977): one call per wake. It acknowledges the mail a role handled since the last wake, waits
// like `wait`, then prints what the role needs to act without a second read (STOP, each digest entry with
// its full text, mail still waiting for an acknowledgement), saves the notification cursor with the
// expected-version check, and ends with the exact command to re-arm. Saving at wake time means the role
// attests that it has read the entries, not that it has finished them: unfinished work stays on its tasks
// (a note, a block), and urgent mail keeps coming back until it is acknowledged.
import { spawnSync } from 'node:child_process';
import { readReminder } from './reminders.js';
import { lookupPulls, pullName, readReferences, taskText } from './pull-requests.js';
import { activeStop } from './control.js';
import { questionNextSteps } from './humans.js';
import { readPendingWake, workerStop } from './pending-wake.js';
import { SCHEMA_VERSION, type Row, type Store } from './storage.js';
import { waitWithManagedObservation } from './managed-wait.js';
import { getNotificationProgress, saveNotificationProgress } from './notification-progress.js';
import { acknowledgeMany, processIdentity } from './coordination.js';
import { dropBeat, runningWaiter, touchBeat } from './waiter-beat.js';
import { jobSummary, idleOpenWork, unchangedIdleText, type WaitOptions, type WaitResult } from './mail-wait.js';
import { DIGEST_GROUPS, scoreExplanation, type DigestEntry } from './wait-digest.js';
import { AppError, check, integer, text } from './errors.js';
import { workspaceSettings } from './workspace-settings.js';
import { askChecks, type Ask } from './checks.js';
import { ownBuild } from './urgent-confirm.js';
import { closesLine } from './close-confirm.js';
import { verifiedLine } from './signed-writes.js';

export const WAKE_TEXT_LIMIT = 1500;
const quote = (value: string) => /^[\w./~:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

export interface WakeOptions extends WaitOptions {
  pending?: boolean; ack?: string[];
  /** What the wait is for and how long it should take (T1253); without it, the role's open blocks. */
  waitingFor?: string; expectMinutes?: number;
  /** Told at once, before the wait, when a long wait leaves ready work (waiting is not idle). */
  armNotice?: (line: string) => void;
}
export interface WakeOutcome { text: string; result: WaitResult; acknowledged: string[]; delivered?: string[]; claims?: Record<string, number>; commit?: () => { saved: boolean; line: string } }

/** Text as written, with control characters other than newlines removed and a marked cut. */
export function wakeText(value: unknown, id: string, limit = WAKE_TEXT_LIMIT): string {
  const text = String(value ?? '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join('')}… [cut at ${limit} characters; read it all: sassato show ${id}]`;
}
const indent = (text: string): string => text.split('\n').map((line) => `    ${line}`).join('\n');

/** The task's notes written since the role's last wake (the last three), else its latest one. */
function notesSince(s: Store, task: string, since: number, until: number): Row[] {
  const read = (rows: Row[]) => rows.flatMap((e) => { try { return [{ actor: e.actor, note: JSON.parse(e.detail).note }]; } catch { return []; } }).reverse();
  const recent = s.all("SELECT actor,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND id>? AND id<=? ORDER BY id DESC LIMIT 3", s.ws, task, since, until);
  return read(recent.length ? recent : s.all("SELECT actor,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND id<=? ORDER BY id DESC LIMIT 1", s.ws, task, until));
}

function reminderText(s: Store, id: string): string {
  const row=readReminder(s,id);
  return `Self-reminder ${row.id} due ${row.due_at}\n${wakeText(row.body,id)}`;
}

/** What an entry says in full: a message's body, a task's state, brief and latest note, an answer. */
function detail(s: Store, entry: DigestEntry, since: number, until: number, merged?: Map<string, string>): string {
  if (entry.kind==='reminder') return reminderText(s,entry.id);
  if (entry.kind==='unclaimed') return entry.summary;
  if (/^M\d+$/.test(entry.id)) {
    const message = s.get('SELECT body FROM messages WHERE workspace_id=? AND id=?', s.ws, Number(entry.id.slice(1)));
    return message ? [wakeText(noticeBody(s,Number(entry.id.slice(1)),message.body), entry.id), verifiedLine(s, entry.id)].filter(Boolean).join('\n') : entry.summary;
  }
  if (/^H\d+$/.test(entry.id)) {
    const number = Number(entry.id.slice(1));
    const q = s.get('SELECT question,answer,asked_by FROM questions WHERE workspace_id=? AND id=?', s.ws, number);
    if (!q) return entry.summary;
    const lines = [`Q: ${wakeText(q.question, entry.id, 600)}`, `A: ${wakeText(q.answer, entry.id)}`];
    const signed = verifiedLine(s, entry.id);
    if (signed) lines.push(signed);
    const steps = questionNextSteps(s, number, q.asked_by);
    if (steps.next_steps) lines.push(`Asker's next steps: ${wakeText(steps.next_steps, entry.id)}`);
    return lines.join('\n');
  }
  const taskId = entry.task ?? (/^T\d+$/.test(entry.id) ? entry.id : undefined);
  if (taskId) {
    const t = s.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(taskId.slice(1)));
    if (!t) return entry.summary;
    const lines = [`${taskId} "${wakeText(t.title, taskId, 200)}" · ${t.status} · owner ${t.owner ?? '-'} · for ${t.for_role ?? '-'} · version ${t.version}`];
    if (['task-assigned', 'task-ready', 'open-work', 'spare-work'].includes(entry.kind) && t.body) lines.push(wakeText(t.body, taskId, 800));
    if (entry.kind.startsWith('review-') && t.review_note) lines.push(`Review: ${wakeText(t.review_note, taskId, 800)}`);
    // An own-work wake is a reminder, not news: the holder's own notes are not shown back to it (T1348).
    const own = entry.kind === 'own-work';
    if (own) lines.push(`Reminder: held by ${entry.from} with nothing written for a while.`);
    for (const note of notesSince(s, taskId, since, until)) if (!own || note.actor !== entry.from) lines.push(`Note (${note.actor}): ${wakeText(note.note, taskId, 500)}`);
    const over = ['open-work', 'own-work'].includes(entry.kind) ? merged?.get(taskId) : undefined;
    if (over) lines.push(over);
    return lines.join('\n');
  }
  return entry.summary;
}

/** For the open and own work a wake names: the tasks whose every named pull request is merged. One
 * time budget for the whole wake; a task with any state unknown gets no line. */
function mergedWork(s: Store, result: WaitResult): Map<string, string> {
  const open = (kind: string) => kind === 'open-work' || kind === 'own-work';
  // The short "nothing new" form of a repeated idle wake never shows the line: look nothing up for it.
  if (unchangedIdleText(result.idle ?? result.scored?.idle)) return new Map();
  const ids = new Set<string>(open(result.reason) ? result.tasks ?? [] : []);
  for (const entry of result.digest?.entries ?? []) if (open(entry.kind) && !entry.unchanged) {
    for (const id of entry.tasks ?? [entry.task ?? entry.id]) ids.add(id);
  }
  const merged = new Map<string, string>(), end = Date.now() + 4000, repositories = workspaceSettings(s).pull_repositories;
  for (const id of ids) {
    const task = s.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(id.slice(1)));
    const { refs, unresolved } = task ? readReferences(taskText(s, task), repositories) : { refs: [], unresolved: false };
    if (!refs.length || unresolved) continue;
    const { states, unchecked } = lookupPulls(refs, end - Date.now());
    if (!unchecked.length && states.every((pull) => pull.state === 'MERGED')) {
      merged.set(id, `Every pull request it names is merged: ${states.map((pull) => `${pullName(pull)}${pull.date ? ` (${pull.date})` : ''}`).join(', ')}. Close it with its result, or note what is left.`);
    }
  }
  return merged;
}

/** Urgent and needs-reply mail the role has not acknowledged, newest first, bounded. */
function waiting(s: Store, actor: string, shown: Set<string>): { rows: Row[]; more: number } {
  const all = s.all(`SELECT m.id,m.sender,m.urgent,m.reply FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    WHERE r.workspace_id=? AND r.recipient=? AND r.state IN ('unread','read') AND (m.urgent=1 OR m.reply=1) AND m.sender!=?
    ORDER BY m.id DESC`, s.ws, actor, actor).filter((m) => !shown.has(`M${m.id}`));
  const rows = all.slice(0, 20).map((m) => ({ ...m, body: s.get('SELECT body FROM messages WHERE workspace_id=? AND id=?', s.ws, m.id)?.body }));
  return { rows, more: Math.max(0, all.length - 20) };
}

/** A database another process holds for longer than the busy timeout (heavy machine load, a backup, a migration) is not the waiter's end: T2512. */
const busy = (error: unknown): boolean => /database is locked|SQLITE_BUSY|database table is locked/i.test(String((error as Error)?.message ?? error));
/** Runs fn again after a pause while the database is busy: at most 40 tries (about ten minutes), then the error is the caller's. */
export async function retryBusy<T>(fn: () => T | Promise<T>, pause: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<T> {
  for (let tries = 1; ; tries++) {
    try { return await fn(); } catch (error) {
      if (!busy(error) || tries >= 40) throw error;
      await pause(Math.min(15_000, 1000 * tries));
    }
  }
}

/** The boot sweep can unlink a waiter's output file. As in gate.sh, only an
 * explicit activating state delays arming. Never sleep with a database lock. */
export async function waitForBootCleanup(stopped:()=>boolean,
  probe=(timeout:number)=>spawnSync('systemctl',['is-active','systemd-tmpfiles-setup.service'],
    {encoding:'utf8',timeout,killSignal:'SIGKILL',stdio:['ignore','pipe','ignore']}).stdout?.trim(),
  clock={now:()=>performance.now(),sleep:(ms:number)=>new Promise<void>(done=>setTimeout(done,ms))}, store?:Store):Promise<void> {
  const end=clock.now()+30*60_000;
  let marked=false;
  try {
    while(!stopped()) {
      const left=Math.floor(end-clock.now());
      if(left<=0 || probe(Math.min(10_000,left))!=='activating')return;
      if(stopped())return;
      if(store && !marked) {
        const actor=store.requireActor();
        // Serialize with arming. Never overwrite an existing waiter's beat.
        await retryBusy(()=>{
          if(stopped() || clock.now()>=end)return;
          store.tx(()=>{
            refuseSecondWaiter(store,actor,getNotificationProgress(store)?.cursor??0);
            touchBeat(store,actor,Date.now(),'boot-cleanup');
            marked=true;
          });
        },ms=>clock.sleep(Math.max(0,Math.min(ms,end-clock.now()))));
        if(!marked)return;
      }
      await clock.sleep(Math.max(0,Math.min(10_000,end-clock.now())));
    }
  } finally {
    if(store && marked)dropBeat(store,store.requireActor());
  }
}

export async function wake(s: Store, options: WakeOptions = {}): Promise<WakeOutcome> {
  const actor = s.requireActor();
  if (options.pending) {
    check(Object.entries(options).every(([key,value]) => key==='pending' || key==='armNotice' || value===undefined),
      '--pending cannot be combined with acknowledgement or wait options');
    return s.tx(() => {
      const stop = workerStop(s,process.env.CODEX_THREAD_ID);
      if (stop) return formatWake(s,options,0,stop,[]);
      const pending = readPendingWake(s,process.env.CODEX_THREAD_ID);
      // T4245: offered kind mail is claimed here, in this writer transaction, after the enrollment, thread, progress and
      // STOP checks above and before any text is read; what another slot took first leaves the digest unread.
      claimOffers(s,pending.epoch,pending.result);
      const output = formatWake(s,options,pending.progress.cursor,pending.result,[]);
      return {...output,commit:()=>pending.commit(output.delivered??[],output.claims)};
    });
  }
  if(process.platform==='linux')await waitForBootCleanup(()=>activeStop(s,[actor],options.stopFile),undefined,undefined,s);
  const before = getNotificationProgress(s);
  check(before !== null, `No saved notification progress for ${actor}. Reconcile as the start text says (sassato context --as ${actor} --workspace ${s.workspace}), save it with sassato progress save --cursor N --expect 0, then wake.`, 4);
  const since = options.since ?? before.cursor;
  // A --since past the saved cursor would skip the events between them; an earlier one replays them.
  check(since <= before.cursor, `--since ${since} is past the saved cursor ${before.cursor}; that would skip events. Use --since ${before.cursor} or leave it out.`, 4);
  const cause = options.waitingFor !== undefined ? { text: text(options.waitingFor, 'what the wait is for', 300), source: 'said' } : waitCause(s, actor);
  const waitingFor = cause?.text ?? '';
  const expect = options.expectMinutes === undefined ? null : integer(options.expectMinutes, 'expected minutes', 0, 10_080);
  // One write transaction: a refused wake acknowledges and records nothing, and two started together cannot both arm.
  const acknowledged = await retryBusy(() => s.tx(() => {
    refuseSecondWaiter(s, actor, before.cursor);
    const ids = options.ack?.length ? acknowledgeMany(s, options.ack).map((row) => String(row.message_id)) : [];
    // The waiter's own events (T1253) give the time table its waiting spans; they are bookkeeping, never activity.
    s.event('waiter', actor, 'armed', { since, idle_minutes: options.idleMinutes ?? null, waiting_for: waitingFor || null, waiting_source: cause?.source ?? null, expect_minutes: expect, settle: options.settle ?? null, pid: process.pid, identity: processIdentity(process.pid), build: ownBuild(), beat: true });
    return ids;
  }));
  // After the commit: a refused or failed arming leaves no beat. Until it is written the armed event itself refuses a second one.
  touchBeat(s, actor);
  // An old waiter must leave the saved cursor for the installed CLI, even if a
  // migration races a poll and a helper opening a new connection fails first.
  const upgraded = () => Number(s.get('PRAGMA user_version')?.user_version) > SCHEMA_VERSION;
  const onPoll = () => check(!upgraded(), 'Waiter database was upgraded', 3);
  let result;
  try {
    if (expect !== null && expect >= 10 && options.armNotice) {
      const ready = idleOpenWork(s, actor).slice(0, 3);
      if (ready.length) options.armNotice(`Waiting is not idle: ${ready.join(', ')} ${ready.length > 1 ? 'are' : 'is'} ready for you while this wait (about ${expect} minutes) runs.`);
    }
    const { waitingFor: _w, expectMinutes: _e, armNotice: _a, ...wait } = options;
    result = await retryBusy(() => waitWithManagedObservation(s, { ...wait, since, nudge: true, onPoll, kindMail: 'claim' }));
    onPoll();
    // An owner may have issued a reminder and lost the wake before committing.
    // A relay can deliver other work but cannot advance the owner's cursor past it.
    if (s.relay && result.reason !== 'stop') {
      const due = s.get(`SELECT id FROM events WHERE workspace_id=? AND entity='reminder' AND entity_id=?
        AND action='due' AND id>? AND id<=? ORDER BY id LIMIT 1`, s.ws, actor, before.cursor, result.cursor);
      if (due) result.cursor = due.id - 1;
    }
  } catch (error) {
    // A waiter that failed is not left looking armed.
    dropBeat(s, actor);
    if (upgraded()) {
      const flags = [options.idleMinutes !== undefined && `--idle-minutes ${options.idleMinutes}`,
        options.stopFile && `--stop-file ${quote(options.stopFile)}`].filter(Boolean).join(' ');
      return { result: {reason:'upgrade',role:actor,cursor:since}, acknowledged,
        text: `Sassato upgraded. Cursor unchanged. Use the installed CLI to re-arm: sassato wake --since ${since} --as ${actor} --workspace ${s.workspace} ${flags}`.trim() };
    }
    try { s.tx(() => s.event('waiter', actor, 'ended', { reason: 'error', cursor: null })); } catch { /* keep the original error */ }
    throw error;
  }
  dropBeat(s, actor);
  await retryBusy(() => s.tx(() => s.event('waiter', actor, 'ended', { reason: result.reason, cursor: result.cursor })));
  return formatWake(s,options,since,result,acknowledged,before.version,mergedWork(s,result));
}

/**
 * One waiter per role and workspace. The latest armed one still runs when it recorded no end and its process is
 * the very one that armed (start time and boot, so a killed waiter, a reused PID or a reboot never blocks).
 * Where the identity cannot be read (not Linux, another PID namespace) nothing is refused.
 */
function refuseSecondWaiter(s: Store, actor: string, cursor: number): void {
  // T2684: the waiter's own beat names its process; one that still lives is the waiter, whatever the log says. Exit 6.
  const running = runningWaiter(s, actor);
  check(!running, `A waiter for ${actor} in ${s.workspace} is already running (pid ${running?.pid}, started ${running?.started}). Nothing was saved or acknowledged: the saved cursor is still ${cursor}. Keep that one: its end wakes you.`, 6);
  const last = s.get(`SELECT action,detail,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action IN ('armed','ended') ORDER BY id DESC LIMIT 1`, s.ws, actor);
  if (last?.action !== 'armed') return;
  let armed: { pid?: unknown; identity?: unknown };
  try { armed = JSON.parse(last.detail) ?? {}; } catch { return; }
  if (typeof armed.identity !== 'string' || processIdentity(Number(armed.pid)) !== armed.identity) return;
  check(false, `A waiter for ${actor} in ${s.workspace} is already running (pid ${armed.pid}, armed ${last.created_at}). Nothing was acknowledged or armed. Keep that one: its end wakes you. To replace it, stop it first.`, 4);
}

/**
 * What a wait is for when the role does not say (T1534): the idle reason it gave since its previous waiter, else a
 * job of its own queued or running, else its open blocks that are not parked work (kind other), else nothing named.
 * A parked task never names a wait: every role holds some, and its waiting time is not spent on them.
 */
function waitCause(s: Store, actor: string): { text: string; source: string } | undefined {
  const previous = Number(s.get(`SELECT coalesce(max(id),0) id FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action='armed'`, s.ws, actor)!.id);
  const said = s.get(`SELECT detail FROM events WHERE workspace_id=? AND actor=? AND entity='idle' AND action='reason' AND id>? ORDER BY id DESC LIMIT 1`, s.ws, actor, previous);
  if (said) {
    // A detail that does not parse, or has no reason, names nothing rather than breaking every arm.
    let reason: unknown;
    try { reason = JSON.parse(said.detail).reason; } catch { /* unreadable detail */ }
    if (typeof reason === 'string' && reason.trim()) return { text: reason.slice(0, 300), source: 'idle-reason' };
  }
  const job = s.get(`SELECT kind FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running') ORDER BY id DESC LIMIT 1`, s.ws, actor);
  if (job) return { text: `a ${job.kind} job`, source: 'job' };
  const blocks = openBlocks(s, actor);
  return blocks ? { text: blocks, source: 'block' } : undefined;
}

/**
 * The role's open blocks that are not parked work. A block waiting on exactly one task (T1773) that is done or dropped in
 * this workspace names nothing the role waits for (T3482): it is left out here, and `blockers` marks it for triage.
 */
export function openBlocks(s: Store, actor: string): string {
  return s.all(`SELECT b.task_id,b.kind,b.waiting_on FROM blockers b JOIN tasks t ON t.workspace_id=b.workspace_id AND t.id=b.task_id
    WHERE b.workspace_id=? AND b.status='open' AND b.kind!='other' AND t.owner=? AND t.status NOT IN ('done','dropped')
    AND NOT EXISTS (SELECT 1 FROM tasks w WHERE w.workspace_id=b.workspace_id AND b.waiting_on='T'||w.id AND w.status IN ('done','dropped')) ORDER BY b.id DESC LIMIT 5`, s.ws, actor)
    .map((b) => `T${b.task_id} on ${b.waiting_on ?? b.kind}`).join(', ');
}

/** The answer to a nudge (T1253): why the role is not writing. A plain answer holds for up to one hour (T3054).
 * A reason with explicit hours holds for that time whatever changes (T1921). */
export function idleReason(s: Store, reason: string, hours?: number): Row {
  const actor = s.requireActor(), why = text(reason, 'idle reason', 500);
  const until = hours === undefined ? undefined : new Date(Date.now() + integer(hours, 'hours', 1, 24) * 3_600_000).toISOString();
  return s.tx(() => ({ event: `E${s.event('idle', actor, 'reason', { reason: why, ...(until ? { until } : {}) })}`, role: actor, reason: why,
    next: until ? `No new nudge before ${until}, whatever changes for you.`
      : 'No new nudge until one hour passes or something changes for you: urgent or needs-reply mail, a task assigned or made ready, a block resolved.' }));
}

/** The asks of the session checks for this wake. A check that fails never costs the wake. */
function askLines(s: Store, actor: string): string[] {
  let asks: Ask[];
  try { asks = askChecks(s, Date.now()); }
  catch (error) { return [`Session checks failed: ${error instanceof Error ? error.message : 'unexpected failure'}`]; }
  if (!asks.length) return [];
  return ['asks:', ...asks.map((ask) => `  ${ask.event}${ask.again ? ' (asked again)' : ''} · ${ask.seen} · ${ask.rule}`),
    `  Fix it, or answer: sassato explain E123 "why" --as ${actor} --workspace ${s.workspace}`];
}

function formatWake(s: Store, options: WakeOptions, since: number, result: WaitResult,
  acknowledged: string[], version?: number, merged?: Map<string, string>): WakeOutcome {
  const actor=s.requireActor();
  const stopFlag = options.stopFile ? ` --stop-file ${quote(options.stopFile)}` : '';
  const idleFlag = options.idleMinutes!==undefined && workspaceSettings(s).wake_mode!=='scored' ? ` --idle-minutes ${options.idleMinutes}` : '';
  const rearm = (ack: string[]) => `sassato wake --since ${result.cursor}${idleFlag} --as ${actor} --workspace ${s.workspace}${stopFlag}${ack.length ? ` --ack ${ack.join(',')}` : ''}`;
  const lines: string[] = [];
  if (acknowledged.length) lines.push(`Acknowledged ${acknowledged.join(', ')}.`);
  if (result.reason === 'stop') {
    const stop = result.stop!;
    lines.push(stop.file ? `STOP: the stop file ${stop.file} exists. Finish or stop the current step, checkpoint, and do not re-arm.`
      : `STOP ${stop.id} for ${actor}. Finish or stop the current step, checkpoint, run sassato stopped ${stop.id} --as ${actor} --workspace ${s.workspace}, and do not re-arm.`);
    lines.push(`Cursor ${result.cursor} not saved (a stop keeps it for the next start).`);
    return { text: lines.join('\n'), result, acknowledged };
  }
  // Everything is built first and the cursor saved last, so nothing is saved that was not ready to print.
  // T4245: kind mail is printed only under this caller's own claim; one given back meanwhile is left out unread.
  const may = kindMailGate(s, actor);
  // An unclaimed notice goes to the mail's sender, who holds no receipt of it.
  // The notice's text is rebuilt here: a staged wake keeps no M entry's summary.
  const entries = (result.digest?.entries ?? []).filter((entry) => entry.kind === 'unclaimed' || may(entry.id))
    .map((entry) => entry.kind === 'unclaimed' ? { ...entry, summary: unclaimedNotice(actor, s.workspace) } : entry);
  // A notice is not delivery of the mail it names: it is neither shown as that mail nor counted as delivered.
  const shown = new Set([...entries.filter((entry) => entry.kind !== 'unclaimed').map((entry) => entry.id), ...(result.message ? [String(result.message.id)] : [])]);
  const { rows: waitingRows, more: leftMore } = waiting(s, actor, shown);
  const left = waitingRows.filter((m) => may(`M${m.id}`));
  const delivered = [...[...shown].map((id) => (/^\d+$/.test(id) ? `M${id}` : id)), ...left.map((m) => `M${m.id}`)].filter((id) => /^M\d+$/.test(id));
  const claims = claimsFor(s, actor, delivered);
  const quiet = !entries.length && !left.length && result.reason === 'timeout';
  const idle=result.idle??result.scored?.idle;
  const unchanged=unchangedIdleText(idle);
  const idleOnly=unchanged&&!left.length&&!result.digest?.has_more&&entries.every(entry=>entry.unchanged)&&
    (result.reason===idle?.kind||result.reason==='digest');
  const body: string[] = [];
  if (!result.digest && result.reason !== 'timeout') body.push(unchanged??(result.nudge?`nudge: ${result.nudge.text}`:undefined)??`${result.reason==='own-work'?'reminder: ':''}${result.reason}${result.task ? ` ${result.task}` : ''}${result.message ? ` ${result.message.id} from ${result.message.sender}:\n${indent(wakeText(result.message.summary, result.message.id))}` : ''}`);
  if (!result.digest && result.question && result.reason === 'answer') {
    body.push(indent(detail(s, { id: result.question, from: actor, kind: 'answer', group: 'other', summary: result.question }, since, result.cursor)));
  }
  if (!result.digest && result.job) body.push(result.job.id+' '+jobSummary(result.job));
  if (!result.digest && result.reminder) body.push(indent(reminderText(s,result.reminder.id)));
  // A wake without a digest names its tasks only; say which of them have nothing left open.
  if(!options.pending && !result.digest && !unchanged) for(const task of result.tasks ?? []) {
    const over = merged?.get(task);
    if(over) body.push(indent(`${task}: ${over}`));
  }
  if(options.pending && !result.digest && result.tasks && !unchanged) {
    for(const task of result.tasks) body.push(indent(detail(s,{id:task,task,from:actor,kind:result.reason,group:'other',summary:task},since,result.cursor)));
  }
  if(result.digest?.score)body.push(scoreExplanation(result.digest.score));
  for (const group of result.digest?.score?['scored']:DIGEST_GROUPS) {
    // One record woken twice for the same reason (created, then handed over) is printed once, with both senders.
    const inGroup = new Map<string, { entry: DigestEntry; from: string[] }>();
    for (const entry of entries.filter((e) => group==='scored' || e.group === group)) {
      const key = `${entry.id}:${entry.kind}`, seen = inGroup.get(key);
      if (seen) { if (!seen.from.includes(entry.from)) seen.from.push(entry.from); } else inGroup.set(key, { entry, from: [entry.from] });
    }
    if (!inGroup.size) continue;
    if(group!=='scored')body.push(`${group}:`);
    for (const { entry, from } of inGroup.values()) {
      body.push(`  ${entry.id} · from ${from.join(', ')} · ${entry.kind}${entry.task && entry.task !== entry.id ? ` · ${entry.task}` : ''}`);
      // A nudge's text is the message (how to answer it, what is ready), so it is printed whole.
      if(entry.unchanged||entry.id==='nudge')body.push(indent(entry.summary));
      else if((options.pending||result.scored) && entry.tasks?.length) {
        for(const task of entry.tasks) body.push(indent(detail(s,{...entry,id:task,task},since,result.cursor,merged)));
      } else body.push(indent(detail(s, entry, since, result.cursor, merged)));
    }
  }
  if (left.length) {
    body.push('still to acknowledge:');
    for (const m of left) body.push(`  M${m.id} · from ${m.sender} · ${m.urgent ? 'urgent' : 'needs-reply'}\n${indent(wakeText(noticeBody(s,m.id,m.body), `M${m.id}`, 400))}`);
    if (leftMore) body.push(`  … and ${leftMore} older; list them: sassato inbox --as ${actor} --workspace ${s.workspace}`);
  }
  if (result.digest?.has_more) body.push('More notifications remain: handle these, then re-arm at once for the rest.');
  const direct = result.message && (result.reason === 'urgent' || result.reason === 'reply-needed') ? [String(result.message.id)] : [];
  const toAck = [...new Set([...direct, ...entries.filter((e) => /^M\d+$/.test(e.id) && (Boolean(result.scored) || ['urgent', 'reply-needed'].includes(e.kind))).map((e) => e.id), ...left.map((m) => `M${m.id}`)])];

  // The cursor is saved by commit(), which the caller runs after the text has been delivered (printed), so a
  // wake whose output never reached the session saves nothing.
  const commit = version===undefined || (result.mode==='scored' && result.reason==='timeout') ? undefined : (): { saved: boolean; line: string } => {
    try {
      const saved=s.tx(()=>{
        if(activeStop(s,[actor],options.stopFile))return false;
        saveNotificationProgress(s,{cursor:result.cursor,expected_version:version,scored:result.scored,idle:result.idle,delivered,claims});
        return true;
      });
      return saved?{saved,line:`Cursor ${result.cursor} saved.`}:
        {saved,line:'STOP requested during delivery; cursor preserved. Checkpoint and do not start work.'};
    }
    catch (error) {
      if (!(error instanceof AppError) || error.code !== 4) throw error;
      return { saved: false, line: `Cursor ${result.cursor} NOT saved: ${error.message}. Another waiter or session saved progress for ${actor}: do not re-arm from this cursor; read sassato progress show --as ${actor} --workspace ${s.workspace} and wake from the saved one.` };
    }
  };
  // Session checks ride a wake that was coming anyway (docs/session-checks.md), so a quiet wake with an ask
  // is printed in full.
  const asks=askLines(s,actor);
  // T3200: a confirmer's wake names the closes that wait for it in one line, never an entry per task; a wake with
  // nothing else new carries it too, since a waiting close may be all there is.
  const closes = closesLine(s, actor);
  if (quiet && !asks.length) {
    if (closes) lines.push(closes);
    lines.push(`Nothing new for ${actor} · cursor ${result.cursor} · re-arm: ${rearm([])}`);
    return { text: lines.join('\n'), result, acknowledged, delivered, claims, commit };
  }
  if(idleOnly && !asks.length){
    if (closes) lines.push(closes);
    lines.push(`nothing new: re-arm only · ${unchanged} · ${options.pending?'The launcher owns the waiter.':rearm([])}`);
    return {text:lines.join('\n'),result,acknowledged,delivered,claims,commit};
  }
  lines.push(`Wake for ${actor}: ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${result.digest ? ` (${result.digest.flush})` : ''} · cursor ${result.cursor}`, ...body, ...(closes ? [closes] : []), ...asks);
  if (options.pending) {
    lines.push('Handle this digest and checkpoint. The launcher owns the waiter.');
    if (toAck.length) lines.push(`Acknowledge handled mail with sassato ack ${toAck.join(' ')} --as ${actor} --workspace ${s.workspace}.`);
    return {text:lines.join('\n'),result,acknowledged,delivered,claims};
  }
  lines.push(`Then: handle these, put your writes and one checkpoint in one command, and re-arm in the same response: ${rearm(toAck)}`);
  if (toAck.length) lines.push(`(--ack ${toAck.join(',')} acknowledges that mail when the waiter starts; leave out any you have not handled.)`);
  return { text: lines.join('\n'), result, acknowledged, delivered, claims, commit };
}
