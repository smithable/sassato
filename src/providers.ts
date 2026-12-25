import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_MODEL_ID } from './claude-model.js';
import { claudeSession } from './claude-session.js';
import { codexSession } from './codex-session.js';
import { check } from './errors.js';
import { ownSession, type OwnSession, validateSession } from './own-session.js';
import type { SessionProgram } from './session-program.js';

export interface Provider {
  name: string;
  /** What its sessions run in. Without it a session is started by hand, and the supervisor leaves the role alone. */
  session?: SessionProgram;
  /** What its exact model names look like. */
  exact?: RegExp;
  /** The program that says how much of its limits is used, and its arguments. */
  usage?: string[];
}
const shipped = (file: string): string[] => [process.execPath, fileURLToPath(new URL(`../extensions/${file}`, import.meta.url))];
export const PROVIDERS: Record<string, Provider> = {
  codex: { name: 'Codex', session: codexSession, exact: /^gpt-\d/, usage: shipped('codex-usage.mjs') },
  claude: { name: 'Claude', session: claudeSession, exact: CLAUDE_MODEL_ID, usage: shipped('claude-usage.mjs') },
  gemini: { name: 'Gemini' },
};

/** A workspace's own part. usage null: its limits are not read. */
export type ProvidersSetting = Record<string, { name?: string; usage?: string[] | null; session?: OwnSession }>;
export function mergeProviders(own: ProvidersSetting = {}): Record<string, Provider> {
  const merged = { ...PROVIDERS };
  for (const [key, given] of Object.entries(own)) {
    const { usage, ...before } = Object.hasOwn(merged, key) ? merged[key] : { name: key, usage: undefined };
    const program = given.usage === undefined ? usage : given.usage;
    merged[key] = { ...before, ...(given.name ? { name: given.name } : {}), ...(program ? { usage: program } : {}), ...(given.session ? { session: ownSession(key, given.name ?? before.name, given.session) } : {}) };
  }
  return merged;
}
const plain = (value: unknown, most: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= most && !/[\0\r\n]/.test(value);
export function validateProviders(value: unknown): ProvidersSetting {
  const object = (each: unknown): each is Record<string, unknown> => each !== null && typeof each === 'object' && !Array.isArray(each);
  check(object(value) && Object.keys(value).length <= 32, 'providers maps up to 32 names to providers', 2);
  for (const [key, given] of Object.entries(value)) {
    const label = `providers.${key}`;
    check(/^[a-z][a-z0-9-]{0,31}$/.test(key), `${label}: a provider's name is one lowercase word`, 2);
    check(object(given) && Object.keys(given).every(field => ['name', 'usage', 'session'].includes(field)), `${label} takes name, usage and session`, 2);
    check(given.name === undefined || plain(given.name, 40), `${label}.name is a short text`, 2);
    check(given.usage === undefined || given.usage === null || Array.isArray(given.usage) && given.usage.length > 0 && given.usage.length <= 20 && given.usage.every(each => plain(each, 1000)) && isAbsolute(given.usage[0]),
      `${label}.usage lists a program by its whole path and its arguments, or is null`, 2);
    check(given.session === undefined || !PROVIDERS[key]?.session, `${label}: how its sessions start is built in`, 2);
    if (given.session !== undefined) validateSession(key, given.session);
  }
  return value as ProvidersSetting;
}
export function parseProviders(text: string): ProvidersSetting {
  check(text.length <= 20_000, '--providers takes at most 20000 characters', 2);
  let given: unknown;
  try { given = JSON.parse(text); } catch { check(false, '--providers takes JSON, or default; see docs/providers.md', 2); }
  return validateProviders(given);
}

export const providerNamed = (provider: string | null | undefined): Provider | undefined => provider && Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
type Providers = Record<string, Provider>;
/** What the sessions of a provider run in, or undefined when sassato starts none for it. Only a workspace's own list (providersOf) has the programs it describes. */
export const programOf = (provider: unknown, from: Providers = PROVIDERS): SessionProgram | undefined => typeof provider === 'string' && Object.hasOwn(from, provider) ? from[provider].session : undefined;
export const canBeWoken = ({ waits }: SessionProgram): boolean => waits !== 'nobody';
/** The providers whose sessions can be started, or only those a rule asks for. */
export const startedProviders = (from: Providers = PROVIDERS, can: (program: SessionProgram) => boolean = () => true): string[] => Object.entries(from).filter(([, { session }]) => session && can(session)).map(([key]) => key);
/** The titles of the programs that can do something, for a message: 'Claude and Codex'. */
export const titles = (can: (program: SessionProgram) => boolean = () => true, join = ' and ', from: Providers = PROVIDERS): string => Object.values(from).flatMap(({ session }) => session && can(session) ? [session.title] : []).sort().join(join);
/** Restart requests that name no provider were written when only this one was restarted. */
export const FIRST_RESTARTED = 'codex';
