// T4624. Which Claude model, advisor and effort a launch really asks for, and where each comes from, so a dry
// run shows it and a launch never leaves the choice to Claude Code. A family word ('opus') or no model at
// all lets the CLI pick the version, and nobody can tell which ran: such a role is refused, never let through.
import { check } from './errors.js';

/**
 * A full Claude model id: claude-opus-5-6, a dated snapshot (claude-sonnet-4-5-20250929, claude-opus-4-20250514),
 * each with the long-context suffix [1m] or without it.
 */
export const CLAUDE_MODEL_ID = /^claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?(?:\[1m\])?$/;

export interface Effective {
  model: { value: string | null; source: 'role' | 'none' };
  advisor: { value: string | null; source: 'workspace setting' | 'none' };
  effort: { value: string | null; source: 'role' | 'Claude Code default' };
  /** What keeps a launch from asking for one known model; empty when nothing does. */
  problems: string[];
}

/** The full id a family word stands for now (F731: the 5.6 models), said in a refusal as the value to set. */
const CURRENT: Record<string, string> = { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
/** The value to set: a family word's current id, its [1m] kept ('sonnet[1m]' is claude-sonnet-5-6[1m]). */
const expected = (value: string | null, fallback: string) => {
  const [, family = '', long = ''] = /^([a-z]+)(\[1m\])?$/i.exec(value ?? '') ?? [];
  const id = Object.hasOwn(CURRENT, family.toLowerCase()) ? CURRENT[family.toLowerCase()] : undefined;
  return id ? id + long.toLowerCase() : fallback;
};

export function effectiveClaude(role: string, config: { model?: unknown; reasoning_effort?: unknown }, advisor: string | null): Effective {
  const model = typeof config.model === 'string' && config.model ? config.model : null;
  const effort = typeof config.reasoning_effort === 'string' && config.reasoning_effort ? config.reasoning_effort : null;
  const problems: string[] = [];
  // Each refusal names the role, the field, what it holds and the exact value to set (Fable, M20418).
  if (!model || !CLAUDE_MODEL_ID.test(model)) {
    const want = expected(model, 'claude-opus-5-6');
    problems.push(`${role}: model is ${model ? `"${model}"` : 'not set'}, so Claude Code would pick the version; expected a full model id such as ${want} (role set ${role} --model ${want}).`);
  }
  if (advisor && !CLAUDE_MODEL_ID.test(advisor)) {
    const want = expected(advisor, 'claude-opus-5-6');
    problems.push(`${role}: advisor is "${advisor}", so Claude Code would pick the version; expected a full model id such as ${want} (role set ${role} --advisor ${want}).`);
  }
  return {
    model: { value: model, source: model ? 'role' : 'none' },
    advisor: { value: advisor, source: advisor ? 'workspace setting' : 'none' },
    effort: { value: effort, source: effort ? 'role' : 'Claude Code default' },
    problems,
  };
}

/**
 * The newer options a launch passes that this Claude Code does not declare in its help: none may be dropped silently.
 * Only a declaration counts (a line that starts with the option, after a short form), never a mention in prose;
 * colour codes are taken out first.
 */
export function unsupportedOptions(help: string, args: readonly string[]): string[] {
  const plain = help.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  return ['--advisor', '--effort'].filter(option =>
    args.includes(option) && !new RegExp(`^\\s*(?:-[A-Za-z],\\s*)?${option}(?:[=[<]|,[ \\t]*-[A-Za-z](?=[ \\t]|$)| [<[]| {2,}|$)`, 'm').test(plain));
}

export function checkClaudeOptions(help: string, args: readonly string[]): void {
  const missing = unsupportedOptions(help, args);
  check(!missing.length, `This Claude Code does not take ${missing.join(', ')}; the launch would not run the model asked for. Update Claude Code or clear the setting.`, 3);
}
