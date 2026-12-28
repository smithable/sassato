// T2317: handing work on while another session's open task names the same thing is refused once, so two
// sessions are not set on one piece of work. A read-only match on text.
import type { Row, Store } from './storage.js';
import { AppError, check } from './errors.js';
import { isKind } from './kinds.js';
import { lookupPulls, pullName, readReferences, type PullRef } from './pull-requests.js';
import { workspaceSettings } from './workspace-settings.js';

const RUN = /(?:\/actions\/runs\/|\brun[ \t]+#?)(\d{9,14})(?!\w)/gi;
// A file path with a directory and an extension; the lookbehind leaves out URLs, home and absolute paths.
const PATH = /(?<![\w/.~-])(?:\.\/)?((?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|mjs|js|sh|py|sql|md|yml|yaml|json|toml|tf|css|html))(?![\w/-]|\.\w)/g;
// A place in a merge line, said outright: "merges after #1 and #2.", "in the queue behind #1". The words stand directly
// before the number, or before others listed with it, and nothing but such a list follows. Any other wording may be work on it.
const LISTED = String.raw`(?:[\s,]+(?:and\s+)?(?:PR\s+)?[\w./-]*#?\d+(?![\w#]))*`;
const LINE = new RegExp(String.raw`\b(?:merg(?:es?|ed|ing)|lands?|queued?|merge (?:line|order|queue)|queue) (?:after|before|behind)${LISTED}[\s,]+(?:and\s+)?(?:PR\s+)?[\w./-]*#?$`, 'i');
const LINE_END = new RegExp(String.raw`^${LISTED}\s*(?:[.;)]|$)`, 'i');
const SHOWN = 3;
const pullKey = (pull: PullRef) => `${pull.repo.toLowerCase()}#${pull.number}`;

function references(text: string, repositories: Record<string, string>) {
  return {
    pulls: readReferences(text, repositories).refs,
    plain: new Set([...[...text.matchAll(RUN)].map(m => `run ${m[1]}`), ...[...text.matchAll(PATH)].map(m => m[1])])
  };
}

/** Whether every place that names the pull request names it as a place in a merge line. */
function onlyInLine(text: string, pull: PullRef, repositories: Record<string, string>): boolean {
  const named = text.split(/(?<=[.;!?])\s+|\n+/).filter(part => readReferences(part, repositories, text).refs.some(ref => pullKey(ref) === pullKey(pull)));
  return named.length > 0 && named.every(part => [...part.matchAll(new RegExp(`(?<!\\d)${pull.number}(?!\\d)`, 'g'))].every(at => LINE.test(part.slice(0, at.index)) && LINE_END.test(part.slice(at.index + at[0].length))));
}

export interface HandOn {
  refused: 'Not added' | 'Not sent' | 'Not handed on';
  /** The text that hands the work on. */
  text: string;
  /** Roles, or a kind: any slot of it may take the mail, so work that one of them holds still counts. */
  recipients: string[];
  /** The task being handed on or written about: it names its own work. */
  task?: Row;
  seen?: string;
}

/** Refuses once when an open, doing or in-review task of someone who is neither the sender nor the recipient names a run, a file path or
 * an open pull request that this text names. Task numbers are not matched. Not asked of a human sender, or for mail to
 * yourself, the task's owner, a human or a relay. A pull request that cannot be looked up matches nothing. */
export function guardSameWork(s: Store, handOn: HandOn): void {
  const sender = s.requireActor();
  if (s.acts(sender)) return;
  const { guard_relays: relays, pull_repositories: repositories } = workspaceSettings(s);
  const seen = new Set(handOn.seen?.split(',').map(value => { check(/^T?[0-9]+$/i.test(value.trim()), '--seen-tasks takes task numbers separated by commas'); return Number(value.trim().replace(/^T/i, '')); }));
  const to = handOn.recipients.filter(role => role !== sender && role !== handOn.task?.owner && !relays.includes(role) && (isKind(role) || s.role(role).kind !== 'human'));
  if (!to.length) return;
  const mine = references(handOn.text, repositories);
  if (!mine.pulls.length && !mine.plain.size) return;
  const wanted = new Map(mine.pulls.map(pull => [pullKey(pull), pull]));
  const found: { task: Row; holder: string; plain: string[]; pulls: PullRef[]; note?: Row; text: string; whole: string }[] = [];
  for (const task of s.all("SELECT * FROM tasks WHERE workspace_id=? AND status IN ('open','doing','review') AND kind!='topic' ORDER BY id", s.ws)) {
    const holder = (task.owner ?? task.for_role) as string | null;
    if (!holder || holder === sender || task.id === handOn.task?.id || seen.has(Number(task.id)) || handOn.recipients.includes(holder)) continue;
    const note = s.get("SELECT id,actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND json_extract(detail,'$.aside') IS NULL ORDER BY id DESC LIMIT 1", s.ws, `T${task.id}`);
    const text = note ? String(JSON.parse(note.detail).note ?? '') : '';
    const whole = [task.title, task.body ?? '', text].join('\n'), theirs = references(whole, repositories);
    const plain = [...mine.plain].filter(ref => theirs.plain.has(ref)), pulls = theirs.pulls.filter(pull => wanted.has(pullKey(pull)));
    if (plain.length || pulls.length) found.push({ task, holder, plain, pulls, note, text, whole });
  }
  // A merged or closed pull request is the --seen-pr guard's business: only an open one is work two could be doing.
  const open = new Map(lookupPulls([...new Map(found.flatMap(row => row.pulls).map(pull => [pullKey(pull), pull])).values()], 8000)
    .states.filter(pull => pull.state === 'OPEN').map(pull => [pullKey(pull), pull]));
  // T6294: a task that names another task's pull request only as its place in a merge line does not do the same thing.
  const theirs = (row: { task: Row; whole: string }, pull: PullRef) => {
    const now = open.get(pullKey(pull));
    return !!now && !(now.tasks && !now.tasks.includes(Number(row.task.id)) && onlyInLine(row.whole, pull, repositories));
  };
  const matches = found.map(row => ({ ...row, names: [...row.plain, ...row.pulls.filter(pull => theirs(row, pull)).map(pullName)] }))
    .filter(row => row.names.length).sort((a, b) => Number(b.note?.id ?? 0) - Number(a.note?.id ?? 0) || Number(b.task.id) - Number(a.task.id));
  if (!matches.length) return;
  const clean = (value: string) => value.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
  const lines = matches.slice(0, SHOWN).map(row => `T${row.task.id} (${row.holder}, ${row.task.status}) names ${row.names.slice(0, SHOWN).join(', ')}; ${row.note ? `last note (${row.note.actor}, ${String(row.note.created_at).slice(0, 10)}): ${clean(row.text).slice(0, 200)}` : `no notes: ${clean(String(row.task.title)).slice(0, 200)}`}`);
  if (matches.length > SHOWN) lines.push(`and ${matches.length - SHOWN} more, named in the flag below`);
  const all = [...matches.map(row => Number(row.task.id)), ...seen].sort((a, b) => a - b).map(id => `T${id}`);
  throw new AppError(`${handOn.refused}: another session's open task names the same thing.\n  ${lines.join('\n  ')}\nCheck that it is not already being done. If it is still needed, repeat it with --seen-tasks ${all.join(',')}`, 4,
    `another open task names the same thing: ${matches.map(row => `T${row.task.id}`).join(', ')}`);
}
