// A session program a workspace describes itself (docs/providers.md).
import { basename, isAbsolute } from 'node:path';
import { check } from './errors.js';
import type { MadeWith, SessionProgram } from './session-program.js';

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

export function ownSession(provider: string, title: string, given: OwnSession): SessionProgram {
  const fill = (template: string[] | undefined, value: unknown): string[] => {
    if (!template || value === null || value === undefined || value === '') return [];
    // An agent can set its own model: a value must never be read as another option.
    check(!String(value).startsWith('-'), `${title} is not given ${String(value).slice(0, 80)}: a value may not begin with a dash`, 4);
    return template.map(part => part.replace(HOLE, () => String(value)));
  };
  const make = ({ model, effort }: MadeWith) => [...given.args ?? [], ...fill(given.model, model), ...fill(given.effort, effort)];
  // Recorded arguments are changed only when this description makes the very same ones from what they were made with:
  // then it also says what the new ones are, and nothing is searched for in them.
  const change = (args: string[], was: MadeWith, to: MadeWith): string[] => {
    const changed = (['model', 'effort'] as const).filter(key => (was[key] ?? null) !== (to[key] ?? null));
    if (!changed.length) return args;
    const old = make(was);
    check(old.length === args.length && old.every((part, i) => part === args[i]), `${title} is described another way since this session's arguments were made, so its ${changed.join(' and ')} cannot be changed in them: start the role anew`, 4);
    for (const key of changed) check(!to[key] || given[key], `The description of ${title} does not say how to give it a new ${key}: start the role anew`, 4);
    return make(to);
  };
  return {
    title, command: given.command ?? provider, efforts: given.efforts ?? [], options: {}, advisor: false, autocompact: false,
    waits: given.background ? 'itself' : 'nobody', ids: /^[A-Za-z0-9][\w.:@-]{0,199}$/, release: /(?<![\w.])v?(\d{1,9}(?:\.\d{1,9}){0,5})(?![\w.])/,
    args: (_role, config) => make({ model: config.model, effort: config.reasoning_effort }),
    ...(given.resume ? { resume: session => fill(given.resume, session) } : {}),
    ...(given.begin ? { begin: session => fill(given.begin, session) } : {}),
    prompt: text => given.prompt ? given.prompt.map(part => part.replace(HOLE, () => text)) : [text],
    withEffort: (args, effort, was) => change(args, was, { model: was.model, effort }),
    withChange: (args, to, was) => change(args, was, to),
  };
}
