// 'said replies --from-transcript FILE': the replies to entries from before the turn-end hook kept them (T3649), read
// from a Claude Code transcript, which is opened for reading only. It is run by hand, once per chat, a dry run first.
// An entry is matched by its exact words within two minutes of its time, one to one, and gets the final answer of that
// very turn. Anything less certain is counted and left. The output has numbers, never words.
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

async function turnsOf(file: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  for await (const line of createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })) {
    if (!/"type":"(?:user|assistant|attachment)"/.test(line)) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.isSidechain || typeof row.sessionId !== 'string') continue;
    let turn = turns.at(-1);
    if (row.type === 'user' && typeof row.promptId === 'string') {
      if (!turn || turn.prompt !== row.promptId || turn.session !== row.sessionId) turns.push(turn = { session: row.sessionId, prompt: row.promptId, typed: [] });
      // Not typed by a human: a schedule or a command (meta), a notice (origin), a tool's result (no text).
      const text = words(row.message?.content);
      if (text && !row.isMeta && !row.isCompactSummary && (!row.origin || row.origin.kind === 'human')) turn.typed.push({ text, at: Date.parse(row.timestamp) });
    } else if (!turn || turn.session !== row.sessionId) continue;
    else if (row.type === 'attachment' && row.attachment?.type === 'queued_command' && row.attachment.commandMode === 'prompt') {
      // Typed while the turn ran.
      const text = words(row.attachment.prompt);
      if (text && (!row.attachment.origin || row.attachment.origin.kind === 'human')) turn.typed.push({ text, at: Date.parse(row.attachment.timestamp ?? row.timestamp) });
    } else if (row.type === 'assistant') {
      const text = words(row.message?.content), id = String(row.message?.id);
      // A turn that was cut short ends in no final answer, and what came before one is not it.
      if (row.message?.stop_reason !== 'end_turn') turn.answer = undefined;
      else if (text) turn.answer = turn.answer?.id === id ? { ...turn.answer, text: `${turn.answer.text}\n\n${text}` } : { id, text, at: row.timestamp };
    }
  }
  return turns;
}

export async function backfillReplies(s: Store, options: { file?: string; role?: string; dryRun?: boolean }): Promise<Row> {
  check(options.file, 'Name the transcript: --from-transcript FILE');
  const session = ownRole(s), actor = s.requireActor(), role = options.role === undefined ? session ?? '' : name(options.role);
  check(role, 'Name the role whose chat the transcript is: --role ROLE');
  // A role reads its own chat; another's only a human, or the session that relays for one.
  check(session === role || s.role(actor).kind === 'human' && (session === undefined || (workspaceSettings(s).human_relays[actor] ?? []).includes(session)), 'Only a human, or their relay, fills in another role\'s replies', 3);
  check(s.role(role).kind !== 'human' && relaysSaid(s, role), `${role} is not a role whose chat is recorded`, 3);
  check(statSync(options.file, { throwIfNoEntry: false })?.isFile(), 'There is no such transcript', 3);
  const turns = await turnsOf(options.file), fill = () => {
    const entries = s.all(`SELECT id,said_at,text FROM said WHERE workspace_id=? AND relayed_by=? AND removed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM said_reply_links l WHERE l.said_id=said.id) ORDER BY id`, s.ws, role).map((row) => ({ id: Number(row.id), at: Date.parse(String(row.said_at)), text: String(row.text).trim() }));
    const fits = new Map(entries.map((entry) => [entry.id, turns.flatMap((turn) => turn.typed.filter((typed) => typed.text.trim() === entry.text && Math.abs(typed.at - entry.at) <= NEAR_MS).map((typed) => ({ turn, typed })))]));
    const claims = new Map<object, number>();
    for (const found of fits.values()) for (const { typed } of found) claims.set(typed, (claims.get(typed) ?? 0) + 1);
    const out = { matched: [] as number[], withheld: [] as number[], ambiguous: [] as number[], no_answer: [] as number[], not_found: 0 }, stored = new Map<Turn, number>();
    for (const entry of entries) {
      const found = fits.get(entry.id)!;
      if (!found.length) { out.not_found++; continue; }
      if (found.length > 1 || claims.get(found[0].typed) !== 1) { out.ambiguous.push(entry.id); continue; }
      const { turn } = found[0];
      if (!turn.answer) { out.no_answer.push(entry.id); continue; }
      const hidden = mayHoldSecret(turn.answer.text);
      (hidden ? out.withheld : out.matched).push(entry.id);
      if (options.dryRun) continue;
      if (!stored.has(turn)) stored.set(turn, s.run('INSERT INTO said_replies(workspace_id,role,session,prompt,replied_at,recorded_at,source,state,text) VALUES(?,?,?,?,?,?,?,?,?)',
        s.ws, role, turn.session, turn.prompt, new Date(turn.answer.at).toISOString(), now(), 'transcript', hidden ? 'withheld' : 'kept', hidden ? null : turn.answer.text).lastInsertRowid);
      s.run('INSERT INTO said_reply_links(said_id,reply_id,workspace_id,linked_by,linked_at) VALUES(?,?,?,?,?)', entry.id, stored.get(turn)!, s.ws, actor, now());
    }
    return { role, dry_run: options.dryRun === true, ...out } as unknown as Row;
  };
  return options.dryRun ? s.snapshot(fill) : s.tx(fill);
}

export function renderBackfill(result: Row): string {
  const list = (value: unknown) => { const ids = value as number[]; return ids.length ? `${ids.length} (${ids.join(', ')})` : '0'; };
  return [`${result.dry_run ? 'Would add' : 'Added'} the reply to ${list(result.matched)} entries of ${result.role}'s chat.`, `Withheld, may hold a secret: ${list(result.withheld)}.`,
    `Left, the match is not certain: ${list(result.ambiguous)}.`, `Left, the turn had no final answer: ${list(result.no_answer)}.`, `Not in this transcript: ${result.not_found}.`].join('\n');
}
