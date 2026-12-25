// A session program a workspace describes itself (docs/providers.md).
import { basename, isAbsolute } from 'node:path';
import { check } from './errors.js';
import type { SessionProgram } from './session-program.js';

const HOLE = '{}', TEMPLATES = ['model', 'effort', 'resume', 'begin', 'prompt'] as const;
/** Each template is a list of arguments with {} once, where the value comes. */
export type OwnSession = Partial<Record<typeof TEMPLATES[number], string[]>> & { command?: string; args?: string[]; efforts?: string[]; background?: boolean };

const word = (value: unknown): value is string => typeof value === 'string' && value.length <= 1000 && !/[\0\r\n]/.test(value);
const words = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 20 && value.every(word);
const holes = (template: string[]) => template.join('\n').split(HOLE).length - 1;

export function validateSession(provider: string, value: unknown): void {
  const label = `providers.${provider}.session`;
  check(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} is an object`, 2);
  const given = value as Record<string, unknown>, known = ['command', 'args', 'efforts', 'background', ...TEMPLATES];
  check(Object.keys(given).every(key => known.includes(key)), `${label} takes ${known.join(', ')}`, 2);
  // A running session is recognised by the name of its program.
  check(given.command === undefined || word(given.command) && (given.command === provider || isAbsolute(given.command) && basename(given.command) === provider), `${label}.command is ${provider}, or a whole path that ends in it`, 2);
  check(given.args === undefined || words(given.args), `${label}.args is a list of up to 20 arguments`, 2);
  check(given.efforts === undefined || words(given.efforts) && given.efforts.every(effort => /^[a-z]{1,20}$/.test(effort)), `${label}.efforts is a list of lowercase words`, 2);
  check(given.background === undefined || typeof given.background === 'boolean', `${label}.background is true or false`, 2);
  for (const key of TEMPLATES) check(given[key] === undefined || words(given[key]) && holes(given[key]) === 1, `${label}.${key} is a list of arguments with ${HOLE} once in it`, 2);
  check(!given.efforts === !given.effort, `${label} needs effort and efforts together`, 2);
}

/** Where the arguments of a filled template are, or -1. */
function find(args: string[], template: string[]): number {
  const parts = template.map(part => part.split(HOLE));
  return args.findIndex((_, at) => at + template.length <= args.length && parts.every(([before, after], i) => after === undefined ? args[at + i] === before
    : args[at + i].length >= before.length + after.length && args[at + i].startsWith(before) && args[at + i].endsWith(after)));
}

export function ownSession(provider: string, title: string, given: OwnSession): SessionProgram {
  const fill = (template: string[] | undefined, value: unknown): string[] => {
    if (!template || value === null || value === undefined || value === '') return [];
    // An agent can set its own model: a value must never be read as another option.
    check(!String(value).startsWith('-'), `${title} is not given ${String(value).slice(0, 80)}: a value may not begin with a dash`, 4);
    return template.map(part => part.replace(HOLE, () => String(value)));
  };
  const put = (args: string[], template: string[] | undefined, value: string | null): string[] => {
    if (!template) return args;
    const at = find(args, template), filled = fill(template, value);
    return at < 0 ? [...args, ...filled] : [...args.slice(0, at), ...filled, ...args.slice(at + template.length)];
  };
  return {
    title, command: given.command ?? provider, efforts: given.efforts ?? [], options: {}, advisor: false, autocompact: false,
    waits: given.background ? 'itself' : 'nobody', ids: /^[A-Za-z0-9][\w.:@-]{0,199}$/, release: /(?<![\w.])v?(\d{1,9}(?:\.\d{1,9}){0,5})(?![\w.])/,
    args: (_role, config) => [...given.args ?? [], ...fill(given.model, config.model), ...fill(given.effort, config.reasoning_effort)],
    ...(given.resume ? { resume: session => fill(given.resume, session) } : {}),
    ...(given.begin ? { begin: session => fill(given.begin, session) } : {}),
    prompt: text => given.prompt ? given.prompt.map(part => part.replace(HOLE, () => text)) : [text],
    withEffort: (args, effort) => put(args, given.effort, effort),
    withChange: (args, { model, effort }) => put(put(args, given.model, model), given.effort, effort),
  };
}
