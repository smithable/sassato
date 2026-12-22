import { check } from './errors.js';
import { slotOf } from './kinds.js';
import { authorsOf, placementCheck } from './placement.js';
import type { Row, Store } from './storage.js';
import { listBlockers, pendingHandoff, taskId } from './tasks.js';

export function checkGeminiWorkerTask(store: Store, task: Row, version: number): void {
  check(task.version === version && task.kind === 'work' && !task.human_only &&
    !pendingHandoff(store, task) && !listBlockers(store, { task: taskId(task), limit: 1 }).length,
    'Gemini worker requires the current, unblocked task assignment', 4);
}

export function checkGeminiWorkerReviewer(store: Store, role: string, task: Row): void {
  check(task.status === 'review' && task.owner && task.owner !== role,
    'Gemini reviewer requires a submitted task owned by another role', 4);
  const submission = store.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='task'
    AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1`, store.ws, taskId(task));
  check(submission, 'Gemini reviewer requires a recorded submission', 4);
  const { reviewers = [], reviewer_kinds = [] } = JSON.parse(submission.detail) as {
    reviewers?: string[]; reviewer_kinds?: string[];
  };
  check(!(reviewers.length || reviewer_kinds.length) || reviewers.includes(role) ||
    reviewer_kinds.some(kind => slotOf(store, role, kind)),
    'Gemini reviewer is outside the submitted review assignment', 4);
  check(!authorsOf(store, task).some(author => author.role === role || author.family === 'gemini'),
    'Gemini workers cannot review their own work', 4);
  check(!placementCheck(store, { act: 'read', role, task }).some(item => item.level === 'refuse'),
    'Gemini worker review placement is refused', 4);
}
