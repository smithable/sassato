// T6227: the supervisor's step that gives a live session another effort between two tasks, or lowers an idle one to save
// usage. What is wanted, and the records, are effort-change.ts; how a provider is told is effort-adaptors.ts.
import { providerAdaptors, targetOf, type Adaptors } from './effort-adaptors.js';
import { changeForUsage, EFFORT, EFFORT_WAIT_MS, effortWorker, inHand, lastStepOf, levelOf, say, settleEffort, writeLevel, type Change, type Live, type Step } from './effort-change.js';
import { activeStop } from './control.js';
import { send } from './coordination.js';
import { EFFORT_RANK as RANK } from './task-effort.js';
import { OWN_WRITE } from './mail-wait.js';
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';
import { runningWaiter } from './waiter-beat.js';

/** A turn that ended this long ago, with nothing written since, is over: its hooks have run too. */
export const REST_MS = 10_000;
export interface EffortIo { log(entry: Row): void; /** Throws while a STOP, an install, a lock or a job of the role stands in the way. */ clear(role: string, w: Live): void; adaptors?: Adaptors; waiter?: (role: string) => boolean }

/**
 * Why the session is not between two turns, or undefined. A Claude turn can go on after its turn-end hook, so what the session
 * wrote since counts too. Codex says itself whether a turn runs (its adaptor asks), so there only a write of just now holds it.
 */
export function notAtRest(s: Store, role: string, w: Live, after: number, now: number, waiter = (r: string) => !!runningWaiter(s, r)): string | undefined {
  const task = inHand(s, role);
  if (task) return `it is in the middle of ${task}`;
  const write = s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND actor=? AND ${OWN_WRITE} AND NOT (entity='message' AND action LIKE 'confirmation-%')
    AND entity NOT IN ('urgent-receipt','stale-session','${EFFORT}') ORDER BY id DESC LIMIT 1`, s.ws, role);
  if (w.provider !== 'claude') return write && now - Date.parse(write.created_at) < REST_MS ? 'it still writes' : undefined;
  const mark = s.get("SELECT id,action,created_at FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action IN ('busy','free') ORDER BY id DESC LIMIT 1", s.ws, role);
  if (mark?.action !== 'free' || mark.id <= after || now - Date.parse(mark.created_at) < REST_MS) return 'its turn has not ended';
  if (!waiter(role)) return 'no waiter of it is armed, so nothing would wake it';
  return write && write.id > mark.id ? 'it still writes' : undefined;
}

/** The mail that wakes the session for the task it asked for, once for each request: what its own take settles after that, the take answers. */
function tell(s: Store, role: string, w: Live): void {
  s.tx(() => {
    const step = lastStepOf(s, role, w);
    if (step?.why !== 'task' || step.action === 'requested' || s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='told'
      AND id>(SELECT max(id) FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='requested') LIMIT 1`, s.ws, EFFORT, role, s.ws, EFFORT, role)) return;
    const { task, from, to, source, reason } = step, row = s.task(task!);
    // Taken meanwhile, by itself or another: nothing to take again. Its own session goes on, any other waits for its next task.
    const mail = row.owner === role && row.status !== 'open' ? undefined : send(s, [role], row.status !== 'open'
      ? `${task} is ${row.status} and not for you to take any more. Your effort is ${step.action === 'kept' ? `still ${from}` : to}.`
      : step.action === 'kept'
      ? `Your effort stays at ${from}: it was not changed to ${to} for ${task} (${reason}). Run sassato take ${task} again: it goes on at ${from} when the rules allow that, and is left to another worker when they do not.`
      : `Your effort is changed from ${from} to ${to} for ${task} (${source}), with your conversation kept. Run sassato take ${task} now.`, { urgent: true });
    s.event(EFFORT, role, 'told', { worker_id: w.id, generation: w.generation, task, ...(mail ? { message: mail.id } : {}) });
  });
}
const keep = (s: Store, role: string, w: Live, step: Omit<Step, 'id' | 'action' | 'at'>, reason: string): void => {
  if (levelOf(s, role, w) !== step.from) writeLevel(s, role, w, step.from, `not changed to ${step.to}`);
  say(s, role, w, 'kept', { ...step, reason });
};

/** Gives one change: written first, so a supervisor that stops half-way leaves a record the session's own level settles. */
async function give(s: Store, role: string, w: Live, why: Step['why'], task: string | null, change: Change, now: number, io: EffortIo, after: number): Promise<void> {
  const adaptor = (io.adaptors ?? providerAdaptors())[w.provider], target = targetOf(s.path, w), step = { why, task, ...change };
  const log = (entry: Row) => io.log({ event: 'effort', role, why, ...(task ? { task } : {}), from: change.from, to: change.to, ...entry });
  const waits = await adaptor.waits?.(target);
  if (waits) return log({ step: 'waiting', reason: waits });
  const begun = s.tx(() => {
    const live = effortWorker(s, role);
    if (live?.id !== w.id || live.generation !== w.generation || activeStop(s, [role, s.requireActor()]) || notAtRest(s, role, w, after, now, io.waiter)) return false;
    // The record is never above what runs: a lower level counts from here on, a higher one once the session shows it.
    if (RANK.indexOf(change.to) < RANK.indexOf(change.from)) writeLevel(s, role, w, change.to, `${change.source}; it was ${change.from}`);
    say(s, role, w, 'sent', step);
    return true;
  });
  if (!begun) return log({ step: 'waiting', reason: 'something changed meanwhile' });
  const refused = await adaptor.give(target, change);
  if (refused) s.tx(() => keep(s, role, w, step, refused));
  else await prove(s, role, w, target, adaptor);
  tell(s, role, w);
  log({ step: refused ? 'kept' : lastStepOf(s, role, w)!.action, source: change.source, ...(refused ? { reason: refused } : {}) });
}
async function prove(s: Store, role: string, w: Live, target: ReturnType<typeof targetOf>, adaptor: Adaptors[string]): Promise<void> {
  const ran = await adaptor.read?.(target);
  if (ran) s.tx(() => settleEffort(s, role, ran));
}

/** One look at every role in effort_roles. Changes asked for come first; of those for usage, one a round. */
export async function effortRound(s: Store, now: number, io: EffortIo): Promise<void> {
  let lowered = false;
  for (const role of workspaceSettings(s).effort_roles ?? []) {
    try {
      const w = effortWorker(s, role);
      if (!w || activeStop(s, [role, s.requireActor()])) continue;
      const last = lastStepOf(s, role, w), adaptor = (io.adaptors ?? providerAdaptors())[w.provider];
      if (!adaptor) continue;
      if (last?.action === 'sent') {
        await prove(s, role, w, targetOf(s.path, w), adaptor);
        tell(s, role, w); continue;
      }
      if (last?.action === 'requested') {
        const row = s.task(last.task!), gone = row.status !== 'open' || (row.owner ?? row.for_role ?? role) !== role;
        const late = now - Date.parse(last.at) >= EFFORT_WAIT_MS;
        if (gone || late) {
          s.tx(() => keep(s, role, w, last, gone ? `${last.task} is not open for it any more` : 'its session was not at rest within ten minutes'));
          tell(s, role, w); io.log({ event: 'effort', role, step: 'kept', task: last.task, reason: gone ? 'task gone' : 'late' }); continue;
        }
        const waits = notAtRest(s, role, w, last.id, now, io.waiter);
        if (waits) { io.log({ event: 'effort', role, step: 'waiting', task: last.task, reason: waits }); continue; }
        io.clear(role, w);
        await give(s, role, w, 'task', last.task, { from: last.from, to: last.to, source: last.source }, now, io, last.id);
        continue;
      }
      tell(s, role, w);
      const change = lowered ? undefined : changeForUsage(s, role, w, now);
      if (!change || notAtRest(s, role, w, 0, now, io.waiter)) continue;
      io.clear(role, w); lowered = true;
      await give(s, role, w, 'usage', null, change, now, io, 0);
    } catch (error) { io.log({ event: 'effort', role, step: 'waiting', reason: String((error as Error).message ?? error).slice(0, 500) }); }
  }
}
