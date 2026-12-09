import type { Row, Store } from './storage.js';

/**
 * T2436: work that began as Johan's feedback is closed with a line that says where he can check it.
 * 'Verify: <a smithable.ai page and the release it is in> | <a local command>', or 'Verify: nothing to see: <why>'.
 */
export const VERIFY_FORM = "Verify: <a smithable.ai page and the release it is in> | <a local command>   (or: Verify: nothing to see: <why>)";
const LINE = /^[ \t>*-]*Verify:[ \t]*(nothing to see:[ \t]*\S.*|[^|\n]*\S[^|\n]*\|[ \t]*\S.*)$/gim;

/** The last Verify line of these notes (newest first), without its label; null when none has the form. */
export function verifyOf(notes: string[]): string | null {
  for (const note of notes) {
    const found = [...note.matchAll(LINE)];
    if (found.length) return found[found.length - 1][1].trim();
  }
  return null;
}

/** The notes of a task's current closing, newest first: nothing from before its last reopen counts. */
export function closingNotes(s: Store, task: string): string[] {
  const events = s.all("SELECT action,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('note','reopened') AND json_extract(detail,'$.aside') IS NULL ORDER BY id DESC LIMIT 50", s.ws, task) as Row[];
  const cut = events.findIndex((e) => e.action === 'reopened');
  return (cut < 0 ? events : events.slice(0, cut)).map((e) => String(JSON.parse(e.detail).note ?? ''));
}
