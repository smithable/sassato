// T2239: a mail that names a commit as a pull request's head is held once when GitHub's head of that pull
// request is another commit (a push that failed), or when the sender already named the same commit for it in an
// earlier mail while calling it new (nothing was pushed since). Fails open: no lookup answer, no hold.
import { spawnSync } from 'node:child_process';
import type { Row, Store } from './storage.js';
import { check } from './errors.js';
import { pullName, readReferences, type PullRef } from './pull-requests.js';

const HASH = /(?<![0-9a-zA-Z])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-zA-Z])/g;
const CLAIM = /\b(head|heads|sha|commit|at|fix|pushed|now)\b/i;
const NEW = /\b(new|fix|fixed|updated|latest|current)\s+(head|commit|sha)\b|\bnow\s+at\b|\bpushed\b/i;
const MAX_CLAIMS = 3;

export interface HeadClaim { pull: PullRef; hash: string; fresh: boolean }

/** The commits a mail names for one pull request, a line at a time: a line that names exactly one pull request and a commit near the word head, commit, sha, at or pushed. */
export function headClaims(text: string, repositories: Record<string, string>): HeadClaim[] {
  const claims: HeadClaim[] = [];
  for (const line of text.split('\n')) {
    const hashes = [...line.matchAll(HASH)].map(m => m[0]);
    if (!hashes.length || !CLAIM.test(line)) continue;
    const refs = readReferences(line, repositories, text).refs;
    if (refs.length !== 1) continue;
    for (const hash of hashes) claims.push({ pull: refs[0], hash, fresh: NEW.test(line) });
  }
  return claims.slice(0, MAX_CLAIMS);
}

function githubHead(pull: PullRef): string | undefined {
  const run = spawnSync('gh', ['pr', 'view', String(pull.number), '-R', pull.repo, '--json', 'headRefOid'],
    { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  if (run.error || run.status !== 0) return undefined;
  try { const oid = JSON.parse(run.stdout).headRefOid; return /^[0-9a-f]{40}$/i.test(oid) ? oid.toLowerCase() : undefined; } catch { return undefined; }
}

/** The refusal (exit 4) of a mail whose commit is not the pull request's head on GitHub; repeat it with --seen-head when it is right. */
export function guardWrongHead(s: Store, text: string, repositories: Record<string, string>, seen: { head?: boolean }): void {
  if (seen.head) return;
  const claims = headClaims(text, repositories);
  const lines: string[] = [];
  for (const { pull, hash, fresh } of claims) {
    const head = githubHead(pull);
    if (!head) continue;
    const h = hash.toLowerCase();
    if (!head.startsWith(h)) { lines.push(`${pullName(pull)}: the mail names ${hash}, GitHub's head is ${head.slice(0, 12)}`); continue; }
    if (!fresh) continue;
    const earlier = s.all("SELECT body FROM messages WHERE workspace_id=? AND sender=? ORDER BY id DESC LIMIT 200", s.ws, s.requireActor())
      .some((m: Row) => String(m.body).toLowerCase().includes(h.slice(0, 7)) && headClaims(String(m.body), repositories).some(c => pullName(c.pull) === pullName(pull) && h.startsWith(c.hash.toLowerCase().slice(0, 7))));
    if (earlier) lines.push(`${pullName(pull)}: ${hash} is called a new head here, and an earlier mail of yours already named it`);
  }
  if (!lines.length) return;
  check(false, `Not sent: the commit this names as a head does not look new or right.\n  ${lines.join('\n  ')}\nIf it is right, repeat it with --seen-head`, 4);
}
