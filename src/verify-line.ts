import type { Row, Store } from './storage.js';

/**
 * T2436: work that began as Johan's feedback is closed with a line that says where he can check it.
 * 'Verify: <a smithable.ai page and the release it is in> | <a local command>', or 'Verify: nothing to see: <why>'.
 */
export const VERIFY_FORM = "Verify: <a smithable.ai page and the release it is in> | <a local command>   (or: Verify: nothing to see: <why>)";
const LABEL = /^[ \t>*-]*Verify:[ \t]*(.*)$/i;

// One line's text after the label, when it has one of the two forms: both fields of the first, the reason of the second.
function formOf(rest: string): string | null {
  const text = rest.trim(), nothing = /^nothing to see:(.*)$/i.exec(text);
  if (nothing) return nothing[1].trim() ? text : null;
  const bar = text.indexOf('|');
  return bar > 0 && text.slice(0, bar).trim() && /^[^|\s]/.test(text.slice(bar + 1).trim()) ? text : null;
}

/** The last Verify line of these notes (newest first), without its label; null when none has the form. */
export function verifyOf(notes: string[]): string | null {
  for (const note of notes) {
    const lines = note.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = LABEL.exec(lines[i]);
      const form = m && formOf(m[1]);
      if (form) return form;
    }
  }
  return null;
}

/** The notes of a task's current closing, newest first: nothing from before its last reopen counts. */
export function closingNotes(s: Store, task: string): string[] {
  const cut = (s.all("SELECT MAX(id) AS id FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reopened'", s.ws, task) as Row[])[0]?.id ?? 0;
  return (s.all("SELECT detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND id>? AND json_extract(detail,'$.aside') IS NULL ORDER BY id DESC", s.ws, task, cut) as Row[]).map((e) => String(JSON.parse(e.detail).note ?? ''));
}
