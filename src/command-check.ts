import { shellCommands } from './relay-approval.js';

/**
 * What a command written into a question (ask-human --command) needs before it can run (T4317): its words and options are
 * read by the CLI's own parser, its flags must apply to it, and what its case refuses without is listed here. A question
 * whose command fails for want of a note or a reason is answered yes and then cannot be carried out as written.
 * test/command-check.test.mjs runs every entry through the real CLI, so a changed requirement shows there.
 */
/** words: what it takes in order; text: the last of them is the rest of the line, which the CLI joins and the command refuses when it is blank (the same for a required flag's text). */
export interface Needs { words: string[]; text?: boolean; flags?: string[] }
const NOTE: Needs = { words: ['task', 'note'], text: true };
export const COMMAND_NEEDS: Record<string, Needs> = {
  take: { words: ['task'] }, drop: NOTE, release: NOTE, reopen: NOTE, note: NOTE, submit: NOTE,
  resolve: { words: ['blocker', 'resolution'], text: true }, handoff: { words: ['task', 'role', 'summary'], text: true }, send: { words: ['recipient', 'message'], text: true },
  'fact set': { words: ['key', 'fact'], text: true, flags: ['source'] }, 'supervise retire': { words: ['role'], flags: ['reason'] },
  'supervise withdraw': { words: ['role'], flags: ['reason'] }, 'supervise unblock': { words: ['role'], flags: ['reason'] },
};

export interface CommandReader {
  read: (argv: string[]) => { v: Record<string, string | boolean | undefined>; positionals: string[] };
  split: (positionals: string[]) => { command: string; rest: string[] };
  allowed: Record<string, string[]>;
  global: string[];
}

// Only known command and option names may appear in a diagnostic. Parser
// exceptions can include the entire argument, including a value after '='.
export function commandProblem({ v, positionals }: ReturnType<CommandReader['read']>, reader: CommandReader): string | undefined {
  if (!positionals.length) return 'missing command';
  const { command, rest } = reader.split(positionals);
  if (!Object.hasOwn(reader.allowed, command)) return 'unknown command in this build';
  const stray = Object.keys(v).filter(key => !reader.global.includes(key) && !reader.allowed[command].includes(key));
  if (stray.length) return `--${stray.join(', --')} does not apply to ${command}`;
  const needs = COMMAND_NEEDS[command];
  if (!needs) return;
  const last = needs.words.length - 1, empty = needs.text && rest.length >= needs.words.length && rest.slice(last).join(' ').trim().length === 0;
  const missing = [...needs.words.slice(empty ? last : rest.length), ...(needs.flags ?? []).filter(flag => typeof v[flag] !== 'string' || v[flag].trim() === '').map(flag => `--${flag}`)];
  if (missing.length) return `${command} also needs its ${missing.join(' and ')}`;
}

/** What would stop each sassato command in the text from running as written; empty when nothing does. */
export function commandProblems(source: string, reader: CommandReader): string[] {
  const problems: string[] = [];
  for (const [index, [program, ...argv]] of shellCommands(source).entries()) {
    if (program !== 'sas' && program !== 'sassato') continue;
    const label = `Command ${index + 1}`;
    try {
      const parsed = reader.read(argv);
      if (!parsed.positionals.length) continue;
      const problem = commandProblem(parsed, reader);
      if (problem) problems.push(`${label}: ${problem}`);
    } catch { problems.push(`${label}: this build cannot read the command options. Check for unsupported flags or missing values`); }
  }
  return problems;
}
