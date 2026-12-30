export const TASK_DUE_SQL = '(t.not_before IS NULL OR t.not_before<=?)';
export const DEPENDENCIES_DONE_SQL = `NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')`;

/**
 * T6822: an open row of `tasks` that nobody can start yet: a task it depends on is not done, or its not-before is still to
 * come. The one parameter is the time of now. A name under the workers setting is let go with such a task, as with a parked
 * one, and a fresh worker is started for it once it is ready. The guard before the signal asks the same (bin/attended-process.py).
 */
export const WAITING_TASK_SQL = `(tasks.status='open' AND (coalesce(tasks.not_before,'')>? OR EXISTS (SELECT 1 FROM dependencies d
  JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=tasks.workspace_id AND d.task_id=tasks.id AND p.status!='done')))`;

export interface TaskDelay { task: string; not_before: string }

export function delayText(delay: TaskDelay): string {
  return `${delay.task} is held until ${delay.not_before} (--not-before).`;
}
