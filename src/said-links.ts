// What each entry of the record of what was said led to (T2069). A link is what a session states, with --said on the
// command that records, or with 'said link'; nothing is guessed from time or words. No text is copied into a link.
import { Store, type Row } from './storage.js';
import { check, integer, now, text } from './errors.js';
import { permitsSaidLink, saidReader, saidSource } from './said.js';
import { repliesTo } from './said-replies.js';
import { lookupPulls, pullName, pullText, readReferences, taskText, type PullRef } from './pull-requests.js';
import { workspaceSettings } from './workspace-settings.js';

type Target = { kind: 'task' | 'question' | 'fact'; ref: string; version: number | null };

/** The entry's number, checked to be in this workspace's record. */
function entry(s: Store, value: string, linking = true): number {
  check(/^#?[0-9]{1,12}$/.test(value.trim()), 'An entry of what was said is named by its number');
  const number = integer(Number(value.trim().replace('#', '')), 'the number of the entry', 1);
  const source = s.get('SELECT nonhuman_input FROM said WHERE workspace_id=? AND id=?', s.ws, number);
  check(source, `No entry ${number} in this workspace's record`, 3);
  check(!linking || permitsSaidLink(source), `Entry #${number} came from nonhuman input and cannot support a decision link`, 3);
  return number;
}

function target(s: Store, value: string): Target {
  const found = /^([THF])([1-9][0-9]*)$/.exec(value.trim());
  check(found, `${value} is not a task (T1), a question (H1) or a fact (F1)`);
  const [ref, letter, number] = found;
  if (letter === 'T') return { kind: 'task', ref: `T${s.task(ref).id}`, version: null };
  const row = s.get(`SELECT ${letter === 'F' ? 'version' : 'id'} AS v FROM ${letter === 'F' ? 'facts' : 'questions'} WHERE workspace_id=? AND id=?`, s.ws, Number(number));
  check(row, `${ref} not found in this workspace`, 3);
  return { kind: letter === 'F' ? 'fact' : 'question', ref, version: letter === 'F' ? Number(row.v) : null };
}

function insert(s: Store, said: number, kind: string, ref: string, version: number | null, by: string): void {
  s.run('INSERT INTO said_links(workspace_id,said_id,kind,ref,fact_version,linked_by,linked_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(workspace_id,said_id,kind,ref) DO NOTHING', s.ws, said, kind, ref, version, by, now());
}

/** --said on a recording command: the entries are checked first, and the new row is linked in the same transaction. */
export function withSaid(s: Store, said: string | undefined, prefix: 'T' | 'H' | 'F', write: () => Row): Row {
  if (said === undefined) return write();
  return s.tx(() => {
    const by = saidReader(s), entries = said.split(',').map(value => entry(s, value));
    const result = write(), made = target(s, `${prefix}${String(result.id).replace(/^[THF]/, '')}`);
    for (const number of entries) insert(s, number, made.kind, made.ref, made.version, by);
    return { ...result, said: entries };
  });
}

export function linkSaid(s: Store, value: string, refs: string[], nothing?: string): Row {
  return s.tx(() => {
    const by = saidReader(s), number = entry(s, value);
    check((nothing === undefined) === (refs.length > 0), 'Name what it led to (T1, H1, F1), or say --nothing "reason"');
    if (nothing !== undefined) { insert(s, number, 'nothing', text(nothing, 'reason', 500), null, by); return { entry: number, nothing }; }
    const targets = refs.map(ref => target(s, ref));
    for (const made of targets) insert(s, number, made.kind, made.ref, made.version, by);
    return { entry: number, linked: targets.map(made => made.ref) };
  });
}

const line = (value: unknown, max = 200): string => { const out = String(value ?? '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim(); return out.length > max ? `${out.slice(0, max)}…` : out; };

export interface Link { kind: string; ref: string; id?: number; fact_version?: number }

/** What the links and tasks stand at now, from the database alone. The caller asks the state of each pull
 * request in `pulls` and passes it back to `lines`. */
export function trail(s: Store, links: Link[], own: string[] = []): { pulls: PullRef[]; lines: (state: (name: string) => string) => string[] } {
  const led: string[] = [], tasks: string[] = [...own];
  for (const link of links) {
    const id = Number(link.ref.slice(1));
    if (link.kind === 'nothing') led.push(link.ref === `removed ${link.id}` ? 'needs nothing (the reason was removed with the text)' : `needs nothing: ${line(link.ref)}`);
    else if (link.kind === 'task') tasks.push(link.ref);
    else if (link.kind === 'question') {
      const question = s.get('SELECT status,task_id,question,answer FROM questions WHERE workspace_id=? AND id=?', s.ws, id)!;
      led.push(`H${id} ${question.status}: ${line(question.question)}${question.answer ? ` | answer: ${line(question.answer)}` : ''}`);
      tasks.push(`T${question.task_id}`);
    } else {
      const fact = s.get('SELECT key,version FROM facts WHERE workspace_id=? AND id=?', s.ws, id);
      led.push(fact ? `F${id} ${line(fact.key)} · ${fact.version === link.fact_version ? 'unchanged since' : `changed since (version ${link.fact_version}, now ${fact.version})`}` : `F${id} is gone`);
    }
  }
  const repositories = workspaceSettings(s).pull_repositories;
  const read = [...new Set(tasks)].map(key => { const task = s.task(key); return { key, task, refs: readReferences(taskText(s, task), repositories).refs }; });
  const all = new Map(read.flatMap(item => item.refs).map(ref => [pullName(ref), ref]));
  return {
    pulls: [...all.values()],
    lines: state => [...led, ...read.flatMap(({ key, task, refs }) => [`${key} ${task.status}${task.owner ? ` (${task.owner})` : ''}: ${line(task.title)}`, ...refs.map(ref => `  ${pullName(ref)} ${state(pullName(ref))}`)])],
  };
}

export const entryLinks = (s: Store, said: number): Link[] => s.all('SELECT id,kind,ref,fact_version FROM said_links WHERE workspace_id=? AND said_id=? ORDER BY id', s.ws, said) as unknown as Link[];

/** One entry with everything it led to and the state of each now. Pull request states are asked of gh at this
 * moment, outside any transaction; one that cannot be had reads unknown. */
export function showSaid(s: Store, value: string, budgetMs = 8000): Row {
  saidReader(s);
  const number = entry(s, value, false);
  const row = s.get('SELECT id,human,relayed_by,task_id,said_at,text,from_hook,nonhuman_input FROM said WHERE workspace_id=? AND id=?', s.ws, number)!;
  const found = trail(s, entryLinks(s, number), row.task_id === null ? [] : [`T${row.task_id}`]);
  const states = new Map(lookupPulls(found.pulls, budgetMs).states.map(pull => [pullName(pull), pullText(pull)]));
  const source_label = saidSource(s, row);
  return { id: row.id, said_at: row.said_at, human: source_label ? null : row.human, source_label, relayed_by: row.relayed_by, text: row.text, replies: repliesTo(s, number) as unknown as Row[string], led_to: found.lines(name => states.get(name) ?? 'unknown') };
}

export function renderTrail(result: Row): string {
  const led = result.led_to as unknown as string[], replies = result.replies as unknown as Row[];
  return [`#${result.id} ${result.said_at} ${result.source_label ?? result.human} to ${result.relayed_by}:`, String(result.text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, '').replace(/^/gm, '  '),
    ...replies.flatMap((reply) => [`Reply ${reply.at}:`, reply.state === 'kept' ? String(reply.text).replace(/^/gm, '  ') : reply.state === 'withheld' ? '  (not shown: it may hold a secret)' : '  (removed)']),
    ...(led.length ? ['Led to:', ...led.map(item => `  ${item}`)] : ['Nothing recorded from this yet.'])].join('\n');
}

export function renderLinked(result: Row): string {
  return result.nothing === undefined ? `Entry ${result.entry} led to ${(result.linked as unknown as string[]).join(', ')}.` : `Entry ${result.entry} needs nothing: ${line(result.nothing)}`;
}
