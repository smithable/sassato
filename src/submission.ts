// Whom a task's latest submission asks for its read: the one place that reads it. T6719: a read asked of a session that
// ended before it began passes to its kind by an event of its own, for a new submission would be a new version to read
// and would make whoever wrote it an author.
import { check } from './errors.js';
import type { Row, Store } from './storage.js';

export interface Submission { id: number; /** asked by name */ reviewers?: string[]; /** asked of a slot of a kind */ reviewer_kinds?: string[]; /** its record does not say whom it asks: nobody may be let in on it */ malformed?: true }
const list = (v: unknown): string[] | undefined => Array.isArray(v) ? v.map(String) : undefined;
/** The submission for what admits a reader or takes a verdict: refused when its record can not be read. */
export function assignedSubmission(s: Store, task: string): Submission | undefined {
  const e = submissionOf(s, task);
  check(!e?.malformed, `The record of ${task}'s submission does not say who is asked for its read; submit it again`, 4);
  return e;
}

export function submissionOf(s: Store, task: string): Submission | undefined {
  const e = s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1", s.ws, task);
  if (!e) return undefined;
  let detail: Row = {}, malformed = true;
  try {
    const read = JSON.parse(String(e.detail));
    if (read && typeof read === 'object' && !Array.isArray(read)) detail = read, malformed = [read.reviewers, read.reviewer_kinds].some(v => v !== undefined && !Array.isArray(v));
  } catch { /* malformed */ }
  let reviewers = list(detail.reviewers), kinds = list(detail.reviewer_kinds);
  for (const p of s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='read-passed-on' AND id>? ORDER BY id", s.ws, task, e.id)) {
    const { from, kind } = JSON.parse(String(p.detail));
    reviewers = reviewers?.filter(r => r !== from); kinds = [...new Set([...kinds ?? [], String(kind)])];
  }
  return { id: Number(e.id), ...(reviewers ? { reviewers } : {}), ...(kinds ? { reviewer_kinds: kinds } : {}), ...(malformed ? { malformed: true as const } : {}) };
}
