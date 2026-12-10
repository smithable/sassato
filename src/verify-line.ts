import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Row, Store } from './storage.js';

/**
 * T2436: work that began as Johan's feedback is closed with a line that says where he can check it.
 * 'Verify: <a smithable.ai page and the release it is in> | <a local command>', or 'Verify: nothing to see: <why>'.
 */
export const VERIFY_FORM = [
  'Verify: <a smithable.ai page and the release it is in> | <a local command>',
  'Both halves are needed, with text on each side of the | (T2901). For example:',
  '  Verify: https://smithable.ai/apps, release 0.9.3 | pnpm test -- packages/core',
  'For a change with no page to look at, instead:',
  '  Verify: nothing to see: <why>',
].join('\n');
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
export function closingNotes(s: Store, task: string, actor?: string): string[] {
  const cut = (s.all("SELECT MAX(id) AS id FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reopened'", s.ws, task) as Row[])[0]?.id ?? 0;
  return (s.all("SELECT detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND id>? AND json_extract(detail,'$.aside') IS NULL AND (? IS NULL OR actor=?) ORDER BY id DESC", s.ws, task, cut, actor ?? null, actor ?? null) as Row[]).map((e) => String(JSON.parse(e.detail).note ?? ''));
}

/**
 * T2835: an agent closes a task with a note by itself holding 'Evidence: <what shows the result>' or 'No evidence: <why>', each of at least
 * ten characters. Evidence is text (the pull request and merge commit, a test, a line of output, figures) or the path of a file, a picture.
 */
export const EVIDENCE_FORM = "Evidence: <the pull request and merge commit, the test that now passes, a line of output, or the path of a picture>   (or: No evidence: <why there is none>)\n  e.g. Evidence: sassato#234 merged as 8cc4682d; test/free-nudge.test.mjs passes\n  e.g. No evidence: research read, nothing was changed, the findings are in the note above";
const EVIDENCE = /^[ \t*-]*(No evidence|Evidence):[ \t]*(.*)$/i;

/** The last Evidence or No evidence line of these notes (newest first), with its label; null when none has text of ten characters. */
export function evidenceOf(notes: string[]): string | null {
  for (const note of notes) {
    const lines = note.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = EVIDENCE.exec(lines[i]);
      if (m && m[2].trim().length >= 10) return `${m[1]}: ${m[2].trim()}`;
    }
  }
  return null;
}

/**
 * A path in an Evidence line that is not on disk is a warning, not a refusal. An absolute or ~ path is
 * checked as written; a relative one (T2838) only when it looks like a file (a slash and a letter extension,
 * not a URL; a :line suffix is allowed) and against the directory the command runs in, so prose like "and/or" draws nothing.
 */
export function missingPaths(line: string): string[] {
  if (/^no evidence/i.test(line)) return [];
  const found = [...line.matchAll(/(?:^|[\s(])((?:~\/|\/)[^\s,;)]+)|(?:^|[\s(])([\w.-]+(?:\/[\w.-]+)+\.[A-Za-z]\w*)(?::\d+){0,2}(?![\w/]|\.\w)/g)].map((m) => (m[1] ?? m[2]).replace(/[.:]+$/, '').replace(/(?::\d+){1,2}$/, ''));
  return found.filter((p) => !p.includes('://') && !existsSync(p.startsWith('~') ? homedir() + p.slice(1) : p));
}
