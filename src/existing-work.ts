// T3835: what is already there for a task, shown as it is taken and picked: its last notes, and the open pull
// requests that carry it or that its text names. One worker redid a task whose open pull request stood only in a
// note. One question to gh for every repository, never inside a transaction; what it could not read is said as
// not checked, so that it is never taken for "there is none".
import { spawnSync } from 'node:child_process';
import type { PickResult } from './pick.js';
import { ghEnv, pullName, REPOSITORY, readReferences, taskText, type PullRef } from './pull-requests.js';
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

const NOTES = 2, NOTE_LENGTH = 300, SHOWN = 5, REPOS = 16, OPEN = 100, COMMITS = 20, LOOKUP_MS = 6000, MAX_BYTES = 32 * 1024 * 1024;
const key = (pull: PullRef) => `${pull.repo.toLowerCase()}#${pull.number}`;
const clean = (value: unknown, length: number) => String(value ?? '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, length);

interface OpenPull extends PullRef { branch: string; author: string; tasks: Set<number> }
interface Reading { open: OpenPull[]; unchecked: string[] }
export interface ExistingPull { pull: string; branch: string; author: string; found: 'carries the task' | 'named in its text' }

/** The tasks a pull request says it is for: `Task:` lines in its text and its commits, and T numbers in its title and branch. */
function tasksOf(node: Row): Set<number> {
  const messages = [node.body, ...((node.commits?.nodes ?? []) as Row[]).map(each => each.commit?.message)].map(text => String(text ?? ''));
  const lines = messages.flatMap(text => [...text.matchAll(/^[ \t]*Task:(.*)$/gim)].map(found => found[1]));
  return new Set([node.title, node.headRefName, ...lines].flatMap(text => [...String(text ?? '').matchAll(/(?<![A-Za-z0-9])T(\d{1,9})(?![A-Za-z0-9])/gi)].map(found => Number(found[1]))));
}

/** The open pull requests of these repositories. One from a fork is left out: anyone can write a task's number there. */
function readOpen(given: string[]): Reading {
  const all = [...new Map(given.filter(repo => REPOSITORY.test(repo)).map(repo => [repo.toLowerCase(), repo])).values()], repos = all.slice(0, REPOS);
  if (!repos.length) return { open: [], unchecked: [] };
  const query = `query{${repos.map((repo, i) => {
    const [owner, name] = repo.split('/');
    return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequests(states:OPEN,first:${OPEN},orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{number title body headRefName isCrossRepository author{login} commits(last:${COMMITS}){nodes{commit{message}}}}}}`;
  }).join(' ')}}`;
  const run = spawnSync('gh', ['api', 'graphql', '-f', `query=${query}`], { encoding: 'utf8', timeout: LOOKUP_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BYTES, shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: ghEnv() });
  // gh fails when one repository cannot be read, and prints the others all the same.
  let data: Row = {};
  try { data = (run.error ? undefined : JSON.parse(run.stdout)?.data) ?? {}; } catch { /* nothing was read */ }
  const open: OpenPull[] = [], unchecked: string[] = [];
  repos.forEach((repo, i) => {
    const page = data[`r${i}`]?.pullRequests;
    if (!Array.isArray(page?.nodes)) { unchecked.push(repo); return; }
    if (page.pageInfo?.hasNextPage) unchecked.push(`${repo} beyond its ${OPEN} latest`);
    for (const node of page.nodes as Row[])
      if (node && Number.isSafeInteger(node.number)) open.push({ repo, number: node.number, branch: clean(node.headRefName, 100), author: clean(node.author?.login, 40), tasks: node.isCrossRepository ? new Set() : tasksOf(node) });
  });
  return { open, unchecked: [...unchecked, ...all.slice(REPOS)] };
}

/** The first few, and how many were left out: a task's notes can name any number of repositories. */
const bounded = <T>(all: T[], name: string): Row => ({ [name]: all.slice(0, SHOWN), ...(all.length > SHOWN ? { [`${name}_omitted`]: all.length - SHOWN } : {}) });
export const more = (omitted: unknown) => omitted ? ` and ${Number(omitted)} more` : '';

const named = (s: Store, task: Row): PullRef[] => readReferences(taskText(s, task), workspaceSettings(s).pull_repositories).refs;
const repositories = (s: Store, refs: PullRef[]) => [...Object.values(workspaceSettings(s).pull_repositories), ...refs.map(ref => ref.repo)];

function pullsFor(task: Row, refs: PullRef[], open: OpenPull[]): ExistingPull[] {
  const inText = new Set(refs.map(key));
  return open.filter(pull => pull.tasks.has(Number(task.id)) || inText.has(key(pull)))
    .sort((a, b) => Number(b.tasks.has(Number(task.id))) - Number(a.tasks.has(Number(task.id))) || b.number - a.number)
    .map(pull => ({ pull: pullName(pull), branch: pull.branch, author: pull.author, found: pull.tasks.has(Number(task.id)) ? 'carries the task' : 'named in its text' }));
}

/** A taken task with its last notes and the open pull requests there are for it. Never fails the take. */
export function withExistingWork(s: Store, result: Row, given: string): Row {
  try {
    const task = s.task(given), refs = named(s, task), repos = repositories(s, refs);
    const notes = s.all("SELECT id,actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' ORDER BY id DESC LIMIT ?", s.ws, `T${task.id}`, NOTES)
      .map(row => ({ event: `E${row.id}`, actor: row.actor, at: row.created_at, note: clean(JSON.parse(row.detail).note, NOTE_LENGTH) }));
    const pulls = repos.length ? readOpen(repos) : undefined;
    return { ...result, ...(notes.length ? { recent_notes: notes } : {}), ...(pulls ? { ...bounded(pullsFor(task, refs, pulls.open), 'open_pulls'), ...(pulls.unchecked.length ? bounded(pulls.unchecked, 'pulls_unchecked') : {}) } : {}) };
  } catch { return result; }
}

/** The lines a take adds on stderr: an open pull request is easily missed in the task's JSON. */
export function existingWorkNotes(result: Row): string[] {
  const pulls = (result.open_pulls ?? []) as ExistingPull[], unchecked = (result.pulls_unchecked ?? []) as string[];
  return [...pulls.map(pull => `Note: PR ${pull.pull} is open and ${pull.found === 'carries the task' ? `carries ${result.id}` : `${result.id}'s text names it`} (branch ${pull.branch}, by ${pull.author}): read it before you start`),
    ...(result.open_pulls_omitted ? [`Note:${more(result.open_pulls_omitted)} open pull requests for ${result.id}`] : []),
    ...(unchecked.length ? [`Note: open pull requests not checked in ${unchecked.join(', ')}${more(result.pulls_unchecked_omitted)}`] : [])];
}

/** The picked tasks with the open pull requests there are for each. */
export function withOpenPulls(s: Store, result: PickResult): PickResult {
  if (!result.picked.length) return result;
  try {
    const lines = result.picked.map(line => { const task = s.task(line.task); return { line, task, refs: named(s, task) }; });
    const repos = repositories(s, lines.flatMap(each => each.refs));
    if (!repos.length) return result;
    const { open, unchecked } = readOpen(repos);
    return { ...result, picked: lines.map(({ line, task, refs }) => ({ ...line, ...bounded(pullsFor(task, refs, open), 'open_pulls') })), ...(unchecked.length ? bounded(unchecked, 'pulls_unchecked') : {}) };
  } catch { return result; }
}
