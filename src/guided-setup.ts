// `sassato setup`: the first run in a project, by questions. Every answer is in before anything is written.
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWorkspace, doctor, initWorkspace } from './admin.js';
import { setRole } from './coordination.js';
import { check, name } from './errors.js';
import { onPath } from './launch.js';
import { terminalQuestions } from './setup-prompt.js';
import { Store, type Row } from './storage.js';
import { VIEWER } from './web.js';
import { setWorkspaceSettings, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

type Ask = (prompt: string) => Promise<string>;
export interface GuidedOptions {
  database: string; workspace?: string; actor?: string;
  /** The role of the session that runs this, when it is one. */
  session?: string;
}
interface Project { workspace: string; made: boolean; roles: Row[] }
interface Addition { label: string; path: string }

const PROGRAMS = [
  { provider: 'claude', title: 'Claude Code', file: 'CLAUDE.md' },
  { provider: 'codex', title: 'Codex', file: 'AGENTS.md' },
];
const WORKERS = ['builder', 'reviewer'];
const PAGE_PARTS = ['questions', 'numbers', 'said'] as const;
type PagePart = typeof PAGE_PARTS[number];

const say = (line = ''): void => { process.stdout.write(`${line}\n`); };
const list = (words: string[]): string => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
const instructions = (): string => readFileSync(fileURLToPath(new URL('../examples/project-instructions.md', import.meta.url)), 'utf8');
/** A name sassato takes, made from a folder's or an account's; empty when nothing of it is left. */
export const suggestedName = (from: string): string => from.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 64);
const accountName = (): string => { try { return suggestedName(userInfo().username); } catch { return ''; } };

async function yes(ask: Ask, question: string): Promise<boolean> {
  for (;;) {
    const answer = (await ask(`${question} (yes/no) [no]: `)).toLowerCase();
    if (['y', 'yes'].includes(answer)) return true;
    if (['', 'n', 'no'].includes(answer)) return false;
    say('Please answer yes or no.');
  }
}
/** Asks until the answer is a name sassato takes and `problem` finds nothing wrong with it. */
async function askName(ask: Ask, question: string, usual: string, problem: (value: string) => string | undefined = () => undefined): Promise<string> {
  for (;;) {
    const value = await ask(`${question}${usual ? ` [${usual}]` : ''}: `) || usual;
    let wrong: string | undefined;
    try { wrong = problem(name(value)); } catch (error) { wrong = `${(error as Error).message}, and start with a letter`; }
    if (!wrong) return value;
    say(`${wrong}.`);
  }
}

/** What is there already, read without changing anything. */
function known(database: string, folder: string): { attached?: Project; find(workspace: string): Project | undefined } {
  if (!existsSync(database)) return { find: () => undefined };
  const read = <T>(work: (s: Store) => T): T => { const s = new Store(database, undefined, { readonly: true }); try { return work(s); } finally { s.close(); } };
  const project = (s: Store): Project => ({ workspace: s.workspace, made: false, roles: s.all('SELECT * FROM roles WHERE workspace_id=? ORDER BY rowid', s.ws) });
  const find = (workspace: string) => read(s => { if (!s.get('SELECT 1 FROM workspaces WHERE name=?', workspace)) return undefined; s.use(workspace); return project(s); });
  const attached = read(s => {
    if (!s.all('SELECT path FROM workspace_paths').some(({ path }) => folder === path || folder.startsWith(path.endsWith(sep) ? path : path + sep))) return undefined;
    s.use(undefined, folder); return project(s);
  });
  return { attached, find };
}
async function chooseProject(ask: Ask, options: GuidedOptions, folder: string): Promise<Project> {
  const { attached, find } = known(options.database, folder);
  if (attached) {
    check(!options.workspace || options.workspace === attached.workspace, `This folder already belongs to the project ${attached.workspace}, not to ${options.workspace}`, 4);
    say(`This folder already belongs to the project ${attached.workspace}. What it has is kept.`);
    return attached;
  }
  for (let usual = options.workspace ?? suggestedName(basename(folder)); ; usual = '') {
    const workspace = await askName(ask, 'Project name', usual), found = find(workspace);
    if (!found) return { workspace, made: true, roles: [] };
    if (await yes(ask, `There is a project ${workspace} already. Does this folder belong to it?`)) return found;
  }
}

/** The text of a file, empty when there is none, undefined when it is something else or cannot be read. */
function contents(path: string): string | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })) return '';
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
}
/** The files of the agents found that do not have the text yet, each file once however many names lead to it. */
function additions(folder: string, found: typeof PROGRAMS): Addition[] {
  const result: Addition[] = [], seen = new Set<string>();
  for (const program of found) {
    // A CLAUDE.md that takes in AGENTS.md gives Claude Code the text from there.
    const label = program.file === 'CLAUDE.md' && /^@(?:\.\/)?AGENTS\.md\s*$/m.test(contents(join(folder, 'CLAUDE.md')) ?? '') ? 'AGENTS.md' : program.file;
    const at = join(folder, label), text = contents(at), path = existsSync(at) ? realpathSync(at) : at;
    if (seen.has(path)) continue;
    seen.add(path);
    if (text === undefined) say(`${label} cannot be read as a file, so it is left alone.`);
    else if (/^## (?:Working|Shared coordination) with sassato\s*$/im.test(text)) say(`${label} has the text for agents already.`);
    else result.push({ label: path === at ? label : `${label} (which is ${path})`, path });
  }
  return result;
}
/** Only ever adds to the end of the file. */
function add({ path }: Addition, text: string): void {
  const before = contents(path) ?? '';
  appendFileSync(path, `${!before ? '' : before.endsWith('\n') ? '\n' : '\n\n'}${text}`);
}

async function choosePage(ask: Ask, roles: Row[]): Promise<PagePart[] | undefined> {
  const role = roles.find(row => row.name === VIEWER);
  if (role) { say(role.viewer ? 'The web page is set up already: sassato web' : `The web page is left out: it reads as the role ${VIEWER}, which here is a role of another kind.`); return undefined; }
  say('Sassato has a web page that shows the tasks and the workers. It opens on this computer only, and it changes nothing.');
  say('It reads through a role of its own, which may also show, if you say so:');
  say('  1  the questions that wait for you, and why a task is stuck');
  say('  2  time, tokens and results for each worker');
  say('  3  what you wrote to the workers, word for word, once that is recorded');
  for (;;) {
    const answer = (await ask('Do you want the page, and with what? (no, tasks, all, or numbers such as 1,2) [no]: ')).toLowerCase();
    if (['', 'n', 'no'].includes(answer)) return undefined;
    if (answer === 'tasks') return [];
    if (answer === 'all') return [...PAGE_PARTS];
    const numbers = answer.split(/[\s,]+/).filter(Boolean);
    if (numbers.length && numbers.every(number => /^[123]$/.test(number))) return PAGE_PARTS.filter((_, index) => numbers.includes(String(index + 1)));
    say('Please answer no, tasks, all, or numbers from 1 to 3.');
  }
}
function allowPage(s: Store, human: string, parts: PagePart[]): void {
  setRole(s, VIEWER, { viewer: true });
  const now = workspaceSettings(s), patch: Partial<WorkspaceSettings> = {}, also = (roles?: string[]): string[] => [...roles ?? [], VIEWER];
  if (parts.includes('questions')) { patch.question_viewers = { ...now.question_viewers, [VIEWER]: [human] }; patch.waits_viewers = also(now.waits_viewers); }
  if (parts.includes('numbers')) patch.stats_viewers = also(now.stats_viewers);
  if (parts.includes('said')) patch.said_viewers = also(now.said_viewers);
  if (Object.keys(patch).length) setWorkspaceSettings(s, patch);
}

export async function guidedSetup(options: GuidedOptions): Promise<void> {
  const folder = realpathSync(process.cwd()), text = instructions();
  const found = PROGRAMS.filter(({ provider }) => onPath(provider)), missing = PROGRAMS.filter(program => !found.includes(program));
  // The reviewer gets the second program when there is one, so that a review comes from another model than the work.
  const programs = found.length ? [found[0], found.at(-1)!] : PROGRAMS;
  const questions = terminalQuestions('Setup cancelled; nothing was written'), { ask } = questions;
  let project: Project, human: string, files: Addition[] = [], page: PagePart[] | undefined;
  try {
    say(`Setting up sassato in ${folder}`);
    say('Nothing is written before your last answer. Ctrl+C ends it.');
    say('Names use lowercase letters, digits, underscores or hyphens.');
    say();
    project = await chooseProject(ask, options, folder);
    const { made, workspace } = project, humans = project.roles.filter(row => row.kind === 'human').map(row => String(row.name));
    human = await askName(ask, 'Your name', options.actor ?? (made ? accountName() : humans.length === 1 ? humans[0] : ''), value =>
      made ? [...WORKERS, VIEWER].includes(value) ? `${value} is the name of a role that sassato makes` : undefined
        : humans.includes(value) ? undefined : `${workspace} knows no human ${value}, only ${list(humans)}`);
    check(!options.session || options.session === human, `This session is ${options.session} (SASSATO_ROLE), so it sets up nothing as ${human}. A human runs sassato setup in a terminal of their own`, 4);

    say();
    say(`Looked for the programs that do the work. Found: ${list(found.map(({ title }) => title)) || 'none'}.${missing.length ? ` Not found: ${list(missing.map(({ title }) => title))}.` : ''}`);
    if (!found.length) say('Install one of them and run sassato setup again: it then offers the text its sessions need.');
    const wanted = additions(folder, found);
    if (wanted.length) {
      say();
      say(`Agents learn from their instructions how to work with sassato. This text would go at the end of ${list(wanted.map(({ label, path }) => `${label}${existsSync(path) ? '' : ' (a new file)'}`))}:`);
      say();
      say(text.trimEnd().split('\n').map(line => `    ${line}`.trimEnd()).join('\n'));
      say();
      if (await yes(ask, 'Add it?')) files = wanted;
    }
    say();
    page = await choosePage(ask, project.roles);
  } finally { questions.close(); }

  say();
  const s = new Store(options.database, human, { create: true });
  try {
    if (project.made) {
      const roles = [...WORKERS.map((worker, index) => ({ name: worker, provider: programs[index].provider, working_dir: folder })), { name: human, kind: 'human' }];
      const result = initWorkspace(s, project.workspace, { roles });
      check(result.created, `Another project ${project.workspace} was made in the meantime. Run sassato setup again`, 4);
      project.roles = result.roles;
      say(`Made the project ${project.workspace} with you, ${human}, and two workers: ${list(WORKERS.map((worker, index) => `${worker} (${programs[index].title})`))}.`);
    } else s.use(project.workspace);
    attachWorkspace(s, folder);
    say(`Commands in this folder now work on ${project.workspace}.`);
    if (page) { allowPage(s, human, page); say('Made the role the web page reads as. Start the page with: sassato web'); }
  } finally { s.close(); }
  for (const file of files) { add(file, text); say(`Added the text to ${file.label}.`); }

  const reader = new Store(options.database, undefined, { readonly: true });
  try {
    reader.use(undefined, folder);
    check(reader.workspace === project.workspace && doctor(reader).ok, 'The check failed: sassato doctor says what is wrong', 1);
  } finally { reader.close(); }
  say('Checked: the database is sound and this folder finds its project.');
  if (!onPath('sassato')) say('The command sassato is not on your PATH, so agents will not find it: npm install --global puts it there.');
  say();
  nextStep(project, human, found.map(({ provider }) => provider));
}
function nextStep(project: Project, human: string, found: string[]): void {
  const worker = project.roles.find(row => row.kind === 'agent' && !row.viewer && found.includes(row.provider));
  if (!worker) { say('Next, see what is there:'); say(`  sassato context --brief --as ${human}`); return; }
  // The launcher needs Linux or WSL; elsewhere the program is started by hand.
  const start = process.platform === 'linux' ? `sassato launch ${worker.name} --as ${human}` : `SASSATO_WORKSPACE=${project.workspace} SASSATO_ROLE=${worker.name} ${worker.provider}`;
  say(`Next, give ${worker.name} a first task and start it here:`);
  say(`  sassato add 'Say in three lines what this project does' --for ${worker.name} --as ${human} && ${start}`);
}
