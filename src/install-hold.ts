// T3102 (Johan H416, Fable's decision): an install hold. While a new sassato build is installed, the pick and new
// heavy jobs are refused, the supervisor starts no worker, and the live roles are told to pause builds, lints and
// tests. Running jobs, jobs already waiting and processes are left alone. The hold is its own audit record: events on
// entity 'hold', id 'install'. Heavy jobs are machine-wide, so the hold is too: set in one workspace, it holds for every
// workspace in the database, and whichever workspace sees it end first records the end.
//
// "A new build" is one whose first start (a 'build' event, written once per build by its first writing command) comes
// after the hold was set. A build that ran before, an older supervisor still running say, never ends the hold; a
// build whose start is not recorded yet reads the hold as in force until its first writing command records it.
import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { send, processIdentity, sessionState } from './coordination.js';
import { ownBuild } from './urgent-confirm.js';

export const HOLD_MINUTES = 45;
const KIND = 'install';
const PAUSE = 'Finish the run you are in; start no build, lint or test run; read and write only.';

export interface Hold { reason: string; set_by: string; set_at: string; ends_at: string; build: string | null; event: string; id: number }

/** The newest (or first) event of an entity id in any workspace (one indexed read per workspace). */
function across(s: Store, entity: string, entityId: string, first = false): Row | undefined {
  let found: Row | undefined;
  for (const w of s.all('SELECT id FROM workspaces')) {
    const e = s.get(`SELECT id,workspace_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id ${first ? 'ASC' : 'DESC'} LIMIT 1`, w.id, entity, entityId);
    if (e && (!found || (first ? e.id < found.id : e.id > found.id))) found = e;
  }
  return found;
}

/** The hold as last recorded: set and not cleared since. Whether it is still in force is holdActive's question. */
function recorded(s: Store): Hold | undefined {
  const e = across(s, 'hold', KIND);
  if (!e || e.action !== 'set') return undefined;
  const d = JSON.parse(e.detail) as Row;
  return { reason: String(d.reason), set_by: e.actor, set_at: e.created_at, ends_at: new Date(Date.parse(e.created_at) + HOLD_MINUTES * 60_000).toISOString(), build: d.build ?? null, event: `E${e.id}`, id: e.id };
}

/** The event id of a build's first start on this machine, if it is recorded. */
const firstStart = (s: Store, build: string): number | undefined => across(s, 'build', build, true)?.id;

/** Records this build's first start, once on the machine. */
function recordStart(s: Store, build: string | undefined): void {
  if (build && firstStart(s, build) === undefined) s.event('build', build, 'first-start', {});
}

/** Why a recorded hold has ended by itself, if it has: a build that first started after it runs, or its time is up. */
export function endedBy(s: Store, hold: Hold, at = Date.now(), build = ownBuild()): string | undefined {
  const started = build ? firstStart(s, build) : undefined;
  if (build && started !== undefined && started > hold.id) return `the new build ${build} started`;
  if (at >= Date.parse(hold.ends_at)) return `${HOLD_MINUTES} minutes passed`;
  return undefined;
}

/** The hold in force now, or undefined. A read only: what ended by itself is recorded by settleHold. */
export function holdActive(s: Store, at = Date.now(), build = ownBuild()): Hold | undefined {
  const hold = recorded(s);
  return hold && !endedBy(s, hold, at, build) ? hold : undefined;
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

/** Fable on T3102: only roles that would read the line now, an armed waiter still running or a running session. */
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

export function setHold(s: Store, kind: string, reason: string, build = ownBuild()): Row {
  kindOf(kind);
  const why = text(reason, 'reason', 300).trim();
  check(why !== '' && !/[\x00-\x1f\x7f]/.test(why), 'The reason is one line', 2);
  return s.tx(() => {
    const actor = mayHold(s), at = Date.now();
    recordStart(s, build);
    settle(s, at, build); // an earlier hold that ended by itself, in any workspace, keeps its own end and line
    const current = holdActive(s, at, build);
    check(!current, `An install hold is set already (${current?.event}, by ${current?.set_by}); clear it first`, 4);
    const event = s.event('hold', KIND, 'set', { reason: why, build: build ?? null });
    const hold = recorded(s)!;
    tell(s, `Install hold set by ${actor}: ${why}. ${PAUSE} It ends when the new build starts, or at ${hold.ends_at} at the latest.`, true);
    return { ...hold, event: `E${event}`, state: 'set' };
  });
}

function clear(s: Store, hold: Hold, how: string, by: 'hand' | 'itself', build: string | undefined): Row {
  s.event('hold', KIND, 'cleared', { by, how, set: hold.event, build: build ?? null });
  // By itself, the line says which way it ended, and hassist always has it (H416: a mail to hassist saying which).
  if (by === 'hand') tell(s, `Install hold cleared (${how}): builds, lints and tests may start again.`, true);
  else tell(s, `Install hold of ${hold.set_at} (${hold.reason}) ended by itself: ${how}. Builds, lints and tests may start again.`, false, ['hassist']);
  return { ...hold, state: 'cleared', how };
}

/** Clears the hold by hand; one that already ended by itself is recorded as such and returned, not refused. */
export function clearHold(s: Store, kind: string, build = ownBuild()): Row {
  kindOf(kind);
  return s.tx(() => {
    const actor = mayHold(s), at = Date.now();
    recordStart(s, build);
    const ended = settle(s, at, build);
    if (ended) return ended;
    const hold = recorded(s);
    check(hold, 'No install hold is set', 4);
    return clear(s, hold!, `by ${actor}`, 'hand', build);
  });
}

function settle(s: Store, at: number, build: string | undefined): Row | undefined {
  const hold = recorded(s);
  const how = hold && endedBy(s, hold, at, build);
  return hold && how ? clear(s, hold, how, 'itself', build) : undefined;
}

/**
 * Records this build's first start and a hold that ended by itself, once, in whichever workspace sees it first, with
 * the line to the live roles there and hassist saying which way it ended. Called by every writing command and by the
 * supervisor's round: once recorded, every build reads no hold. Nothing when none ended.
 */
export function settleHold(s: Store, at = Date.now(), build = ownBuild()): Row | undefined {
  return s.tx(() => { recordStart(s, build); return settle(s, at, build); });
}

/** What hold show gives: the hold in force, or the last one of any workspace and how it ended. */
export function showHold(s: Store): Row {
  const hold = holdActive(s);
  if (hold) return { ...hold, state: 'set', instruction: PAUSE };
  const last = across(s, 'hold', KIND);
  if (!last) return { state: 'none' };
  const d = JSON.parse(last.detail) as Row;
  return { state: 'none', last: { event: `E${last.id}`, action: last.action === 'set' ? 'set, ended (not yet recorded)' : last.action, at: last.created_at, ...d } };
}

/** The line in sassato context while the hold is in force. */
export function holdContext(s: Store): Row[] | undefined {
  const hold = holdActive(s);
  return hold ? [{ reason: hold.reason, set_by: hold.set_by, until: hold.ends_at, instruction: PAUSE }] : undefined;
}
