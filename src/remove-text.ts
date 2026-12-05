// 'sassato said remove H12|E345': a human takes a pasted text out of an answer or a task note, the two that
// 'said browse' lists beside the record. Every place the CLI itself wrote it gets the line saying who removed it and
// when; ids, actors and times stay. The history's trigger passes exactly these replacements (storage.ts, MIGRATION_26).
import type { Row, Store } from './storage.js';
import { check, id, now } from './errors.js';
import { remover } from './said.js';

/** Below this a search for copies would name half the database. */
const SEARCHABLE = 12;

/** A question's search document with the line for its answer: JSON as asked here, plain text ending in it as imported. */
export function withoutAnswer(body: string, old: string, line: string): string {
  if (body.trim() === old.trim()) return line;
  try { const asked = JSON.parse(body) as unknown; if (asked && typeof asked === 'object' && 'answer' in asked) return JSON.stringify({ ...asked, answer: line }); } catch { /* plain text */ }
  // The answer stands after the question: only its last occurrence is the answer's.
  const at = body.lastIndexOf(old);
  return at < 0 ? body : body.slice(0, at) + line + body.slice(at + old.length);
}

export function removeText(s: Store, ref: string): Row {
  const human = remover(s), answer = ref.startsWith('H'), number = id(ref, answer ? 'H' : 'E');
  // Overwrites what an update frees, instead of leaving it in the file.
  s.db.exec('PRAGMA secure_delete=ON');
  const result = s.tx(() => {
    const done = s.get('SELECT * FROM removals WHERE workspace_id=? AND ref=?', s.ws, ref);
    const question = answer ? s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, number) : undefined;
    const note = answer ? undefined : s.get("SELECT * FROM events WHERE workspace_id=? AND id=? AND entity='task' AND action='note'", s.ws, number);
    check(answer ? question?.status === 'answered' : note, answer ? `${ref} is no answered question in this workspace` : `${ref} is no task note in this workspace`, 3);
    const by = String(done?.removed_by ?? human), at = String(done?.removed_at ?? now()), line = `Removed by ${by} at ${at}`;
    const rule = question ? s.get('SELECT * FROM rule_proposals WHERE workspace_id=? AND question_id=?', s.ws, number) : undefined;
    const out: Row = { ref, text: line, ...(answer ? { answer: true } : {}), ...(rule ? { rule: `P${rule.id}` } : {}) };
    const old = String(question ? question.answer : JSON.parse(String(note!.detail)).note);
    // Removing again writes the places found by the record anew, which changes nothing where the line already stands,
    // and clears the file below once more. A database edited by hand past this command is not repaired by it.
    if (!done) s.run('INSERT INTO removals(workspace_id,ref,removed_by,removed_at) VALUES(?,?,?,?)', s.ws, ref, by, at);
    const rewrite = (where: string, path: string, value: string, ...params: (string | number)[]): Row[] => {
      const events = s.all(`SELECT id,entity_id FROM events WHERE workspace_id=? AND ${where}`, s.ws, ...params);
      for (const e of events) {
        s.run('UPDATE events SET detail=json_replace(detail,?,?) WHERE id=?', path, value, e.id);
        s.run("UPDATE documents SET body=(SELECT detail FROM events WHERE id=?) WHERE workspace_id=? AND type='event' AND entity_id=?", e.id, s.ws, `E${e.id}`);
      }
      return events;
    };
    if (!question) rewrite('id=?', '$.note', line, number);
    else {
      // First these two, while the question still holds the answer: the history lets them change only where they
      // hold it.
      // A refused proposal's decision says why, in sassato's words: only one that holds the answer is replaced.
      if (rule && rule.decision === old) {
        s.run('UPDATE rule_proposals SET decision=? WHERE id=?', line, rule.id);
        rewrite("entity='rule-proposal' AND action IN ('approved','rejected') AND entity_id=? AND json_extract(detail,'$.decision')=?", '$.decision', line, `P${rule.id}`, old);
      }
      rewrite("entity='task' AND action='blocker-resolved' AND json_extract(detail,'$.blocker')=? AND json_extract(detail,'$.note')=?", '$.note', `${ref}: ${line}`, `B${question.blocker_id}`, `${ref}: ${old}`);
      s.run('UPDATE questions SET answer=? WHERE workspace_id=? AND id=?', line, s.ws, number);
      const doc = s.get("SELECT id,body FROM documents WHERE workspace_id=? AND type='question' AND entity_id=?", s.ws, ref);
      if (doc) s.run('UPDATE documents SET body=? WHERE id=?', withoutAnswer(String(doc.body), old, line), doc.id);
      rewrite("entity='question' AND action='answered' AND entity_id=?", '$.answer', line, ref);
      rewrite("entity='task' AND action='human-answered' AND json_extract(detail,'$.question')=?", '$.answer', line, ref);
      for (const sent of rewrite("entity='message' AND action='sent' AND json_extract(detail,'$.answer')=?", '$.body', line, ref)) {
        s.run('UPDATE messages SET body=? WHERE workspace_id=? AND id=?', line, s.ws, id(String(sent.entity_id), 'M'));
        s.run("UPDATE documents SET body=? WHERE workspace_id=? AND type='message' AND entity_id=?", line, s.ws, sent.entity_id);
      }
    }
    // The search index keeps the old words in its segments until it is written anew.
    s.run("INSERT INTO search(search) VALUES('rebuild')");
    // Copies a session made by hand are named, never printed or changed.
    if (old === line) { /* nothing left to search for */ } else if (old.trim().length >= SEARCHABLE) {
      const quoted = JSON.stringify(old).slice(1, -1);
      // A copy in the history is named by what holds it: only a task note has an E number this command takes.
      const holder = (d: Row): string => {
        if (d.type === 'wip') return `WIP of ${d.entity_id}`;
        if (d.type !== 'event') return String(d.entity_id);
        const e = s.get('SELECT entity,entity_id,action FROM events WHERE workspace_id=? AND id=?', s.ws, id(String(d.entity_id), 'E'))!;
        return e.entity === 'task' && e.action === 'note' ? String(d.entity_id) : String(e.entity_id);
      };
      out.copies = [...new Set([
        ...s.all('SELECT type,entity_id FROM documents WHERE workspace_id=? AND (instr(body,?) OR instr(body,?) OR instr(title,?)) ORDER BY id', s.ws, old, quoted, old)
          .map(holder),
        ...s.all('SELECT id FROM said WHERE workspace_id=? AND instr(text,?) ORDER BY id', s.ws, old).map((r) => `said ${r.id}`),
        ...s.all("SELECT said_id FROM said_links WHERE workspace_id=? AND kind='nothing' AND instr(ref,?) ORDER BY id", s.ws, old).map((r) => `the reason on said ${r.said_id}`),
        ...s.all('SELECT task_id FROM task_briefs WHERE workspace_id=? AND (instr(body,?) OR instr(body,?))', s.ws, old, quoted).map((r) => `a brief of T${r.task_id}`),
      ])];
    } else out.unsearched = true;
    if (!done) s.event(question ? 'question' : 'task', question ? ref : String(note!.entity_id), 'text-removed', { ref });
    return out;
  });
  // Free pages written before may still hold the text (an index merge, a split page): the file is written anew,
  // and the write-ahead log written back and emptied.
  let rewritten = true;
  try { s.db.exec('VACUUM'); } catch { rewritten = false; }
  const emptied = s.get('PRAGMA wal_checkpoint(TRUNCATE)')?.busy === 0;
  return { ...result, file_cleared: rewritten && emptied };
}

export function renderTextRemoved(r: Row): string {
  const copies = r.copies as string[] | undefined;
  return [
    `${r.ref}: ${r.text}.`,
    r.answer ? 'The decision itself is gone from the record: record it again, without the pasted text, as a fact or as a new question with its answer.' : '',
    r.rule ? `Exported rule text (${r.rule}) is not changed.` : '',
    copies?.length ? `The same text is also in ${copies.join(', ')}: nothing there is changed; a note among them is removed by its own run.` : '',
    r.unsearched ? 'The text is too short to search for copies.' : '',
    'Not reached: facts and other copies made by hand, backups made earlier, transcripts and mail already read. Change a pasted secret.',
    r.file_cleared ? '' : 'Another process was using the database, so its files may still hold the old text: run the same command again.',
  ].filter(Boolean).join('\n');
}
