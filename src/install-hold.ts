import { releaseWait } from './supervisor-release.js';
// T3102 (H416): an install hold. While a new sassato build is installed, the pick and new
// heavy jobs are refused, the supervisor starts no worker, and the live roles are told to pause builds, lints and
// tests. Running jobs, jobs already waiting and processes are left alone. The hold is its own audit record: events on
// entity 'hold', id 'install'. Heavy jobs are machine-wide, so the hold is too: set in one workspace, it holds for every
// workspace in the database. Its lines, its end and its clear belong to the workspace that set it (a store cannot write
// into another workspace inside its transaction); another workspace reads it as held and as ended.
//
// "A new build" is one built after the hold was set (built_at in dist/build-info.json: install.sh builds the build it
// installs, after the hold). A build says it exists once, with a 'build' event carrying its built_at, the first time
// one of its writing commands runs while a hold built before it is set; the record decides nothing by its order.
// Every build reads every build's record: once a new build has been seen anywhere, the old supervisor reads the hold
// as ended too. A rollback to a build built before the hold does not end it (by hand, or after 45 minutes).
import { readFileSync } from 'node:fs';
import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { isSqliteBusy } from './sqlite-busy.js';
import { send, processIdentity, sessionState } from './coordination.js';

export const HOLD_MINUTES = 45;
const KIND = 'install';
const PAUSE = 'Finish the run you are in; start no build, lint or test run; read and write only.';

export interface Hold { reason: string; set_by: string; set_at: string; ends_at: string; event: string; id: number; workspace_id: number }
export interface Build { build: string; built_at: string }

/** Read once, when the module loads: an install that replaces the files under a running process does not change it. */
const LOADED: Build | undefined = (() => {
  try {
    const info = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
    return typeof info.build === 'string' && Number.isFinite(Date.parse(info.built_at)) ? { build: info.build, built_at: info.built_at } : undefined;
  } catch { return undefined; }
})();
/** The running build, as it was when this process loaded it; undefined when it has none. */
export const ownBuildInfo = (): Build | undefined => LOADED;

const workspaces = (s: Store): number[] => s.all('SELECT id FROM workspaces').map((w) => w.id as number);

/** The newest hold event of any workspace (one indexed read per workspace). */
function newestHoldEvent(s: Store): Row | undefined {
  let found: Row | undefined;
  for (const w of workspaces(s)) {
    const e = s.get("SELECT id,workspace_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity='hold' AND entity_id=? ORDER BY id DESC LIMIT 1", w, KIND);
    if (e && (!found || e.id > found.id)) found = e;
  }
  return found;
}

/** The hold as last recorded: set and not cleared since. Whether it is still in force is holdActive's question. */
function recorded(s: Store): Hold | undefined {
  const e = newestHoldEvent(s);
  if (!e || e.action !== 'set') return undefined;
  const d = JSON.parse(e.detail) as Row;
  return { reason: String(d.reason), set_by: e.actor, set_at: e.created_at, ends_at: new Date(Date.parse(e.created_at) + HOLD_MINUTES * 60_000).toISOString(), event: `E${e.id}`, id: e.id, workspace_id: e.workspace_id };
}

/** Builds built after a time, each with when it was first seen on this machine (index: entity, then a few rows). */
function builtAfter(s: Store, since: number): { build: string; seen: number; built: number }[] {
  const out = new Map<string, { seen: number; built: number }>();
  for (const w of workspaces(s))
    for (const e of s.all("SELECT entity_id,detail,created_at FROM events WHERE workspace_id=? AND entity='build'", w)) {
      const built = Date.parse(JSON.parse(e.detail)?.built_at), seen = Date.parse(e.created_at);
      if (built > since && (!out.has(e.entity_id) || seen < out.get(e.entity_id)!.seen)) out.set(e.entity_id, { seen, built });
    }
  return [...out].map(([build, times]) => ({ build, ...times }));
}

/** Whether this build is still to be recorded: it was built after the hold in force, and no workspace has seen it. */
function unseen(s: Store, me: Build | undefined, at: number): me is Build {
  // Only while the hold is still in force: one already ended (its time, or another new build) needs no record. The
  // record carries the very time it was judged by, so no record is dated after the deadline, however late it is written.
  const hold = me && holdActive(s, at);
  if (!me || !hold || Date.parse(me.built_at) <= Date.parse(hold.set_at)) return false;
  return !workspaces(s).some((w) => s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='build' AND entity_id=? LIMIT 1", w, me.build));
}

/** Says this build exists, once on the machine, and only when it was built after a hold that is set: with no hold, a command writes nothing (an event would read as news to every waiter). */
function recordBuild(s: Store, me: Build | undefined, at = Date.now()): void {
  if (unseen(s, me, at)) s.event('build', me.build, 'seen', { built_at: me.built_at }, new Date(at).toISOString());
}

/**
 * Why a recorded hold has ended by itself, if it has: a build built after it was recorded as seen (anywhere on the
 * machine) before its time; else its time is up. Only the stored first-seen time counts, so every process and every
 * workspace reads the same answer; a new build is held until its first writing command records it.
 */
export function endedBy(s: Store, hold: Hold, at = Date.now()): string | undefined {
  const set = Date.parse(hold.set_at), ends = Date.parse(hold.ends_at);
  const first = builtAfter(s, set).filter((b) => b.seen <= at).sort((a, b) => a.seen - b.seen)[0];
  if (first && first.seen < ends) return `the new build ${first.build} started`;
  if (at >= ends) return `${HOLD_MINUTES} minutes passed`;
  return undefined;
}

/** The hold in force now, or undefined. A read only: what ended by itself is recorded by settleHold. */
export function holdActive(s: Store, at = Date.now()): Hold | undefined {
  const hold = recorded(s);
  return hold && !endedBy(s, hold, at) ? hold : undefined;
}

/** A build can end a hold in another client or workspace before this supervisor records the clear.
 * The clearing round waits, and a process still running the old code must leave launches to a fresh build.
 * Scope the check to the last hold so a later manual clear (e.g. a rollback) still takes effect. */
export function installWait(s: Store, roundStart?: number): string | undefined {
  if (roundStart !== undefined) {
    const waits = releaseWait(s);
    if (waits) return waits;
  }
  const last = newestHoldEvent(s);
  if (!last) return;
  const clear = last.action === 'cleared' ? JSON.parse(last.detail) : undefined;
  if (clear?.by === 'hand') return;
  const set = clear ? s.get("SELECT created_at FROM events WHERE id=? AND entity='hold' AND action='set'", Number(clear.set.slice(1))) : last;
  if (!set) return;
  const at = Date.parse(set.created_at);
  const builds = builtAfter(s, at).filter(b => b.seen < at + HOLD_MINUTES * 60_000);
  if (!builds.length) return;
  // A status reader cannot know which build the service loaded. Only the service can diagnose itself.
  if (roundStart === undefined)
    return 'A new build ended the last install hold. A supervisor still running an older build defers starts until restarted. Check the install-hold log entries.';
  const loaded = LOADED ? Date.parse(LOADED.built_at) : -Infinity;
  if (builds.some(b => b.built > loaded)) return 'Restart the supervisor on the new build to resume starts';
  if ((clear && Date.parse(last.created_at) >= roundStart) || builds.some(b => b.seen >= roundStart))
    return 'fresh supervisor round after install';
}

export function installTransition(s: Store, roundStart: number): boolean {
  return installWait(s, roundStart) !== undefined;
}

/** The line a refusal gives. */
export function holdReason(hold: Hold): string {
  return `install hold (${hold.reason}), set by ${hold.set_by}, until the new build starts or ${hold.ends_at} at the latest`;
}

function mayHold(s: Store): string {
  const actor = s.requireActor();
  check(s.role(actor).kind === 'human' || actor === 'hassist', 'Only a human or hassist sets or clears the install hold', 3);
  return actor;
}

const kindOf = (kind: string): void => check(kind === KIND, `Unknown hold "${kind}"; the one hold is "install"`, 2);

/** T3102: only roles that would read the line now, an armed waiter still running or a running session. */
export function liveRoles(s: Store): string[] {
  return s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0 ORDER BY name", s.ws).map((r) => r.name as string).filter((role) => {
    const waiter = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action IN ('armed','ended') ORDER BY id DESC LIMIT 1", s.ws, role);
    if (waiter?.action === 'armed') {
      try { const d = JSON.parse(String(waiter.detail)) ?? {}; if (typeof d.identity === 'string' && processIdentity(Number(d.pid)) === d.identity) return true; } catch { /* not this way */ }
    }
    const session = s.get('SELECT * FROM sessions WHERE workspace_id=? AND role=? ORDER BY id DESC LIMIT 1', s.ws, role);
    return !!session && sessionState(session) === 'running';
  });
}

/** The live roles of this workspace, plus any named; the writer only when it did not write by hand. */
function tell(s: Store, body: string, byHand: boolean, also: string[] = []): void {
  const actor = s.requireActor();
  const known = new Set(s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0", s.ws).map((r) => r.name as string));
  const roles = [...new Set([...liveRoles(s), ...also.filter((r) => known.has(r))])].filter((r) => !byHand || r !== actor);
  if (roles.length) send(s, roles, body, { urgent: true });
}

/** A hold not yet recorded as ended belongs to the workspace that set it: another is refused, and told where. */
function inItsWorkspace(s: Store, hold: Hold | undefined, what: string): void {
  if (!hold || hold.workspace_id === s.ws) return;
  const where = s.get('SELECT name FROM workspaces WHERE id=?', hold.workspace_id)?.name;
  check(false, `The install hold ${hold.event} was set in workspace ${where}; ${what} there`, 4);
}

export function setHold(s: Store, kind: string, reason: string, me = ownBuildInfo()): Row {
  kindOf(kind);
  const why = text(reason, 'reason', 300).trim();
  check(why !== '' && !/[\x00-\x1f\x7f]/.test(why), 'The reason is one line', 2);
  return s.tx(() => {
    const actor = mayHold(s);
    recordBuild(s, me);
    const at = Date.now(), earlier = recorded(s);
    if (earlier) {
      inItsWorkspace(s, earlier, 'clear it or let its workspace record its end');
      settle(s, at, me); // an earlier hold that ended by itself keeps its own end and line
    }
    const current = holdActive(s, at);
    check(!current, `An install hold is set already (${current?.event}, by ${current?.set_by}); clear it first`, 4);
    const event = s.event('hold', KIND, 'set', { reason: why, build: me?.build ?? null });
    const hold = recorded(s)!;
    tell(s, `Install hold set by ${actor}: ${why}. ${PAUSE} It ends when the new build starts, or at ${hold.ends_at} at the latest.`, true);
    return { ...hold, event: `E${event}`, state: 'set' };
  });
}

function clear(s: Store, hold: Hold, how: string, by: 'hand' | 'itself', me: Build | undefined): Row {
  s.event('hold', KIND, 'cleared', { by, how, set: hold.event, build: me?.build ?? null });
  // By itself, the line says which way it ended, and hassist always has it (H416: a mail to hassist saying which).
  if (by === 'hand') tell(s, `Install hold cleared (${how}): builds, lints and tests may start again.`, true);
  else tell(s, `Install hold of ${hold.set_at} (${hold.reason}) ended by itself: ${how}. Builds, lints and tests may start again.`, false, ['hassist']);
  return { ...hold, state: 'cleared', how };
}

/** Clears the hold by hand. One that already ended by itself, recorded now or before, is returned, not refused. */
export function clearHold(s: Store, kind: string, me = ownBuildInfo()): Row {
  kindOf(kind);
  return s.tx(() => {
    const actor = mayHold(s);
    recordBuild(s, me);
    const at = Date.now(), hold = recorded(s);
    if (!hold) {
      const last = newestHoldEvent(s), d = last ? JSON.parse(last.detail) as Row : {};
      check(last?.action === 'cleared' && d.by === 'itself', 'No install hold is set', 4);
      return { state: 'cleared', how: d.how, event: `E${last!.id}`, already: true };
    }
    inItsWorkspace(s, hold, 'clear it');
    return settle(s, at, me) ?? clear(s, hold, `by ${actor}`, 'hand', me);
  });
}

/** An ended hold not yet recorded as such, with how it ended, in the workspace that set it only. */
function ended(s: Store, at: number): { hold: Hold; how: string } | undefined {
  const hold = recorded(s);
  const how = hold && hold.workspace_id === s.ws ? endedBy(s, hold, at) : undefined;
  return how ? { hold: hold!, how } : undefined;
}

/** Records an ended hold, in the workspace that set it only. */
function settle(s: Store, at: number, me: Build | undefined): Row | undefined {
  const over = ended(s, at);
  return over && clear(s, over.hold, over.how, 'itself', me);
}

/**
 * Says this build exists (once on the machine) and records a hold that ended by itself, once, in the workspace that set
 * it, with the line to the live roles there and hassist saying which way it ended. Called by every writing command and
 * by the supervisor's round. Nothing when none ended.
 * A side step of the command it rides on (T6526): it takes the write lock only when there is something to record, waits
 * for it once, and leaves the record to the next command when the database stays busy.
 */
export function settleHold(s: Store, at?: number, me = ownBuildInfo()): Row | undefined {
  const looked = at ?? Date.now();
  if (!unseen(s, me, looked) && !ended(s, looked)) return undefined;
  // The time is taken inside the write transaction, after the record: a writer that waited for the lock is not early.
  try { return s.tx(() => { recordBuild(s, me, at ?? Date.now()); return settle(s, at ?? Date.now(), me); }, true); }
  catch (error) { if (isSqliteBusy(error)) return undefined; throw error; }
}

/** What hold show gives: the hold in force, or the last one of any workspace and how it ended. */
export function showHold(s: Store): Row {
  return s.snapshot(() => showIn(s));
}
function showIn(s: Store): Row {
  const hold = recorded(s), at = Date.now(), how = hold && endedBy(s, hold, at);
  if (hold && !how) return { ...hold, state: 'set', instruction: PAUSE };
  if (hold) return { state: 'none', last: { event: hold.event, action: 'set', reason: hold.reason, at: hold.set_at, ended: how, provisional: 'the cause is final once its workspace records the end', recorded: false } };
  const last = newestHoldEvent(s);
  return last ? { state: 'none', last: { event: `E${last.id}`, action: last.action, at: last.created_at, ...JSON.parse(last.detail) } } : { state: 'none' };
}

/** The line in sassato context while the hold is in force. */
export function holdContext(s: Store): Row[] | undefined {
  const hold = holdActive(s);
  return hold ? [{ reason: hold.reason, set_by: hold.set_by, until: hold.ends_at, instruction: PAUSE }] : undefined;
}
