// T3105 (Johan's H422): two sessions close a task. An agent's done, with close confirmers named, leaves the task done and
// closing (tasks.ts completeTask); here a second session confirms it, or gives it back to the role that closed it.
import type { Row, Store } from './storage.js';
import { check, now, text } from './errors.js';
import { send } from './coordination.js';
import { change, closing, human, lease, noteTask, taskId, taskView, workOnly } from './tasks.js';
import { runningWaiter } from './waiter-beat.js';
import { workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

/** Who confirms a close besides a human: the first confirmer for any other role's task, the second for the first's
 * own and for a human-only task. */
export function confirmerOf(settings: WorkspaceSettings, row: Row): string | undefined {
  const [first, second] = settings.close_confirmers;
  return !first ? undefined : row.closed_by === first || row.human_only ? second : first;
}

/** T1@VERSION, as tasks --closing prints it: the close that was read. A close proposed again since (reopened, given
 * back, noted on) has another version, and the command is refused rather than acting on what nobody read. */
function proposal(s: Store, ref: string): Row {
  const m = /^(T\d+)@(\d+)$/.exec(ref);
  check(m, `Name the close you read as T1@VERSION, as sassato tasks --closing prints it (not ${ref})`, 2);
  const row = s.task(m![1]);
  check(row.version === Number(m![2]), `${m![1]} changed since version ${m![2]} (now ${row.version}): read it again with sassato tasks --closing`, 4);
  return row;
}

function confirmable(s: Store, row: Row): void {
  const id = taskId(row), actor = s.requireActor();
  workOnly(row);
  check(closing(row), `${id} is not closing: only a task done by an agent and not yet confirmed is confirmed`, 4);
  check(actor !== row.closed_by, `${id} was closed by you: a second session confirms it`, 3);
  if (human(s)) return;
  const by = confirmerOf(workspaceSettings(s), row);
  check(actor === by, `${id}'s close is confirmed by ${by ?? 'a human'} or a human, not ${actor}`, 3);
}

/** Confirms each close read (T1@VERSION), all or none: one refusal confirms nothing. */
export function confirmCloses(s: Store, tasks: string[]): Row[] {
  check(tasks.length > 0 && tasks.length <= 100, 'Name from 1 to 100 closes to confirm', 2);
  check(new Set(tasks.map((t) => t.split('@')[0])).size === tasks.length, 'Name each task once', 2);
  return s.tx(() => tasks.map((task) => {
    const row = proposal(s, task); confirmable(s, row);
    return change(s, row, { closing_since: null, confirmed_at: now() }, 'close-confirmed', { closed_by: row.closed_by, version_read: row.version });
  }));
}

/** How long a role's last write still counts as a session that runs (T3201, Fable): a role handling a wake has no waiter. */
export const LIVE_WRITE_MINUTES = 60;
/** T3201: a role runs a session when its waiter beats, the supervisor has it running, or it wrote anything (a note, a
 * checkpoint, its waiter's arming) in the last hour. Fable and the human assistant are outside the supervisor and have no
 * waiter while they handle a wake. When unsure the answer is yes: a task given back as doing that nobody runs is caught
 * by the stall check, one opened silently is not. */
export function liveSession(s: Store, role: string, now = Date.now()): boolean {
  if (runningWaiter(s, role) || s.get("SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=? AND state IN ('running','draining') LIMIT 1", s.ws, role)) return true;
  const last = s.get('SELECT created_at FROM events WHERE workspace_id=? AND actor=? ORDER BY id DESC LIMIT 1', s.ws, role);
  return Boolean(last && now - Date.parse(String(last.created_at)) < LIVE_WRITE_MINUTES * 60_000);
}

/** T3200: the closes waiting for this role's confirm, and since when the oldest has waited; none for a human or another role. */
export function closesFor(s: Store, role: string): { count: number; oldest: string } | undefined {
  const settings = workspaceSettings(s);
  if (!settings.close_confirmers.includes(role)) return undefined;
  const mine = s.all("SELECT closed_by,human_only,closing_since FROM tasks WHERE workspace_id=? AND status='done' AND closing_since IS NOT NULL AND kind='work' ORDER BY closing_since", s.ws)
    .filter((r) => r.closed_by !== role && confirmerOf(settings, r) === role);
  return mine.length ? { count: mine.length, oldest: String(mine[0].closing_since) } : undefined;
}
/** The quiet line a confirmer's wake and context carry: one line, never an entry per task. */
export function closesLine(s: Store, role: string, now = Date.now()): string | undefined {
  const w = closesFor(s, role);
  if (!w) return undefined;
  const hours = Math.max(0, Math.floor((now - Date.parse(w.oldest)) / 3_600_000));
  return `Closes waiting for your confirm: ${w.count}, the oldest ${hours ? `${hours} h` : 'under an hour'}; read them with sassato tasks --closing`;
}

/** Gives a close back to the role that closed it: doing again, its done time cleared, with urgent mail. The tasks after
 * it, released at its close, stay released: their dependency on it is removed, and the mail names them. An approved review
 * is cleared, as on a reopen: the work may change before its next done. T3201: when that role runs no session (no waiter
 * beats, nothing supervised runs, nothing written for an hour), the task is left open for the pick instead, with the reason as a note and no mail;
 * a routing to that role is cleared with it, so any worker the pick gives it to may take it. */
export function rejectClose(s: Store, task: string, reason: string, now = Date.now()): Row {
  // Short enough to stay whole inside the note it becomes when the role runs no session (T3201).
  text(reason, 'reject reason', 1500);
  return s.tx(() => {
    const row = proposal(s, task), id = taskId(row); confirmable(s, row);
    const after = s.all("SELECT t.* FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id WHERE d.workspace_id=? AND d.depends_on=? AND t.status NOT IN ('done','dropped') ORDER BY t.id", s.ws, row.id);
    for (const dependant of after) {
      s.run('DELETE FROM dependencies WHERE workspace_id=? AND task_id=? AND depends_on=?', s.ws, dependant.id, row.id);
      change(s, dependant, {}, 'dependency-removed', { depends_on: id, reason: `${id}'s close was given back; it stays released` });
    }
    const released = after.map((t) => taskId(t));
    const holder = row.owner ?? row.closed_by, actor = s.requireActor(), live = Boolean(holder) && liveSession(s, holder, now);
    const cleared = { completed_at: null, closing_since: null, confirmed_at: null, reviewed_by: null, review_note: null };
    if (!live) {
      change(s, row, { ...cleared, status: 'open', owner: null, lease_until: null, for_role: row.for_role === holder ? null : row.for_role }, 'close-rejected', { reason, closed_by: row.closed_by, released, left_open: true });
      noteTask(s, id, `Close given back by ${actor}: ${reason}. ${holder ?? 'Its role'} runs no session, so it is open for the pick.${released.length ? ` ${released.join(', ')}, released at the close, stay released.` : ''}`);
      return { ...taskView(s.task(id)), left_open: `${holder ?? 'its role'} runs no session: ${id} is open for the pick, the reason noted on it` };
    }
    const result = change(s, row, { ...cleared, status: 'doing', owner: holder, lease_until: lease() }, 'close-rejected', { reason, closed_by: row.closed_by, released });
    if (holder !== actor)
      send(s, [holder], `${id}'s close was given back to you by ${s.requireActor()}: ${reason}${released.length ? ` (${released.join(', ')}, released at the close, stay released)` : ''}`, { task: id, urgent: true });
    return result;
  });
}
