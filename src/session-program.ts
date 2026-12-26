import type { Effective } from './claude-model.js';

export interface RoleSettings { model?: unknown; reasoning_effort?: unknown; permission_mode?: unknown; sandbox_mode?: unknown; approval_policy?: unknown }
export type OptionKey = 'permission_mode' | 'sandbox_mode' | 'approval_policy';

/** The model and effort recorded beside a configuration's arguments. */
export interface MadeWith { model?: unknown; effort?: unknown }

/** The program a provider's sessions run in: how to start one, and what it can do. The rules ask this and never which provider it is. */
export interface SessionProgram {
  title: string;
  /** What its own sessions know it as; the title unless given. */
  product?: string;
  /** Its name on PATH. */
  command: string;
  /** Other names its process can run under. */
  aliases?: readonly string[];
  efforts: readonly string[];
  /** The options of a role it takes, with their values. */
  options: Partial<Record<OptionKey, readonly string[]>>;
  /** A role can have an advisor model and an auto-compact window. */
  advisor: boolean;
  autocompact: boolean;
  /** Who waits for mail while the session is idle: the session, with a command of its own in the background, a watcher sassato runs
   * beside it, or nobody. The supervisor starts only sessions that can be woken. */
  waits: 'itself' | 'beside' | 'nobody';
  /** The arguments for a role's settings, without the prompt, which comes last. */
  args(role: string, config: RoleSettings, more: { advisor: string | null; autocompact: number | null; watched: boolean }): string[];
  /** What its session ids look like; a UUID unless given. */
  ids?: RegExp;
  /** Without it a session is always a new one. */
  resume?(session: string): string[];
  /** The arguments that give a new session its id. Without them the session is looked up by `saved`. */
  begin?(session: string): string[];
  saved?(workspace: string, role: string, cwd: string, home?: string): string | null;
  /** The arguments that hold the first words of a session; the words alone unless given. */
  prompt?(text: string): string[];
  /** The arguments with this effort in place of the one they have. `was` is the model and effort they were made with. */
  withEffort(args: string[], effort: string, was: MadeWith): string[];
  /** The arguments with a stored change in them; null takes a setting out. */
  withChange(args: string[], change: { model: string | null; effort: string | null; advisor: string | null }, was: MadeWith): string[];
  /** What the settings ask for, and why they are not enough to start on. */
  effective?(role: string, config: RoleSettings, advisor: string | null): Effective;
  /** Refuses a version sassato does not start, from what --version prints. */
  checkVersion?(output: string): unknown;
  /** Options that an older version may not have, and the check of its --help for them. */
  newerOptions?: readonly string[];
  checkOptions?(help: string, args: readonly string[]): void;
  /** What a new session is told in its environment. */
  environment?(args: readonly string[]): Record<string, string>;
  /** The version in what --version prints, and an installed file's path as [all, before, version, after]: what an update may change. */
  release?: RegExp;
  releasePath?: RegExp;
}

/** One option in recorded launch arguments, replaced in its place, added or removed. Every other argument stays. */
export function withOption(args: string[], flag: string, value: string | null, own: (value: string) => boolean = () => true): string[] {
  const out: string[] = [];
  let done = value === null;
  for (let i = 0; i < args.length; i++) {
    const paired = args[i].startsWith('--') && i + 1 < args.length && !args[i + 1].startsWith('--');
    if (paired && args[i] === flag && own(args[i + 1])) { if (!done) { out.push(flag, value!); done = true; } }
    else out.push(...args.slice(i, i + (paired ? 2 : 1)));
    if (paired) i++;
  }
  return done ? out : [flag, value!, ...out];
}
