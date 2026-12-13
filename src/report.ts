import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Store } from './storage.js';
import { checksSince } from './checks.js';

/**
 * 'sassato report merge|push|gate|all': what a harness hook saw of a shell step, from the hook's JSON on stdin
 * (docs/session-hooks.md). Only the fields in Report are kept, never the command or its output. It never refuses,
 * prints nothing and records nothing while the checks are off; the caller swallows whatever fails.
 */
export type ReportKind = 'merge' | 'push' | 'gate';
export const REPORT_KINDS: readonly string[] = ['merge', 'push', 'gate'];
/** T3218: one command for all three kinds, so one hook (one process per Bash call) records every step of a line. */
export const REPORT_ALL = 'all';

/** 'started' is a command left running in the background: the hook saw it begin, not how it ended. */
export interface Report { repo?: string; pr?: number; branch?: string; head?: string; pinned?: true; state: 'done' | 'failed' | 'started'; exit: number | null }

interface Found { dir?: string; ref?: string; branch?: string; pr?: number; repo?: string; head?: string; remote?: string }

/** The simple commands of a shell line, as words. Quoted text stays one word and here-documents are left out. */
export function shellCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [], word: string | undefined, here: string[] = [];
  const endWord = () => { if (word !== undefined) words.push(word); word = undefined; };
  const end = () => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const close = line.indexOf("'", i + 1), to = close < 0 ? line.length : close;
      word = (word ?? '') + line.slice(i + 1, to); i = to;
    } else if (c === '"') {
      word ??= '';
      for (i++; i < line.length && line[i] !== '"'; i++) word += line[i] === '\\' && '"\\$`'.includes(line[i + 1]) ? line[++i] : line[i];
    } else if (c === '\\') {
      if (line[i + 1] === '\n') i++;
      else word = (word ?? '') + (line[++i] ?? '');
    } else if (c === '#' && word === undefined) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const mark = /^<<-?[ \t]*\\?(['"]?)([\w.-]+)\1/.exec(line.slice(i));
      if (mark) { endWord(); here.push(mark[2]); i += mark[0].length - 1; }
      else word = (word ?? '') + c;
    } else if (c === '\n') {
      end();
      for (const mark of here) {
        for (;;) {
          const next = line.indexOf('\n', i + 1), body = line.slice(i + 1, next < 0 ? line.length : next);
          i = next < 0 ? line.length : next;
          if (body.trim() === mark || next < 0) break;
        }
      }
      here = [];
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === '&' && (line[i - 1] === '>' || line[i - 1] === '<' || line[i + 1] === '>')) word = (word ?? '') + c;
    else if (';&|()'.includes(c)) end();
    else word = (word ?? '') + c;
  }
  end();
  return commands;
}

/** A directory the line names outright; one that needs the shell to be known is not. */
function directory(word: string | undefined, from?: string): string | undefined {
  if (word === undefined || /[$`*?]/.test(word) || word === '-') return undefined;
  if (word === '~' || word.startsWith('~/')) return join(homedir(), word.slice(2));
  if (isAbsolute(word)) return word;
  return from === undefined ? undefined : join(from, word);
}

const program = (word: string): string => word.slice(word.lastIndexOf('/') + 1);
const redirection = (word: string): boolean => /^\d*[<>]|^&>/.test(word);

/** A word the shell would have to expand is not what git was given. */
const expands = (word: string): boolean => /[$`*?{}]/.test(word);

/** One step for each branch a push names; none when the line does not say which. */
function pushed(args: string[]): Found[] {
  const plain: string[] = [];
  let option: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (redirection(arg)) break;
    if (['--dry-run', '-n', '--delete', '-d', '--help', '-h'].includes(arg)) return [];
    if (arg === '--repo') option = args[++i];
    else if (arg.startsWith('--repo=')) option = arg.slice(7);
    else if (['-o', '--push-option', '--receive-pack', '--exec'].includes(arg)) i++;
    else if (!arg.startsWith('-')) plain.push(arg);
  }
  const [remote = option, ...specs] = plain;
  if (!specs.length) return args.includes('--tags') ? [] : [{ remote }];
  return specs.flatMap((spec): Found[] => {
    const [source, target] = spec.replace(/^\+/, '').split(':');
    // An empty source deletes the branch.
    if (!source || source.startsWith('-') || expands(spec)) return [];
    const named = (target ?? source).replace(/^refs\/heads\//, '');
    return [{ remote, ref: source, ...(named === 'HEAD' ? {} : { branch: named }) }];
  });
}

function merged(args: string[]): Found | undefined {
  const found: Found = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i], [flag, inline] = arg.split(/=(.*)/s);
    if (redirection(arg)) break;
    if (['--help', '-h', '--disable-auto'].includes(arg)) return undefined;
    if (flag === '--match-head-commit') { const head = (inline ?? args[++i] ?? '').toLowerCase(); if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) found.head = head; }
    else if (flag === '-R' || flag === '--repo') { const repo = inline ?? args[++i] ?? ''; if (/^[\w.-]+\/[\w.-]+$/.test(repo)) found.repo = repo; }
    else if (['-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email'].includes(arg)) i++;
    else if (found.pr === undefined) {
      const url = /^https?:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})/.exec(arg);
      if (url) { found.repo = url[1]; found.pr = Number(url[2]); }
      else if (/^#?\d{1,7}$/.test(arg)) found.pr = Number(arg.replace('#', ''));
    }
  }
  return found;
}

/** The steps of one kind a shell line holds, each with the directory it ran in when the line or the hook says. */
export const stepsOf = (kind: ReportKind, line: string, cwd?: string): Found[] => stepsIn([kind], line, cwd).map(({ step }) => step);

/** The steps of these kinds, in the order the line runs them (T3218: one pass, so report all keeps the line's order). */
export function stepsIn(kinds: readonly ReportKind[], line: string, cwd?: string): { kind: ReportKind; step: Found }[] {
  const steps: { kind: ReportKind; step: Found }[] = [];
  let at = cwd;
  for (const command of shellCommands(line)) {
    const words = [...command];
    while (words.length && (/^[A-Za-z_]\w*=/.test(words[0]) || ['nice', 'nohup', 'time', 'env', 'bash', 'sh'].includes(words[0]))) words.shift();
    const [name, ...args] = words;
    if (name === undefined) continue;
    // A relative cd depends on where the shell was before, which the hook does not tell.
    if (name === 'cd') { at = directory(args[0]); continue; }
    const found: { kind: ReportKind; step: Found }[] = [];
    let dir = at;
    if (name === 'git') {
      let i = 0;
      for (; args[i]?.startsWith('-'); i++) {
        if (args[i] === '-C') dir = directory(args[++i], dir);
        else if (args[i] === '-c') i++;
      }
      if (kinds.includes('push') && args[i] === 'push') found.push(...pushed(args.slice(i + 1)).map((step) => ({ kind: 'push' as const, step })));
    } else {
      const merge = !kinds.includes('merge') ? undefined : name === 'gh' && args[0] === 'pr' && args[1] === 'merge' ? merged(args.slice(2))
        : /^merge[\w-]*\.sh$/.test(program(name)) ? merged(args) : undefined;
      if (merge) found.push({ kind: 'merge', step: merge });
      else if (kinds.includes('gate') && program(name) === 'gate.sh' && !args.some((arg) => arg.startsWith('--'))) found.push({ kind: 'gate', step: {} });
    }
    for (const { kind, step } of found) {
      // A bound on what one line can make the command read: 20 steps of each kind, as each kind had on its own.
      if (steps.filter((s) => s.kind === kind).length < 20) steps.push({ kind, step: { ...step, ...(dir === undefined ? {} : { dir }) } });
    }
  }
  return steps;
}

/** One read of a checkout; nothing on any failure. */
function git(dir: string, ...args: string[]): string | undefined {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { encoding: 'utf8', timeout: 2000, maxBuffer: 16384, env, shell: false });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

/** owner/name from a hosted remote's address, without whatever else the address holds. */
export function repositoryName(address: string): string | undefined {
  if (!/^(?:(?:https?|ssh|git):\/\/|[\w.-]+@[\w.-]+:)/.test(address)) return undefined;
  return /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(address)?.[1];
}

function completed(kind: ReportKind, found: Found): Omit<Report, 'state' | 'exit'> {
  const { dir } = found;
  let { branch, head, repo } = found;
  if (dir !== undefined) {
    const current = git(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    if (kind !== 'merge') branch ??= current;
    else {
      // A merge run from the default branch says nothing of the pull request's head.
      const main = git(dir, 'symbolic-ref', '--quiet', '--short', `refs/remotes/origin/HEAD`)?.replace(/^origin\//, '');
      if (current && current !== 'main' && current !== 'master' && current !== main) { branch = current; head ??= git(dir, 'rev-parse', '--verify', '--quiet', 'HEAD'); }
    }
    if (kind !== 'merge') head ??= git(dir, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${found.ref ?? 'HEAD'}^{commit}`);
    // A push may name an address instead of a remote; a remote may push elsewhere than it fetches from.
    const remote = found.remote ?? 'origin';
    // A pull request is in the repository fetched from.
    repo ??= /^[\w.-]+$/.test(remote)
      ? repositoryName((kind === 'merge' ? undefined : git(dir, 'config', '--get', `remote.${remote}.pushurl`)) ?? git(dir, 'config', '--get', `remote.${remote}.url`) ?? '')
      : repositoryName(remote);
  }
  return { ...(repo ? { repo } : {}), ...(found.pr === undefined ? {} : { pr: found.pr }), ...(branch && branch.length <= 200 ? { branch } : {}), ...(head ? { head } : {}), ...(kind === 'merge' && found.head ? { pinned: true as const } : {}) };
}

/** How the command ended, as far as the hook's input tells. */
function ending(input: { hook_event_name?: unknown; error?: unknown; tool_input?: { run_in_background?: unknown }; tool_response?: { interrupted?: unknown } }): Pick<Report, 'state' | 'exit'> {
  if (input.hook_event_name === 'PostToolUseFailure') {
    const code = /^Exit code (\d{1,3})\b/.exec(String(input.error ?? ''))?.[1];
    return { state: 'failed', exit: code === undefined ? null : Number(code) };
  }
  if (input.tool_input?.run_in_background) return { state: 'started', exit: null };
  if (input.tool_response?.interrupted) return { state: 'failed', exit: null };
  return { state: 'done', exit: 0 };
}

/** The task a branch is for, when its name holds one: c/t123-name. */
export const branchTask = (branch: string): number | undefined => {
  const found = /(?:^|[/_-])t([1-9]\d{0,8})(?=$|[/_-])/i.exec(branch);
  return found ? Number(found[1]) : undefined;
};

/** Records the steps of a hook's input for the role, of one kind or of all three. Returns how many; nothing while the checks are off. */
export function report(s: Store, kind: ReportKind | typeof REPORT_ALL, raw: string): number {
  const role = s.requireActor();
  if (!checksSince(s) || s.role(role).kind === 'human') return 0;
  const input = JSON.parse(raw);
  if (input?.tool_name !== 'Bash' || typeof input.tool_input?.command !== 'string') return 0;
  const cwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : undefined;
  const end = ending(input);
  const kinds = (kind === REPORT_ALL ? REPORT_KINDS : [kind]) as ReportKind[], line = input.tool_input.command as string;
  const records = stepsIn(kinds, line, cwd).map(({ kind: k, step }) => ({ k, record: completed(k, step) }));
  if (!records.length) return 0;
  return s.tx(() => records.map(({ k, record }) => {
    const number = record.branch === undefined ? undefined : branchTask(record.branch);
    const task = number === undefined ? undefined : s.get('SELECT id,owner FROM tasks WHERE workspace_id=? AND id=?', s.ws, number);
    return s.event('report', role, k, { ...record, ...end, ...(task ? { task: `T${task.id}`, held: task.owner === role } : {}) });
  }).length);
}

/** The command itself: reads the hook's input, and says and changes nothing when anything at all is wrong. */
export async function runReport(argv: string[], database: (path?: string) => string, input: AsyncIterable<Buffer | string> & { isTTY?: boolean } = process.stdin): Promise<void> {
  let store: Store | undefined;
  try {
    const option = (name: string): string | undefined => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
    const kind = argv[0];
    const role = option('as') ?? process.env.SASSATO_ROLE, workspace = option('workspace') ?? process.env.SASSATO_WORKSPACE;
    if (!(REPORT_KINDS.includes(kind) || kind === REPORT_ALL) || !role || input.isTTY) return;
    let raw = '';
    for await (const part of input) { raw += part; if (raw.length > 8_000_000) return; }
    store = new Store(database(option('db')), role);
    store.use(workspace);
    report(store, kind as ReportKind | typeof REPORT_ALL, raw);
  } catch {
    // A hook must never disturb the step it reports.
  } finally {
    try { if (store?.db.isOpen) store.close(); } catch { /* as above */ }
  }
}
