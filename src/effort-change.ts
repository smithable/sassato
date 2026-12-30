// T6227: the effort of a live supervised session, changed between two tasks with its conversation kept (docs/supervisor.md,
// "Another effort between two tasks"). This file decides and records. The change itself is made by the supervisor's round
// (supervisor-effort.ts); a worker only asks for it, by taking a task that wants another level.
import { activeStop } from './control.js';
import { processIdentity } from './coordination.js';
import { holdActive } from './install-hold.js';
import { once } from './look.js';
import type { Row, Store } from './storage.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { effortForTask, effortRange, effortRecord, isCritical, recordedEffort } from './task-effort.js';
import { EFFORT_RANK as RANK } from './task-levels.js';
import { withLevel } from './category-levels.js';
import { savingState } from './usage-advisory.js';
import { busyOf } from './busy.js';
import { DEFAULT_BUSY_CAP_MINUTES, roleAdvisor, workspaceSettings } from './workspace-settings.js';

/** Every step of a change is an event of this entity on the role. `level` is what recordedEffort reads. */
export const EFFORT = 'supervisor-effort';
/** A request nobody answered in this time no longer holds a take. */
export const EFFORT_WAIT_MS = 10 * 60_000;
const MEDIUM = RANK.indexOf('medium'), rank = (effort: string): number => RANK.indexOf(effort);

export interface Live { id: string; generation: number; pid: number; provider: string; model: string; version: string; thread: string | null; task: string | null }
export interface Change { from: string; to: string; source: string }
export interface Step { id: number; action: 'requested' | 'sent' | 'changed' | 'kept'; at: string; why: 'task' | 'usage'; task: string | null; from: string; to: string; source: string; reason?: string }

/** The role's running supervised generation, its process there, when a human has put the role in effort_roles. */
export function effortWorker(s: Store, role: string): Live | undefined {
  if (!workspaceSettings(s).effort_roles?.includes(role)) return undefined;
  const w = s.get("SELECT * FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'", s.ws, role);
  if (!w?.pid || !w.process_start || processIdentity(w.pid) !== w.process_start) return undefined;
  const { evidence_kind, configuration, task_id } = JSON.parse(String(w.context));
  if (evidence_kind !== 'supervised' || typeof configuration?.model !== 'string') return undefined;
  return { id: String(w.id), generation: Number(w.generation), pid: Number(w.pid), provider: String(w.provider), model: configuration.model, version: String(configuration.version ?? ''), thread: w.external_id ?? null, task: task_id ?? null };
}

const atLeast = (have: number[], want: number[]): boolean => { for (let i = 0; i < want.length; i++) if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > want[i]; return true; };
/**
 * Why this session's level cannot be changed, or undefined. A Claude model whose prompt cache each level has of its own would
 * read its whole conversation again, and asks at its terminal first: never changed. The keys need Claude Code 2.1.311.
 */
export function unchangeable(w: Pick<Live, 'provider' | 'model' | 'version'>): string | undefined {
  if (w.provider === 'codex') return undefined;
  if (w.provider !== 'claude') return `${w.provider} has no way to change it`;
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(w.model), v = /^(\d+)\.(\d+)\.(\d+)/.exec(w.version);
  if (!m || !atLeast([Number(m[2]), Number(m[3])], m[1] === 'fable' ? [5, 1] : [5, 5])) return `${w.model} reads its whole conversation again at another level`;
  return v && atLeast(v.slice(1).map(Number), [2, 1, 311]) ? undefined : `Claude Code ${w.version || 'of an unknown version'} is older than 2.1.311`;
}

const steps = (s: Store, role: string, w: Live, more = '', ...p: (string | number)[]): Step[] => s.all(`SELECT id,action,created_at,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=?
  AND action IN ('requested','sent','changed','kept') AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ${more} ORDER BY id DESC LIMIT 1`, s.ws, EFFORT, role, w.id, w.generation, ...p)
  .map((e) => ({ ...JSON.parse(String(e.detail)), id: Number(e.id), action: e.action, at: e.created_at }));
/** The generation's latest step, for one task or at all. */
export const lastStepOf = (s: Store, role: string, w: Live, task?: string): Step | undefined =>
  (task ? steps(s, role, w, "AND json_extract(detail,'$.task')=?", task) : steps(s, role, w))[0];
export const say = (s: Store, role: string, w: Live, action: Step['action'], step: Omit<Step, 'id' | 'action' | 'at'>): void => {
  const { why, task, from, to, source, reason } = step;
  s.event(EFFORT, role, action, { worker_id: w.id, generation: w.generation, why, task, from, to, source, ...(reason ? { reason: reason.slice(0, 500) } : {}) });
};
/** The level this generation runs at from here on, as the launch's record is read. */
export const writeLevel = (s: Store, role: string, w: Live, effort: string, source: string): void => {
  s.event(EFFORT, role, 'level', { worker_id: w.id, generation: w.generation, effort, source });
};
export const levelOf = (s: Store, role: string, w: Live): string | null => recordedEffort(s, role, { worker_id: w.id, generation: w.generation })?.effort ?? null;

/** The task the session is in the middle of. */
export const inHand = (s: Store, role: string): string | undefined => {
  const t = s.get("SELECT id FROM tasks WHERE workspace_id=? AND owner=? AND status='doing' ORDER BY id LIMIT 1", s.ws, role);
  return t && `T${t.id}`;
};
/** Usage is on course to run out before its reset, and a human lets idle sessions of this provider be lowered for it. */
const saving = (s: Store, provider: string): 'saving' | 'over' | 'unknown' =>
  workspaceSettings(s).effort_saving?.includes(provider) ? savingState(s, provider as 'claude' | 'codex') : 'over';

interface Wanted { effort: string; source: string }
/**
 * What a task asks for, and the least it may run at while usage is saved. Undefined when this
 * model meets the task's MUST at no effort. The range is T6781's; an unmarked task lowers only a role's default. Sensitive
 * and core work is never lowered, whatever its level came from.
 */
export function taskEffort(s: Store, role: string, w: Live, row: Row): { preferred: Wanted; least: string } | undefined {
  try {
    const runs = { ...once(s, ['role', role], () => s.role(role)), advisor: roleAdvisor(workspaceSettings(s), role), provider: w.provider, model: w.model };
    const task = withLevel(s, row), range = effortRange(task, runs), { effort, source } = effortForTask(task, runs);
    return range && effort ? { preferred: { effort: range.preferred, source }, least: isCritical(row) ? range.preferred : range.lowest } : undefined;
  } catch { return undefined; }
}
/** The most of what the tasks it still holds must have: a verdict or an answer sends it back to one with no take. */
function stillNeeded(s: Store, role: string, w: Live): Wanted | undefined {
  return s.all("SELECT * FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('review','blocked')", s.ws, role)
    .flatMap((row) => { const least = taskEffort(s, role, w, row)?.least; return least ? [{ effort: least, source: `T${row.id}, which it still holds` }] : []; })
    .sort((a, b) => rank(b.effort) - rank(a.effort))[0];
}

/** What is the same for every task the role could take: asked for each ready one, so read once in a look. */
const here = (s: Store, role: string) => once(s, ['effort-here', role], () => {
  const w = effortWorker(s, role), supervisor = getSupervisorPolicy(s)?.controller_role;
  if (!w || unchangeable(w)) return undefined;
  return { w, level: levelOf(s, role, w), held: stillNeeded(s, role, w), saves: saving(s, w.provider) === 'saving',
    waits: !!inHand(s, role) || !supervisor || activeStop(s, [role, supervisor]) || !!holdActive(s) };
});

/**
 * The change a take of this task waits for, or undefined when it goes on at the level that runs. Reads only.
 * `ran` is the level the asking session's own command shows. A request is answered once; after that the take goes on, and
 * the placement rules judge the level that is recorded. One that was granted and taken back since is asked for again.
 */
export function changeFor(s: Store, role: string, row: Row, ran?: string, now = Date.now()): Change | undefined {
  const at = here(s, role), task = `T${row.id}`;
  if (!at || at.waits || at.w.task === task) return undefined;
  const { w, held, saves, level } = at, wants = taskEffort(s, role, w, row);
  if (!wants) return undefined;
  let want = wants.preferred;
  if (saves && rank(wants.least) < rank(want.effort)) want = { effort: wants.least, source: `${want.source}'s ${want.effort}, lowered to save usage` };
  if (held && rank(held.effort) > rank(want.effort)) want = held;
  const from = ran ?? level, to = want.effort;
  if (!from || from === to || rank(from) < 0 || rank(to) < MEDIUM) return undefined;
  const last = lastStepOf(s, role, w, task);
  const again = !last || (last.action === 'requested' ? now - Date.parse(last.at) < EFFORT_WAIT_MS : last.action === 'changed' && last.to !== level);
  return again ? { from, to, source: want.source } : undefined;
}
/**
 * For the placement rules: the level a take would run at, when that is higher than the one that runs. A lower one frees nothing.
 * `assigned`: the task is given to the role, which may be in the middle of another: its own take comes later and asks then.
 */
export function raisedFor(s: Store, role: string, row: Row, now: string | null | undefined, { assigned = false, ran }: { assigned?: boolean; ran?: string } = {}): string | undefined {
  const at = here(s, role), wants = at && taskEffort(s, role, at.w, row);
  if (!wants || !now || Math.max(rank(wants.preferred.effort), at.held ? rank(at.held.effort) : -1) <= rank(now)) return undefined;
  if (assigned) return at.w.task === `T${row.id}` || lastStepOf(s, role, at.w, `T${row.id}`)?.action === 'kept' ? undefined : wants.preferred.effort;
  const change = changeFor(s, role, row, ran);
  return change && rank(change.to) > rank(change.from) ? change.to : undefined;
}

/** Whether this session could be raised for a task, so that it is offered and picks what a fresh start of it could do. */
export const raisable = (s: Store, role: string): boolean => { const at = here(s, role); return !!at && !at.waits; };

/** The open task a session asked an effort for and has not taken since: ten minutes from the latest step. */
function awaits(s: Store, role: string, w: Live, now: number): string | undefined {
  const last = lastStepOf(s, role, w);
  return last?.task && last.action !== 'kept' && now - Date.parse(last.at) < EFFORT_WAIT_MS && s.task(last.task).status === 'open' &&
    !s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='claimed' AND id>? LIMIT 1", s.ws, last.task, last.id) ? last.task : undefined;
}
/** The task this role was told to take again once its effort is changed. */
export function awaitedBy(s: Store, role: string, now: number): string | undefined {
  const w = workspaceSettings(s).effort_roles?.includes(role) ? effortWorker(s, role) : undefined;
  return w && awaits(s, role, w, now);
}
/** The tasks a session was told to take again once its effort is changed, and by whom: no other worker is started for one meanwhile. */
export const awaited = (s: Store, now: number): Map<string, string> => once(s, ['effort-awaited', now], () => new Map((workspaceSettings(s).effort_roles ?? []).flatMap((role) => {
  const task = awaitedBy(s, role, now);
  return task ? [[task, role] as [string, string]] : [];
})));

/** In the take's transaction: writes the request once, and gives the words the take is refused with. */
export function askEffort(s: Store, role: string, row: Row, change: Change): string {
  const w = effortWorker(s, role)!, task = `T${row.id}`, other = awaited(s, Date.now()).get(task);
  if (other && other !== role) return `${task} is not taken: ${other} takes it once its effort is changed. Take another task.`;
  // The turn that asks may have marked its end already, when a hook held it open: its real end marks a new one.
  if (busyOf(s, role, DEFAULT_BUSY_CAP_MINUTES)?.state === 'free') s.event('session', role, 'busy', { role });
  const last = lastStepOf(s, role, w);
  if (last?.action !== 'requested' || last.task !== task) say(s, role, w, 'requested', { why: 'task', task, ...change });
  return `${task} is not taken yet: it asks for ${change.to} effort (${change.source}) and this session runs at ${change.from}. The supervisor changes it, with your conversation kept, once your turn has ended. End your turn now, with your waiter armed and nothing of ${task} started. A mail wakes you within a few minutes; then run sassato take ${task} again`;
}

/** A session idle at a level usage asks to lower, or one lowered for it that goes back. */
export function changeForUsage(s: Store, role: string, w: Live, at = Date.now()): Change | undefined {
  // One that was just given an effort for a task keeps it until it has had the time to take the task.
  if (inHand(s, role) || unchangeable(w) || awaits(s, role, w, at)) return undefined;
  const now = levelOf(s, role, w), pace = saving(s, w.provider), last = lastStepOf(s, role, w);
  if (!now || pace === 'unknown') return undefined;
  if (pace === 'over') return last?.why === 'usage' && last.action !== 'kept' && last.to === now && rank(last.from) > rank(now)
    ? { from: now, to: last.from, source: 'usage no longer runs out before its reset' } : undefined;
  const held = stillNeeded(s, role, w)?.effort, to = held && rank(held) > MEDIUM ? held : 'medium';
  return rank(now) > rank(to) ? { from: now, to, source: 'usage runs out before its reset' } : undefined;
}

/**
 * What a Claude session itself shows it runs at, from its own command (CLAUDE_EFFORT) or its turn-end hook. It settles a
 * change the supervisor has sent and nothing else: a skill can lower one turn, and no session raises its own record.
 */
export function settleEffort(s: Store, role: string, ran: string | null | undefined): void {
  if (!ran) return;
  const w = effortWorker(s, role), sent = w && lastStepOf(s, role, w);
  if (!w || sent?.action !== 'sent') return;
  const landed = ran === sent.to, now = landed ? sent.to : rank(ran) >= 0 && rank(ran) < rank(sent.from) ? ran : sent.from;
  if (levelOf(s, role, w) !== now) writeLevel(s, role, w, now, landed ? `${sent.source}; it was ${sent.from}` : `the change to ${sent.to} did not take`);
  say(s, role, w, landed ? 'changed' : 'kept', { ...sent, ...(landed ? {} : { reason: `the session shows ${ran}` }) });
}

/** The level a live supervised session runs at, for `sassato roles`: the newer of what is recorded and what its turn-end hook showed. */
export function runningEffort(s: Store, role: string): { effort: string; source: string } | undefined {
  const w = s.get("SELECT id,generation,pid,process_start FROM managed_workers WHERE workspace_id=? AND role=? AND state IN ('running','draining')", s.ws, role);
  if (!w?.pid || processIdentity(w.pid) !== w.process_start) return undefined;
  const at = { worker_id: w.id, generation: w.generation }, kept = recordedEffort(s, role, at);
  const seen = s.get(`SELECT e.id,json_extract(e.detail,'$.effort') effort FROM sessions x JOIN events e ON e.workspace_id=x.workspace_id AND e.entity='session' AND e.entity_id='S'||x.id AND e.action='ran'
    WHERE x.workspace_id=? AND x.role=? AND x.ended_at IS NULL ORDER BY e.id DESC LIMIT 1`, s.ws, role);
  if (seen?.effort && seen.id > Number(effortRecord(s, role, at)?.id ?? 0)) return { effort: String(seen.effort), source: 'shown by the session' };
  return kept?.effort ? { effort: kept.effort, source: kept.source } : undefined;
}
