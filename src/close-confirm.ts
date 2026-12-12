// T3105 (Johan's H422): two sessions close a task. An agent's done, with close confirmers named, leaves the task done and
// closing (tasks.ts completeTask); here a second session confirms it, or gives it back to the role that closed it.
import type { Row, Store } from './storage.js';
import { check, now, text } from './errors.js';
import { send } from './coordination.js';
import { change, closing, human, lease, taskId, workOnly } from './tasks.js';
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

/** Gives a close back to the role that closed it: doing again, its done time cleared, with urgent mail. The tasks after
 * it, released at its close, stay released: their dependency on it is removed, and the mail names them. An approved review
 * is cleared, as on a reopen: the work may change before its next done. */
export function rejectClose(s: Store, task: string, reason: string): Row {
  text(reason, 'reject reason');
  return s.tx(() => {
    const row = proposal(s, task), id = taskId(row); confirmable(s, row);
    const after = s.all("SELECT t.* FROM dependencies d JOIN tasks t ON t.workspace_id=d.workspace_id AND t.id=d.task_id WHERE d.workspace_id=? AND d.depends_on=? AND t.status NOT IN ('done','dropped') ORDER BY t.id", s.ws, row.id);
    for (const dependant of after) {
      s.run('DELETE FROM dependencies WHERE workspace_id=? AND task_id=? AND depends_on=?', s.ws, dependant.id, row.id);
      change(s, dependant, {}, 'dependency-removed', { depends_on: id, reason: `${id}'s close was given back; it stays released` });
    }
    const released = after.map((t) => taskId(t));
    const result = change(s, row, { status: 'doing', owner: row.owner ?? row.closed_by, lease_until: lease(), completed_at: null, closing_since: null, confirmed_at: null, reviewed_by: null, review_note: null }, 'close-rejected', { reason, closed_by: row.closed_by, released });
    const holder = row.owner ?? row.closed_by;
    if (holder && holder !== s.requireActor())
      send(s, [holder], `${id}'s close was given back to you by ${s.requireActor()}: ${reason}${released.length ? ` (${released.join(', ')}, released at the close, stay released)` : ''}`, { task: id, urgent: true });
    return result;
  });
}
