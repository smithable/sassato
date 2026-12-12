// T3102 (Johan H416, Fable's decision): an install hold. While a new sassato build is installed, the pick and new
// heavy jobs are refused, the supervisor starts no worker, and every role is told to pause builds, lints and tests.
// Running jobs and processes are left alone. The hold is its own audit record: events on entity 'hold', id 'install'.
import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { send } from './coordination.js';
import { ownBuild } from './urgent-confirm.js';

export const HOLD_MINUTES = 45;
const KIND = 'install';
const PAUSE = 'Finish the run you are in; start no build, lint or test run; read and write only.';

export interface Hold { reason: string; set_by: string; set_at: string; ends_at: string; build: string | null; event: string }

/** The hold as last recorded: set and not cleared since. Whether it is still in force is holdActive's question. */
function recorded(s: Store): Hold | undefined {
  const e = s.get("SELECT id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity='hold' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, KIND);
  if (!e || e.action !== 'set') return undefined;
  const d = JSON.parse(e.detail) as Row;
  return { reason: String(d.reason), set_by: e.actor, set_at: e.created_at, ends_at: new Date(Date.parse(e.created_at) + HOLD_MINUTES * 60_000).toISOString(), build: d.build ?? null, event: `E${e.id}` };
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

/** Every agent role but the writer: each is told once when the hold is set and once when it ends. */
function tellAll(s: Store, body: string): void {
  const actor = s.requireActor();
  const roles = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' ORDER BY name", s.ws).map((r) => r.name as string).filter((r) => r !== actor);
  if (roles.length) send(s, roles, body, { urgent: true });
}

export function setHold(s: Store, kind: string, reason: string, build = ownBuild()): Row {
  kindOf(kind);
  const why = text(reason, 'reason', 300).trim();
  check(why !== '' && !/[\x00-\x1f\x7f]/.test(why), 'The reason is one line', 2);
  return s.tx(() => {
    const actor = mayHold(s), current = holdActive(s, Date.now(), build);
    check(!current, `An install hold is set already (${current?.event}, by ${current?.set_by}); clear it first`, 4);
    const event = s.event('hold', KIND, 'set', { reason: why, build: build ?? null });
    const hold = recorded(s)!;
    tellAll(s, `Install hold set by ${actor}: ${why}. ${PAUSE} It ends when the new build starts, or at ${hold.ends_at} at the latest.`);
    return { ...hold, event: `E${event}`, state: 'set' };
  });
}

function clear(s: Store, hold: Hold, how: string, by: 'hand' | 'itself'): Row {
  s.event('hold', KIND, 'cleared', { by, how, set: hold.event, build: ownBuild() ?? null });
  tellAll(s, `Install hold cleared (${how}): builds, lints and tests may start again.`);
  return { ...hold, state: 'cleared', how };
}

export function clearHold(s: Store, kind: string): Row {
  kindOf(kind);
  return s.tx(() => {
    const actor = mayHold(s), hold = recorded(s);
    check(hold, 'No install hold is set', 4);
    return clear(s, hold!, `by ${actor}`, 'hand');
  });
}

/**
 * Records a hold that ended by itself, once, with the line to every role and a mail to hassist saying which way it
 * ended. Called by the supervisor's round and by the commands that read the hold; nothing when none ended.
 */
export function settleHold(s: Store, at = Date.now(), build = ownBuild()): Row | undefined {
  return s.tx(() => {
    const hold = recorded(s);
    const how = hold && endedBy(hold, at, build);
    if (!hold || !how) return undefined;
    const out = clear(s, hold, how, 'itself');
    if (s.requireActor() !== 'hassist' && s.get("SELECT 1 FROM roles WHERE workspace_id=? AND name='hassist'", s.ws)) send(s, ['hassist'], `The install hold of ${hold.set_at} (${hold.reason}) ended by itself: ${how}.`, {});
    return out;
  });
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
