// Newer words mark the open work (T2269 step C, docs/topics.md): an answer, a fact or a note said to carry a
// human's words marks the open work of its topics, and that work is not submitted or done until its holder
// has said how it meets them. The flag is the writer's own statement; it grants nothing.
import { supersededBy } from './supersede.js';
import type { Row, Store } from './storage.js';
import { check, now, text } from './errors.js';
import { contextLine } from './context-brief.js';

const SHOWN = 5;
const active = "t.status NOT IN ('done','dropped')";

/** The open topics that hold the target: a task id, a question id or fact:KEY. */
export const openTopicsOf = (s: Store, target: string): number[] => s.all("SELECT DISTINCT t.id FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND t.id=l.topic_id WHERE l.workspace_id=? AND l.target=? AND l.status='linked' AND t.status='open'", s.ws, target).map(r => Number(r.id));

/** A fact's source names the version of its text: F3@2. */
export const factSource = (fact: Row): string => `F${String(fact.id).replace(/^F/, '')}@${fact.version}`;

/** Marks the open work linked to the topics, and the task itself when one is named. A source marks a task once: a cleared one stays cleared. */
export function markWork(s: Store, topics: number[], source: string, own?: Row): void {
  const tasks = new Set<number>(own && own.kind === 'work' && own.status !== 'done' && own.status !== 'dropped' ? [Number(own.id)] : []);
  for (const topic of topics)
    for (const r of s.all(`SELECT t.id FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND l.target='T'||t.id WHERE l.workspace_id=? AND l.topic_id=? AND l.status='linked' AND t.kind='work' AND ${active}`, s.ws, topic)) tasks.add(Number(r.id));
  const actor = s.requireActor(), at = now();
  const fact = source.indexOf('@');
  for (const task of tasks) {
    // A fact's corrected text takes the older mark's place, so a clear can only name the text that was shown.
    if (fact > 0) s.run('UPDATE words_marks SET cleared_by=?,cleared_at=?,clear_note=? WHERE workspace_id=? AND task_id=? AND cleared_at IS NULL AND source<>? AND substr(source,1,?)=?', actor, at, `replaced by ${source}`, s.ws, task, source, fact + 1, source.slice(0, fact + 1));
    const marked = s.run(`INSERT INTO words_marks(workspace_id,task_id,source,marked_by,marked_at) VALUES(?,?,?,?,?)
      ON CONFLICT(workspace_id,task_id,source) DO NOTHING`, s.ws, task, source, actor, at);
    // Not on the task's own history: new words are no work on it.
    if (marked.changes) s.event('words', `T${task}`, 'marked', { source });
  }
}

const pending = (s: Store, task: number): string[] => s.all('SELECT source FROM words_marks WHERE workspace_id=? AND task_id=? AND cleared_at IS NULL ORDER BY marked_at DESC,source', s.ws, task).map(r => String(r.source));

function said(s: Store, source: string): string {
  const n = Number(source.slice(1).split('@')[0]);
  if (source.startsWith('F')) {
    const f = s.get('SELECT key,body FROM facts WHERE workspace_id=? AND id=?', s.ws, n), by = f && supersededBy(s, `fact:${f.key}`);
    return f ? `fact:${contextLine(f.key, 120)}${by ? ` (superseded by ${contextLine(by, 120)})` : ''} · ${contextLine(f.body, 160)}` : '';
  }
  if (source.startsWith('H')) {
    const q = s.get('SELECT task_id,answer FROM questions WHERE workspace_id=? AND id=?', s.ws, n);
    const by = supersededBy(s, `H${n}`);
    return q ? `answer on T${q.task_id}${by ? ` (superseded by ${contextLine(by, 120)})` : ''} · ${contextLine(q.answer, 160)}` : '';
  }
  const e = s.get("SELECT entity_id,actor,detail FROM events WHERE workspace_id=? AND id=? AND action='note'", s.ws, n);
  if (!e) return '';
  let note: unknown; try { note = (JSON.parse(String(e.detail)) as Row | null)?.note; } catch { note = ''; }
  return `note on ${e.entity_id} by ${contextLine(e.actor, 40)} · ${contextLine(note, 160)}`;
}

/** What take and show print: the uncleared marks, newest first, and the command that clears them. */
export function newerWords(s: Store, task: string): string[] {
  const row = s.task(task);
  if (row.status === 'done' || row.status === 'dropped') return [];
  const marks = pending(s, Number(row.id));
  if (!marks.length) return [];
  const rest = marks.slice(SHOWN);
  return [...marks.slice(0, SHOWN).map(m => `${m} ${said(s, m)}`), ...(rest.length ? [`and ${rest.join(', ')}`] : []),
    `Clear when met or not applying: sassato words clear T${row.id} ${marks.join(' ')} --note "how"`];
}

/** Refuses finishing work whose newer words its holder has not answered for. */
export function requireWordsCleared(s: Store, row: Row): void {
  const marks = pending(s, Number(row.id));
  check(!marks.length, `T${row.id} has newer words not yet answered for: ${marks.join(', ')}. Read them (sassato show T${row.id}), then: sassato words clear T${row.id} ${marks.join(' ')} --note "how the work meets them, or why they do not apply"`, 4);
}

export function clearWords(s: Store, task: string, sources: string[], note: string | undefined): Row {
  return s.tx(() => {
    const row = s.task(task), actor = s.requireActor(), isHuman = s.role(actor).kind === 'human';
    check(isHuman || row.owner === actor, `Only the holder of T${row.id} or a human clears its words${row.owner ? ` (held by ${row.owner})` : ': take it first'}`, 3);
    check(sources.length > 0, `Name what is cleared: sassato words clear T${row.id} F1|H1|E1 … --note "how"`);
    check(note !== undefined, 'Say how the work meets the words, or why they do not apply: --note "…"');
    text(note, 'note');
    const at = now();
    for (const source of sources) {
      const done = s.run('UPDATE words_marks SET cleared_by=?,cleared_at=?,clear_note=? WHERE workspace_id=? AND task_id=? AND source=? AND cleared_at IS NULL', actor, at, note, s.ws, row.id, source);
      check(done.changes === 1, `${source} is no uncleared mark on T${row.id}`, 4);
    }
    s.event('task', `T${row.id}`, 'words-cleared', { sources, note });
    return { id: `T${row.id}`, cleared: sources, uncleared: pending(s, Number(row.id)) };
  });
}

/** The brief's rows: the uncleared marks on active work the role holds. */
export const HELD_WORDS = `SELECT 'T'||t.id AS id,group_concat(m.source,', ') AS newer FROM words_marks m JOIN tasks t ON t.workspace_id=m.workspace_id AND t.id=m.task_id
  WHERE m.workspace_id=? AND t.owner=? AND ${active} AND m.cleared_at IS NULL GROUP BY t.id ORDER BY t.id`;

/** The latest mark ever set on the task: it carries words (forgotten's parked-words). */
export const lastMark = (s: Store, task: number): string | undefined => s.get('SELECT source FROM words_marks WHERE workspace_id=? AND task_id=? ORDER BY marked_at DESC,source LIMIT 1', s.ws, task)?.source as string | undefined;

