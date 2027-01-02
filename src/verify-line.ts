import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { AppError, check, text } from './errors.js';
import type { Row, Store } from './storage.js';

/**
 * T2436: work that began as a human's feedback is closed with a line that says where he can check it.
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

/** The notes and submissions of a task's current closing (T3758), newest first: nothing from before its last reopen counts. */
export function closingNotes(s: Store, task: string, actor?: string, from: 'events' | 'events_all' = 'events'): string[] {
  const cut = (s.all(`SELECT MAX(id) AS id FROM ${from} WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='reopened'`, s.ws, task) as Row[])[0]?.id ?? 0;
  return (s.all(`SELECT detail FROM ${from} WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('note','submitted') AND id>? AND json_extract(detail,'$.aside') IS NULL AND (? IS NULL OR actor=?) ORDER BY id DESC`, s.ws, task, cut, actor ?? null, actor ?? null) as Row[]).map((e) => String(JSON.parse(e.detail).note ?? ''));
}

/**
 * T2835: an agent closes a task with a note or submission by itself holding 'Evidence: <what shows the result>' or 'No evidence: <why>', each of at least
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

/** T7350: what the next one on the same subject should know, in one line of the closing note, or that there is nothing. */
export const HANDOVER_FORM = "Hand-over: <what the next one on this subject should know, in five short sentences at most>   (or: Hand-over: none)\n  e.g. Hand-over: the limit is counted in two places, here and in the import. The import's test needs a full build first.";
const HANDOVER = /^[ \t*-]*Hand-?over:[ \t*]*(.*)$/i, NOTHING = /^none[ \t]*[.!]?$/i;
/** The last Hand-over line of these notes (newest first), without its label: 'none', or a text of ten characters or more; null when there is none. */
export function handoverOf(notes: string[]): string | null {
  for (const note of notes) {
    const lines = note.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const said = HANDOVER.exec(lines[i])?.[1].trim();
      if (said && NOTHING.test(said)) return 'none';
      if (said && said.length >= 10) return said;
    }
  }
  return null;
}
/** The categories whose work builds something: with the setting handover_lines on, an agent's done on one of them asks for the line. */
export const HANDOVER_CATEGORIES = ['engine', 'studio', 'service', 'scripts', 'sassato'];
/** Whether a task builds something, so that its closing note carries a Hand-over line. A review built nothing, whatever its category. */
export const builds = (row: { category?: unknown; work_type?: unknown }): boolean => HANDOVER_CATEGORIES.includes(String(row.category)) && row.work_type !== 'review';
/** The rule as a human approved it, for the start text of a worker that builds (T7350). */
export const HANDOVER_RULE = 'The closing note of a building task carries a line Hand-over: with what the next one on the same subject should know, in five short sentences at most, or Hand-over: none.';

/** What `done` writes in the closing note itself (T3758). Any part may be left out: a line an earlier note holds still counts. */
export interface ClosingLines { result?: string; evidence?: string; noEvidence?: string; verify?: string; handover?: string }
/** The closing note of these lines, each checked as the line it becomes; null when none was given. */
export function closingNote(lines: ClosingLines): string | null {
  check(lines.evidence === undefined || lines.noEvidence === undefined, 'Give --evidence or --no-evidence, not both');
  const out: string[] = [];
  if (lines.result !== undefined) out.push(text(lines.result, 'result').trim());
  const line = (flag: string, label: string, value: string | undefined, ok: (line: string) => unknown, form: string) => {
    if (value === undefined) return;
    // The label may be repeated in the value, as it is written in a note.
    const said = value.trim(), whole = said.toLowerCase().startsWith(`${label.toLowerCase()}:`) ? said : `${label}: ${said}`;
    check(!/[\r\n]/.test(said) && ok(whole), `${flag} takes one line of this form:\n${form}`);
    out.push(whole);
  };
  line('--evidence', 'Evidence', lines.evidence, (l) => evidenceOf([l]), EVIDENCE_FORM);
  line('--no-evidence', 'No evidence', lines.noEvidence, (l) => evidenceOf([l]), EVIDENCE_FORM);
  line('--verify', 'Verify', lines.verify, (l) => verifyOf([l]), VERIFY_FORM);
  line('--handover-note', 'Hand-over', lines.handover, (l) => handoverOf([l]), HANDOVER_FORM);
  return out.length ? out.join('\n') : null;
}

/** Refuses a close whose lines are missing: names each, why this task needs it, and the command that adds it and closes. */
export function requireLines(task: string, missing: { evidence: boolean; verify: boolean; handover?: boolean }): void {
  const names = [missing.evidence && 'Evidence', missing.verify && 'Verify', missing.handover && 'Hand-over'].filter(Boolean);
  if (!names.length) return;
  const command = `sassato done ${task}${missing.evidence ? ' --result "what came of it" --evidence "what shows it"' : ''}${missing.verify ? ' --verify "PAGE, release | COMMAND"' : ''}${missing.handover ? ' --handover-note "what the next one should know, or none"' : ''}`;
  throw new AppError([
    `${task} is not closed: the ${names.join(' line and the ')} line ${names.length > 1 ? 'are' : 'is'} missing. Add what is missing and repeat; the task is still yours and needs no hand-over. In one step:`,
    `  ${command}`,
    ...(missing.evidence ? [`Evidence, because a session closes the task: a note or submission by you on it needs a line, with at least ten characters after the label (in --ref, or in another role's note, it does not count):\n${EVIDENCE_FORM}`] : []),
    ...(missing.verify ? [`Verify, because this task is marked Johan feedback: a note or submission on it needs a line (in --ref it does not count):\n${VERIFY_FORM}`] : []),
    ...(missing.handover ? [`Hand-over, because this task built something and the next one on the same subject starts without your context: a note or submission by you on it needs a line:\n${HANDOVER_FORM}`] : []),
  ].join('\n'), 4, `missing line: ${names.join(', ')}`);
}

/**
 * A path in an Evidence line that is not on disk is a warning, not a refusal. An absolute or ~ path is
 * checked as written; a relative one (T2838) only when it looks like a file (a slash and a letter extension,
 * not a URL; a :line suffix is allowed) and against the directory the command runs in, so prose like "and/or" draws nothing.
 * The one exception is a bounded `git diff <hex commit> <hex commit> -- <relative file>` (T3832): it cites the file at
 * revisions, so it is not looked for on disk. It must start the line or follow whitespace or an opening parenthesis, and the
 * file must end at whitespace, a comma, a semicolon, a closing parenthesis or the end: inside backticks or before an opening
 * parenthesis it is checked as before, as is any other revision or a path beside it (T4363).
 */
export function missingPaths(line: string): string[] {
  if (/^no evidence/i.test(line)) return [];
  // A bounded `git diff <commit> <commit> -- <relative file>` cites a path at
  // revisions, not on disk. Recognize only hex commits and one file; never run Git.
  const local = line.replace(/(^|[\s(])git diff [a-fA-F0-9]{7,40} [a-fA-F0-9]{7,40} -- (?!\.\.?\/)[\w.-]+(?:\/(?!\.\.?\/)[\w.-]+)+\.[A-Za-z]\w*(?=$|[\s,;)])/g, '$1');
  const found = [...local.matchAll(/(?:^|[\s(])((?:~\/|\/)[^\s,;)]+)|(?:^|[\s(])([\w.-]+(?:\/[\w.-]+)+\.[A-Za-z]\w*)(?::\d+){0,2}(?![\w/]|\.\w)/g)].map((m) => (m[1] ?? m[2]).replace(/[.:]+$/, '').replace(/(?::\d+){1,2}$/, ''));
  return found.filter((p) => !p.includes('://') && !existsSync(p.startsWith('~') ? homedir() + p.slice(1) : p));
}
