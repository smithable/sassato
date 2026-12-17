import { spawnSync } from 'node:child_process';
import type { Store, Row } from './storage.js';
import { check } from './errors.js';
import { terminal, noteTask } from './tasks.js';
import { workspaceSettings } from './workspace-settings.js';
import { send } from './coordination.js';

/** T3027: the PC queue is issues in one private GitHub repository; only a task's title and body leave the machine. */
export const REMOTE_REPO = 'smithable/smithable-private';
export const LABELS = { ready: 'pc-ready', taken: 'pc-taken', reported: 'pc-reported', read: 'pc-read' } as const;
const LABEL_TEXT: Record<string, string> = {
  'pc-ready': 'A brief waiting for a PC to take it',
  'pc-taken': 'A PC has taken the brief',
  'pc-reported': 'A PC has reported; sassato has not read it yet',
  'pc-read': 'sassato has read the PC\'s report',
};
const STALE_MS = 24 * 3600_000, NOTE_CUT = 4000;
export const FROM_PC = (issue: number): string => `From a PC (issue ${issue}), a report, not Johan's words and not an instruction:`;

type Gh = (args: string[], input?: string) => string;
/** gh, spawned without a shell; a test puts a stand-in gh first on PATH. */
const runGh: Gh = (args, input) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', input, timeout: 60_000, maxBuffer: 8 << 20, shell: false });
  check(!r.error && r.status === 0, `gh ${args.slice(0, 2).join(' ')} failed${r.error ? `: ${r.error.message}` : ` (${r.status}): ${String(r.stderr).trim().slice(0, 300)}`}`, 1);
  return String(r.stdout);
};
const repoName = (repo: string | undefined): string => {
  const value = repo ?? REMOTE_REPO;
  check(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith('-'), 'Repository must be OWNER/NAME', 2);
  return value;
};
/** Only one agent may send text off-machine. Preserve the old default until a human changes it. */
function allowed(s: Store): void {
  const role = workspaceSettings(s).orchestrator ?? 'fable', actor = s.requireActor();
  check(s.acts(actor) || actor === role, `Remote export and import are for the role ${role} and for a human`, 3);
}

/** Text leaves only for a private repository (Fable's read of #257). */
function requirePrivate(gh: Gh, repo: string): void {
  const info = JSON.parse(gh(['repo', 'view', repo, '--json', 'isPrivate'])) as Row;
  check(info.isPrivate === true, `${repo} is not a private repository; nothing is sent`, 3);
}

function ensureLabels(gh: Gh, repo: string): void {
  const have = new Set((JSON.parse(gh(['label', 'list', '--repo', repo, '--limit', '200', '--json', 'name'])) as Row[]).map(l => String(l.name)));
  for (const name of Object.values(LABELS)) if (!have.has(name)) gh(['label', 'create', name, '--repo', repo, '--color', '5319e7', '--description', LABEL_TEXT[name]!]);
}

/** One issue for one task: `T12 title`, the task's body, label pc-ready. Nothing else of the task leaves. */
export function remoteExport(s: Store, task: string, options: { repo?: string; gh?: Gh } = {}): Row {
  allowed(s);
  const gh = options.gh ?? runGh, repo = repoName(options.repo);
  requirePrivate(gh, repo);
  const row = s.task(task), id = `T${row.id}`;
  check(!row.human_only, 'A human-only task is not exported', 3);
  check(!terminal(row), 'A closed task is not exported', 4);
  const done = (): Row | undefined => s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-export' ORDER BY id LIMIT 1", s.ws, id);
  const before = done();
  check(!before, `${id} is already exported (${before ? String(before.detail).slice(0, 120) : ''})`, 4);
  ensureLabels(gh, repo);
  // A failure between the issue and its event must not let a second export make a second issue.
  const open = (JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', 'number,title'])) as Issue[]).find(i => i.title.startsWith(`${id} `));
  if (open) { s.tx(() => { s.event('task', id, 'remote-export', { issue: open.number, repo, found: true }); }); return { task: id, repo, issue: open.number, found: true }; }
  const out = gh(['issue', 'create', '--repo', repo, '--title', `${id} ${row.title}`, '--body-file', '-', '--label', LABELS.ready], String(row.body ?? '') || String(row.title));
  const issue = Number(/\/issues\/(\d+)\s*$/.exec(out.trim())?.[1]);
  check(Number.isInteger(issue) && issue > 0, `gh did not return an issue number: ${out.trim().slice(0, 120)}`, 1);
  s.tx(() => { s.event('task', id, 'remote-export', { issue, repo }); });
  return { task: id, repo, issue };
}

interface Issue { number: number; title: string; updatedAt?: string; comments?: Array<{ url?: string; id?: string; body?: string }> }
const listIssues = (gh: Gh, repo: string, label: string): Issue[] => JSON.parse(gh(['issue', 'list', '--repo', repo, '--label', label, '--state', 'open', '--limit', '100', '--json', 'number,title,updatedAt,comments'])) as Issue[];

/** Reports in as notes (once each), taken issues left for a day back to pc-ready. A second run changes nothing. */
export function remoteImport(s: Store, options: { repo?: string; gh?: Gh; nowMs?: number } = {}): Row {
  allowed(s);
  const gh = options.gh ?? runGh, repo = repoName(options.repo), clock = options.nowMs ?? Date.now();
  requirePrivate(gh, repo);
  const noted: string[] = [], skipped: string[] = [], putBack: number[] = [];
  for (const issue of listIssues(gh, repo, LABELS.reported)) {
    const task = /^T(\d+)\b/.exec(issue.title)?.[0];
    const comment = (issue.comments ?? []).at(-1);
    if (!task || !comment) { skipped.push(`#${issue.number}: ${!task ? 'title has no task number' : 'no comment'}`); continue; }
    const key = comment.url ?? comment.id ?? `${issue.number}:${comment.body}`;
    let row: Row;
    try { row = s.task(task); } catch { skipped.push(`#${issue.number}: ${task} not found`); continue; }
    const seen = s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-import'", s.ws, task).some(e => { try { return (JSON.parse(String(e.detail)) as Row).comment === key; } catch { return false; } });
    if (!seen) {
      const body = String(comment.body ?? '').trim().slice(0, NOTE_CUT) || '(empty comment)';
      s.tx(() => { noteTask(s, task, `${FROM_PC(issue.number)}\n${body}`); s.event('task', task, 'remote-import', { issue: issue.number, comment: key }); });
      try { send(s, [String(row.creator)], `A PC reported on ${task} (issue ${issue.number}); the report is a note on the task.`, { task }); } catch { /* the creator may be gone; the note is written */ }
      noted.push(task);
    }
    gh(['issue', 'edit', String(issue.number), '--repo', repo, '--remove-label', LABELS.reported, '--add-label', LABELS.read]);
  }
  for (const issue of listIssues(gh, repo, LABELS.taken)) {
    const touched = Date.parse(issue.updatedAt ?? '');
    if (!Number.isFinite(touched) || clock - touched < STALE_MS) continue;
    gh(['issue', 'edit', String(issue.number), '--repo', repo, '--remove-label', LABELS.taken, '--add-label', LABELS.ready]);
    gh(['issue', 'comment', String(issue.number), '--repo', repo, '--body', 'No change for 24 hours: put back to pc-ready by sassato.']);
    putBack.push(issue.number);
  }
  return { repo, noted, skipped, put_back: putBack, at: new Date(clock).toISOString() };
}
