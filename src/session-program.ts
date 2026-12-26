import type { ChildProcess } from 'node:child_process';
import type { Row, Store } from './storage.js';

/** What a launch really asks for, and where each comes from. */
export interface Effective {
  model: { value: string | null; source: 'role' | 'none' };
  advisor: { value: string | null; source: 'workspace setting' | 'none' };
  /** 'role', or whose default it is. */
  effort: { value: string | null; source: string };
  /** What keeps a launch from asking for one known model; empty when nothing does. */
  problems: string[];
}
export interface Runs { model: string | null; effort: string | null }
/** One turn of a saved chat: what was typed in it, and its final answer. */
export interface Turn { session: string; prompt: string; typed: { text: string; at: number }[]; answer?: { id: string; text: string; at: string } }
export interface ProcessRow { pid: number; parent: number; start: string }
export interface ProcessReads { identity(pid: number): string | null; exe(pid: number): string | undefined; args(pid: number): string[] | undefined }

export interface WatchedOptions { all?: boolean; closeStale?: boolean; dryRun?: boolean; distro?: string }
/** A generation's own pieces beside its window. The window is the generation: it runs the program with these arguments. */
export interface Generation { thread: string; server: ChildProcess; sidecar: ChildProcess; window: string[] }
/** The code that watches a session which cannot wait for mail by itself, loaded when it is needed. */
export interface Beside {
  /** Refuses a role whose window would not run with the role's settings. */
  ready(s: Store, role: string, executable: string): Promise<void>;
  /** Starts what runs beside a supervised generation, inside its unit and before it registers. */
  generation(s: Store, role: string, o: { executable: string; cwd: string; effort: string | null; directory: string; environment: Record<string, string>; log: (entry: Row) => void; base: Row }): Promise<Generation>;
  /** Starts watched sessions for a human, each in a window of its own; `launched` runs after them. */
  launch(s: Store, roles: string[], options: WatchedOptions): Promise<Row[]>;
  launched?(s: Store, rows: Row[]): void;
  watchRoles(s: Store, roles: string[]): Promise<unknown>;
  watch(s: Store, role: string, remote: string, session: string): Promise<unknown>;
  status(s: Store, role: string): unknown;
  close(s: Store, role: string, epoch: number): unknown;
}
export interface Watcher {
  /** The event its steps are logged under, and the steps that may be told to others. */
  event: string;
  steps: ReadonlySet<string>;
  /** The only reasons a watcher event carries. */
  reasons: ReadonlySet<string>;
  /** Of these processes, the ones that belong to the generation itself, given the server its bootstrap recorded. */
  own(server: { pid: number; start: string } | undefined, rows: ProcessRow[], io: ProcessReads): Set<number>;
  /** The Python file that proves the same to the process helper, which ends them (bin/attended-process.py). */
  proof: string;
  /** The conversation this process runs in. */
  thread(env: NodeJS.ProcessEnv): string | undefined;
  load(): Promise<Beside>;
}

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
  /** With `beside`: that watcher. */
  watcher?: Watcher;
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
  /** What its launch asked for, from that environment; null when the launch did not say. */
  asked?(env: NodeJS.ProcessEnv): Runs | null;
  /** What the input of its turn-end hook says ran; undefined for any other input. */
  ran?(input: string): (Runs & { session: string }) | undefined;
  sameModel?(one: string, other: string): boolean;
  /** How a prompt begins that the program submits without a human having typed it. */
  notTyped?: RegExp;
  /** The turns of a transcript it saved. */
  turns?(file: string): Promise<Turn[]>;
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
