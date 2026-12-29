// T4733. Which Claude model and effort a session really ran, from the input Claude Code gives its turn-end hook
// (`model` since 2.1.345, `effort.level`), beside what its launch asked for. No transcript is read. The hook's input
// names no advisor, so nothing is said of one.
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { effortWorker, lastStepOf, levelOf, settleEffort } from './effort-change.js';
import { CLAUDE_MODEL_ID } from './claude-model.js';
import { escalateTo, workspaceSettings } from './workspace-settings.js';

const MODEL = 'SASSATO_ASKED_MODEL', EFFORT = 'SASSATO_ASKED_EFFORT', LEVEL = /^[a-z]{1,20}$/;
export interface Runs { model: string | null; effort: string | null }
export interface Ran extends Runs { /** null: the launch did not say (a session started before this, or by hand) */ asked: Runs | null; differs: string[] }

/** What a launch's final arguments ask for, told to the session in its environment. Both are always set, so none is inherited. */
export function askedEnvironment(args: readonly string[]): Record<string, string> {
  const of = (option: string) => { const at = args.indexOf(option); return at < 0 ? '' : args[at + 1] ?? ''; };
  return { [MODEL]: of('--model'), [EFFORT]: of('--effort') };
}

/** The same model: the long-context suffix and a snapshot's date name no other one. */
const bare = (model: string) => model.replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');

/** What the turn-end hook's input says ran; undefined for any other input, a subagent's included. */
export function ranOf(raw: string): (Runs & { session: string }) | undefined {
  let hook: Row;
  try { hook = JSON.parse(raw); } catch { return undefined; }
  if (hook?.hook_event_name !== 'Stop' || hook.agent_id || typeof hook.session_id !== 'string') return undefined;
  const model = typeof hook.model === 'string' && CLAUDE_MODEL_ID.test(hook.model) ? hook.model : null;
  const effort = typeof hook.effort?.level === 'string' && LEVEL.test(hook.effort.level) ? hook.effort.level : null;
  return model || effort ? { session: hook.session_id, model, effort } : undefined;
}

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
 * script's own `claude`) has another session id and is never taken for it. A difference from what was asked goes
 * once, in ordinary mail, to the role told of what goes wrong.
 */
export function recordRan(s: Store, raw: string, env: NodeJS.ProcessEnv = process.env): Ran | undefined {
  const now = ranOf(raw), role = s.requireActor();
  if (!now) return undefined;
  return s.tx(() => {
    const row = s.get("SELECT id FROM sessions WHERE workspace_id=? AND role=? AND provider='claude' AND external_id=? AND ended_at IS NULL", s.ws, role, now.session);
    if (!row) return undefined;
    // T6227: what the supervisor has changed since the launch is what is asked for now.
    settleEffort(s, role, now.effort);
    const worker = effortWorker(s, role), changed = worker && lastStepOf(s, role, worker) ? levelOf(s, role, worker) : null;
    const asked = env[MODEL] === undefined ? null : { model: env[MODEL] || null, effort: changed ?? (env[EFFORT] || null) };
    const differs: string[] = [];
    if (asked?.model && now.model && bare(asked.model) !== bare(now.model)) differs.push(`model ${now.model}, asked ${asked.model}`);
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
