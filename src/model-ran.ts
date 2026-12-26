// T4733. Which model and effort a session really ran, from the input its program gives its turn-end hook, beside what its
// launch asked for. No transcript is read. The hook's input names no advisor, so nothing is said of one.
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import type { Runs } from './session-program.js';
import { escalateTo, programFor, workspaceSettings } from './workspace-settings.js';

export interface Ran extends Runs { /** null: the launch did not say (a session started before this, or by hand) */ asked: Runs | null; differs: string[] }

const last = (s: Store, id: number): Ran | undefined => {
  const row = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action='ran' ORDER BY id DESC LIMIT 1", s.ws, `S${id}`);
  if (!row) return undefined;
  const { model, effort, asked, differs } = JSON.parse(String(row.detail));
  return { model, effort, asked, differs };
};
/** What a registered session last said it ran, for `sassato sessions`. */
export const ranBy = last;

/**
 * Keeps what the actor's registered session ran, when it changed. Another conversation under the same role (a review
 * script's own session) has another session id and is never taken for it. A difference from what was asked goes
 * once, in ordinary mail, to the role told of what goes wrong.
 */
export function recordRan(s: Store, raw: string, env: NodeJS.ProcessEnv = process.env): Ran | undefined {
  const role = s.requireActor(), { provider } = s.role(role), program = programFor(s, provider), now = program?.ran?.(raw);
  if (!program || !now) return undefined;
  return s.tx(() => {
    const row = s.get("SELECT id FROM sessions WHERE workspace_id=? AND role=? AND provider=? AND external_id=? AND ended_at IS NULL", s.ws, role, provider, now.session);
    if (!row) return undefined;
    const asked = program.asked?.(env) ?? null, same = program.sameModel ?? Object.is;
    const differs: string[] = [];
    if (asked?.model && now.model && !same(asked.model, now.model)) differs.push(`model ${now.model}, asked ${asked.model}`);
    if (asked?.effort && now.effort && asked.effort !== now.effort) differs.push(`effort ${now.effort}, asked ${asked.effort}`);
    const ran: Ran = { model: now.model, effort: now.effort, asked, differs }, id = Number(row.id);
    if (JSON.stringify(last(s, id)) === JSON.stringify(ran)) return ran;
    const told = differs.length && s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action='ran' AND json_extract(detail,'$.differs')=json(?)", s.ws, `S${id}`, JSON.stringify(differs));
    s.event('session', `S${id}`, 'ran', { role, ...ran });
    const to = differs.length && !told ? escalateTo(workspaceSettings(s), role) : undefined;
    // Marked like a watcher's mail: it is not the role's own work.
    if (to && to !== role) send(s, [to], `${role} (S${id}) does not run what its launch asked for: ${differs.join('; ')}.`, { watcher: true });
    return ran;
  });
}

/** The hook's input, or '' when none comes: `free` run by hand in a shell whose stdin stays open must not wait for it. */
export async function hookInput(input: NodeJS.ReadStream = process.stdin, waitMs = 1000, limit = 8_000_000): Promise<string> {
  if (input.isTTY) return '';
  const parts: Buffer[] = []; let size = 0;
  const timer = setTimeout(() => input.destroy(), waitMs);
  try {
    for await (const part of input) { const b = Buffer.from(part); size += b.length; if (size > limit) return ''; parts.push(b); }
    return Buffer.concat(parts).toString('utf8');
  } catch { return ''; } finally { clearTimeout(timer); input.destroy(); }
}
