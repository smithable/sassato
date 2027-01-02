// T2239: a mail that names a commit as a pull request's head is held once when none of the commits it names on
// that line is GitHub's head of the pull request (a push that failed, an old head). A merged or closed pull request
// is never held. Fails open: no lookup answer, no hold.
import { spawnSync } from 'node:child_process';
import { check } from './errors.js';
import { pullName, readReferences, type PullRef } from './pull-requests.js';

const HASH = /(?<![0-9a-zA-Z])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-zA-Z])/gi;
// A commit named as the old one ("was e63ccc58", "from e63ccc58 to …") is not a claim about the head.
const OLD = /\b(was|from|old|previous|prev|not|instead of|replaces?)\s*\(?\s*$/i;
const CLAIM = /\b(head|heads|sha|commit|at|fix|pushed|now)\b/i;
const MAX_LINES = 3;

export interface HeadClaim { pull: PullRef; hashes: string[] }

/** One claim per line that names exactly one pull request and one or more commits beside the word head, commit, sha or at. */
export function headClaims(text: string, repositories: Record<string, string>): HeadClaim[] {
  const claims: HeadClaim[] = [];
  for (const line of text.split('\n')) {
    const hashes = [...line.matchAll(HASH)].filter(m => !OLD.test(line.slice(Math.max(0, m.index - 14), m.index))).map(m => m[0].toLowerCase());
    if (!hashes.length || !CLAIM.test(line)) continue;
    const refs = readReferences(line, repositories, text).refs;
    if (refs.length === 1) claims.push({ pull: refs[0], hashes });
  }
  return claims.slice(0, MAX_LINES);
}

// Right after its pull request, with no more than these words between: app#7 at HASH, app#7 (head HASH).
const BESIDE = /((?:https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/|[\w./-]+#)\d{1,7})[\s(:,]*(?:(?:at|is|fix|head|sha|commit)[\s:]+){0,3}$/i;
/** The pull requests that the text writes a commit right beside, each with that commit. */
function beside(text: string, repositories: Record<string, string>): { pull: PullRef; hash: string }[] {
  return text.split('\n').flatMap(line => [...line.matchAll(HASH)].flatMap(m => {
    const named = BESIDE.exec(line.slice(0, m.index))?.[1], pull = named && readReferences(named, repositories).refs[0];
    return pull ? [{ pull, hash: m[0].toLowerCase() }] : [];
  }));
}
const sameCommit = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

function githubHead(pull: PullRef): { state: string; head: string } | undefined {
  const run = spawnSync('gh', ['pr', 'view', String(pull.number), '-R', pull.repo, '--json', 'state,headRefOid'],
    { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  if (run.error || run.status !== 0) return undefined;
  try {
    const { state, headRefOid } = JSON.parse(run.stdout);
    return /^[0-9a-f]{40}$/i.test(headRefOid) ? { state: String(state), head: headRefOid.toLowerCase() } : undefined;
  } catch { return undefined; }
}

/** The refusal (exit 4) of a mail whose commits are none of them the open pull request's head on GitHub; repeat with --seen-head when it is right. */
export function guardWrongHead(text: string, repositories: Record<string, string>, seen: { head?: boolean }): void {
  if (seen.head) return;
  const heads = new Map<string, ReturnType<typeof githubHead>>();
  const headOf = (pull: PullRef) => {
    if (!heads.has(pullName(pull))) heads.set(pullName(pull), githubHead(pull));
    return heads.get(pullName(pull));
  };
  const lines: string[] = [], pairs = beside(text, repositories);
  // T4835: a mail on two pull requests names the commit of the first on the line of the second. It is the first's, and no
  // claim on the second, only when all of this holds: the mail writes it right beside the first and nowhere beside the
  // second, the two are of different repositories (so it is no old head of the second), and GitHub says it is the first's head.
  const anothers = (pull: PullRef, hash: string): boolean => !pairs.some(p => pullName(p.pull) === pullName(pull) && sameCommit(p.hash, hash))
    && pairs.some(p => p.pull.repo.toLowerCase() !== pull.repo.toLowerCase() && sameCommit(p.hash, hash) && !!headOf(p.pull)?.head.startsWith(hash));
  for (const { pull, hashes } of headClaims(text, repositories)) {
    const gh = headOf(pull);
    if (!gh || gh.state !== 'OPEN' || hashes.some(h => gh.head.startsWith(h))) continue;
    const wrong = hashes.filter(h => !anothers(pull, h));
    if (wrong.length) lines.push(`${pullName(pull)}: the mail names ${wrong.join(', ')}, GitHub's head is ${gh.head.slice(0, 12)}`);
  }
  if (!lines.length) return;
  check(false, `Not sent: the commit this names as a head is not the pull request's head.\n  ${lines.join('\n  ')}\nIf it is right, repeat it with --seen-head`, 4);
}
