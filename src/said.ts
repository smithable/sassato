// 'sassato said': what a human wrote in the chat of a role that relays to them, kept word for word. A record,
// not mail: no event, no search index, nothing in context or wake. A row is never changed or deleted, except
// that a human can remove its text ('said remove').
// A harness hook calls it on every message, so recording prints nothing and never fails: the message is first
// written to a spool file beside the database, then moved into it; what cannot be moved now (a busy database)
// stays and goes in with a later call.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store, type Row } from './storage.js';
import { AppError, check, integer, name, now } from './errors.js';
import { workspaceSettings } from './workspace-settings.js';
import { answered, namedEntries, removeReplies, storeReply, type Reply } from './said-replies.js';
import { mayHoldSecret } from './withhold.js';

const MAX_BYTES = 4_000_000;
const BUSY_MS = 500;
const DRAIN_MS = 2_000;

interface Message { text: string; as: string; relay: string; workspace?: string; cwd: string; re?: string; at: string; fromHook?: boolean; nonhuman?: 0 | 1 | 2; session?: string; prompt?: string }

const spoolDir = (db: string) => `${db}-said`;
const logFile = (db: string) => `${db}-said.log`;

/** The log holds why a message was not stored, never the message. */
function log(db: string, line: string): void {
  try { appendFileSync(logFile(db), `${now()} ${line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}\n`, { mode: 0o600 }); } catch { /* nowhere left to say it */ }
}

/** Why something failed, without anything an input could have put into the words. */
const reason = (error: unknown): string => error instanceof SyntaxError ? 'bad JSON' : error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'unknown failure';

/** What a harness submits as a prompt without a human having typed it, and sassato's own start prompt. */
const NOT_TYPED = /^\s*(<task-notification>|<system-reminder|<agent-message|<cross-session-message|\[SYSTEM NOTIFICATION|Another Claude session sent a message|This session is being continued from a previous conversation|The user hasn't heard from you|You are the \S+ worker role \S+\.)/;

/** A captured input with explicit nonhuman metadata is never evidence for a new decision. */
export const permitsSaidLink = (entry: Row): boolean => !entry.nonhuman_input;

function capturedSource(meta: unknown, kind: unknown): 0 | 1 | 2 {
  if (kind === 'schedule' || kind === 'scheduled') return 2;
  return meta === true || typeof kind === 'string' && kind !== '' && kind !== 'human' ? 1 : 0;
}

/** Exact matches are a display hint for unattributed hook inputs only. They never affect permission. */
export function saidSource(s: Store, row: Row): string | null {
  if (row.nonhuman_input === 2) return 'Scheduled input';
  if (row.nonhuman_input === 1) return 'Nonhuman input';
  if (row.from_hook !== 1 || typeof row.text !== 'string' || row.text === '') return null;
  const match = s.get(`SELECT 1 FROM schedules WHERE workspace_id=? AND human_only=0
    AND (for_role IS NULL OR for_role=?) AND body=? LIMIT 1`, s.ws, row.relayed_by, row.text);
  return match ? 'Possible schedule' : null;
}

export function relaysSaid(s: Store, role: string): boolean {
  const { guard_relays, said_relays } = workspaceSettings(s);
  return guard_relays.includes(role) || said_relays.includes(role);
}

/** A role the workspace names as a relay of a human's words: a said or guard relay, or a human_relays entry. */
export function isRelay(s: Store, role: string): boolean {
  return relaysSaid(s, role) || Object.values(workspaceSettings(s).human_relays).some(list => list.includes(role));
}

/** Why this message or reply is not to be kept; undefined when it is. A database that cannot answer is thrown. */
function refusal(s: Store, message: Message | Reply): string | undefined {
  try {
    name(message.relay);
    s.use(message.workspace, message.cwd);
    if (s.role(message.relay).kind === 'human' || !relaysSaid(s, message.relay)) return `${message.relay} is not a role whose chat is recorded`;
    if (!('reply' in message) && s.get('SELECT kind FROM roles WHERE workspace_id=? AND name=?', s.ws, message.as)?.kind !== 'human') return '--as does not name a human';
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return reason(error);
  }
  return undefined;
}

/** The messages not yet in the database. */
export function spooledMessages(db: string): Message[] {
  if (!existsSync(spoolDir(db))) return [];
  return readdirSync(spoolDir(db)).filter((n) => n.endsWith('.json')).flatMap((file) => {
    try { const found = JSON.parse(readFileSync(join(spoolDir(db), file), 'utf8')) as Message | Reply; return 'reply' in found ? [] : [found]; } catch { return []; }
  });
}

function spool(db: string, message: Message | Reply): void {
  const dir = spoolDir(db), file = `${String(Date.now()).padStart(15, '0')}-${randomUUID()}.json`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${file}.tmp`), JSON.stringify(message), { mode: 0o600, flush: true });
  renameSync(join(dir, `${file}.tmp`), join(dir, file));
  if (!existsSync(db)) log(db, 'kept in the spool: there is no database');
}

/** Moves one spooled message or reply into the database, or removes it when it is not to be kept. A file that cannot
 * be read as a message is set aside as .refused; a busy or unreadable database leaves it to a later call. */
function store(db: string, file: string, key: string): void {
  const raw = readFileSync(file, 'utf8');
  let message: Message | Reply;
  try {
    message = JSON.parse(raw) as Message | Reply;
    name(message.relay);
  } catch (error) {
    log(db, `set aside as .refused: ${reason(error)}`);
    renameSync(file, file.replace(/\.json$/, '.refused'));
    return;
  }
  const s = new Store(db, message.relay, { busyTimeout: BUSY_MS });
  try {
    // So that a removed text is not left behind in a page this insert freed.
    s.db.exec('PRAGMA secure_delete=ON');
    const why = refusal(s, message);
    if (why) log(db, `not stored: ${why}`);
    else if ('reply' in message) { if (!storeReply(s, db, message)) return; }
    else {
      s.tx(() => {
        let task: number | null = null;
        if (message.re !== undefined && !message.nonhuman) {
          try { task = Number(s.task(message.re).id); } catch { log(db, 'stored without a task: --re names none in this workspace'); }
        }
        s.run('INSERT OR IGNORE INTO said(workspace_id,key,human,relayed_by,task_id,said_at,recorded_at,text,from_hook,session,prompt,nonhuman_input) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', s.ws, key, message.as, message.relay, task, message.at, now(), message.text, message.fromHook === true ? 1 : 0, message.session ?? null, message.prompt ?? null, message.nonhuman ?? 0);
      });
    }
    rmSync(file, { force: true });
  } finally { s.close(); }
}

/** Oldest first. A busy database ends the round, so a call never waits for one message after another. */
function drain(db: string): void {
  const dir = spoolDir(db), started = Date.now();
  if (!existsSync(db)) return;
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    if (Date.now() - started > DRAIN_MS) return;
    try { store(db, join(dir, name), name); } catch (error) {
      // Another call may have stored it first.
      if (!existsSync(join(dir, name))) continue;
      log(db, `kept in the spool: ${reason(error)}`);
      if (/locked|busy/i.test(reason(error))) return;
    }
  }
}

type Input = AsyncIterable<Buffer | string> & { isTTY?: boolean };

const options = (argv: string[]) => (name: string): string | undefined => {
  // The last one counts, as for every other command.
  for (let at = argv.length - 1; at >= 0; at--) {
    if (argv[at] === `--${name}`) return argv[at + 1];
    if (argv[at].startsWith(`--${name}=`)) return argv[at].slice(name.length + 3);
  }
  return undefined;
};

async function readAll(input: Input): Promise<string | undefined> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of input) {
    const buffer = Buffer.from(part);
    bytes += buffer.length;
    if (bytes > MAX_BYTES) return undefined;
    parts.push(buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The session and the turn a hook's input names; both or neither. A message typed while a turn runs carries that turn's. */
function turnOf(hook: { session_id?: unknown; prompt_id?: unknown }): { session: string; prompt: string } | undefined {
  const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(value);
  return id(hook.session_id) && id(hook.prompt_id) ? { session: hook.session_id, prompt: hook.prompt_id } : undefined;
}

/** 'said reply --from-hook', a harness's turn-end hook: keeps the turn's last message as the reply to what the human wrote
 * in that turn. As silent as 'said', and it runs at the end of every turn, so a turn that answers nothing leaves no line. */
export async function runReply(argv: string[], database: (path?: string) => string, input: Input = process.stdin): Promise<void> {
  const option = options(argv);
  let db: string | undefined;
  try {
    db = database(option('db'));
    const relay = process.env.SASSATO_ROLE;
    if (!relay || input.isTTY) return;
    try {
      const raw = await readAll(input);
      if (raw === undefined) { log(db, 'a reply was not stored: it is too long'); return; }
      const hook = JSON.parse(raw) as { last_assistant_message?: unknown; session_id?: unknown; prompt_id?: unknown }, turn = turnOf(hook), words = hook.last_assistant_message;
      if (typeof words !== 'string' || !words.trim() || !turn) return;
      // Judged before anything is written: a text that may hold a secret reaches neither the spool nor the log.
      const reply: Reply = { reply: true, text: mayHoldSecret(words) ? null : words, relay, ...turn, named: namedEntries(words), workspace: option('workspace') ?? (process.env.SASSATO_WORKSPACE || undefined), cwd: process.cwd(), at: now() };
      let keep = true;
      try {
        const s = new Store(db, undefined, { readonly: true, busyTimeout: BUSY_MS });
        try { keep = !refusal(s, reply) && (answered(s, reply).length > 0 || spooledMessages(db).some((m) => m.session === turn.session && m.prompt === turn.prompt)); } finally { s.close(); }
      } catch { /* it cannot tell now: the spool keeps the reply until it can */ }
      if (!keep) return;
      spool(db, reply);
    } finally { if (existsSync(spoolDir(db))) drain(db); }
  } catch (error) {
    if (db) log(db, `a reply failed: ${reason(error)}`);
  }
}

export async function runSaid(argv: string[], database: (path?: string) => string, input: Input = process.stdin): Promise<void> {
  const option = options(argv);
  let db: string | undefined;
  try {
    db = database(option('db'));
    // A session sassato did not start has no role, and nothing of it is kept.
    const session = process.env.SASSATO_ROLE;
    if (!session || input.isTTY) return;
    try {
      const raw = await readAll(input);
      if (raw === undefined) { log(db, 'not stored: the message is too long'); return; }
      let words = raw, turn: ReturnType<typeof turnOf>, nonhuman: 0 | 1 | 2 = 0;
      const fromHook = argv.includes('--from-hook');
      if (fromHook) {
        const hook = JSON.parse(words) as {
          prompt?: unknown; session_id?: unknown; prompt_id?: unknown; isMeta?: unknown; origin?: { kind?: unknown };
        }, prompt = hook.prompt;
        turn = turnOf(hook);
        if (typeof prompt !== 'string') { log(db, 'not stored: the hook input holds no prompt'); return; }
        if (NOT_TYPED.test(prompt)) return;
        // Metadata may disqualify an input. An absent marker or one claiming human origin grants no authority.
        nonhuman = capturedSource(hook.isMeta, hook.origin?.kind);
        words = prompt;
      }
      if (!words.trim()) return;
      const relay = option('relayed-by') ?? session, as = option('as');
      if (relay !== session) { log(db, `not stored: a session of ${session} does not record for ${relay}`); return; }
      if (!as) { log(db, 'not stored: --as names the human'); return; }
      const given = option('at'), time = given === undefined ? Date.now() : Date.parse(given);
      if (Number.isNaN(time)) log(db, 'stored with the present time: --at is not a time');
      const message: Message = { text: words, as, relay, workspace: option('workspace') ?? (process.env.SASSATO_WORKSPACE || undefined), cwd: process.cwd(), re: option('re'), at: new Date(Number.isNaN(time) ? Date.now() : time).toISOString(), fromHook, nonhuman, ...turn };
      // Asked before anything is written, so that another role's prompt does not reach the disk.
      let why: string | undefined;
      try {
        const s = new Store(db, undefined, { readonly: true, busyTimeout: BUSY_MS });
        try { why = refusal(s, message); } finally { s.close(); }
      } catch { /* it cannot tell now: the spool keeps the message until it can */ }
      // Still a call that empties the spool: what waits there unjudged is stored or removed.
      if (why) { log(db, `not stored: ${why}`); return; }
      spool(db, message);
    } finally { if (existsSync(spoolDir(db))) drain(db); }
  } catch (error) {
    // The message the hook carries must go through whatever happens here.
    if (db) log(db, `failed: ${reason(error)}`);
  }
}

/** The human who may take a text out of the record or approve its removal. */
export function remover(s: Store): string {
  const human = s.requireHuman(), session = process.env.SASSATO_ROLE;
  check(!session || s.approvedRelay() || s.get('SELECT kind FROM roles WHERE workspace_id=? AND name=?', s.ws, session)?.kind === 'human', `This session is ${session} (SASSATO_ROLE); only a human removes what was said`, 3);
  return human;
}

/** A human's removal of one text, for a pasted secret or another person's data, with the replies to it. The rows stay. */
export function removeSaid(s: Store, entry: number): Row {
  const human = remover(s);
  integer(entry, 'the number of the entry', 1);
  // Overwrites what the update frees, instead of leaving it in the file.
  s.db.exec('PRAGMA secure_delete=ON');
  const at = now();
  let text = `Removed by ${human} at ${at}`, replies = 0;
  s.tx(() => {
    const row = s.get('SELECT text,removed_at FROM said WHERE workspace_id=? AND id=?', s.ws, entry);
    check(row, `No entry ${entry} in this workspace's record`, 3);
    // Removing again changes nothing, and tries once more to empty the log below.
    if (row.removed_at !== null) text = String(row.text);
    else s.run('UPDATE said SET text=?,removed_by=?,removed_at=? WHERE workspace_id=? AND id=?', text, human, at, s.ws, entry);
    replies = removeReplies(s, entry, human, at);
    // A reason why it needs nothing may quote the text. Removing again takes one stated since.
    s.run("UPDATE said_links SET ref='removed ' || id WHERE workspace_id=? AND said_id=? AND kind='nothing' AND ref<>'removed ' || id", s.ws, entry);
  });
  // The write-ahead log still holds the old pages until it is written back and emptied.
  const emptied = s.get('PRAGMA wal_checkpoint(TRUNCATE)')?.busy === 0;
  return { id: entry, text, replies, log_emptied: emptied };
}

export function renderRemoved(result: Row): string {
  return `Entry ${result.id}: ${result.text}.${Number(result.replies) ? ` The replies to it went too: ${result.replies}.` : ''}${result.log_emptied ? '' : ' Another process was reading, so the write-ahead log may still hold the old text: run the same command again.'}`;
}

/** The session's own role when it is no human's: what it passes to --as does not make it another reader. */
export function ownRole(s: Store): string | undefined {
  const session = process.env.SASSATO_ROLE;
  return session && s.get('SELECT kind FROM roles WHERE workspace_id=? AND name=?', s.ws, session)?.kind !== 'human' ? session : undefined;
}

/** Who may read the record and say what an entry led to: a human, or a role whose own chat is recorded. */
export function saidReader(s: Store): string {
  const reader = ownRole(s) ?? s.requireActor();
  check(s.role(reader).kind === 'human' || relaysSaid(s, reader), 'The record of what was said is read by a human, or a role whose chat is recorded', 3);
  return reader;
}

/** What carries a human's words outside the record: an answer the human recorded with no relay, and a task note
 * said to carry a human's words (note --words). Read where they are written, nothing is copied, and none has a
 * number in the record. A note from before the event said so is found by the mark it left on open work. */
function otherInputs(s: Store, since: string): Row[] {
  const events = s.all(`SELECT e.id,e.entity,e.entity_id,e.actor,e.detail,e.created_at,q.task_id AS asked_on FROM events_all e
    LEFT JOIN questions q ON e.entity='question' AND q.workspace_id=e.workspace_id AND 'H'||q.id=e.entity_id
    WHERE e.workspace_id=? AND e.created_at>=? AND (
      (e.entity='question' AND e.action='answered' AND json_extract(e.detail,'$.relayed_by') IS NULL)
      OR (e.entity='task' AND e.action='note' AND (json_extract(e.detail,'$.words') IS NOT NULL
        OR 'E'||e.id IN (SELECT source FROM words_marks WHERE workspace_id=e.workspace_id))))
    ORDER BY e.created_at DESC,e.id DESC`, s.ws, since);
  return events.map((e) => {
    const detail = JSON.parse(String(e.detail)) as Row, answer = e.entity === 'question';
    return {
      source: answer ? 'answer' : 'note', ref: answer ? String(e.entity_id) : `E${e.id}`,
      task_id: answer ? `T${e.asked_on}` : String(e.entity_id), by: String(e.actor),
      said_at: String(e.created_at), text: String((answer ? detail.answer : detail.note) ?? ''),
    };
  });
}

export function listSaid(s: Store, options: { since?: string; search?: string; limit?: number; unlinked?: boolean } = {}): Row {
  saidReader(s);
  const limit = integer(options.limit ?? 100, 'limit', 1);
  let since: string | undefined;
  if (options.since !== undefined) {
    check(/^\d{4}-\d{2}-\d{2}(T|$)/.test(options.since) && !Number.isNaN(Date.parse(options.since)), '--since takes a date such as 2026-01-31, or an ISO time');
    since = new Date(options.since).toISOString();
  }
  const words = (options.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  // Matched here: SQLite folds the case of ASCII letters only.
  const matches = (row: Row) => words.every((word) => String(row.text).toLowerCase().includes(word));
  const newestFirst = (a: Row, b: Row) => String(b.said_at).localeCompare(String(a.said_at));
  const found = s.all(`SELECT id,human,relayed_by,task_id,said_at,recorded_at,removed_at,text,from_hook,nonhuman_input FROM said WHERE workspace_id=? AND said_at>=?${options.unlinked ? ' AND task_id IS NULL AND NOT EXISTS (SELECT 1 FROM said_links l WHERE l.workspace_id=said.workspace_id AND l.said_id=said.id)' : ''} ORDER BY said_at DESC,id DESC`, s.ws, since ?? '')
    .filter(matches);
  const others = options.unlinked ? [] : otherInputs(s, since ?? '').filter(matches).sort(newestFirst);
  const dir = spoolDir(s.path);
  return {
    // The limit counts each kind by itself, so other inputs never push a numbered entry out.
    items: [...found.slice(0, limit).map(({ from_hook, nonhuman_input, ...row }): Row => {
      const source_label = saidSource(s, { ...row, from_hook, nonhuman_input });
      return { ...row, human: source_label ? null : row.human, source_label, task_id: row.task_id === null ? null : `T${row.task_id}` };
    }), ...others.slice(0, limit)].sort(newestFirst).reverse(),
    has_more: found.length > limit || others.length > limit,
    // Written but not yet in the database; the log beside it says why.
    pending: existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')).length : 0,
    log: logFile(s.path),
  };
}

export function renderSaid(result: Row): string {
  const items = result.items as unknown as Row[];
  const heading = (row: Row) => row.source === 'answer' ? `${row.ref} ${row.said_at} ${row.by} answered ${row.ref} (${row.task_id}), not through a chat`
    : row.source === 'note' ? `${row.ref} ${row.said_at} words noted by ${row.by} on ${row.task_id}`
    : `#${row.id} ${row.said_at} ${row.source_label ?? row.human} to ${row.relayed_by}${row.task_id ? ` (${row.task_id})` : ''}`;
  const lines = items.map((row) => `${heading(row)}:\n${String(row.text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/^/gm, '  ')}`);
  if (!items.length) lines.push('Nothing recorded.');
  if (result.has_more) lines.push('More was said than shown; narrow it with --since or --search, or raise --limit.');
  if (result.pending) lines.push(`${result.pending} message(s) not yet stored; see ${result.log}`);
  return lines.join('\n');
}
