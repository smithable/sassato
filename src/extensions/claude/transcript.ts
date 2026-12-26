// The turns of a Claude Code transcript, which is opened for reading only.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Turn } from '../../session-program.js';

const words = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => (part as { type?: unknown })?.type === 'text').map((part) => String((part as { text?: unknown }).text)).join('\n') : '';

/** A row belongs to a turn only by the ids it carries, or by following one that does with nothing uncertain between. */
export async function turnsOf(file: string): Promise<Turn[]> {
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
