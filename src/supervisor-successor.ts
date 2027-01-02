import { RecoveryBlocked, verifyReservations } from './supervisor-isolation.js';
// T2228 step 2b-ii: acting on "would replace", planned replacements of fixture generations only. Off until a human
// names the role in actuate_roles. The service keeps no state of its own: what it did, and what blocks a role, are
// sassato events; process facts are read from /proc each time. One actuation per round. Anything unknown stops it,
// and a replacement that stops half way blocks the role until a human clears it.
import { verifySupervisedOptions } from './launch.js';
import { sweepClaims } from './kind-mail.js';
import { endedIn, silentEvidence, reportSilentRestart } from './supervisor-silence.js';
import { OWN_WRITE } from './mail-wait.js';
import { idleAlreadyAsked, idleBlocker, idleRequest, idleWorkFinished, readyEvent, requestIdleShutdown, tellKept } from './supervisor-idle.js';
import { retireHeld, hasPendingRetirementHandoff, jobTarget } from './supervisor-retire.js';
import { placementRound } from './supervisor-placement.js';
import { assertStays, reassignRound } from './reassign.js';
import { byFinish, assertFinishStart, endEndedHolds, offerSameFiles, reportLong, reportWaiting, returnPicked, startNext } from './supervisor-next.js';
import { holdActive, holdReason, installTransition, installWait, settleHold } from './install-hold.js';
import { recordEffort, startEffort, type StartEffort } from './task-effort.js';
import { changeOf, nextStartProblems, roleAtNextStart } from './role-next.js';
import { nextRuleChange } from './placement.js';
import { assertGenerationPlacement, readsJudged } from './supervisor-reads.js';
import { providerHold } from './usage-readings.js';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { currentPing } from './supervisor-notices.js';
import { PING_DEADLINE_MS } from './supervisor-monitor.js';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Row, Store } from './storage.js';
import { upkeepDone } from './standing-grants.js';
import { check, name, text } from './errors.js';
import { processIdentity, send } from './coordination.js';
import { activeStop } from './control.js';
import { processObservation, RefusedBeforeSignal } from './attended.js';
import { FixtureController, pendingStoppedRecovery, type FixtureLaunchSecret } from './fixture-controller.js';
import { positivelyGone } from './supervisor-monitor.js';
import { acquireSupervisorLock, requireSupervisorLease, type SupervisorLease } from './supervisor-locks.js';
import { firstBusyJob, separateJobs } from './jobs.js';
import { getSupervisorPolicy, type SupervisorPolicy } from './supervisor-policy.js';
import { assertRunsOn, codexReady, launchesOn, openStart, rolesAsked, startable, startConfiguration, START, START_FRESH_MS, type Asked } from './supervisor-start.js';
import { decideStartMode, readStartEvidence } from './supervisor-startmode.js';
import { RESTART, restartable, restartDead, restartStillAllowed } from './supervisor-restart.js';
import { getNotificationProgress } from './notification-progress.js';
import { decideReplacement, readReplacement, recordMatches, type Reads } from './supervisor-replace.js';
import { allowedKind,SUPERVISED } from './supervisor-kind.js';
import { supervisedLaunch,supervisedRuntime, parentOf } from './supervised-launch.js';
import { effortRound } from './supervisor-effort.js';
import { decide, heldLocks, lookAt, type RoundIo } from './supervisor-service.js';
import { handOver, startedElsewhere, systemdUnits, unitName, type UnitHost } from './supervisor-unit.js';
import { assertBySetting, waitsForRoom, workersRound } from './supervisor-workers.js';
import { finishBySetting, workersAfter, workersBefore } from './workers.js';
import { nudgeChain, nudgePace, underWorkers, workspaceSettings } from './workspace-settings.js';

const MARKER = 'SASSATO_SCOPE_MARKER';
export const scopeMarker = (workerId: string, generation: number): string => `${workerId}:${generation}`;

/** What a generation is started with. The tokens travel in the environment only: never into a log, an event or an error. */
/**
 * What a successor takes from the service's environment: who and where the user is, and where programs keep their files
 * (a provider signed in through files finds them). Nothing else: no key or token that happens to be set, no NODE_OPTIONS,
 * and none of the controller's own SASSATO_ variables.
 */
const INHERITED = /^(HOME|USER|LOGNAME|SHELL|PATH|TZ|TERM|TMPDIR|LANG|LANGUAGE|LC_(ALL|CTYPE|MESSAGES|COLLATE|NUMERIC|TIME|MONETARY|PAPER|NAME|ADDRESS|TELEPHONE|MEASUREMENT|IDENTIFICATION)|XDG_(RUNTIME_DIR|CONFIG_HOME|DATA_HOME|STATE_HOME|CACHE_HOME))$/;
export function workerEnvironment(db: string, secret: FixtureLaunchSecret, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  check(secret.new_intent && secret.launch_token && secret.worker_token, 'A replayed intent carries no credentials and starts nothing', 4);
  return {
    ...Object.fromEntries(Object.entries(from).filter(([name]) => INHERITED.test(name))), SASSATO_SUCCESSOR_DB: db, SASSATO_SUCCESSOR_DIST: fileURLToPath(new URL('.', import.meta.url)),
    SASSATO_SUCCESSOR_TRANSITION: secret.transition_id, SASSATO_SUCCESSOR_LAUNCH_TOKEN: secret.launch_token,
    SASSATO_WORKER_GENERATION: String(secret.generation), SASSATO_WORKER_TOKEN: secret.worker_token,
    [MARKER]: scopeMarker(secret.worker_id, secret.generation),
  };
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));
/** How long a scan reads again. Beside a busy loop on every core each pass can meet another starting process: 435 ms was the longest of 931 scans (T3161). */
const UNREADABLE_MS = 2000;
export interface Scope { leader: boolean; others: number[]; unknown: number[] }
/**
 * Every process carrying a generation's inherited marker, wherever it was reparented to. A process of our own user that
 * started no earlier than the leader and whose environment cannot be read is unknown; an older one cannot descend from
 * it. A process on its way in or out can refuse the read for a moment, so the whole table is then read again, within one
 * short wait: all of it, since a refused process may have left a child behind. `elsewhere` may show that an unreadable one
 * was started by something else; what it does not show stays unknown. A descendant that scrubs its environment is not seen: this is a cooperative boundary, not containment.
 */
export function scanScope(marker: string, leader: { pid: number; process_start: string }, proc = '/proc', read: (path: string) => string = (path) => readFileSync(path, 'utf8'), elsewhere: (pid: number, ticks: string) => boolean = () => false): Scope {
  const born = BigInt(leader.process_start.split(':').at(-1)!), wanted = `${MARKER}=${marker}`, uid = process.getuid!();
  const pass = (): Scope => {
    const out: Scope = { leader: false, others: [], unknown: [] };
    for (const entry of readdirSync(proc)) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry), dir = join(proc, entry);
      let young = true, ticks: string | undefined;
      try {
        if (statSync(dir).uid !== uid) continue;
        const stat = read(join(dir, 'stat')), fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ');
        if (fields[0] === 'Z' || fields[0] === 'X') continue;
        ticks = fields[19]!;
        young = BigInt(ticks) >= born;
        if (!read(join(dir, 'environ')).split('\0').includes(wanted)) continue;
        if (pid === leader.pid && leader.process_start.endsWith(`:${fields[19]}`)) out.leader = true;
        else out.others.push(pid);
      } catch (error) {
        if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) continue; // it ended while being read
        if (young && !(ticks && elsewhere(pid, ticks))) out.unknown.push(pid);
      }
    }
    return out;
  };
  let found = pass();
  for (const until = performance.now() + UNREADABLE_MS; found.unknown.length && performance.now() < until;) {
    Atomics.wait(PAUSE, 0, 0, 20);
    found = pass();
  }
  return found;
}

interface Holder { pid: number; start: string }
/** The terminal holder a supervised generation's bootstrap recorded, if it has one; by default of a released launch only. */
function holderOf(s: Store, generation: { id: string; generation: number }, released = true): Holder | undefined {
  const t = s.get(`SELECT payload FROM managed_transitions WHERE worker_id=? AND generation=? AND bootstrap_pid IS NOT NULL${released ? ' AND bootstrap_released_at IS NOT NULL' : ''} ORDER BY rowid DESC LIMIT 1`, generation.id, generation.generation);
  const payload = t && JSON.parse(t.payload);
  return payload?.context?.evidence_kind === SUPERVISED && payload.holder_pid && payload.holder_start ? { pid: payload.holder_pid, start: payload.holder_start } : undefined;
}

/**
 * The generation's tree by both finders: the marker, and the control group of its unit. A generation the supervisor did
 * not start has no unit, and the group is then simply absent. A group that cannot be read throws: unknown. Before the
 * generation is ended, its own terminal holder, by recorded pid and start, and only while it is the parent of the
 * recorded process, is not counted against it.
 */
function scanTree(s: Store, units: UnitHost, old: { id: string; generation: number; pid: number; process_start: string }, excused?: Holder): Scope {
  const scope = scanScope(scopeMarker(old.id, old.generation), old, undefined, undefined, (pid, ticks) => startedElsewhere(units, pid, ticks)), unit = unitName(old.id, old.generation), group = units.cgroup(unit);
  const members = units.members(group);
  // A live leader that we started in a unit, or that sits in one of this name, must be seen where we look, or "empty"
  // there would mean nothing.
  if (scope.leader) {
    const actual = units.cgroupOf(old.pid);
    const ours = !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND action='replaced' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? AND json_extract(detail,'$.unit')=? LIMIT 1", s.ws, old.id, old.generation, unit);
    const inside = (actual === group || actual.startsWith(`${group}/`)) && members.includes(old.pid);
    check(actual.startsWith('/') && (inside || (!ours && !actual.split('/').includes(unit))), `The generation's control group is not the one being read: ${actual || 'unreadable'}`, 4);
  }
  for (const pid of members) if (!(scope.leader && pid === old.pid) && !scope.others.includes(pid)) scope.others.push(pid);
  if (excused && scope.leader && parentOf(old.pid) === excused.pid && processIdentity(excused.pid) === excused.start) scope.others = scope.others.filter((pid) => pid !== excused.pid);
  return scope;
}
const unitsOf = (io: RoundIo): UnitHost => io.units ?? systemdUnits;

/**
 * A supervised Codex generation's recorded app server (its bootstrap's `codex_app_server`), and only for one: a Claude
 * generation, or a Codex one whose bootstrap recorded none, gets no allowance for helpers (T3159).
 */
function codexHelpers(s: Store, w: Row, context: Row): { app_server: { pid: number; start: string } } | undefined {
  if (w.provider !== 'codex' || context.evidence_kind !== SUPERVISED) return undefined;
  const t = s.get('SELECT payload FROM managed_transitions WHERE worker_id=? AND generation=? AND bootstrap_pid IS NOT NULL ORDER BY rowid DESC LIMIT 1', w.id, w.generation);
  const server = t ? JSON.parse(t.payload).codex_app_server : undefined;
  return Number.isSafeInteger(server?.pid) && typeof server?.start === 'string' ? { app_server: { pid: server.pid, start: server.start } } : undefined;
}

/**
 * The tree less what the process helper proves to be the Codex generation's own: its recorded app server, the leader's one watcher,
 * the server's one code-mode host, and the leader's one clipboard reader (T953). Each is proven there, from /proc, never by a name here; what
 * it does not prove stays in the tree and stands the replacement down, with its pid.
 */
function ownTree(scope: Scope, w: Row, codex: ReturnType<typeof codexHelpers>): Scope {
  if (!codex || !scope.leader) return scope;
  const seen = processObservation(w, false, codex), own = (seen.codex_own ?? {}) as Row;
  const proven = new Set<number>([own.app_server?.pid, own.host?.pid, own.watcher?.pid, ...((seen.helpers as Row[] | undefined) ?? []).map((h) => h.pid)].filter((pid): pid is number => Number.isSafeInteger(pid)));
  return { ...scope, others: scope.others.filter((pid) => !proven.has(pid)) };
}

const latestBlock = (s: Store, role: string): Row | undefined =>
  s.get("SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action IN ('blocked','cleared') ORDER BY id DESC LIMIT 1", s.ws, role);
export const blockedRole = (s: Store, role: string): boolean => latestBlock(s, role)?.action === 'blocked';

/** Only a human clears the supervisor's block. It resumes nothing: the generation's own record stays as it is. */
export function clearReplacementBlock(s: Store, role: string, reason: string): Row {
  return s.tx(() => {
    s.requireHuman(true);name(role);text(reason, 'reason', 2000);
    check(blockedRole(s, role), 'The role has no replacement block', 4);
    s.event('supervisor-replace', role, 'cleared', { reason });
    upkeepDone(s, 'supervise unblock', [role]);
    return { role, cleared: true, next: `This starts nothing and resumes nothing: ${AFTER_UNBLOCK.split('ROLE').join(role)}. A role that is not dead needs no more.` };
  });
}

/** What the supervisor itself last did with a role: begun and not answered by anything later means it was cut off. */
const lastStep = (s: Store, role: string): string | undefined =>
  s.get("SELECT action FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role)?.action;
const record = (s: Store, role: string, action: string, detail: Record<string, unknown>): void => s.tx(() => { s.event('supervisor-replace', role, action, detail); });
const reportedDead = (s: Store, w: Row): boolean =>
  !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='blocked' AND json_extract(detail,'$.dead')=? LIMIT 1", s.ws, w.role, scopeMarker(w.id, w.generation));

/** The transition of this id while it is still open for the worker's current generation: ready, retiring, or an unreleased start. */
const openTransition = (s: Store, id: string): Row | undefined => {
  const t = s.get('SELECT t.id,t.state,t.bootstrap_released_at FROM managed_transitions t JOIN managed_workers w ON w.id=t.worker_id AND w.generation=t.generation WHERE w.workspace_id=? AND t.id=?', s.ws, id);
  return t && (t.state === 'ready' || t.state === 'retiring' || (t.state === 'starting' && !t.bootstrap_released_at)) ? t : undefined;
};
const since = (s: Store, role: string, action: string, id: number): boolean =>
  !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action=? AND id>? LIMIT 1", s.ws, role, action, id);

/**
 * The standing block whose own transition was never suspended since: the controller's own event says so, written in one
 * transaction with the suspension. Once it was, what a human does with the transition is theirs.
 */
function unsuspended(s: Store, role: string): { transition: Row; reason: string } | undefined {
  const block = latestBlock(s, role);
  if (block?.action !== 'blocked') return;
  const { transition, reason } = JSON.parse(block.detail) as { transition?: string; reason: string };
  if (transition && s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='managed-transition' AND entity_id=? AND action IN ('blocked','stopped') AND id>? LIMIT 1", s.ws, transition, block.id)) return;
  const open = transition ? openTransition(s, transition) : undefined;
  return open ? { transition: open, reason } : undefined;
}

interface Hold { controller: () => FixtureController; maintenance: SupervisorLease }
function suspendBlocked(s: Store, io: RoundIo, role: string, { controller, maintenance }: Hold): void {
  const due = unsuspended(s, role);
  if (!due) return;
  // A controller that cannot be had (an earlier one live or uncertain) must not keep the block from being told.
  try {
    if (due.transition.state === 'starting') controller().cancelUnreleasedIntent(due.transition.id, due.reason, maintenance);
    else controller().blockTransition(due.transition.id, due.reason, maintenance);
  } catch (error) { io.log({ event: 'actuation', role, step: 'suspend', outcome: String((error as Error).message) }); }
}

/** The block first, in its own write; then the controller's suspension; the mail last, so a mail that fails undoes nothing. */
function blockRole(s: Store, io: RoundIo, role: string, phase: string, reason: string, more: Record<string, unknown> = {}, hold?: Hold): void {
  if (!blockedRole(s, role)) record(s, role, 'blocked', { phase, reason, ...more });
  io.log({ event: 'actuation', role, step: 'blocked', phase, reason });
  if (hold) suspendBlocked(s, io, role, hold);
  tell(s, io, role);
}

/** Tells of the standing block until the urgent mail has gone: a send that failed or was cut off is tried again. */
function tell(s: Store, io: RoundIo, role: string): void {
  const block = latestBlock(s, role);
  if (block?.action !== 'blocked') return;
  if (since(s, role, 'told', block.id)) return;
  const { phase, reason } = JSON.parse(block.detail) as { phase: string; reason: string };
  const state = s.get('SELECT state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)?.state ?? 'absent';
  const settings = workspaceSettings(s);
  const told = (settings.replace_tells ?? nudgeChain(settings)).filter((r) => r !== role && r !== s.actor).slice(0, 2);
  if (!told.length) io.log({ event: 'actuation', role, step: 'tell', outcome: 'nobody to tell' });
  for (const [i, to] of told.entries()) {
    try {
      s.tx(() => {
        if (latestBlock(s, role)?.id !== block.id) return;
        send(s, [to], `Supervisor: replacing ${role} stopped (${phase}): ${reason}. The controller record reads ${state}. The role is blocked until a human runs sassato supervise unblock ${role}.`, { urgent: i === 0, watcher: true, replacementBlock: { id: block.id, role } });
        if (i === 0) record(s, role, 'told', { to });
      });
    } catch (error) { io.log({ event: 'actuation', role, step: 'tell', to, outcome: String((error as Error).message) }); }
  }
}

/** A human who takes a role out of the switch stops a replacement at its next step. */
const enrolled = (s: Store, role: string): boolean => {
  const settings = workspaceSettings(s);
  return !!settings.actuate_roles?.includes(role) && !!settings.replace_roles?.includes(role);
};
const SWITCHED_OFF = 'The role was taken out of actuate_roles';

const unreadable = <T>(fn: () => T): T | 'unreadable' => { try { return fn(); } catch { return 'unreadable'; } };
const lockReads = (io: RoundIo): string[] | 'unreadable' => io.locks.length ? unreadable(() => heldLocks(io.locks, '/proc/locks', true)) : 'unreadable';

function readNow(s: Store, role: string, now: number, io: RoundIo, retiring = false): Reads {
  const look = s.snapshot(() => (io.look ?? lookAt)(s, role, now, heldLocks(io.locks)));
  return readReplacement(s, role, look, lockReads(io), io.locks.length > 0, retiring);
}

/**
 * The re-read once the predecessor has exited, before the successor is spawned and again before it is released: the
 * new generation has no process of its own on record yet, so the old one must be gone and its marked tree empty.
 */
function mustStillHold(s: Store, role: string, now: number, io: RoundIo, context: Row, old: { id: string; generation: number; pid: number; process_start: string }): void {
  const look = s.snapshot(() => (io.look ?? lookAt)(s, role, now, heldLocks(io.locks)));
  const scope = unreadable(() => scanTree(s, unitsOf(io), old));
  const reads: Reads = {
    role, launched: { generation: old.generation, state: 'exited', external_id: null }, checkpoint: 'saved this generation', waiter: 'ended this generation, none open',
    boundary: positivelyGone(old.pid, old.process_start) ? 'acknowledged with a saved checkpoint' : 'unreadable',
    descendants: scope === 'unreadable' || scope.unknown.length ? 'unreadable' : scope.others.length,
    jobs: look.jobs, locks: lockReads(io), stop: look.stop || !!activeStop(s, [role, s.requireActor()]), matches: unreadable(() => recordMatches(s, role, context)),
  };
  const held = holdActive(s);
  check(!installTransition(s, now), 'A fresh supervisor round is required after install', 4);
  const answer = held ? { verdict: 'held', because: [holdReason(held)] } : decideReplacement(reads);
  io.log({ event: 'actuation', step: 're-read', ...reads, ...(scope === 'unreadable' ? {} : { marked: scope.others, unreadable_processes: scope.unknown }), ...answer });
  check(answer.verdict === 'would replace', answer.because.join('; '), 4);
  check(enrolled(s, role), SWITCHED_OFF, 4);
}

async function waitFor<T>(read: () => T | undefined | false, ms: number, label: string): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    check(performance.now() < until, `Timed out waiting for ${label}`, 4);
    await delay(50);
  }
}

const REFUSED = 'Only fixture generations, and supervised ones of a role in real_roles, are acted on';
const readyDrain = (s: Store, w: Row): Row | undefined =>
  s.get("SELECT * FROM managed_transitions WHERE worker_id=? AND generation=? AND state='ready' ORDER BY rowid DESC LIMIT 1", w.id, w.generation);

/** How long a successor the supervisor released may take to read its way back in before somebody is told. */
const RECONCILE_MS = 10 * 60_000;
/** Whether a successor of the supervisor's own has been reconciling for longer than that. */
const overdue = (s: Store, w: Row, now: number): boolean => {
  const released = s.get("SELECT t.bootstrap_released_at at FROM managed_transitions t WHERE t.worker_id=? AND t.generation=? AND t.bootstrap_released_at IS NOT NULL AND EXISTS(SELECT 1 FROM events e WHERE e.workspace_id=? AND e.entity='supervisor-replace' AND e.action='replaced' AND json_extract(e.detail,'$.worker_id')=t.worker_id AND json_extract(e.detail,'$.generation')=t.generation)", w.id, w.generation, s.ws)?.at as string | undefined;
  return !!released && now - Date.parse(released) > RECONCILE_MS;
};
const reportedHung = (s: Store, w: Row): boolean =>
  !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='blocked' AND json_extract(detail,'$.hung')=? LIMIT 1", s.ws, w.role, scopeMarker(w.id, w.generation));

const AFTER_UNBLOCK = `nothing starts a dead role: a human runs 'sassato supervise retire ROLE --reason TEXT', then 'sassato supervise start ROLE --task T --checkout CK'`;
/** A dead role already reported: until a human clears it, say so each round; once cleared, say what is theirs to do, once, and be quiet. */
function deadReported(s: Store, role: string, none: (reason: string) => undefined): undefined {
  const block = latestBlock(s, role);
  if (block?.action !== 'cleared') return none('the recorded process is gone; reported before');
  // Check and write in one transaction: only the round that wrote the mark says it.
  if (!s.tx(() => { if (since(s, role, 'noted', block.id)) return false; s.event('supervisor-replace', role, 'noted', { reason: 'cleared by a human' }); return true; })) return;
  return none(`cleared by a human; the recorded process is gone and ${AFTER_UNBLOCK.split('ROLE').join(role)}`);
}

type Candidate = { kind: 'planned' | 'half way' } | { kind: 'ask idle' | 'dead' | 'hung' | 'silent' | 'ending cut'; marker: string };

/** A live generation this long silent, past an unanswered ping, is ended for a role in end_silent_roles (T2425 slice 3 B). */
export const SILENT_MS = 30 * 60_000;
/**
 * Whether a running supervised Codex generation of a role in end_silent_roles is silent: released half an hour or more ago,
 * no write of its own for half an hour, and the observation's verdict 'unanswered' (ready work, alive, no job) with two pings
 * in a row that a wake gave it and it let pass (T5985). Anything else, and anything unreadable, is not silent.
 */
function silence(s: Store, w: Row, now: number, io: RoundIo): { silent: boolean; why: string } {
  const role = w.role as string;
  // A role can resume between observation and actuation. Wait for its post-sleep observation.
  if (io.clock?.deferred?.has(role)) return { silent: false, why: 'ping awaits a post-sleep check' };
  if (w.provider !== 'codex' || w.state !== 'running' || !workspaceSettings(s).end_silent_roles?.includes(role) || !restartable(s, w)) return { silent: false, why: 'not a role whose silent generation is ended' };
  const released = s.get('SELECT max(bootstrap_released_at) at FROM managed_transitions WHERE worker_id=? AND generation=?', w.id, w.generation)?.at as string | null;
  if (!released || !Number.isFinite(Date.parse(released)) || now - Date.parse(released) < SILENT_MS) return { silent: false, why: 'released less than half an hour ago, or when is unreadable' };
  let decision, missed;
  try { const look = (io.look ?? lookAt)(s, role, now, io.locks); if (look.last_write && !(now - Date.parse(look.last_write) >= SILENT_MS)) return { silent: false, why: 'wrote within half an hour, or when is unreadable' }; missed = look.missed ?? 0; decision = decide(look, nudgePace(workspaceSettings(s)).minutes); }
  catch (error) { return { silent: false, why: `cannot be read: ${String((error as Error).message ?? error).slice(0, 300)}` }; }
  if (decision.verdict === 'unanswered' && missed < 2) return { silent: false, why: `${missed} of the 2 unanswered pings an ending needs: ${decision.reason}` };
  return decision.verdict === 'unanswered' ? { silent: true, why: decision.reason } : { silent: false, why: `${decision.verdict}: ${decision.reason}` };
}
/** What there is to do for a role, read without a lock and read again under it. */
function candidate(s: Store, role: string, now: number, io: RoundIo): Candidate | undefined {
  const none = (reason: string, more: Record<string, unknown> = {}): undefined => { io.log({ event: 'actuation', role, step: 'none', reason, ...more }); };
  // Each actuation runs to its end inside one call under the controller lock: one begun and never answered was cut off.
  if (lastStep(s, role) === 'started') return { kind: 'half way' };
  const w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w) return none('not launched by the supervisor');
  // An ending of a silent generation that a crash cut off between its retiring and its end: ours to finish.
  if (w.state === 'retiring' && openEnding(s, w)) return { kind: 'ending cut', marker: scopeMarker(w.id, w.generation) };
  // Between its steps, but not through us: a first start, or a person at the controller. It is theirs to finish.
  if (['starting', 'retiring', 'exited', 'blocked', 'stopped'].includes(w.state)) return none(`the record is ${w.state}`);
  // A record of a kind not to be acted on is not even blocked or mailed about: the human's switch covers all of it.
  if (!allowedKind(s, role, JSON.parse(w.context))) return none(REFUSED);
  if (w.pid && w.process_start && positivelyGone(w.pid, w.process_start))
    return reportedDead(s, w) ? deadReported(s, role, none) : { kind: 'dead', marker: scopeMarker(w.id, w.generation) };
  if (w.state === 'reconciling' && overdue(s, w, now))
    return reportedHung(s, w) ? none('the successor is still reconciling; reported before') : { kind: 'hung', marker: scopeMarker(w.id, w.generation) };
  if (w.state === 'running' && silence(s, w, now, io).silent) return { kind: 'silent', marker: scopeMarker(w.id, w.generation) };
  if (w.state === 'running' && enrolled(s,role) && idleWorkFinished(s,w) && !idleAlreadyAsked(s,w))
    return { kind: 'ask idle', marker: scopeMarker(w.id,w.generation) };
  const drain = readyDrain(s, w);
  if (drain && !allowedKind(s, role, JSON.parse(drain.payload).ready_context)) return none(REFUSED);
  const reads = readNow(s, role, now, io), answer = decideReplacement(reads);
  if (answer.verdict === 'would replace' && answer.planned) return { kind: 'planned' };
  io.log({ event: 'actuation', role, step: 'none', ...answer });
  tellWaiting(s, role, now, io, answer.because.join('; '));
}
/** A generation that wrote ready and cannot be ended for long is told once, while the rounds go on looking (T6554). */
function tellWaiting(s: Store, role: string, now: number, io: RoundIo, reason: string): void {
  const to = reportWaiting(s, role, now, reason);
  if (to) io.log({ event: 'actuation', role, step: 'waiting', to, reason });
}

/** A generation whose launch intent is recorded: its unit, its registration, the reads again and its release. */
/** A Codex bootstrap makes its conversation (one short model call) before it registers. */
const CODEX_REGISTER_MS = 150_000;
async function bringUp(s: Store, role: string, now: number, io: RoundIo, controller: FixtureController, maintenance: SupervisorLease, transition: string, secret: FixtureLaunchSecret, context: Row, reread: () => void): Promise<{ unit: string; pid: number }> {
  const units = unitsOf(io), supervised = context.evidence_kind === SUPERVISED;
  const unit = unitName(secret.worker_id, secret.generation), group = units.cgroup(unit);
  // A unit of this name, or anything left in its group, is not ours to start over.
  check(!units.members(group).length, `The successor's control group is not empty: ${unit}`, 4);
  const env = workerEnvironment(s.path, secret);
  const handed = handOver(supervised ? supervisedLaunch(s, role, secret, env) : { executable: context.configuration.executable, argv: context.configuration.argv, env });
  const bound = (registered: number): void => {
    const state = units.show(unit);
    check(['active', 'activating'].includes(state.active), `the successor's unit ended (${state.active || 'unknown'})${['active', 'activating'].includes(state.active) ? '' : endedIn(role, secret.worker_id, secret.generation)}`, 4);
    // A fixture successor is the unit's main process; a supervised one is the child of the holder, which is.
    const main = supervised ? holderOf(s, { id: secret.worker_id, generation: secret.generation }, false) : undefined;
    check(!supervised || main && parentOf(registered) === main.pid && processIdentity(main.pid) === main.start, 'The registered process is not the child of its terminal holder', 4);
    const members = units.members(group), inUnit = (pid: number): boolean => units.cgroupOf(pid) === group && members.includes(pid);
    check((main?.pid ?? registered) === state.mainPid && state.cgroup === group && inUnit(registered) && inUnit(state.mainPid), 'The registered process is not the main process of the successor\'s unit', 4);
  };
  let pid: number;
  try {
    check(!holdActive(s) && !installTransition(s, now), 'An install interrupted the launch', 4);
    await units.start(unit, context.working_dir, handed.command);
    io.log({ event: 'actuation', role, step: 'spawned', unit, generation: secret.generation });
    pid = await waitFor(() => {
      const state = units.show(unit);
      check(['active', 'activating'].includes(state.active), `the successor's unit ended (${state.active || 'unknown'})${['active', 'activating'].includes(state.active) ? '' : endedIn(role, secret.worker_id, secret.generation)}`, 4);
      const registered = s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?', transition)?.bootstrap_pid as number | null;
      if (!registered) return false;
      bound(registered);
      return registered;
    }, supervised && context.configuration?.provider === 'codex' ? CODEX_REGISTER_MS : 30_000, 'the successor to register');
  } finally { handed.discard(); }
  reread();
  bound(pid); // the re-read takes time: the successor is looked at again just before it is let go
  await controller.releaseBootstrap(transition, maintenance);
  return { unit, pid };
}

/** Before a first start and again before its release: there is no predecessor, so STOP, the locks, the jobs and the record. */
function startClear(s: Store, role: string, now: number, io: RoundIo, context?: Row): void {
  const look = s.snapshot(() => (io.look ?? lookAt)(s, role, now, heldLocks(io.locks))), locks = lockReads(io);
  check(!look.stop && !activeStop(s, [role, s.requireActor()]), 'A STOP is active or unknown', 4);
  const held = holdActive(s);
  check(!held, held ? holdReason(held) : '', 4);
  check(!installTransition(s, now), 'A fresh supervisor round is required after install', 4);
  check(locks !== 'unreadable', 'The lock table cannot be read, or no lock file is named', 4);
  check(!locks.length, `Protected lock(s) held: ${locks.join(', ')}`, 4);
  check(look.jobs === 0, `${look.jobs} sassato job(s) waiting or running for the role`, 4);
  check(enrolled(s, role), SWITCHED_OFF, 4);
  if (!context) return;
  const matches = recordMatches(s, role, context);
  for (const key of ['owner', 'checkout', 'dirty', 'configuration', 'cursor'] as const) check(matches[key] === true, `${key} differs from the launch record or cannot be read`, 4);
}

/** The transition a request's launch intent recorded, if it got that far. */
export const intentOf = (s: Store, role: string, asked: Asked): Row | undefined =>
  s.get('SELECT t.id,t.worker_id,t.bootstrap_released_at FROM managed_transitions t JOIN managed_workers w ON w.id=t.worker_id WHERE w.workspace_id=? AND w.role=? AND t.idempotency_key=?', s.ws, role, `start-${asked.id}`);

export function startOutcome(s: Store, role: string, io: RoundIo, asked: Asked, action: 'started' | 'refused', detail: Record<string, unknown>): void {
  const report = s.tx(() => {
    // Never after a newer open request: that one would no longer be read. Nor twice: a human may have cancelled it (T4728).
    const open = openStart(s, role);
    if (open?.id === asked.id) s.event(START, role, action, { request: asked.id, ...detail });
    if (action === 'refused' && !detail.transition) returnPicked(s, role, asked, String(detail.reason ?? 'no reason'));
    return action === 'started' && open?.id === asked.id ? open : undefined;
  });
  io.log({ event: 'actuation', role, step: `start-${action}`, ...detail });
  if (report) {
    try { reportSilentRestart(s, role, report); }
    catch (error) {
      io.log({ event: 'restart', role, step: 'report-failed', reason: String((error as Error).message ?? error).slice(0, 1000) });
    }
  }
  // A restart the round could not carry out leaves the role with no session: said, never left quiet (T2425 slice 3).
  if (action === 'refused' && (asked as Asked & { by?: string }).by === 'restart' && !blockedRole(s, role))
    blockRole(s, io, role, 'restart refused', `the new start after a dead generation was refused: ${String(detail.reason ?? 'no reason')}`);
}

// The round's own time may lie behind: what came before in the round took its while.
const tooOld = (asked: Asked, now: number): boolean => Math.max(now, Date.now()) - Date.parse(asked.at) > START_FRESH_MS;
const TOO_OLD = 'The request is older than 15 minutes; ask again';

/**
 * A request nobody can act on (a blocked role, a controller that cannot be taken) still ends, so it can be asked again:
 * an old one that never reached its intent, and one cut off after its block was written. Read and written in one
 * transaction, so that a newer request is never closed in its place.
 */
function closeStale(s: Store, role: string, now: number, io: RoundIo): void {
  const closed = s.tx(() => {
    const asked = openStart(s, role);
    if (!asked) return;
    const made = intentOf(s, role, asked);
    const reason = !made ? tooOld(asked, now) ? TOO_OLD : undefined : blockedRole(s, role) ? 'it was cut off; the role is blocked' : undefined;
    if (!reason) return;
    const detail = { reason, ...(made ? { transition: made.id } : {}) };
    s.event(START, role, 'refused', { request: asked.id, ...detail });
    if (!made) returnPicked(s, role, asked, reason);
    return detail;
  });
  if (closed) io.log({ event: 'actuation', role, step: 'start-refused', ...closed });
}

/** Released and recorded as such, a start that was cut off lacks only its outcome. */
function onlyUnrecorded(s: Store, role: string, made: Row): boolean {
  const last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  return !!made.bootstrap_released_at && last?.action === 'replaced' && JSON.parse(last.detail).worker_id === made.worker_id;
}

/**
 * The controller cannot be recovered. A start that got to its intent and is old by now would be tried at every round
 * with its request open: its outcome is recorded where nothing but it is missing, and the role is blocked where not.
 */
function giveUpStart(s: Store, role: string, now: number, io: RoundIo, asked: Asked, error: unknown): void {
  const made = intentOf(s, role, asked);
  if (!made || !tooOld(asked, now)) return;
  if (onlyUnrecorded(s, role, made)) return startOutcome(s, role, io, asked, 'started', { worker_id: made.worker_id });
  const why = String((error as Error).message ?? error).slice(0, 1000);
  blockRole(s, io, role, 'found half way', `an earlier first start did not finish and the controller cannot be recovered: ${why}`, { transition: made.id });
  startOutcome(s, role, io, asked, 'refused', { reason: 'it was cut off; the role is blocked', transition: made.id });
}

/** Closing an existing intent needs no spare slot. A partial takeover cannot authorize a suspension. */
function closeInterrupted(s: Store, role: string, io: RoundIo, asked: Asked, cut: Row, hold?: Hold): void {
  if (onlyUnrecorded(s, role, cut)) return startOutcome(s,role,io,asked,'started',{worker_id:cut.worker_id});
  blockRole(s,io,role,'found half way','an earlier first start did not finish',{transition:cut.id},hold);
  startOutcome(s,role,io,asked,'refused',{reason:'it was cut off; the role is blocked',transition:cut.id});
}

/**
 * A first start a human asked for: tried once, its outcome recorded, never again by itself. One that was cut off after
 * its launch intent is found by the intent's key and blocks the role.
 */
async function startFirst(s: Store, role: string, now: number, io: RoundIo, controller: FixtureController, maintenance: SupervisorLease, asked: Asked): Promise<void> {
  const outcome = (action: 'started' | 'refused', detail: Record<string, unknown>): void => startOutcome(s, role, io, asked, action, detail);
  const cut = intentOf(s, role, asked);
  if (cut) return closeInterrupted(s,role,io,asked,cut,{controller:()=>controller,maintenance});
  let secret: FixtureLaunchSecret, effort: StartEffort;
  try {
    check(!tooOld(asked, now), TOO_OLD, 4);
    const settings = workspaceSettings(s);
    check(settings.stop_file !== null, 'A stop file must be configured before the supervisor starts anything', 4);
    check(settings.busy_checks.length > 0, 'Protected-job checks must be configured', 4);
    check(process.env.XDG_RUNTIME_DIR, 'XDG_RUNTIME_DIR is not set: a successor could not be handed its environment', 4);
    startable(s, role, asked.task, asked.checkout, false, undefined, asked);
    // Older restart requests were written only for Codex. Keep the provider bound across retirement.
    const restartProvider = asked.provider ?? 'codex';
    check((asked as Asked & { by?: string }).by !== 'restart' || restartStillAllowed(s, role, restartProvider), 'A restart is asked for a role no longer in restart_roles or whose provider changed', 4);
    assertFinishStart(s, role, asked);
    assertBySetting(s, role, asked); assertStays(s, asked);
    assertRunsOn(s, role, asked);
    await codexReady(s, role);
    supervisedRuntime(s.path, randomUUID(), 1);
    startClear(s, role, now, io);
    // Clean or resume (F531): one function chooses and the choice is logged with each condition; nothing is in flight here, startClear refused otherwise.
    const earlier = s.get('SELECT detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action=\'requested\' AND id<? ORDER BY id DESC LIMIT 1', s.ws, START, role, asked.id);
    const choice = decideStartMode(readStartEvidence(s, role, asked.task, earlier ? JSON.parse(earlier.detail as string).task ?? null : null, []), role);
    io.log({ event: 'start-mode', role, task: asked.task, mode: choice.mode, reason: choice.reason, conditions: choice.conditions });
    // A failure after the intent blocks the role for good, so the commonest one is read first: a user manager that
    // cannot be asked, or a control group that cannot be read.
    const units = unitsOf(io), probe = unitName(randomUUID(), 1);
    check(!units.members(units.cgroup(probe)).length, `The successor's control group is not empty: ${probe}`, 4);
    units.show(probe);
    const configuration = startConfiguration(s, role);
    // T3133: the effort this start passes, decided now so that one the provider does not know refuses before any intent.
    effort = startEffort(s, role, asked.task, s.role(role), !!asked.read);
    io.log({ event: 'effort', role, task: asked.task, effort: effort.effort, source: effort.source });
    verifySupervisedOptions(configuration, effort.effort);
    // What was captured, not the records again: a change made and undone between the two reads is seen only here.
    assertRunsOn(s, role, asked, launchesOn(configuration, effort.effort));
    // Read again after the waits above, from what is launched: the provider must still match the request.
    check((asked as Asked & { by?: string }).by !== 'restart' || restartStillAllowed(s, role, restartProvider) && configuration.role_settings?.provider === restartProvider, 'A restart is asked for a role no longer in restart_roles or whose provider changed', 4);
    secret = await controller.beginLaunch({ role, task: asked.task, checkout: asked.checkout, directory: configuration.cwd, configuration, idempotency_key: `start-${asked.id}`, start_request: asked.id, ...(asked.read ? { read: asked.read } : {}) }, maintenance, true, () => {
      const confirmed = verifyReservations(s, role, asked, io);
      return () => {
        check(!holdActive(s) && !installTransition(s, now), 'An install interrupted first-start admission', 4);
        verifyReservations(s, role, asked, io, confirmed);
        check(openStart(s, role)?.id === asked.id, 'The request was cancelled or refused while the start was made', 4);
        assertFinishStart(s, role, asked);
        assertBySetting(s, role, asked); assertStays(s, asked);
        assertRunsOn(s, role, asked);
      };
    });
  } catch (error) {
    if (holdActive(s) || installTransition(s, now)) return;
    return outcome('refused', { reason: String((error as Error).message ?? error).slice(0, 1500) });
  }
  record(s, role, 'started', { worker_id: secret.worker_id, generation: secret.generation, transition: secret.transition_id });
  recordEffort(s, role, secret, effort);
  // Read after the intent, outside the refusals above: a failure from here on is never "changes nothing".
  let unit: string;
  try {
    const context = JSON.parse(s.get('SELECT context FROM managed_workers WHERE id=?', secret.worker_id)!.context as string) as Row;
    const up = await bringUp(s, role, now, io, controller, maintenance, secret.transition_id, secret, context, () => startClear(s, role, now, io, context));
    unit = up.unit;
    record(s, role, 'replaced', { worker_id: secret.worker_id, generation: secret.generation, pid: up.pid, unit, first: true });
    io.log({ event: 'actuation', role, step: 'released', generation: secret.generation, pid: up.pid });
  } catch (error) {
    const reason = String((error as Error).message ?? error).slice(0, 1500);
    blockRole(s, io, role, 'first start', reason, { transition: secret.transition_id }, { controller: () => controller, maintenance });
    return outcome('refused', { reason, transition: secret.transition_id });
  }
  outcome('started', { worker_id: secret.worker_id, unit });
}

/**
 * T6554: refused with certainty before any signal: the same live process is ready again and the next round looks. What
 * comes in the last moment (a process, a job, a task, a read, a STOP) is no reason to leave the role to a human; one that
 * stays is said once (reportWaiting). False when the process or the record is not what it was: then the role is blocked.
 */
function backToReady(s: Store, role: string, old: { id: string; generation: number; pid: number; process_start: string }, transition: string, locks: readonly [SupervisorLease, SupervisorLease], reason: string): boolean {
  try {
    return s.tx(() => {
      // Asked with the write lock held: the process may have ended while this waited for it.
      if (processIdentity(old.pid) !== old.process_start) return false;
      for (const lease of locks) requireSupervisorLease(lease, 'exclusive');
      const at = new Date().toISOString(), one = (sql: string, ...values: (string | number)[]) => check(s.run(sql, at, ...values).changes === 1, 'The record changed', 4);
      one("UPDATE managed_workers SET state='ready',updated_at=? WHERE id=? AND generation=? AND state='retiring' AND pid=? AND process_start=?", old.id, old.generation, old.pid, old.process_start);
      one("UPDATE managed_transitions SET state='ready',updated_at=? WHERE id=? AND worker_id=? AND generation=? AND state='retiring'", transition, old.id, old.generation);
      s.event('supervisor-replace', role, 'unchanged', { reason, back_to_ready: true });
      return true;
    });
  } catch { return false; }
}

async function replace(s: Store, role: string, now: number, io: RoundIo, policy: SupervisorPolicy, controller: FixtureController, lock: SupervisorLease, maintenance: SupervisorLease): Promise<void> {
  if (holdActive(s) || installTransition(s, now)) return;
  const settings = workspaceSettings(s), w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)!;
  const drain = readyDrain(s, w);
  check(drain, 'No ready drain transition', 4);
  const context = JSON.parse(drain.payload).ready_context as Row;
  // Everything the signal needs is checked before the worker is moved to retiring.
  check(allowedKind(s, role, context), REFUSED, 4);
  const supervised = context.evidence_kind === SUPERVISED;
  check(settings.stop_file !== null, 'A stop file must be configured before the supervisor signals anything', 4);
  check(settings.busy_checks.length > 0, 'Protected-job checks must be configured', 4);
  check(process.env.XDG_RUNTIME_DIR, 'XDG_RUNTIME_DIR is not set: a successor could not be handed its environment', 4);
  const old = { id: w.id as string, generation: w.generation as number, pid: w.pid as number, process_start: w.process_start as string };
  // T3133: the successor's effort, from the task the worker holds now; one the provider does not know refuses before the signal.
  const idle = !!idleRequest(s,w);
  // A person may cancel the hand-over at any moment, so it is read again before the signal and in the retirement (T6682).
  let transferring = hasPendingRetirementHandoff(s, w);
  const arrived = idle ? idleBlocker(s, w) : undefined;
  check(!arrived, `Work arrived after the idle handover request: ${arrived}`, 4);
  const planEffort = () => {
    if (idle || transferring) return undefined;
    const r = roleAtNextStart(s, role);
    const planned = startEffort(s, role, context.task_id, r, !!context.read);
    if (supervised) assertGenerationPlacement(s, role, context, { provider: r.provider, model: r.model, advisor: r.advisor, effort: planned.effort });
    return planned;
  };
  let effort = planEffort();
  if (effort) io.log({ event: 'effort', role, task: context.task_id, generation: old.generation + 1, effort: effort.effort, source: effort.source });
  const startable = () => {
    if (!supervised || idle || transferring) return;
    // A runtime directory or interpreter that cannot be used is found now, not after the predecessor is gone.
    supervisedRuntime(s.path, old.id, old.generation + 1);
    // T4624: before the signal, while the generation still runs: the successor's model and advisor, a stored change
    // included, must be full ids, and its Claude Code must take the --effort it would be given.
    const problems = nextStartProblems(s, role);
    check(!problems.length, problems.join(' '), 4);
    verifySupervisedOptions(context.configuration, effort?.effort);
  };
  startable();
  const units = unitsOf(io), holder = holderOf(s, old), codex = codexHelpers(s, w, context), before = ownTree(scanTree(s, units, old, holder), w, codex);
  check(before.leader && !before.others.length && !before.unknown.length,
    `The generation's process tree is not known to be the recorded process alone (marked leader ${before.leader}, others ${before.others.join(',') || 'none'}, unreadable ${before.unknown.join(',') || 'none'})`, 4);

  let phase = 'ready', untouched = true;
  record(s, role, 'started', { worker_id: w.id, generation: w.generation, transition: drain.id });
  try {
    await controller.prepareFixtureRetirement(drain.id, maintenance);
    phase = 'retiring';
    const answer = decideReplacement(readNow(s, role, now, io, true));
    check(answer.verdict === 'would replace' && answer.planned, answer.because.join('; ') || 'not a planned replacement', 4);
    const scope = ownTree(scanTree(s, units, old, holder), w, codex);
    check(scope.leader && !scope.others.length && !scope.unknown.length, 'The marked process tree changed before the signal', 4);
    check(enrolled(s, role) && allowedKind(s, role, context), SWITCHED_OFF, 4);
    // What the plan was read from may not change until the signal: the guard looks, with the write lock held.
    // The event first: a rule approved after it is refused by its event, and one before it is in the times read next.
    const planned = Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws)!.n), until = Date.parse(nextRuleChange(s) ?? '');
    check(hasPendingRetirementHandoff(s, w) === transferring, 'The pending handoff changed before the signal', 4);
    effort = planEffort();
    // T6554: read before the signal is logged; the guard takes no other job, and each of these only as it is here.
    const reads = idle ? readsJudged(s, role) : undefined, target = jobTarget(s, w), separate = target ? separateJobs(s, target) : [];
    const guarded = { ...w, signal_guards: {
      separate_jobs: separate, reads, ...(effort ? { plan: { since: planned, task: context.task_id, until: until || null } } : {}),
      // T6682: a hand-over that is cancelled or asked for after this look decides which checks the plan needed.
      handoff: { since: planned, task: context.task_id },
      db: s.path, workspace: s.ws, roles: [role, policy.controller_role], stop_file: settings.stop_file, worker_id: w.id, generation: w.generation,
      idle_shutdown: idle, ready_event: readyEvent(s, w), task_versions: context.task_versions, notification_progress: context.notification_progress, node: process.execPath,
      busy_helper: fileURLToPath(new URL('./attended-checks.js', import.meta.url)), busy_checks: settings.busy_checks,
    } };
    io.log({ event: 'actuation', role, step: 'signal', pid: old.pid, signal: 'TERM', generation: old.generation });
    untouched = false;
    const gone = processObservation(guarded, true, codex);
    if (gone.codex_steps) io.log({ event: 'actuation', role, step: 'helpers ended', generation: old.generation, ...gone.codex_steps });
    check(gone.exited, 'Exit is not conclusive', 4);
    // The helper ran while our event loop stood still: a child of this process is reaped only once it turns again.
    await waitFor(() => positivelyGone(old.pid, old.process_start), 5000, 'the exited process to be reaped');
    // The holder outlives its child by a moment; after that the group must be empty, the holder included.
    if (holder) await waitFor(() => positivelyGone(holder.pid, holder.start), 10_000, 'the terminal holder to end');
    const after = scanTree(s, units, old);
    check(!after.leader && !after.others.length && !after.unknown.length, `Processes of the exited generation remain or cannot be read: ${[...after.others, ...after.unknown].join(',')}`, 4);
    await controller.recordFixtureExit(drain.id, { kind: context.evidence_kind, worker_id: w.id, generation: w.generation, pid: old.pid, process_start: old.process_start, descendants: 'empty' }, maintenance);
    phase = 'exited';
    if (!effort) {
      // T3577: the next task and its start are asked for in the retirement's own transaction, so neither is lost between the two.
      const next: { asked?: ReturnType<typeof startNext> } = {};
      const reason = transferring ? 'Worker declared ready with a pending task handoff' : 'Worker declared ready after finishing its assignments';
      let withdrawn = false;
      try {
        retireHeld(s, role, reason, { log: io.log, units }, [lock, maintenance], transferring ? 'handoff' : 'idle', (handoff) => {
          withdrawn = transferring && !idle && !handoff;
          check(!withdrawn, 'The pending handoff was cancelled before the retirement', 4);
          next.asked = startNext(s, role, w.checkout_id as string, io.room, { worker_id: old.id, generation: old.generation });
        });
      } catch (error) { if (!withdrawn) throw error; }
      if (!withdrawn) {
        if (next.asked) io.log({ event: 'actuation', role, step: next.asked.task ? 'next-start-asked' : 'no-next-start', ...next.asked });
        return;
      }
      // T6682: nothing was retired and the task is still the role's: it gets the successor it would have had without the
      // hand-over, after the checks that were left out for one.
      transferring = false;
      io.log({ event: 'actuation', role, step: 'handoff-withdrawn', task: context.task_id, generation: old.generation });
      effort = planEffort();
      check(effort, 'No effort is planned for the successor', 4);
      startable();
    }
    mustStillHold(s, role, now, io, context, old);
    const secret = await controller.startReplacement(drain.id, maintenance);
    phase = 'starting';
    // T4672: what the new generation was recorded with, which differs where a change was stored for it.
    const own = JSON.parse(s.get('SELECT context FROM managed_workers WHERE id=?', w.id)!.context as string) as Row;
    const changed = changeOf(s, role, w.id as string, secret.generation);
    if (changed) {
      io.log({ event: 'actuation', role, step: 'settings', generation: secret.generation, ...changed });
      effort = startEffort(s, role, context.task_id as string, s.role(role), !!context.read);
    }
    recordEffort(s, role, secret, effort);
    check(enrolled(s, role), SWITCHED_OFF, 4);
    const { unit, pid } = await bringUp(s, role, now, io, controller, maintenance, drain.id, secret, own, () => mustStillHold(s, role, now, io, own, old));
    phase = 'released';
    record(s, role, 'replaced', { worker_id: w.id, generation: secret.generation, pid, unit });
    io.log({ event: 'actuation', role, step: 'released', generation: secret.generation, pid });
  } catch (error) {
    const reason = String((error as Error).message ?? error).slice(0, 1500);
    if (phase === 'ready') {
      if (s.get('SELECT state FROM managed_workers WHERE id=?', w.id)?.state === 'ready') { record(s, role, 'unchanged', { reason }); throw error; } // an ordinary stand-down
      phase = 'retiring';
    }
    if (phase === 'retiring' && (untouched || error instanceof RefusedBeforeSignal) && backToReady(s, role, old, drain.id, [lock, maintenance], reason)) {
      io.log({ event: 'actuation', role, step: 'back to ready', reason });
      throw error; // an ordinary stand-down from here
    }
    // The controller's own record is suspended where it can be. An exited generation it cannot suspend: the block holds it.
    blockRole(s, io, role, phase, reason, { transition: drain.id }, { controller: () => controller, maintenance });
  }
}

/**
 * T2425 slice 3 B: a silent live generation is ended by TERM, its own helpers in order (T3159), under every guard the
 * planned replacement's signal has, checked again just before it. Its record stays as it is: the next round finds it dead
 * and the restart takes over, as a try. A protected job or a STOP stands down; anything else that fails blocks and tells.
 * Never a second generation beside a live one: nothing is started here.
 */
async function endSilent(s: Store, role: string, now: number, io: RoundIo, policy: SupervisorPolicy, marker: string, locks: readonly [SupervisorLease, SupervisorLease]): Promise<void> {
  const settings = workspaceSettings(s), w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w || scopeMarker(w.id, w.generation) !== marker) return void io.log({ event: 'restart', role, step: 'stand-down', reason: 'the generation changed' });
  // What the silence is read from, taken before it is read: the role's last write and its last ping, compared again when
  // it is frozen, so a write or an answer at any moment from here on stands it down.
  const mark = Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=? AND actor=?', s.ws, role)!.n);
  const pingNow = () => JSON.stringify(currentPing(s, role) ?? null);
  const ping = pingNow();
  const still = silence(s, w, now, io);
  if (!still.silent) return void io.log({ event: 'restart', role, step: 'stand-down', reason: `no longer silent: ${still.why}` });
  const held = heldLocks(io.locks, '/proc/locks', true);
  if (held.length) return void io.log({ event: 'restart', role, step: 'stand-down', reason: `a protected job holds ${held.join(', ')}` });
  const job = firstBusyJob(s);
  if (job) return void io.log({ event: 'restart', role, step: 'stand-down', reason: `Running or unknown job inventory (${job})` });
  const base = { role, worker_id: w.id, generation: w.generation };
  try {
    check(settings.stop_file !== null, 'A stop file must be configured before the supervisor signals anything', 4);
    check(settings.busy_checks.length > 0, 'Protected-job checks must be configured', 4);
    const context = JSON.parse(w.context as string), old = { id: w.id as string, generation: w.generation as number, pid: w.pid as number, process_start: w.process_start as string };
    const units = unitsOf(io), holder = holderOf(s, old), codex = codexHelpers(s, w, context);
    const tree = scanTree(s, units, old, holder);
    const scope = ownTree(tree, w, codex);
    check(scope.leader && !scope.others.length && !scope.unknown.length, `The generation's process tree is not known to be its own (others ${scope.others.join(',') || 'none'}, unreadable ${scope.unknown.join(',') || 'none'})`, 4);
    const write = s.get(`SELECT created_at FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE} ORDER BY id DESC LIMIT 1`, s.ws, role);
    const evidence = await silentEvidence(s, w, [old.pid, ...tree.others], write?.created_at ?? null, JSON.parse(ping)?.requested_at ?? null);
    // A protected job that began while the tree was read stands down too (the guard reads the busy checks, not these locks).
    const late = heldLocks(io.locks, '/proc/locks', true);
    if (late.length) return void io.log({ event: 'restart', ...base, step: 'stand-down', reason: `a protected job holds ${late.join(', ')}` });
    // Moved to retiring in one transaction, only from the state, generation and process just read, and only if the role
    // wrote nothing and its ping did not change since the silence was read: a retiring generation makes no write of its
    // own, so the tasks it holds and its cursor, taken here, are what the guard compares just before the signal.
    const frozen = s.tx(() => {
      for (const lease of locks) requireSupervisorLease(lease, 'exclusive');
      if (firstBusyJob(s)) return undefined;
      if (io.clock && (Date.now() - now >= PING_DEADLINE_MS || !silence(s, w, now, io).silent)) return undefined;
      if (Number(s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=? AND actor=?', s.ws, role)!.n) !== mark || pingNow() !== ping) return undefined;
      if (s.run("UPDATE managed_workers SET state='retiring',updated_at=? WHERE id=? AND generation=? AND state='running' AND pid=? AND process_start=?", new Date().toISOString(), w.id, w.generation, old.pid, old.process_start).changes !== 1) return undefined;
      const taken = { task_versions: s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id", s.ws, role), notification_progress: getNotificationProgress(s, role) };
      s.event(RESTART, role, 'ending-silent', { ...base, why: still.why, evidence });
      return taken;
    });
    if (!frozen) return void io.log({ event: 'restart', ...base, step: 'stand-down', reason: 'the generation wrote, its ping changed, or its record moved while it was looked at' });
    const { task_versions, notification_progress } = frozen;
    io.log({ event: 'restart', ...base, step: 'signal', signal: 'TERM', pid: old.pid, why: still.why, evidence });
    const gone = processObservation({ ...w, signal_guards: {
      db: s.path, workspace: s.ws, roles: [role, policy.controller_role], stop_file: settings.stop_file, worker_id: w.id, generation: w.generation,
      task_versions, notification_progress, silent: true, node: process.execPath,
      busy_helper: fileURLToPath(new URL('./attended-checks.js', import.meta.url)), busy_checks: settings.busy_checks,
    } }, true, codex);
    if (gone.codex_steps) io.log({ event: 'restart', ...base, step: 'helpers ended', ...gone.codex_steps });
    check(gone.exited, 'Exit is not conclusive', 4);
    await waitFor(() => positivelyGone(old.pid, old.process_start), 5000, 'the exited process to be reaped');
    if (holder) await waitFor(() => positivelyGone(holder.pid, holder.start), 10_000, 'the terminal holder to end');
    endedOnce(s, w);
    io.log({ event: 'restart', ...base, step: 'ended-silent' });
    // Gone now, its record still says retiring, which no later round reads as dead: the restart takes over here, under the
    // locks this round holds, as a try like any dead generation's.
    const ended = s.get('SELECT * FROM managed_workers WHERE id=? AND generation=?', w.id, w.generation);
    if (ended) restartDead(s, ended, now, { log: io.log, units: io.units, room: io.room, block: (phase, reason, more) => blockRole(s, io, role, phase, reason, more) }, locks);
  } catch (error) {
    const reason = String((error as Error).message ?? error).slice(0, 1500);
    io.log({ event: 'restart', ...base, step: 'stand-down', reason });
    // Refused before any signal (the guards: a STOP, a task, a job, the cursor) and the process the same live one: it goes
    // back to running, as it was. Only a TERM that did not end it, or anything uncertain, blocks.
    const signalled = /TERM deadline elapsed|Exit is not conclusive|to be reaped|holder to end/.test(reason);
    if (!signalled && processIdentity(w.pid as number) === w.process_start
      && s.tx(() => s.run("UPDATE managed_workers SET state='running',updated_at=? WHERE id=? AND generation=? AND state='retiring'", new Date().toISOString(), w.id, w.generation).changes === 1 && (s.event(RESTART, role, 'back-to-running', { ...base, reason }), true))) {
      io.log({ event: 'restart', ...base, step: 'back to running', reason });
      if (/STOP/.test(reason)) return;
    }
    blockRole(s, io, role, 'ending silent', `a silent generation could not be ended: ${reason}`, { dead: marker });
  }
}

const endingOf = (s: Store, w: Row, actions: string): Row | undefined => s.get(`SELECT action FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN (${actions}) AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1`, s.ws, RESTART, w.role, w.id, w.generation);

/**
 * An ending-silent event of this generation with no back-to-running after it. Only that closes it: ended-silent says the
 * process went, and until the restart has retired the record (which removes it) the ending is still ours to finish.
 */
function openEnding(s: Store, w: Row): boolean {
  return endingOf(s, w, "'ending-silent','back-to-running'")?.action === 'ending-silent';
}

/** ended-silent, written once per generation. */
function endedOnce(s: Store, w: Row, recovered = false): void {
  if (!endingOf(s, w, "'ended-silent'")) s.event(RESTART, w.role, 'ended-silent', { role: w.role, worker_id: w.id, generation: w.generation, ...(recovered ? { recovered } : {}) });
}

/**
 * A crash cut an ending off after the record was moved to retiring. Whether the TERM went is not known. Gone: it ended,
 * and the restart takes over. The same process alive: back to running (a TERM it got still ends it, and the next round
 * finds it dead). Anything that cannot be read: blocked and told.
 */
function finishCutEnding(s: Store, role: string, now: number, io: RoundIo, marker: string, locks: readonly [SupervisorLease, SupervisorLease]): void {
  const w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w || scopeMarker(w.id, w.generation) !== marker || w.state !== 'retiring' || !openEnding(s, w)) return;
  for (const lease of locks) requireSupervisorLease(lease, 'exclusive');
  if (firstBusyJob(s)) return;
  const base = { role, worker_id: w.id, generation: w.generation };
  if (w.pid && w.process_start && positivelyGone(w.pid, w.process_start)) {
    // Its terminal holder outlives it by a moment: the next round, not a block.
    const holder = holderOf(s, { id: w.id, generation: w.generation });
    if (holder && !positivelyGone(holder.pid, holder.start)) return void io.log({ event: 'restart', ...base, step: 'waiting', reason: 'the terminal holder has not ended yet' });
    endedOnce(s, w, true);
    io.log({ event: 'restart', ...base, step: 'ended-silent', recovered: true });
    restartDead(s, w, now, { log: io.log, units: io.units, room: io.room, block: (phase, reason, more) => blockRole(s, io, role, phase, reason, more) }, locks);
  } else if (w.pid && processIdentity(w.pid as number) === w.process_start
    && s.tx(() => s.run("UPDATE managed_workers SET state='running',updated_at=? WHERE id=? AND generation=? AND state='retiring'", new Date().toISOString(), w.id, w.generation).changes === 1 && (s.event(RESTART, role, 'back-to-running', { ...base, reason: 'an ending cut off, the process alive' }), true))) {
    io.log({ event: 'restart', ...base, step: 'back to running', reason: 'an ending cut off, the process alive' });
  } else blockRole(s, io, role, 'ending silent', 'an ending of a silent generation was cut off and its process cannot be read', { dead: marker });
}

/** Both of the controller's locks, exclusive, for the role the human policy names. */
async function underLocks(s: Store, fn: (lock: SupervisorLease, maintenance: SupervisorLease, policy: SupervisorPolicy) => Promise<void>): Promise<void> {
  const policy = getSupervisorPolicy(s);
  check(policy && policy.controller_role === s.requireActor(), 'The supervisor does not run as the role the human policy names as controller', 3);
  const lock = acquireSupervisorLock(policy.controller_lock, 'exclusive');
  try {
    const maintenance = acquireSupervisorLock(policy.maintenance_lock, 'exclusive');
    try { await fn(lock, maintenance, policy); } finally { maintenance.close(); }
  } finally { lock.close(); }
}

/** The successor takes no lock of ours: whether it is still reconciling is read in the transaction that records the block. */
function blockHung(s: Store, io: RoundIo, role: string, marker: string): void {
  const phase = 'found hung', reason = 'the released successor has not finished reconciling in 10 minutes; it is not stopped';
  const still = s.tx(() => {
    const w = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    if (w?.state !== 'reconciling' || scopeMarker(w.id as string, w.generation as number) !== marker) return false;
    if (!blockedRole(s, role)) record(s, role, 'blocked', { phase, reason, hung: marker });
    return true;
  });
  if (still) blockRole(s, io, role, phase, reason);
}

/** A restarted service takes over only through the controller's own recovery, which refuses anything uncertain. */
async function takeController(s: Store, policy: SupervisorPolicy, lock: SupervisorLease, maintenance: SupervisorLease, io: RoundIo, target?: string, request?: Asked): Promise<FixtureController> {
  const controller = new FixtureController(s, lock);
  if (controller.needsRecovery) {
    const first = target && request ? { role: target, request, io } : undefined;
    for (const worker of await controller.reconcileController(maintenance, undefined, first)) {
      if (worker.reserved) io.log({ event: 'actuation', role: worker.role, generation: worker.generation, step: 'reserved', reason: 'Cancelled first start verified inactive. Keep blocked for human reconciliation.' });
      if (worker.stopped) io.log({ event: 'actuation', role: worker.role, step: 'recovery-skipped', reason: 'a STOP is active' });
    }
  }
  if (target) check(!pendingStoppedRecovery(s, policy.controller_id).includes(target), `Controller recovery is still pending for ${target}`, 4);
  return controller;
}

/** A lifted role stop permits recovery of that role only; it does not authorize an actuation. */
async function recoverResumed(s: Store, io: RoundIo): Promise<Set<string>> {
  const policy = getSupervisorPolicy(s);
  if (!policy) return new Set();
  const pending = () => pendingStoppedRecovery(s, policy.controller_id);
  const roles = pending();
  if (!roles.length || holdActive(s)) return new Set(roles);
  for (const role of roles) {
    try {
      if (activeStop(s, [role, s.requireActor()])) continue;
      await underLocks(s, async (lock, maintenance, current) => {
        const controller = await takeController(s, current, lock, maintenance, io);
        if (!pendingStoppedRecovery(s, current.controller_id).includes(role)) return;
        const recovered = await controller.reconcileController(maintenance, role);
        if (!recovered.some(worker => worker.stopped)) io.log({ event: 'actuation', role, step: 'recovery-resumed' });
      });
    } catch (error) {
      io.log({ event: 'actuation', role, step: 'recovery-stand-down', reason: String((error as Error).message ?? error) });
    }
  }
  return new Set(pending());
}

const attempt = (s: Store, role: string, now: number, io: RoundIo): Promise<void> => underLocks(s, async (lock, maintenance, policy) => {
  if (installTransition(s, now)) return;
  const found = candidate(s, role, now, io);
  if (found?.kind === 'half way') {
    // Only the transition that replacement named: whatever was started for the role since is not its own.
    const begun = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='started' ORDER BY id DESC LIMIT 1", s.ws, role)!;
    blockRole(s, io, role, 'found half way', 'an earlier replacement did not finish', { transition: JSON.parse(begun.detail).transition }, { controller: () => new FixtureController(s, lock), maintenance });
  } else if (found?.kind === 'ask idle') {
    s.tx(() => {
      const w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?',s.ws,role);
      if (w && scopeMarker(w.id,w.generation) === found.marker && enrolled(s,role) && allowedKind(s,role,JSON.parse(w.context))
          && !activeStop(s,[role,s.requireActor()]) && !holdActive(s) && idleWorkFinished(s,w)) {
        // T4727: for a name under the workers setting that setting decides, else today's offer.
        const by = underWorkers(s, role) ? finishBySetting(s,w,{now,room:io.room}) : undefined;
        if (by) io.log({ event:'workers', acted:true, finished:role, generation:w.generation, setting:by.setting, reason:by.reason });
        else if (!underWorkers(s, role) && !offerSameFiles(s,w,now,io.room)) requestIdleShutdown(s,w);
      }
    });
  } else if (found?.kind === 'dead') {
    // A verified dead generation can complete a pending handoff. Ordinary restarts still require restart_roles.
    const w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    if (w && scopeMarker(w.id, w.generation) === found.marker && (hasPendingRetirementHandoff(s, w) || restartable(s, w)))
      restartDead(s, w, now, { log: io.log, units: io.units, room: io.room, block: (phase, reason, more) => blockRole(s, io, role, phase, reason, more) }, [lock, maintenance]);
    else blockRole(s, io, role, 'found dead', 'the recorded process is gone; only a planned replacement is automatic', { dead: found.marker });
  }
  else if (found?.kind === 'hung') blockHung(s, io, role, found.marker);
  else if (found?.kind === 'silent') await endSilent(s, role, now, io, policy, found.marker, [lock, maintenance]);
  else if (found?.kind === 'ending cut') finishCutEnding(s, role, now, io, found.marker, [lock, maintenance]);
  else if (found) {
    await replace(s, role, now, io, policy, await takeController(s, policy, lock, maintenance, io, role), lock, maintenance);
  }
});

/** Roles with something of the supervisor's own left to finish, whether or not they are still in the switch. */
const unfinished = (s: Store): string[] =>
  s.all("SELECT DISTINCT entity_id role FROM events WHERE workspace_id=? AND entity='supervisor-replace'", s.ws).map((r) => r.role as string).filter((role) => {
    const block = latestBlock(s, role);
    return lastStep(s, role) === 'started' || !!unsuspended(s, role) || (block?.action === 'blocked' && !since(s, role, 'told', block.id));
  });

/** The acting round, with what the workers setting would have decided logged beside it at every tenth (T4725, T5214); the round never reads that. */
export async function successorRound(s: Store, now: number, io: RoundIo): Promise<void> {
  const would = workersBefore(s, now, io);
  try { await actingRound(s, now, io); }
  finally { workersAfter(s, would, io); }
}

/** After the observation round: at most one role is acted on. */
async function actingRound(s: Store, now: number, io: RoundIo): Promise<void> {
  // T3102: a hold that ended by itself is recorded here once, with the mail; one in force starts no worker below.
  try { const ended = settleHold(s); if (ended) io.log({ event: 'install-hold', cleared: ended.how }); }
  catch (error) { io.log({ event: 'install-hold', error: String((error as Error).message ?? error).slice(0, 500) }); }
  const waits = installWait(s, now);
  if (waits) return void io.log({ event: 'install-hold', waits });
  const pendingRecovery = await recoverResumed(s, io);
  // T4155: holds whose start is over and whose generation is gone go back to their kind; a role in recovery keeps its own.
  try { for (const task of s.tx(() => endEndedHolds(s, (role) => !pendingRecovery.has(role)))) io.log({ event: 'actuation', step: 'hold-ended', task }); }
  catch (error) { io.log({ event: 'actuation', step: 'hold-ended', error: String((error as Error).message ?? error).slice(0, 500) }); }
  // T4245: claims on mail to a kind whose generation (its process positively gone, too) or session ended go back to the
  // kind; a role in recovery keeps its own.
  try { for (const c of s.tx(() => sweepClaims(s, { supervisor: true, keep: pendingRecovery }))) io.log({ event: 'kind-mail', step: 'released', message: `M${c.message_id}`, role: c.role, reason: c.release_reason }); }
  catch (error) { io.log({ event: 'kind-mail', step: 'released', error: String((error as Error).message ?? error).slice(0, 500) }); }
  // T6781: before anything is placed, so that a task whose holder is gone is placed where it was given.
  reassignRound(s, io.log);
  // T4227: ready work is placed before any role is looked at, so a worker given work this round is not asked to finish.
  try { placementRound(s, { log: io.log, room: io.room, now, recovering: pendingRecovery }); }
  catch (error) { io.log({ event: 'placement', step: 'stand-down', reason: String((error as Error).message ?? error).slice(0, 500) }); }
  // T4727: then the names under the workers setting, by that setting.
  try { workersRound(s, { log: io.log, room: io.room, now, blocked: (role) => blockedRole(s, role) || pendingRecovery.has(role) }); }
  catch (error) { io.log({ event: 'workers', step: 'stand-down', reason: String((error as Error).message ?? error).slice(0, 500) }); }
  // T4844: and a worker that only its mail keeps is told so.
  try { for (const told of s.tx(() => tellKept(s, now))) io.log({ event: 'actuation', step: 'mail-told', ...told }); }
  catch (error) { io.log({ event: 'actuation', step: 'mail-told', error: String((error as Error).message ?? error).slice(0, 500) }); }
  // T6227: before a role is looked at, so that a session asked to finish or replaced below is not one just told to go on.
  await effortRound(s, now, { log: io.log, clear: (role, w) => {
    startClear(s, role, now, io);
    if (w.provider !== 'claude') return;
    const holder = holderOf(s, w);
    check(holder && processIdentity(holder.pid) === holder.start && parentOf(w.pid) === holder.pid, 'Its terminal is not known to be that generation\'s', 4);
  } });
  const settings = workspaceSettings(s), roles = new Set([...(settings.actuate_roles ?? []).filter((r) => settings.replace_roles?.includes(r)), ...unfinished(s), ...rolesAsked(s)]);
  if (!roles.size) return;
  const actor = s.requireActor();
  for (const role of roles) {
    try {
      if (activeStop(s, [role, actor])) { io.log({ event: 'actuation', role, step: 'none', reason: 'a STOP is active' }); continue; }
      if (openStart(s, role)) {
        if (installTransition(s, now)) return;
        closeStale(s, role, now, io);
      }
      const long = reportLong(s, role, now);
      if (long) io.log({ event: 'actuation', role, step: 'long-running', to: long });
      if (pendingRecovery.has(role)) continue;
      if (blockedRole(s, role)) {
        io.log({ event: 'actuation', role, step: 'none', reason: 'blocked until a human clears it' });
        try { if (unsuspended(s, role)) await underLocks(s, async (lock, maintenance) => { suspendBlocked(s, io, role, { controller: () => new FixtureController(s, lock), maintenance }); }); }
        finally { tell(s, io, role); }
        continue;
      }
      const holding = holdActive(s);
      if (openStart(s, role) && holding) { io.log({ event: 'actuation', role, step: 'waiting', reason: holdReason(holding) }); continue; }
      // T3577: nobody is there to ask again for a start after a finish, so it waits for a lock or a job, 15 minutes at most.
      const waiting = openStart(s, role);
      if (waiting && byFinish(waiting) && !intentOf(s, role, waiting)) {
        try { startClear(s, role, now, io); const full = waitsForRoom(s, waiting, io.room); check(!full, `no room: ${full}`, 4); }
        catch (error) { io.log({ event: 'actuation', role, step: 'waiting', reason: String((error as Error).message ?? error) }); continue; }
      }
      if (waiting) {
        await underLocks(s, async (lock, maintenance, policy) => {
          const asked = openStart(s, role);
          if (!asked || installTransition(s, now)) return;
          const cut = asked.reservations?.length && intentOf(s, role, asked);
          if (cut) {
            if (!activeStop(s,[actor,role])) closeInterrupted(s,role,io,asked,cut);
            return;
          }
          let controller: FixtureController;
          try {
            verifyReservations(s, role, asked, io);
            controller = await takeController(s, policy, lock, maintenance, io, role, asked);
          } catch (error) {
            if (installTransition(s, now)) return;
            if (error instanceof RecoveryBlocked && !asked.by && !intentOf(s, role, asked) && !activeStop(s,[role,actor,error.role]))
              startOutcome(s,role,io,asked,'refused',{reason:error.message});
            else giveUpStart(s, role, now, io, asked, error);
            throw error;
          }
          if (installTransition(s, now)) return;
          await startFirst(s, role, now, io, controller, maintenance, asked);
        });
        return;
      }
      // Locks are taken only when there is something to do.
      // T2519: out of its limit, a replacement waits (not a failure, not counted against the role) until the reset.
      const held = providerHold(s, String(s.role(role).provider), now);
      if (held) { io.log({ event: 'actuation', role, step: 'waiting', reason: `held: ${held}` }); continue; }
      if (!candidate(s, role, now, io)) continue;
      if (holding) { io.log({ event: 'actuation', role, step: 'waiting', reason: holdReason(holding) }); continue; }
      await attempt(s, role, now, io);
      return;
    } catch (error) {
      if (error instanceof RecoveryBlocked) {
        const incident = scopeMarker(error.worker, error.generation);
        const first = s.tx(() => {
          if (activeStop(s, [actor, role, error.role])) return true; // log only during STOP
          const last = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='supervisor-recovery' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, incident);
          if (last && JSON.parse(last.detail).reason === error.message) return false;
          s.event('supervisor-recovery', incident, 'reserved', { role: error.role, generation: error.generation, reason: error.message, target: role });
          return true;
        });
        if (!first) continue;
      }
      const reason = String((error as Error).message ?? error);
      io.log({ event: 'actuation', role, step: 'stand-down', reason });
      tellWaiting(s, role, now, io, reason);
    }
  }
}
