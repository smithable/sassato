// Claude Code as a session program.
import { type SessionProgram, withOption } from '../../session-program.js';
import { checkClaudeOptions, CLAUDE_MODEL_ID, effectiveClaude } from './model.js';

export const ASKED_MODEL = 'SASSATO_ASKED_MODEL', ASKED_EFFORT = 'SASSATO_ASKED_EFFORT';
/** What a launch's final arguments ask for, told to the session in its environment. Both are always set, so none is inherited. */
export function askedEnvironment(args: readonly string[]): Record<string, string> {
  const of = (option: string) => { const at = args.indexOf(option); return at < 0 ? '' : args[at + 1] ?? ''; };
  return { [ASKED_MODEL]: of('--model'), [ASKED_EFFORT]: of('--effort') };
}

const LEVEL = /^[a-z]{1,20}$/;
/** What the turn-end hook's input says ran (`model` since 2.1.345, `effort.level`); undefined for any other input, a subagent's included. */
export function ranOf(raw: string): { session: string; model: string | null; effort: string | null } | undefined {
  let hook;
  try { hook = JSON.parse(raw); } catch { return undefined; }
  if (hook?.hook_event_name !== 'Stop' || hook.agent_id || typeof hook.session_id !== 'string') return undefined;
  const model = typeof hook.model === 'string' && CLAUDE_MODEL_ID.test(hook.model) ? hook.model : null;
  const effort = typeof hook.effort?.level === 'string' && LEVEL.test(hook.effort.level) ? hook.effort.level : null;
  return model || effort ? { session: hook.session_id, model, effort } : undefined;
}
/** The same model: the long-context suffix and a snapshot's date name no other one. */
const bare = (model: string) => model.replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');

export const claudeSession: SessionProgram = {
  title: 'Claude', product: 'Claude Code', command: 'claude',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  options: { permission_mode: ['manual', 'default', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'plan'] },
  advisor: true, autocompact: true, waits: 'itself',
  args: (role, config, { advisor, autocompact }) => [
    ...(config.model ? ['--model', String(config.model)] : []),
    // T2613: the session is named by its role, so it is found by that name over Remote Control.
    '--name', role,
    ...(advisor ? ['--advisor', advisor] : []),
    ...(config.reasoning_effort ? ['--effort', String(config.reasoning_effort)] : []),
    ...(config.permission_mode ? ['--permission-mode', String(config.permission_mode)] : []),
    ...(autocompact ? ['--autocompact', String(autocompact)] : []),
  ],
  resume: (session) => ['--resume', session],
  begin: (session) => ['--session-id', session],
  withEffort(args, effort) {
    const at = args.indexOf('--effort');
    return at >= 0 ? [...args.slice(0, at), '--effort', effort, ...args.slice(at + 2)] : [...args, '--effort', effort];
  },
  withChange: (args, { model, effort, advisor }) => withOption(withOption(withOption(args, '--model', model), '--advisor', advisor), '--effort', effort),
  effective: effectiveClaude,
  // --effort only: Claude Code 2.1.355 takes --advisor without listing it in its help, so the help cannot show it (T4624).
  newerOptions: ['--effort'],
  checkOptions: checkClaudeOptions,
  environment: askedEnvironment,
  asked: (env) => env[ASKED_MODEL] === undefined ? null : { model: env[ASKED_MODEL] || null, effort: env[ASKED_EFFORT] || null },
  ran: ranOf,
  notTyped: /^\s*(<task-notification>|<system-reminder|<agent-message|<cross-session-message|\[SYSTEM NOTIFICATION|Another Claude session sent a message|This session is being continued from a previous conversation|The user hasn't heard from you)/,
  turns: async (file) => (await import('./transcript.js')).turnsOf(file),
  sameModel: (one, other) => bare(one) === bare(other),
  release: /^(\d{1,9}(?:\.\d{1,9}){1,5})(?: \(Claude Code\))?$/,
  releasePath: /^(.*\/claude\/versions\/)([^/]+)()$/,
};
