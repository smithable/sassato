// What an extension brings for one provider. Everything sassato knows of a provider's own program is behind this.
import type { Family } from './models.js';
import type { SessionProgram } from './session-program.js';
import type { Store } from './storage.js';

export interface Provider {
  name: string;
  /** What its sessions run in. Without it a session is started by hand, and the supervisor leaves the role alone. */
  session?: SessionProgram;
  /** What its exact model names look like. */
  exact?: RegExp;
  /** The program that says how much of its limits is used, and its arguments. */
  usage?: string[];
}
/** The command line, as a command of an extension reads it. */
export interface CommandInput {
  /** The next word, which has to be there. */
  word(label: string): string;
  /** Refuses words that are left. */
  end(): void;
  text(option: string): string | undefined;
  flag(option: string): boolean;
  /** The exit code of a command that gives its result all the same. */
  exit(code: number): void;
}
export interface Command {
  options: string[];
  readonly?: boolean;
  run(s: Store, input: CommandInput): unknown;
}
/** A workspace setting of its own, by its stored name. `read` gives the value to keep, or refuses. */
export interface Setting { initial: unknown; read(value: unknown): unknown }
export interface Extension extends Provider {
  /** The provider, as roles name it; also the first word of its commands. */
  id: string;
  /** The exact name of a model of its own that a human wrote another way, in lower case; undefined for any other words. */
  modelNamed?(words: string): string | undefined;
  /** Its models in the usual list. */
  families: Record<string, Family>;
  settings?: Record<string, Setting>;
  /** By their second word. */
  commands?: Record<string, Command>;
  /** The lines of those commands in the help. */
  help?: string[];
}
