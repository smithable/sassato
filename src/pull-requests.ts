// Which pull requests a task's text names, and their state (asked of gh). Used by the ask-human
// guard and a wake's open work. Everything fails open: what cannot be looked up is reported as
// not checked, never as a refusal. Callers look up outside any database transaction.
import { execFile, spawnSync } from 'node:child_process';
import type { Row, Store } from './storage.js';

export interface PullRef { repo: string; number: number }
export interface PullState extends PullRef { state: 'OPEN' | 'CLOSED' | 'MERGED'; date: string | null; via?: 'mail' | 'task';
  /** The tasks the pull request says it is for: a "Task: T1" line, else t1 in its branch's name. */
  tasks?: number[] }

const MAX_LOOKUPS = 8, ONE_LOOKUP_MS = 5000;
export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

const PULL_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})(?![\w-])/g;

export const pullName = (pull: PullRef) => `${pull.repo}#${pull.number}`;

/** A GitHub URL or owner/repo#N is taken as written. `name #N` needs the name in the workspace's
 * pull_repositories. A bare #N is the repository the text names, when it names exactly one of
 * those; when it names none, the one its context names (the task a mail is about), else the one under the key "#", the default. With two or more named, which
 * one is meant is unclear, so it is none. */
export function pullRefs(text: string, repositories: Record<string, string>): PullRef[] {
  return readReferences(text, repositories).refs;
}

/** The pull requests found, whether some #N could not be given a repository, and the bare numbers left
 * so because the text names several. */
export function readReferences(text: string, repositories: Record<string, string>, context = ''): { refs: PullRef[]; unresolved: boolean; unclear: number[] } {
  const names = new Map(Object.entries(repositories).map(([name, repo]) => [name.toLowerCase(), repo]));
  const known = (word: string) => names.get(word.toLowerCase()) ?? [...names.values()].find(repo => repo.toLowerCase() === word.toLowerCase());
  const urls = [...text.matchAll(PULL_URL)];
  // A configured repository is named by its short name, its full name, or a pull request URL.
  const mentionedIn = (where: string) => new Set([...(where.match(/[\w./-]+/g) ?? []).map(word => word.replace(/[./-]+$/, '')), ...[...where.matchAll(PULL_URL)].map(m => m[1])].flatMap(word => known(word) ?? []));
  const mentioned = mentionedIn(text);
  // A text that names no repository takes the one its context (the task a mail is about) names, when exactly one.
  const around = mentioned.size || !context ? mentioned : mentionedIn(context);
  const bare = around.size === 1 ? [...around][0] : around.size ? undefined : names.get('#');
  const unclear = new Set<number>();
  const found = new Map<string, PullRef>();
  let unresolved = false;
  const add = (repo: string | undefined, number: string) => {
    if (!repo) unresolved = true;
    else found.set(`${repo.toLowerCase()}#${Number(number)}`, { repo, number: Number(number) });
  };
  for (const m of urls) if (REPOSITORY.test(m[1])) add(m[1], m[2]);
  for (const m of text.matchAll(/#(\d{1,7})(?![\w-])/g)) {
    const before = text.slice(Math.max(0, m.index - 160), m.index);
    const attached = /[\w./-]+$/.exec(before)?.[0];
    // A picture's or an option's number is no pull request (T4194): "[Image #6]", "Picture#7", "option #06", and a bare
    // number written with a leading zero. What says it is one stays: PR or pull request before it, an owner/repo or a
    // configured name attached to it (a repository called photo or image is still one), or a link.
    const labelled = /(?:^|[^\w])(?:PR|pull request)[ \t]*$/i.test(before);
    const spaced = /([\w./-]+)[ \t]+(?:(?:PR|pull request)[ \t]*)?$/i.exec(before)?.[1];
    const lastWord = /([A-Za-z]+)[ \t]*$/.exec(before)?.[1];
    const pictureWord = lastWord && /^(?:image|picture|photo|option)$/i.test(lastWord) && !known(lastWord) && (attached === undefined || attached.toLowerCase() === lastWord.toLowerCase());
    const bareZero = /^0\d/.test(m[1]) && (attached === undefined || attached.toLowerCase() === 'pr');
    if (!labelled && !(spaced && known(spaced)) && (pictureWord || bareZero)) continue;
    if (attached && attached.toLowerCase() !== 'pr') {
      add(known(attached) ?? (REPOSITORY.test(attached) ? attached : undefined), m[1]);
      continue;
    }
    const repo = (spaced && known(spaced)) || bare;
    if (!repo && around.size > 1) unclear.add(Number(m[1]));
    add(repo, m[1]);
  }
  return { refs: [...found.values()], unresolved, unclear: [...unclear] };
}

/** The task's title, body and notes, as one text; an outsider's aside note is not the task's own text (T2251). */
export function taskText(s: Store, task: Row): string {
  const notes = s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' AND json_extract(detail,'$.aside') IS NULL ORDER BY id", s.ws, `T${task.id}`)
    .map((e) => { try { return String(JSON.parse(e.detail).note ?? ''); } catch { return ''; } });
  return [task.title, task.body ?? '', ...notes].join('\n');
}

export const pullText = (pull: PullState) => `${pull.state}${pull.date ? ` ${pull.date}` : ''}`;

const viewArgs = (pull: PullRef) => ['pr', 'view', String(pull.number), '-R', pull.repo, '--json', 'state,mergedAt,closedAt,headRefName,body'];
export const ghEnv = () => ({ ...process.env, GH_PROMPT_DISABLED: '1' });

function readState(pull: PullRef, stdout: string): PullState | undefined {
  try {
    const { state, mergedAt, closedAt, headRefName, body } = JSON.parse(stdout);
    if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') return undefined;
    const date = state === 'MERGED' ? mergedAt : state === 'CLOSED' ? closedAt : null;
    const said = [...String(body ?? '').matchAll(/^[ \t]*Task:[ \t]*T(\d{1,7})\b/gim)], named = said.length ? said : [...String(headRefName ?? '').matchAll(/(?:^|[/_-])t(\d{1,7})(?=$|[/_-])/gi)];
    return { ...pull, state, date: typeof date === 'string' ? date.slice(0, 10) : null, ...(named.length ? { tasks: named.map(m => Number(m[1])) } : {}) };
  } catch { return undefined; }
}

/** One state without holding up the caller; `done` gets nothing when it cannot be had. Returns the stop. */
export function watchPull(pull: PullRef, done: (state: PullState | undefined) => void): () => void {
  const child = execFile('gh', viewArgs(pull), { encoding: 'utf8', timeout: ONE_LOOKUP_MS, killSignal: 'SIGKILL', env: ghEnv() },
    (error, stdout) => done(error ? undefined : readState(pull, stdout)));
  return () => { child.kill('SIGKILL'); };
}

// 'unavailable': gh cannot answer at all (missing, hung or signed out), so asking again is no use.
function pullState(pull: PullRef, timeout: number): PullState | 'unavailable' | undefined {
  const run = spawnSync('gh', viewArgs(pull), { encoding: 'utf8', timeout, killSignal: 'SIGKILL', shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: ghEnv() });
  if (run.error || run.status === 4) return 'unavailable';
  return run.status === 0 ? readState(pull, run.stdout) : undefined;
}

/** The states within a total time budget, `first` ones before the rest, then newest numbers first; the rest are counted as unchecked. */
export function lookupPulls(refs: PullRef[], budgetMs: number, first?: (pull: PullRef) => boolean): { states: PullState[]; unchecked: PullRef[] } {
  const end = Date.now() + budgetMs, states: PullState[] = [], unchecked: PullRef[] = [];
  let unavailable = false;
  [...refs].sort((a, b) => Number(first?.(b) ?? false) - Number(first?.(a) ?? false) || b.number - a.number).forEach((pull, i) => {
    const left = end - Date.now();
    const state = i < MAX_LOOKUPS && !unavailable && left > 0 ? pullState(pull, Math.min(left, ONE_LOOKUP_MS)) : undefined;
    if (state && state !== 'unavailable') states.push(state);
    else {
      unchecked.push(pull);
      unavailable ||= state === 'unavailable';
    }
  });
  return { states, unchecked };
}
