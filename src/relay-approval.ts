import { check, integer, now, safe } from './errors.js';
import { type Row, type Store } from './storage.js';
import { permitsSaidLink } from './said.js';
import { workspaceSettings } from './workspace-settings.js';

const DAY = 24 * 60 * 60 * 1000;
export const RELAY_FLAGS = new Set(['approved-by-human', 'db', 'workspace', 'as', 'json']);
const NAMED_TARGET = new Set(['role set', 'supervise unblock', 'supervise rebind-checkout', 'schedule edit', 'schedule pause', 'schedule resume']);

export interface Command {
  argv: string[];
  name: string;
  args: string[];
  options: Record<string, string | boolean | undefined>;
}

function commandTarget(s: Store, { name, args, options }: Command): { target: string | null; stop?: string } {
  if (args.length !== 1) return { target: null };
  if (NAMED_TARGET.has(name)) return { target: args[0] };
  if (name === 'resume-work' && !options.all) {
    const request = s.get('SELECT id FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL', s.ws, args[0]);
    if (request) {
      const stop = `R${request.id}`;
      return { target: stop, stop };
    }
  }
  return { target: null };
}

export type ReadArgv = (argv: string[]) => { v: Record<string, string | boolean | undefined>; positionals: string[] };

/** The commands written in a text, as words: one per line, `&&` or `;`. One that needs a shell for anything else is left out. */
export function shellCommands(source: string, onSkipped?: () => void): string[][] {
  const out: string[][] = [];
  let words: string[] = [], word: string | null = null, quote = '', plain = true;
  const end = (): void => { if (word !== null) words.push(word); word = null; };
  const close = (): void => {
    end();
    if (!plain || quote) onSkipped?.();
    else if (words.length) out.push(words);
    words = [];
    plain = true;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && /["\\$`]/.test(source[i + 1] ?? '')) word += source[++i];
      else { if (quote === '"' && /[$`]/.test(c)) plain = false; word += c; }
    } else if (c === "'" || c === '"') { quote = c; word ??= ''; }
    else if (c === '\\' && source[i + 1] === '\n') { end(); i++; }
    else if (c === '\\' && i + 1 < source.length) word = (word ?? '') + source[++i];
    else if (c === '\n' || c === ';') close();
    else if (c === '&' && source[i + 1] === '&') { close(); i++; }
    else if (/\s/.test(c)) end();
    else { if (/[$`|<>&(){}*?~#\\]/.test(c)) plain = false; word = (word ?? '') + c; }
  }
  close();
  return out;
}

const GEMINI_RECONCILE = 'gemini-review reconcile';

function approvalFlags(options: Command['options'], command: string) {
  return Object.keys(options).filter(key => !RELAY_FLAGS.has(key)).sort().map(key => {
    if (key !== 'expect') return [key, options[key]];
    return [key, command === GEMINI_RECONCILE ? integer(options[key], 'claim version', 2) : true];
  });
}

/**
 * Compare the command and its options without caller or database details. Other commands let the
 * expected version advance while the same mutation is approved. A Gemini reconciliation approves one claim version.
 */
function meaning(argv: string[], read: ReadArgv): string | null {
  try {
    const { v, positionals } = read(argv);
    return JSON.stringify([positionals, approvalFlags(v, positionals.slice(0, 2).join(' '))]);
  } catch { return null; }
}

/** The sassato commands in a text, each with what it does. One for another database or workspace is not one of them.
 * `places` is given each one's place among the text's commands, counted from 1. */
function sassatoCommands(s: Store, source: string, read: ReadArgv, origin: string, places?: Map<string, number>): Map<string | null, string[]> {
  const here = s.get('SELECT name FROM workspaces WHERE id=?', s.ws)!.name, found = new Map<string | null, string[]>();
  // Non-command text in a question grants nothing. Every part of --approves
  // must be readable, including a shell expression next to a valid command.
  for (const [at, [program, ...argv]] of shellCommands(source, () => found.set(null, [])).entries()) {
    if (program !== 'sas' && program !== 'sassato') { found.set(null, argv); continue; }
    const does = meaning(argv, read);
    check(does !== null, `This build cannot read a Sassato command ${origin}. Check command and flag support before recording approval.`, 4);
    const v = read(argv).v;
    const key = v.db === undefined && (v.workspace === undefined || v.workspace === here) ? does : null;
    if (key !== null) places?.set(key, at + 1);
    found.set(key, argv);
  }
  return found;
}

const oneLine = (value: unknown): string => String(value).replace(/\s+/g, ' ').trim();

/**
 * What an answer approves (T3751): the relay states it with --approves while it records the answer, and it is kept as an
 * event of the same transaction. Nothing is concluded from the words, from a question's text or from a link made later.
 * Everything is checked here, before the answer is written; the function returned writes the event after it.
 */
export function answerApproval(s: Store, question: string, words: string, said: string | undefined, approves: string, read: ReadArgv): () => void {
  const human = s.requireHuman(true), relay = s.relay;
  check(relay, 'Only a named relay in its own session may record what an answer approves', 3);
  check(/^H[1-9][0-9]{0,11}$/.test(question), '--approves goes with one question, by its H number');
  check(said !== undefined && /^#?[1-9][0-9]{0,11}$/.test(said.trim()), '--approves needs --said N: the one message that answers the question');
  const asked = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, Number(question.slice(1)));
  check(asked, 'Question not found in this workspace', 3);
  const entry = s.get('SELECT * FROM said WHERE workspace_id=? AND id=?', s.ws, Number(said.trim().replace('#', '')));
  check(entry && permitsSaidLink(entry) && entry.human === human && entry.relayed_by === relay && entry.from_hook === 1 && entry.removed_at === null, '--approves needs an unremoved chat-hook entry of this human and this relay', 3);
  check(Date.parse(asked.created_at) <= Date.parse(entry.said_at), `${question} was asked after entry #${entry.id} was written, so that message cannot approve its command`, 4);
  const whole = oneLine(entry.text), given = oneLine(words);
  check(whole && given.startsWith(whole) && /^( ?-- meaning:.*)?$/.test(given.slice(whole.length)), `With --approves the answer is the whole message #${entry.id}, unchanged; only "-- meaning: …" may follow it`, 4);
  check(asked.command, `${question} was asked without --command, so it approves no command of its own`, 4);
  const named = sassatoCommands(s, asked.command, read, `recorded on ${question} with --command`);
  const wanted = sassatoCommands(s, approves, read, 'given with --approves');
  check(wanted.size && [...wanted.keys()].every(does => does !== null && named.has(does)), `--approves takes only commands that ${question} named with --command. The supplied commands do not match`, 4);
  const commands = [...wanted.values()];
  safe(commands);
  return () => s.event('question', question, 'approves', { entry: Number(entry.id), human, relay, commands });
}

/** What a relay is told after recording an answer that approves fewer commands than its question named (T6226). */
export function unapprovedCommands(s: Store, question: string, approves: string | undefined, read: ReadArgv): string[] {
  const asked = s.relay ? s.get('SELECT command FROM questions WHERE workspace_id=? AND id=?', s.ws, Number(question.slice(1))) : undefined;
  if (!asked?.command) return [];
  try {
    const given = approves === undefined ? new Map() : sassatoCommands(s, approves, read, 'given with --approves');
    // Its place among the question's commands, as two that differ only in a value read the same without it.
    const places = new Map<string, number>(), total = shellCommands(asked.command).length;
    const left = [...sassatoCommands(s, asked.command, read, `recorded on ${question}`, places)].filter(([does]) => does !== null && !given.has(does))
      .map(([does, argv]) => `command ${places.get(does!)} of ${total}, ${argv.slice(0, 3).join(' ')}`);
    return left.length ? [`${question} named ${left.length === 1 ? 'a command' : `${left.length} commands`} this answer does not approve (${left.join('; ')}). It cannot be added now. For a yes, give --approves for each as the answer is recorded.`] : [];
  } catch { return []; }
}

/** The commands an answer approves through this very entry; none when the answer did not say so as it was recorded. */
function approvedCommands(s: Store, question: string, entry: Row, read: ReadArgv): Map<string | null, string[]> {
  const row = s.get(`SELECT detail FROM events WHERE workspace_id=? AND entity='question' AND entity_id=? AND action='approves'
    AND json_extract(detail,'$.entry')=? AND json_extract(detail,'$.human')=? AND json_extract(detail,'$.relay')=?`, s.ws, question, entry.id, entry.human, entry.relayed_by);
  return new Map((row ? JSON.parse(row.detail).commands as string[][] : []).map(argv => [meaning(argv, read), argv]));
}

function approvalRows(s: Store, reference: string): Row[] {
  if (/^#?[1-9][0-9]{0,11}$/.test(reference)) {
    return s.all('SELECT * FROM said WHERE workspace_id=? AND id=?', s.ws, Number(reference.replace(/^#/, '')));
  }
  const parsed = /^(([HF])([1-9][0-9]{0,11}))(?:#([1-9][0-9]{0,11}))?$/.exec(reference);
  check(parsed, 'Use --approved-by-human with a said entry number, a linked H/F reference, or both (H509#377)');
  const [, ref, kind, number, only] = parsed;
  // An answer or fact is a lookup only. The underlying hook entry gives the attestation.
  return s.all(`SELECT said.* FROM said JOIN said_links l ON l.said_id=said.id AND l.workspace_id=said.workspace_id
    WHERE l.workspace_id=? AND l.ref=? AND ${kind === 'H'
      ? "l.kind='question' AND EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=l.workspace_id AND q.id=? AND q.status='answered' AND q.answered_by=said.human)"
      : "l.kind='fact' AND EXISTS (SELECT 1 FROM facts f WHERE f.workspace_id=l.workspace_id AND f.id=? AND f.version=l.fact_version)"}`, s.ws, ref, Number(number)).filter(entry => only === undefined || entry.id === Number(only));
}

/** Reserve the attestation before running a command, even when the command performs I/O outside SQLite. */
export function beginRelayAction(s: Store, reference: string, command: Command, session: string | undefined, read: ReadArgv, binding?: string): number {
  const approval = s.tx(() => {
    const human = s.requireHuman(true), relay = s.relay;
    check(relay && relay === session, 'Only a named relay in its own session may use a recorded approval', 3);
    const role = s.role(relay);
    check(role.kind === 'agent' && !role.viewer
      && (workspaceSettings(s).human_relays[human] ?? []).includes(relay), 'Only a named relay in its own session may use a recorded approval', 3);
    const at = now(), invoked = Date.parse(at);
    const fresh = (date: string): boolean => {
      const age = invoked - Date.parse(date);
      return age >= 0 && age <= DAY;
    };
    const entries = approvalRows(s, reference).filter(entry => permitsSaidLink(entry) && entry.human === human && entry.relayed_by === relay
      && entry.from_hook === 1 && entry.removed_at === null && fresh(entry.said_at) && fresh(entry.recorded_at));
    check(entries.length, 'Approval must be a recent, unremoved chat-hook entry for this human and relay', 3);
    check(entries.length === 1, 'The reference matches several approval entries; give the exact said entry number, with the question when it names the command (H509#377)', 3);
    const entry = entries[0];
    const { target, stop } = commandTarget(s, command);
    const flags = approvalFlags(command.options, command.name);
    const action = JSON.stringify([process.cwd(), command.name, target === null ? command.args : [], flags]);
    const words = String(entry.text);
    // T3751: an answer that says it approves commands approves each of them once, whatever else its message approved.
    const question = /^H[0-9]+/.exec(reference)?.[0];
    const covered = question ? approvedCommands(s, question, entry, read) : new Map<string | null, string[]>(), does = meaning(command.argv, read);
    if (command.name === 'grant issue') {
      check(question && does && covered.size === 1 && covered.has(does),
        'Issuing a standing grant through a relay requires the exact preview issue command approved on its question and answer', 4);
      check(!s.get('SELECT 1 FROM relay_actions WHERE entry=?', entry.id), 'Issuing a standing grant needs an unused approval entry', 4);
    }
    if (command.name === GEMINI_RECONCILE) {
      check(question && does && covered.has(does),
        'Reconciling a Gemini claim through a relay requires the exact command approved on its question and answer', 4);
    }
    if (command.name === 'supervise rebind-checkout') {
      check(question && does && covered.has(does),
        'Rebinding through a relay requires the exact command approved on its question and answer', 4);
    }
    if (command.name === 'tier-batch') {
      // A batch needs a dedicated, unused message and a single explicit command
      // on both the question and its answer. A bare entry or a later link cannot bind a list.
      const asked = question && s.get('SELECT command FROM questions WHERE workspace_id=? AND id=?', s.ws, Number(question.slice(1)));
      const approved = does && covered.get(does);
      check(binding && asked && asked.command === binding && covered.size === 1 && approved
        && JSON.stringify(approved) === JSON.stringify(binding.split(' ').slice(1)),
        'A tier batch needs the exact preview command on its question and answer', 4);
      check(!s.get('SELECT 1 FROM relay_actions WHERE entry=?', entry.id), 'A tier batch needs an unused approval entry', 4);
    }
    if (covered.size) {
      check(does !== null && covered.has(does), `The answer to ${question} approves another command. Check the recorded command or ask again with ask-human --command`, 4);
      const before = s.all("SELECT command,exit_code FROM relay_actions WHERE workspace_id=? AND (entry=? OR json_extract(action,'$[4]')=?)", s.ws, entry.id, question!);
      // An earlier command that cannot be read, or whose outcome is not recorded, may have done the same.
      check(before.every(previous => { const did = meaning(JSON.parse(previous.command), read); return did !== null && (did !== does || previous.exit_code !== null && previous.exit_code !== 0); }),
        `This command has already been run on his answer to ${question} or on the same message (#${entry.id})`, 4);
    }
    const named = new Set(words.match(/[\p{L}\p{M}\p{N}_-]+/gu) ?? []);
    const attempts = s.all('SELECT action,target,exit_code FROM relay_actions WHERE entry=?', entry.id);
    const reusable = attempts.every(previous => {
      if (previous.exit_code === null || previous.action !== action) return false;
      if (previous.target === target) return previous.exit_code !== 0;
      return target !== null && previous.target !== null && named.has(target) && named.has(previous.target);
    });
    check(covered.size > 0 || reusable, `Said entry #${entry.id} has already been used for an action. A question it answered has its own approval when the answer was recorded with --approves: use its H number`, 4);
    safe(command.argv);
    const attempt = s.run(`INSERT INTO relay_actions(entry,workspace_id,human,relay,command,action,target,invoked_at)
      VALUES(?,?,?,?,?,?,?,?)`, entry.id, s.ws, human, relay, JSON.stringify(command.argv), covered.size ? JSON.stringify([...JSON.parse(action), question]) : action, target, at);
    return { id: Number(attempt.lastInsertRowid), workspace: s.ws, human, relay, entry: Number(entry.id), words, stop,
      question: covered.size ? question : undefined };
  });
  s.relayApproval = approval;
  return approval.id;
}

export function endRelayAction(s: Store, attempt: number, status: number): void {
  s.run('UPDATE relay_actions SET finished_at=?,exit_code=? WHERE id=?', now(), status, attempt);
}

export function relayActions(s: Store, limit = 50): Row[] {
  const human = s.requireHuman();
  return s.all(`SELECT a.entry,a.relay,a.command,a.invoked_at,a.finished_at,a.exit_code,said.text AS words,json_extract(a.action,'$[4]') AS question
    FROM relay_actions a JOIN said ON said.id=a.entry WHERE a.workspace_id=? AND a.human=?
    ORDER BY a.invoked_at DESC,a.id DESC LIMIT ?`, s.ws, human, integer(limit, 'limit', 1, 1000))
    .map(row => ({ ...row, command: ['sassato', ...JSON.parse(row.command)] }));
}

export function renderRelayActions(rows: Row[]): string {
  if (!rows.length) return 'No relayed actions.';
  return rows.map(row => `${row.invoked_at} · ${row.relay} · #${row.entry}${row.question ? ` (${row.question})` : ''} · ${row.finished_at === null ? 'outcome unrecorded' : `exit ${row.exit_code}`}\n`
    + `  Command ${JSON.stringify(row.command)}\n  Words ${JSON.stringify(row.words)}`).join('\n');
}
