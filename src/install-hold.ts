// T3102 (Johan H416, Fable's decision): an install hold. While a new sassato build is installed, the pick and new
// heavy jobs are refused, the supervisor starts no worker, and every role is told to pause builds, lints and tests.
// Running jobs and processes are left alone. The hold is its own audit record: events on entity 'hold', id 'install'.
// Heavy jobs are machine-wide, so the hold is too: set in one workspace, it holds for every workspace in the database;
// its end is recorded, and its lines sent, in the workspace that set it.
import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { send } from './coordination.js';
import { ownBuild } from './urgent-confirm.js';

export const HOLD_MINUTES = 45;
const KIND = 'install';
const PAUSE = 'Finish the run you are in; start no build, lint or test run; read and write only.';

export interface Hold { reason: string; set_by: string; set_at: string; ends_at: string; build: string | null; event: string; workspace_id: number }

/** The newest hold event of any workspace (one indexed read per workspace). */
function latest(s: Store): Row | undefined {
  let newest: Row | undefined;
  for (const w of s.all('SELECT id FROM workspaces')) {
    const e = s.get("SELECT id,workspace_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity='hold' AND entity_id=? ORDER BY id DESC LIMIT 1", w.id, KIND);
    if (e && (!newest || e.id > newest.id)) newest = e;
  }
  return newest;
}

/** The hold as last recorded: set and not cleared since. Whether it is still in force is holdActive's question. */
function recorded(s: Store): Hold | undefined {
  const e = latest(s);
  if (!e || e.action !== 'set') return undefined;
  const d = JSON.parse(e.detail) as Row;
  return { reason: String(d.reason), set_by: e.actor, set_at: e.created_at, ends_at: new Date(Date.parse(e.created_at) + HOLD_MINUTES * 60_000).toISOString(), build: d.build ?? null, event: `E${e.id}`, workspace_id: e.workspace_id };
}

/** Why a recorded hold has ended by itself, if it has: a build other than the one it was set from runs, or its time is up. */
export function endedBy(hold: Hold, at = Date.now(), build = ownBuild()): string | undefined {
  if (build && hold.build && build !== hold.build) return `the new build ${build} started`;
  if (at >= Date.parse(hold.ends_at)) return `${HOLD_MINUTES} minutes passed`;
  return undefined;
}

/** The hold in force now, or undefined. A read only: what ended by itself is recorded by settleHold. */
export function holdActive(s: Store, at = Date.now(), build = ownBuild()): Hold | undefined {
  const hold = recorded(s);
  return hold && !endedBy(hold, at, build) ? hold : undefined;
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

/** Every agent role of the workspace (viewers read nothing): told once when the hold is set and once when it ends. The writer is left out only when it wrote by hand. */
function tellAll(s: Store, body: string, writer: boolean): void {
  const actor = s.requireActor();
  const roles = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0 ORDER BY name", s.ws).map((r) => r.name as string).filter((r) => !writer || r !== actor);
  if (roles.length) send(s, roles, body, { urgent: true });
}

export function setHold(s: Store, kind: string, reason: string, build = ownBuild()): Row {
  kindOf(kind);
  const why = text(reason, 'reason', 300).trim();
  check(why !== '' && !/[\x00-\x1f\x7f]/.test(why), 'The reason is one line', 2);
  return s.tx(() => {
    const actor = mayHold(s);
    settle(s, Date.now(), build); // an earlier hold that ended by itself keeps its own end and lines
    const current = holdActive(s, Date.now(), build);
    check(!current, `An install hold is set already (${current?.event}, by ${current?.set_by}); clear it first`, 4);
    const event = s.event('hold', KIND, 'set', { reason: why, build: build ?? null });
    const hold = recorded(s)!;
    tellAll(s, `Install hold set by ${actor}: ${why}. ${PAUSE} It ends when the new build starts, or at ${hold.ends_at} at the latest.`, true);
    return { ...hold, event: `E${event}`, state: 'set' };
  });
}

function clear(s: Store, hold: Hold, how: string, by: 'hand' | 'itself', build: string | undefined): Row {
  s.event('hold', KIND, 'cleared', { by, how, set: hold.event, build: build ?? null });
  // By itself, the line goes to every agent role, hassist and the writer included, and says which way it ended.
  tellAll(s, by === 'hand' ? `Install hold cleared (${how}): builds, lints and tests may start again.`
    : `Install hold of ${hold.set_at} (${hold.reason}) ended by itself: ${how}. Install hold cleared (${how}): builds, lints and tests may start again.`, by === 'hand');
  return { ...hold, state: 'cleared', how };
}

export function clearHold(s: Store, kind: string): Row {
  kindOf(kind);
  return s.tx(() => {
    const actor = mayHold(s), ended = settle(s, Date.now(), ownBuild());
    if (ended) return ended;
    const hold = recorded(s);
    check(hold, 'No install hold is set', 4);
    check(hold!.workspace_id === s.ws, 'The install hold was set in another workspace; clear it there', 4);
    return clear(s, hold!, `by ${actor}`, 'hand', ownBuild());
  });
}

function settle(s: Store, at: number, build: string | undefined): Row | undefined {
  const hold = recorded(s);
  const how = hold && hold.workspace_id === s.ws && endedBy(hold, at, build);
  return hold && how ? clear(s, hold, how, 'itself', build) : undefined;
}

/**
 * Records a hold that ended by itself, once, in the workspace that set it, with the line to every agent role there
 * (hassist among them) saying which way it ended. Called by every writing command and by the supervisor's round:
 * once recorded, the old build reads no hold either. Nothing when none ended.
 */
export function settleHold(s: Store, at = Date.now(), build = ownBuild()): Row | undefined {
  return s.tx(() => settle(s, at, build));
}

/** What hold show gives: the hold in force, or the last one and how it ended. */
export function showHold(s: Store): Row {
  const hold = holdActive(s);
  if (hold) return { ...hold, state: 'set', instruction: PAUSE };
  const last = s.get("SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity='hold' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, KIND);
  return { state: 'none', ...(last ? { last: { event: `E${last.id}`, action: last.action, at: last.created_at, ...JSON.parse(last.detail) } } : {}) };
}

/** The line in sassato context while the hold is in force. */
export function holdContext(s: Store): Row[] | undefined {
  const hold = holdActive(s);
  return hold ? [{ reason: hold.reason, set_by: hold.set_by, until: hold.ends_at, instruction: PAUSE }] : undefined;
}
