// The replies to what a human wrote in a recorded chat (T3649), and 'said page', what a page of both is made of.
// A reply is bound to a message by the ids the harness gives both hooks (its session and its turn), or by a line in
// the reply naming the entry ("Re: said 12"). Nothing is matched by time, order or likeness: a turn that fits no
// message is not kept. A text that may hold a secret is never written anywhere, only that there was one.
import { Store, type Row } from './storage.js';
import { check, integer, now, text } from './errors.js';
import { entryLinks } from './said-links.js';
import { ownRole, relaysSaid, saidReader, saidSource, spooledMessages } from './said.js';
import { mayHoldSecret, plain } from './withhold.js';
import { workspaceSettings } from './workspace-settings.js';

/** A turn's final answer on its way into the record. text is null when it was withheld. */
export interface Reply { reply: true; text: string | null; relay: string; session: string; prompt: string; named: number[]; workspace?: string; cwd: string; at: string }

const NAMED_ENTRY = /^[ \t>*_-]{0,8}Re: said ((?:#?[0-9]{1,9}[ \t]{0,3},?[ \t]{0,3}){1,20})/gim;

/** The entries a reply says it answers: a line of its own that begins "Re: said 12" or "Re: said 12, 13". */
export const namedEntries = (words: string): number[] => [...new Set([...words.matchAll(NAMED_ENTRY)].flatMap((m) => m[1].match(/[0-9]+/g)!.map(Number)))].filter((n) => n > 0);

/** The entries of this role's chat that the reply answers: those of its turn, and those it names. A removed one takes no more. */
export function answered(s: Store, reply: Reply): number[] {
  return s.all(`SELECT id FROM said WHERE workspace_id=? AND relayed_by=? AND removed_at IS NULL
    AND ((session=? AND prompt=?) OR id IN (SELECT value FROM json_each(?))) ORDER BY id`, s.ws, reply.relay, reply.session, reply.prompt, JSON.stringify(reply.named)).map((row) => Number(row.id));
}

const link = (s: Store, said: number, reply: number, by: string): void => { s.run('INSERT OR IGNORE INTO said_reply_links(said_id,reply_id,workspace_id,linked_by,linked_at) VALUES(?,?,?,?,?)', said, reply, s.ws, by, now()); };

/** False when the reply's message still waits in the spool, so that the reply waits too. */
export function storeReply(s: Store, db: string, waiting: Reply): boolean {
  // Judged again: an older build, with other patterns, may have put it in the spool.
  const reply = waiting.text !== null && mayHoldSecret(waiting.text) ? { ...waiting, text: null } : waiting;
  return s.tx(() => {
    // Asked first, also when it names older entries: a message of its own turn must be there to be linked.
    if (spooledMessages(db).some((m) => m.session === reply.session && m.prompt === reply.prompt && m.relay === reply.relay)) return false;
    const entries = answered(s, reply);
    // What a human removed from this turn, the reply may quote, also when it answers another message too.
    if (!entries.length || s.get('SELECT 1 FROM said WHERE workspace_id=? AND relayed_by=? AND session=? AND prompt=? AND removed_at IS NOT NULL', s.ws, reply.relay, reply.session, reply.prompt)) return true;
    const before = s.all('SELECT id,state,text FROM said_replies WHERE workspace_id=? AND role=? AND session=? AND prompt=? ORDER BY id', s.ws, reply.relay, reply.session, reply.prompt);
    // A replay adds nothing, and brings nothing back that a human removed.
    if (before.some((row) => row.state === 'removed')) return true;
    const same = before.find((row) => row.text === reply.text);
    const id = same ? Number(same.id) : s.run('INSERT INTO said_replies(workspace_id,role,session,prompt,replied_at,recorded_at,source,state,text) VALUES(?,?,?,?,?,?,?,?,?)',
      s.ws, reply.relay, reply.session, reply.prompt, reply.at, now(), 'hook', reply.text === null ? 'withheld' : 'kept', reply.text).lastInsertRowid;
    for (const entry of entries) link(s, entry, id, reply.relay);
    return true;
  });
}

/** With the text of entry N go the replies to it, which may quote it, and what was said to be unanswered in it. */
export function removeReplies(s: Store, entry: number, human: string, at: string): number {
  s.run("UPDATE said_unanswered SET part='removed' WHERE workspace_id=? AND said_id=? AND part IS NOT NULL AND part<>'removed'", s.ws, entry);
  return s.run("UPDATE said_replies SET state='removed',text=NULL,removed_by=?,removed_at=? WHERE workspace_id=? AND state<>'removed' AND id IN (SELECT reply_id FROM said_reply_links WHERE workspace_id=? AND said_id=?)", human, at, s.ws, s.ws, entry).changes;
}

const entryNumber = (value: string): number => { check(/^#?[0-9]{1,12}$/.test(value), 'An entry of what was said is named by its number'); return integer(Number(value.replace('#', '')), 'the number of the entry', 1); };

/** 'said reply N': what a session states about the answer to an entry of its own chat. */
export function stateReply(s: Store, value: string, options: { with?: string; unanswered?: string; answered?: boolean }): Row {
  check([options.with, options.unanswered, options.answered || undefined].filter((x) => x !== undefined).length === 1, 'Say one of --with M (the reply to entry M answers this one too), --unanswered "which part", --answered');
  return s.tx(() => {
    const by = saidReader(s), number = entryNumber(value);
    const own = (n: number): Row => {
      const row = s.get('SELECT relayed_by,removed_at FROM said WHERE workspace_id=? AND id=?', s.ws, n);
      check(row, `No entry ${n} in this workspace's record`, 3);
      check(s.role(by).kind === 'human' || row.relayed_by === by, `Entry ${n} was said in another role's chat`, 3);
      check(row.removed_at === null, `The text of entry ${n} was removed`, 3);
      return row;
    };
    const row = own(number);
    if (options.with !== undefined) {
      const other = entryNumber(options.with);
      check(own(other).relayed_by === row.relayed_by, 'The two entries were said in different chats');
      const replies = s.all('SELECT reply_id FROM said_reply_links WHERE workspace_id=? AND said_id=? ORDER BY reply_id', s.ws, other);
      check(replies.length, `No reply to entry ${other} is kept`, 3);
      for (const reply of replies) link(s, number, Number(reply.reply_id), by);
      return { entry: number, with: other };
    }
    let part: string | null = null;
    if (options.unanswered !== undefined) {
      part = text(options.unanswered, 'the part', 500);
      check(!mayHoldSecret(part), 'Possible secret rejected; describe the part without it');
    }
    s.run('INSERT INTO said_unanswered(workspace_id,said_id,part,stated_by,stated_at) VALUES(?,?,?,?,?)', s.ws, number, part, by, now());
    return { entry: number, unanswered: part };
  });
}

export const renderReplyStated = (result: Row): string => result.with !== undefined ? `Entry ${result.entry} is answered by the reply to entry ${result.with}.`
  : result.unanswered === null ? `Entry ${result.entry}: nothing in it waits for an answer.` : `Entry ${result.entry}: marked as not yet answered in part.`;

/** A text as it may leave the command: control and direction marks taken out, or withheld. */
export function shown(value: unknown): { text: string | null; withheld: boolean } {
  const raw = String(value ?? '');
  return mayHoldSecret(raw) ? { text: null, withheld: true } : { text: plain(raw), withheld: false };
}

export function repliesTo(s: Store, entry: number): Row[] {
  return s.all(`SELECT r.replied_at,r.role,r.state,r.text FROM said_replies r JOIN said_reply_links l ON l.reply_id=r.id AND l.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND l.said_id=? ORDER BY r.replied_at,r.id`, s.ws, entry).map((row) => {
    const { text: words, withheld } = row.state === 'kept' ? shown(row.text) : { text: null, withheld: false };
    return { at: row.replied_at, by: row.role, state: withheld ? 'withheld' : row.state, text: words };
  });
}

/** A question mark that ends something, outside code blocks, quoted lines and addresses. Some questions have none. */
export const asks = (words: string): boolean => /[?？](?=[\s"'”’)\]*_]|$)/.test(words.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^[ \t]*[>$].*$/gm, ' ').replace(/https?:\/\/\S+/g, ' '));

const DONE = new Set(['done', 'dropped']);

/** What an entry led to, each with its state now. Titles are shown as any other text: withheld on a hit. */
function ledTo(s: Store, entry: number, own: unknown): Row[] {
  const out: Row[] = [], tasks = new Set<string>(own === null ? [] : [`T${own}`]);
  const add = (ref: string, title: unknown, state: string, open: boolean) => { const t = shown(title); out.push({ ref, title: t.text, withheld: t.withheld, state, open }); };
  for (const made of entryLinks(s, entry)) {
    const id = Number(made.ref.slice(1));
    if (made.kind === 'task') tasks.add(made.ref);
    else if (made.kind === 'question') {
      const row = s.get('SELECT status,task_id,question FROM questions WHERE workspace_id=? AND id=?', s.ws, id);
      if (row) { add(made.ref, row.question, String(row.status), row.status === 'pending'); tasks.add(`T${row.task_id}`); }
    } else if (made.kind === 'fact') {
      const row = s.get('SELECT key FROM facts WHERE workspace_id=? AND id=?', s.ws, id);
      if (row) add(made.ref, row.key, 'recorded', false);
    }
  }
  for (const ref of tasks) {
    const row = s.get('SELECT title,status FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(ref.slice(1)));
    if (row) add(ref, row.title, String(row.status), !DONE.has(String(row.status)));
  }
  return out;
}

/** T4148: every note written on the tasks an entry led to, each as shown (withheld on a hit), newest first. Each task's notes
 * are read once a search (cache), since many entries lead to the same task. */
function notesOn(s: Store, led: Row[], cache: Map<string, Row[]>): Row[] {
  return led.map((one) => String(one.ref)).filter((ref) => /^T[0-9]+$/.test(ref)).flatMap((ref) => {
    let notes = cache.get(ref);
    if (!notes) {
      notes = s.all(`SELECT id,entity_id ref,actor,created_at,json_extract(detail,'$.note') note FROM events WHERE workspace_id=? AND entity='task'
        AND entity_id=? AND json_type(detail,'$.note')='text' ORDER BY id DESC`, s.ws, ref)
        .map((row) => { const t = shown(row.note); return { id: Number(row.id), ref: row.ref, by: row.actor, at: row.created_at, text: t.text, withheld: t.withheld }; });
      cache.set(ref, notes);
    }
    return notes;
  }).sort((a, b) => Number(b.id) - Number(a.id));
}

/** The notes shown with a hit: first, for each word found only in notes, the newest note holding it, so every hit is explained;
 * then the newest other matching notes, up to five in all (or more, when more words need one). */
function notesShown(notes: Row[], words: string[], elsewhere: string): Row[] {
  const holds = (note: Row, word: string) => note.text !== null && String(note.text).toLowerCase().includes(word);
  const picked = new Set<Row>();
  for (const word of words) if (!elsewhere.includes(word)) { const note = notes.find((n) => holds(n, word)); if (note) picked.add(note); }
  for (const note of notes) { if (picked.size >= 5) break; if (words.some((word) => holds(note, word))) picked.add(note); }
  return notes.filter((n) => picked.has(n)).map(({ id: _id, ...note }) => note as Row);
}

/** Who may read the page's records: those who read the record, and the viewer roles a human named for it. */
function pageReader(s: Store): void {
  const reader = ownRole(s) ?? s.requireActor();
  check(s.role(reader).kind === 'human' || relaysSaid(s, reader) || (workspaceSettings(s).said_viewers ?? []).includes(reader), 'What was said is shown to a human, a role whose chat is recorded, or a viewer a human named with workspace set --said-viewers', 3);
}

/** A schedule submits its prompt through the same hook as a human, and nothing in the hook's input says so; but it sends
 * the same words each time. This many times the same, longer than a word or two, is taken for one. */
const REPEATS = 3, REPEATED_LENGTH = 40;

/** 'said page': the messages newest first, each with its replies and what it led to. No session, turn or transcript is
 * named, and a search sees only what is shown, so it cannot be used to guess at a withheld text. */
export function pageSaid(s: Store, options: { search?: string; questions?: boolean; repeated?: boolean; page?: number; limit?: number } = {}): Row {
  const limit = integer(options.limit ?? 50, 'limit', 1, 200), asked = integer(options.page ?? 1, 'page', 1);
  const words = (options.search ?? '').slice(0, 200).toLowerCase().split(/\s+/).filter(Boolean);
  return s.snapshot(() => {
    pageReader(s);
    const found: Row[] = [], again = new Set(s.all('SELECT text FROM said WHERE workspace_id=? AND removed_at IS NULL AND length(text)>=? GROUP BY text HAVING count(*)>=?', s.ws, REPEATED_LENGTH, REPEATS).map((row) => row.text));
    let repeated = 0;
    const noteCache = new Map<string, Row[]>();
    for (const row of s.all('SELECT id,human,relayed_by,task_id,said_at,removed_at,prompt,text,from_hook,nonhuman_input FROM said WHERE workspace_id=? ORDER BY said_at DESC,id DESC', s.ws)) {
      const source_label = saidSource(s, row);
      const said = row.removed_at === null ? shown(row.text) : { text: null, withheld: false };
      const question = !source_label && said.text !== null && asks(said.text);
      if (options.questions && !question) continue;
      const replies = words.length ? repliesTo(s, Number(row.id)) : undefined;
      // T4148: a search also reads the tasks the entry led to (their references, titles and notes), as shown on the page.
      let notes: Row[] | undefined, matched: string[] | undefined;
      if (words.length) {
        const led = ledTo(s, Number(row.id), row.task_id), all = notesOn(s, led, noteCache);
        const has = (value: unknown) => { const v = String(value ?? '').toLowerCase(); return words.some((word) => v.includes(word)); };
        const elsewhere = [`#${row.id}`, said.text, ...replies!.map((r) => r.text), ...led.flatMap((l) => [l.ref, l.title])].join('\n').toLowerCase();
        const hay = [elsewhere, ...all.map((n) => n.text)].join('\n').toLowerCase();
        if (!words.every((word) => hay.includes(word))) continue;
        notes = notesShown(all, words, elsewhere);
        // Where the words were found, so a long list can be scanned: the message, a reply, a task's title, a note.
        matched = [...(has(said.text) ? ['message'] : []), ...(replies!.some((r) => has(r.text)) ? ['reply'] : []),
          ...led.filter((l) => has(l.title) || has(l.ref)).map((l) => `${l.ref} title`), ...[...new Set(all.filter((n) => has(n.text)).map((n) => `${n.ref} note`))]];
      }
      if (!source_label && again.has(row.text)) { repeated++; if (!options.repeated) continue; }
      found.push({ row, said, question, replies, source_label, notes, matched } as unknown as Row);
    }
    const pages = Math.max(1, Math.ceil(found.length / limit)), page = Math.min(pages, asked);
    const items = found.slice((page - 1) * limit, page * limit).map((each) => {
      const { row, said, question, replies, source_label, notes, matched } = each as unknown as { row: Row; said: ReturnType<typeof shown>; question: boolean; replies?: Row[]; source_label: string | null; notes?: Row[]; matched?: string[] };
      const id = Number(row.id), got = replies ?? repliesTo(s, id), led = ledTo(s, id, row.task_id);
      const part = s.get('SELECT part FROM said_unanswered WHERE workspace_id=? AND said_id=? ORDER BY id DESC LIMIT 1', s.ws, id)?.part;
      return {
        id, said_at: row.said_at, by: source_label ? null : row.human, to: row.relayed_by, source_label,
        state: row.removed_at !== null ? 'removed' : said.withheld ? 'withheld' : 'kept', text: said.text, question,
        // 'unknown': the entry is from before replies were kept, so that none is here says nothing.
        reply: got.length ? 'kept' : row.prompt === null ? 'unknown' : 'none', replies: got,
        unanswered: part == null ? null : shown(part).text ?? 'withheld', led_to: led, open: led.some((item) => item.open),
        // T4148: with a search, the notes on those tasks that hold one of its words.
        ...(notes ? { notes, matched } : {}),
      } as unknown as Row;
    });
    return { items, total: found.length, page, pages, repeated } as unknown as Row;
  });
}

export function renderPage(result: Row): string {
  const items = result.items as unknown as (Row & { replies: Row[]; led_to: Row[] })[], indent = (value: unknown) => String(value).replace(/^/gm, '  ');
  const body = (state: unknown, words: unknown) => state === 'kept' ? indent(words) : state === 'withheld' ? '  (not shown: it may hold a secret)' : '  (removed)';
  return [...items.map((item) => [`#${item.id} ${item.said_at} ${item.source_label ?? item.by} to ${item.to}${item.question ? ' · question' : ''}${item.open ? ' · open' : ''}:`, body(item.state, item.text),
    ...item.replies.flatMap((reply) => [` ${reply.by} replied ${reply.at}:`, body(reply.state, reply.text)]),
    ...(item.reply === 'none' ? [' No reply yet.'] : item.reply === 'unknown' ? [' No reply is kept from then.'] : []), ...(item.unanswered === null ? [] : [` Not answered: ${item.unanswered}`]),
    ...item.led_to.map((led) => ` ${led.ref} ${led.state}: ${led.withheld ? '(not shown)' : String(led.title).replace(/\s+/g, ' ')}`),
    ...((item.notes as Row[] | undefined) ?? []).map((n) => ` ${n.ref} note by ${n.by} ${n.at}: ${n.withheld ? '(not shown)' : String(n.text).replace(/\s+/g, ' ')}`)].join('\n')),
  `${result.total} in all, page ${result.page} of ${result.pages}.${result.repeated ? ` ${result.repeated} sent again and again, as a schedule does: --repeated shows them.` : ''}`].join('\n');
}
