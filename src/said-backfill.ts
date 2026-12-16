// 'said replies --from-transcript FILE': the replies to entries from before the turn-end hook kept them (T3649), read
// from a Claude Code transcript, which is opened for reading only. It is run by hand, once per chat, a dry run first.
// An entry is matched by its session and turn, or, from before those were kept, by its exact words within two minutes of
// its time, one to one; it gets the final answer of that very turn. Anything less certain is counted and left. The output has numbers, never words.
import { createReadStream, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Row, Store } from './storage.js';
import { check, name, now } from './errors.js';
import { ownRole, relaysSaid } from './said.js';
import { mayHoldSecret } from './withhold.js';
import { workspaceSettings } from './workspace-settings.js';

const NEAR_MS = 120_000;

interface Turn { session: string; prompt: string; typed: { text: string; at: number }[]; answer?: { id: string; text: string; at: string } }

const words = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => (part as Row)?.type === 'text').map((part) => String((part as Row).text)).join('\n') : '';

/** A row belongs to a turn only by the ids it carries, or by following one that does with nothing uncertain between. */
async function turnsOf(file: string): Promise<Turn[]> {
  const turns = new Map<string, Turn>();
  let turn: Turn | undefined;
  for await (const line of createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { /* as below */ }
    // What cannot be read may have been a message: what follows is no longer known to be this turn's.
    if (!row || typeof row !== 'object' || typeof row.type !== 'string') { turn = undefined; continue; }
    if (row.isSidechain || !['user', 'assistant', 'attachment'].includes(row.type)) continue;
    const content = row.type === 'user' ? row.message?.content : undefined;
    if (row.type === 'user') {
      if (typeof row.promptId !== 'string' || typeof row.sessionId !== 'string') {
        // A tool's result belongs to the turn that runs. Anything else starts one that has no name.
        if (!Array.isArray(content) || !content.length || content.some((part) => part?.type !== 'tool_result')) turn = undefined;
        continue;
      }
      const key = JSON.stringify([row.sessionId, row.promptId]);
      if (!turns.has(key)) turns.set(key, { session: row.sessionId, prompt: row.promptId, typed: [] });
      turn = turns.get(key)!;
      // Not typed by a human: a schedule or a command (meta), a notice (origin), a tool's result (no text).
      const text = words(content);
      if (text && !row.isMeta && !row.isCompactSummary && (!row.origin || row.origin.kind === 'human')) turn.typed.push({ text, at: Date.parse(row.timestamp) });
    } else if (!turn || turn.session !== row.sessionId) turn = undefined;
    else if (row.type === 'attachment') {
      // Typed while the turn ran.
      if (row.attachment?.type !== 'queued_command' || row.attachment.commandMode !== 'prompt') continue;
      const text = words(row.attachment.prompt);
      if (text && (!row.attachment.origin || row.attachment.origin.kind === 'human')) turn.typed.push({ text, at: Date.parse(row.attachment.timestamp ?? row.timestamp) });
    } else {
      const text = words(row.message?.content), id = String(row.message?.id);
      // A turn that was cut short ends in no final answer, and what came before one is not it.
      if (row.message?.stop_reason !== 'end_turn') turn.answer = undefined;
      else if (text && !Number.isNaN(Date.parse(row.timestamp))) turn.answer = turn.answer?.id === id ? { ...turn.answer, text: `${turn.answer.text}\n\n${text}` } : { id, text, at: row.timestamp };
    }
  }
  return [...turns.values()];
}

/** Which turn each entry without a reply was typed in. One that has its turn's ids is found by them alone; only one from
 * before ids were kept is found by its exact words and time. A turn whose reply was stored or removed before is not used again. */
function place(s: Store, role: string, turns: Turn[]): { id: number; turn?: Turn; uncertain?: boolean }[] {
  const rows = s.all(`SELECT id,said_at,text,session,prompt,removed_at,EXISTS (SELECT 1 FROM said_reply_links l WHERE l.said_id=said.id) AS replied
    FROM said WHERE workspace_id=? AND relayed_by=? ORDER BY id`, s.ws, role);
  const used = new Set(s.all('SELECT prompt FROM said_replies WHERE workspace_id=? AND role=?', s.ws, role).map((row) => String(row.prompt)));
  const byIds = new Set(rows.filter((row) => row.prompt !== null).map((row) => String(row.prompt)));
  const gone = rows.filter((row) => row.removed_at !== null), near = (at: number, row: Row) => Math.abs(at - Date.parse(String(row.said_at))) <= NEAR_MS;
  const older = turns.filter((turn) => !byIds.has(turn.prompt)).flatMap((turn) => turn.typed.map((typed) => ({ turn, typed: typed as object & typeof typed })));
  // Every live entry claims what it fits, also one that has its reply, so that another with the same words does not take it.
  const fits = new Map(rows.filter((row) => row.prompt === null && row.removed_at === null).map((row) => [Number(row.id), older.filter(({ typed }) => typed.text.trim() === String(row.text).trim() && near(typed.at, row))]));
  const claims = new Map<object, number>();
  for (const found of fits.values()) for (const { typed } of found) claims.set(typed, (claims.get(typed) ?? 0) + 1);
  // A removed text may be one of this turn's, and then the answer may quote it. Its words are gone, so for a turn found by
  // words its time alone decides, also when a live entry fits the same words.
  const quotesRemoved = (turn: Turn) => gone.some((row) => row.prompt === null ? !byIds.has(turn.prompt) && turn.typed.some((typed) => near(typed.at, row)) : row.prompt === turn.prompt);
  return rows.filter((row) => row.removed_at === null && !row.replied).map((row) => {
    const id = Number(row.id), found = row.prompt !== null ? turns.filter((turn) => turn.session === row.session && turn.prompt === row.prompt).map((turn) => ({ turn, typed: turn as object }))
      : fits.get(id)!;
    if (!found.length) return { id };
    const { turn, typed } = found[0];
    return found.length > 1 || (claims.get(typed) ?? 1) !== 1 || used.has(turn.prompt) || quotesRemoved(turn) ? { id, uncertain: true } : { id, turn };
  });
}

export async function backfillReplies(s: Store, options: { file?: string; role?: string; dryRun?: boolean }): Promise<Row> {
  check(options.file, 'Name the transcript: --from-transcript FILE');
  const session = ownRole(s), actor = s.requireActor(), role = options.role === undefined ? session ?? '' : name(options.role);
  check(role, 'Name the role whose chat the transcript is: --role ROLE');
  // It reads a whole transcript: a human does it, or a session of a role a human named for it. Relaying is not enough.
  const runner = session ?? actor;
  check(session === undefined && s.role(actor).kind === 'human' || (workspaceSettings(s).said_importers ?? []).includes(runner), 'Replies are filled in by a human, or a role a human named with workspace set --said-importers', 3);
  check(s.role(role).kind !== 'human' && relaysSaid(s, role), `${role} is not a role whose chat is recorded`, 3);
  check(statSync(options.file, { throwIfNoEntry: false })?.isFile(), 'There is no such transcript', 3);
  const turns = await turnsOf(options.file), fill = () => {
    const out = { matched: [] as number[], withheld: [] as number[], uncertain: [] as number[], no_answer: [] as number[], not_found: 0 }, stored = new Map<Turn, number>();
    for (const entry of place(s, role, turns)) {
      const { turn } = entry;
      if (!turn) { if (entry.uncertain) out.uncertain.push(entry.id); else out.not_found++; continue; }
      if (!turn.answer) { out.no_answer.push(entry.id); continue; }
      const hidden = mayHoldSecret(turn.answer.text);
      (hidden ? out.withheld : out.matched).push(entry.id);
      if (options.dryRun) continue;
      if (!stored.has(turn)) stored.set(turn, s.run('INSERT INTO said_replies(workspace_id,role,session,prompt,replied_at,recorded_at,source,state,text) VALUES(?,?,?,?,?,?,?,?,?)',
        s.ws, role, turn.session, turn.prompt, new Date(turn.answer.at).toISOString(), now(), 'transcript', hidden ? 'withheld' : 'kept', hidden ? null : turn.answer.text).lastInsertRowid);
      s.run('INSERT INTO said_reply_links(said_id,reply_id,workspace_id,linked_by,linked_at) VALUES(?,?,?,?,?)', entry.id, stored.get(turn)!, s.ws, runner, now());
    }
    return { role, dry_run: options.dryRun === true, ...out } as unknown as Row;
  };
  return options.dryRun ? s.snapshot(fill) : s.tx(fill);
}

export function renderBackfill(result: Row): string {
  const list = (value: unknown) => { const ids = value as number[]; return ids.length ? `${ids.length} (${ids.join(', ')})` : '0'; };
  return [`${result.dry_run ? 'Would add' : 'Added'} the reply to ${list(result.matched)} entries of ${result.role}'s chat.`, `Withheld, may hold a secret: ${list(result.withheld)}.`,
    `Left, the match is not certain: ${list(result.uncertain)}.`, `Left, the turn had no final answer: ${list(result.no_answer)}.`, `Not in this transcript: ${result.not_found}.`].join('\n');
}
