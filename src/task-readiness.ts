export const TASK_DUE_SQL = '(t.not_before IS NULL OR t.not_before<=?)';

export interface TaskDelay { task: string; not_before: string }

export function delayText(delay: TaskDelay): string {
  return `${delay.task} is held until ${delay.not_before} (--not-before).`;
}
