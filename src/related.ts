// Related work shows itself (T2269 step A, docs/topics.md): when a task, a question or a fact is written, the
// topics and open tasks sharing its words are named, with the command that links them. Words only, no model:
// it narrows, a session confirms. Nothing is linked by itself.
import type { Row, Store } from './storage.js';
import { check, id, integer } from './errors.js';
import { contextLine } from './context-brief.js';
import { matcher } from './similar.js';
import { addTask, type AddTaskOptions } from './tasks.js';
import { linkTopic } from './topics.js';

const SHOWN = 3, WORDS = 4;
// Under the question guard's 0.25, since a line is only printed: a short ask scores low against long task bodies.
const FLOOR = 0.18;
const open = "t.status NOT IN ('done','dropped')";
interface Unit { key: string; topic: boolean; title: string; text: string }

/** The topics that already hold the target: a task id, or fact:KEY. */
const topicsOf = (s: Store, target: string): string[] => s.all("SELECT t.id FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND t.id=l.topic_id WHERE l.workspace_id=? AND l.target=? AND l.status='linked' AND t.status='open'", s.ws, target).map(r => `T${r.id}`);

/** What a text can be near: each open topic by its own text and each thing linked to it, and each open task in no topic. */
function units(s: Store): Unit[] {
  const found: Unit[] = [], inTopic = new Set<string>();
  for (const t of s.all("SELECT t.id,t.title,t.body FROM tasks t WHERE t.workspace_id=? AND t.kind='topic' AND t.status='open' ORDER BY t.id", s.ws)) {
    const unit = (text: string): Unit => ({ key: `T${t.id}`, topic: true, title: t.title, text });
    found.push(unit(`${t.title}\n${t.body ?? ''}`));
    for (const link of s.all("SELECT target FROM topic_links WHERE workspace_id=? AND topic_id=? AND status='linked'", s.ws, t.id)) {
      const target = String(link.target);
      inTopic.add(target);
      const row = /^T\d+$/.test(target) ? s.get('SELECT title,body FROM tasks WHERE workspace_id=? AND id=?', s.ws, id(target, 'T'))
        : target.startsWith('fact:') ? s.get('SELECT key AS title,body FROM facts WHERE workspace_id=? AND key=?', s.ws, target.slice(5)) : undefined;
      if (row) found.push(unit(`${row.title}\n${row.body ?? ''}`));
    }
  }
  for (const t of s.all(`SELECT t.id,t.title,t.body FROM tasks t WHERE t.workspace_id=? AND t.kind='work' AND ${open} ORDER BY t.id`, s.ws))
    if (!inTopic.has(`T${t.id}`)) found.push({ key: `T${t.id}`, topic: false, title: t.title, text: `${t.title}\n${t.body ?? ''}` });
  return found;
}

/** A line for each of the closest topics and loose tasks, best first, ending in the command that links `target`. */
function finder(s: Store): (text: string, target: string) => string[] {
  const match = matcher(units(s), u => u.text);
  return (text, target) => {
    const lines = new Map<string, string>();
    for (const { candidate: u, shared } of match(text, FLOOR)) {
      if (lines.size === SHOWN) break;
      if (u.key === target || lines.has(u.key)) continue;
      const near = `${u.key}${u.topic ? ' (topic)' : ''} ${contextLine(u.title, 80)} · shares ${shared.slice(0, WORDS).join(', ')}`;
      lines.set(u.key, `${near} → ${u.topic ? `sassato topic link ${u.key} ${target}` : `in no topic: sassato topic add "TITLE" --link ${u.key},${target}`}`);
    }
    return [...lines.values()];
  };
}

function link(s: Store, topic: string, target: string, label = ''): void {
  if (!topicsOf(s, target).includes(`T${id(topic, 'T')}`)) linkTopic(s, topic, target, label);
}
interface Written { result: Row; target: string; text: string }
// The write and the link named with it are one transaction. What is near is read after it, so no other writer
// waits for the matching, and a failure there never fails what was written.
function related(s: Store, topic: string | undefined, write: () => Written): Row {
  const { result, target, text } = s.tx(() => {
    const written = write();
    if (topic === undefined || topic === 'none' || !written.target) return written;
    link(s, topic, written.target);
    return { ...written, result: { ...written.result, topic } };
  });
  if (topic !== undefined || !target) return result;
  try {
    return s.snapshot(() => {
      const near = topicsOf(s, target).length ? [] : finder(s)(text, target);
      return near.length ? { ...result, related: near } : result;
    });
  } catch { return result; }
}
// Words a human said are placed when they are written, or later work is made from the old text.
function requirePlace(s: Store, text: string, target: string, flag: string): void {
  const near = finder(s)(text, target);
  check(false, `Not recorded: ${flag} says this carries a human's words, so say where it belongs: repeat it with --topic T…, or --topic none when no topic fits.${near.length ? `\nNear it:\n  ${near.map(l => l.replace(/ → .*/, '')).join('\n  ')}` : ''}`, 4);
}

export function addRelated(s: Store, options: AddTaskOptions, place: { topic?: string; fromWords?: string } = {}): Row {
  return related(s, place.topic, () => {
    let words: { target: string; text: string } | undefined;
    if (place.fromWords !== undefined) {
      const value = place.fromWords, question = value.startsWith('H');
      const row = s.get(question ? 'SELECT question,answer FROM questions WHERE workspace_id=? AND id=?' : 'SELECT key,body FROM facts WHERE workspace_id=? AND id=?', s.ws, id(value, question ? 'H' : 'F'));
      check(row, `${value} not found in this workspace`, 3);
      words = question ? { target: value, text: `${row.question}\n${row.answer ?? ''}` } : { target: `fact:${row.key}`, text: `${row.key}\n${row.body}` };
    }
    const task = addTask(s, options), text = `${task.title}\n${options.body ?? ''}${words ? `\n${words.text}` : ''}`;
    if (words) {
      if (place.topic === undefined) requirePlace(s, text, String(task.id), `--from-words ${place.fromWords}`);
      if (place.topic !== 'none') link(s, place.topic!, words.target, `words behind ${task.id}`);
    }
    return { result: task, target: String(task.id), text };
  });
}

export function askRelated(s: Store, question: string, topic: string | undefined, ask: () => Row): Row {
  // A question asked on a topic is already there.
  let onTopic: string | undefined;
  return related(s, topic, () => {
    const result = ask(), task = s.task(String(result.task_id));
    if (task.kind === 'topic') onTopic = `T${task.id}`;
    const own = onTopic !== undefined && (topic === undefined || topic === 'none' || `T${id(topic, 'T')}` === onTopic);
    return { result, target: own ? '' : `T${task.id}`, text: `${task.title}\n${question}` };
  });
}

export function factRelated(s: Store, place: { topic?: string; words?: boolean }, set: () => Row): Row {
  return related(s, place.topic, () => {
    const fact = set(), target = `fact:${fact.key}`, text = `${fact.key}\n${fact.body}`;
    if (place.words && place.topic === undefined && !topicsOf(s, target).length) requirePlace(s, text, target, '--words');
    return { result: fact, target, text };
  });
}

/** Open work in no topic that something is near: for linking the backlog in one sitting. Read-only. */
export function suggest(s: Store, options: { tasks?: string[]; limit?: number } = {}): Row {
  const shown = integer(options.limit ?? 20, 'limit', 1, 1000);
  return s.snapshot(() => {
    const named = options.tasks?.length ? options.tasks.map(value => s.task(value)).filter(t => t.kind === 'work' && !['done', 'dropped'].includes(String(t.status))) : s.all(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.kind='work' AND ${open} ORDER BY t.priority DESC,t.id`, s.ws);
    const find = finder(s), rows = named.filter(t => !topicsOf(s, `T${t.id}`).length)
      .map(t => ({ id: `T${t.id}`, title: t.title, related: find(`${t.title}\n${t.body ?? ''}`, `T${t.id}`) })).filter(r => r.related.length);
    return { items: rows.slice(0, shown), more: Math.max(rows.length - shown, 0) };
  });
}
