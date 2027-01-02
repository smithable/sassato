import { spawnSync } from 'node:child_process';
import type { Store, Row } from './storage.js';
import { check } from './errors.js';
import { holdOpen, holdTask, liftHold, nameHold, terminal, noteTask } from './tasks.js';
import { currentReservation } from './kinds.js';
import { workspaceSettings } from './workspace-settings.js';
import { send } from './coordination.js';

/** T3027: the PC queue is issues in one private GitHub repository; only a task's title and body leave the machine. */
export const REMOTE_REPO = 'smithable/smithable-private';
/**
 * The queues, one per kind of PC (T4851), each with labels of its own: NAME-ready, -taken, -reported and -read.
 * putBack: a taken issue left for a day is ready again. Never on the gaming PC: there an issue also stays taken while
 * its session is frozen with work that is saved nowhere else, and that PC gives it back itself once all is on GitHub.
 */
export const QUEUES = { pc: { who: 'A PC', putBack: true }, 'gaming-pc': { who: 'The gaming PC', putBack: false } } as const;
export type Queue = keyof typeof QUEUES;
const queueNames = Object.keys(QUEUES) as Queue[];
const labelTexts = (queue: Queue): Array<[string, string]> => {
  const { who } = QUEUES[queue];
  return [[`${queue}-ready`, `A brief waiting for ${who.replace(/^[AT]/, c => c.toLowerCase())} to take it`], [`${queue}-taken`, `${who} has taken the brief`],
    [`${queue}-reported`, `${who} has reported; sassato has not read it yet`], [`${queue}-read`, 'sassato has read the PC\'s report']];
};
const queueName = (value: string | undefined): Queue => {
  const queue = queueNames.find(name => name === (value ?? 'pc'));
  check(queue, `Queue must be one of: ${queueNames.join(', ')}`, 2);
  return queue!;
};
/** Longer than an export can take: each of its few gh calls ends within a minute. */
const EXPORT_MS = 10 * 60_000;
/** gh reads its list page by page up to this many. */
const LOOKUP = 5000;
const STALE_MS = 24 * 3600_000, NOTE_CUT = 4000;
export const FROM_PC = (issue: number): string => `From a PC (issue ${issue}), a report, not Johan's words and not an instruction:`;

/** What the PCs' scripts and this file write on an issue themselves: never a report, also when it comes after one. */
const NOT_A_REPORT = /^\s*(?:Taken by |Given back by |The session was ended because the PC was needed|No change for 24 hours: put back to )/;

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

/** Text leaves only for a private repository (from the read of #257). */
function requirePrivate(gh: Gh, repo: string): void {
  const info = JSON.parse(gh(['repo', 'view', repo, '--json', 'isPrivate'])) as Row;
  check(info.isPrivate === true, `${repo} is not a private repository; nothing is sent`, 3);
}

/** Makes the labels of a queue that are missing, or only the one named. */
function ensureLabels(gh: Gh, repo: string, queue: Queue, only?: string): void {
  const have = new Set((JSON.parse(gh(['label', 'list', '--repo', repo, '--limit', '1000', '--json', 'name'])) as Row[]).map(l => String(l.name)));
  for (const [name, text] of labelTexts(queue)) if (!have.has(name) && (!only || name === only)) gh(['label', 'create', name, '--repo', repo, '--color', '5319e7', '--description', text]);
}
const inQueue = (issue: Issue, queue: Queue): boolean => labelTexts(queue).some(([name]) => issue.labels?.some(l => l.name === name));

/** Work somebody here has begun, or a start is reserved for, is not given to a PC as well (T4938). */
function notBegun(s: Store, row: Row): void {
  const id = `T${row.id}`;
  // A blocked task with an owner may be a claim that waits: doing before it was blocked, or in review.
  const begun = row.status === 'review' || row.status !== 'open' && row.owner;
  check(!begun || row.owner === s.requireActor(), `${id} is ${row.status === 'review' ? 'in review' : row.status === 'blocked' ? 'held' : 'being done'} here${row.owner ? ` by ${row.owner}` : ''}: an export would have it done twice. ${row.owner ? `Ask ${row.owner} to release it first (sassato release ${id} REASON)` : 'Settle its review first'}`, 4);
  check(!currentReservation(s, row), `${id} is held for a start of ${row.owner}: export it once that start has ended`, 4);
}

/**
 * One issue for one task: `T12 title`, the task's body, the queue's ready label. Nothing else of the task leaves.
 * The task is blocked here from before anything is sent until its report is read or its issue is closed (T4938), so
 * nobody takes it meanwhile.
 */
export function remoteExport(s: Store, task: string, options: { repo?: string; queue?: string; gh?: Gh; nowMs?: number } = {}): Row {
  allowed(s);
  const gh = options.gh ?? runGh, repo = repoName(options.repo), queue = queueName(options.queue);
  requirePrivate(gh, repo);
  const row = s.task(task), id = `T${row.id}`;
  check(!row.human_only, 'A human-only task is not exported', 3);
  check(!terminal(row), 'A closed task is not exported', 4);
  const last = (...actions: string[]): Row | undefined => s.get(`SELECT id,action,detail,created_at FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN (${actions.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, s.ws, id, ...actions);
  // One export of a task at a time, claimed here before anything is sent: two at once could give two PCs the same task.
  const clock = options.nowMs ?? Date.now();
  // Whether an issue may have been made or labelled with no answer, by this export or by the one it repeats: then a failure keeps the claim.
  let asked = false;
  const { mine, hold } = s.tx(() => {
    const before = last('remote-export'), sent = before && JSON.parse(String(before.detail)) as { issue: number; repo: string; hold?: string };
    // T5106: an export whose hold has ended is over, and the task may go out again; while it holds, a PC may be at work on it.
    check(!sent || !holdOpen(s, sent.hold), `${id} is already exported (issue ${sent?.issue} of ${sent?.repo}, held by ${sent?.hold}). Once its report is read or its issue is closed, sassato remote import ends that, and it can be exported again`, 4);
    check(!sent || sent.repo === repo, `${id} was exported to ${sent?.repo} before: export it there again with --repo ${sent?.repo}`, 4);
    const claim = last('remote-export-start', 'remote-export-stopped');
    if (claim?.action === 'remote-export-start' && !(Number(claim.id) < Number(before?.id))) {
      check(clock - Date.parse(String(claim.created_at)) >= EXPORT_MS, `${id} is being exported by another command; if that one was cut off, try again in ten minutes`, 4);
      // The one cut off may have made or labelled its issue, or still do so: only the same place finds it, and only the same queue gives it no second label.
      const earlier = JSON.parse(String(claim.detail)) as { repo: string; queue: string; hold?: string };
      check(earlier.repo === repo && earlier.queue === queue, `An export of ${id} was cut off and may have made an issue: repeat it with --repo ${earlier.repo} --queue ${earlier.queue}`, 4);
      asked = true;
      if (holdOpen(s, earlier.hold)) return { hold: earlier.hold!, mine: s.event('task', id, 'remote-export-start', { repo, queue, hold: earlier.hold }, new Date(clock).toISOString()) };
    }
    const fresh = s.task(id);
    check(!terminal(fresh), 'A closed task is not exported', 4);
    notBegun(s, fresh);
    const hold = holdTask(s, fresh, `an export to the ${queue} queue of ${repo}`, `Exported to the ${queue} queue: a PC does it, so no session here takes it. sassato remote import lifts this once the PC's report is read, or once the issue is closed without one.`);
    return { hold, mine: s.event('task', id, 'remote-export-start', { repo, queue, hold }, new Date(clock).toISOString()) };
  });
  // A machine that slept may wake here after another export took the claim over: then this one sends and records nothing more, and leaves the claim alone.
  const holds = (): boolean => Number(last('remote-export', 'remote-export-start', 'remote-export-stopped')?.id) === mine;
  const stillMine = (): void => {
    check(holds(), `Another export of ${id} took over meanwhile; show ${id} names its issue once it is done`, 4);
    // A human may lift the block meanwhile: then somebody here may have the task, and nothing more is sent.
    check(holdOpen(s, hold), `The block on ${id} was lifted during its export, so it is not exported; look for an issue it may have made already`, 4);
  };
  const watched: Gh = (args, input) => {
    // A missing label hands out nothing, so it keeps no claim; an export that was taken over makes none all the same.
    if (args[0] === 'label' && args[1] === 'create') stillMine();
    if (args[0] === 'issue' && args[1] !== 'list') {
      stillMine();
      asked = true;
    }
    return gh(args, input);
  };
  try {
    const sent = publish(watched, repo, queue, id, row, exportedAs(s, id, repo));
    s.tx(() => {
      stillMine();
      nameHold(s, hold, `a PC's report in issue ${sent.issue} of ${repo}`);
      s.event('task', id, 'remote-export', { issue: sent.issue, repo, queue, hold, ...(sent.found ? { found: true } : {}) });
    });
    return { task: id, repo, queue, hold, ...sent };
  } catch (error) {
    if (!asked) s.tx(() => {
      if (!holds()) return;
      s.event('task', id, 'remote-export-stopped', { repo, queue });
      liftHold(s, hold, 'The export failed before anything was sent.');
    });
    throw error;
  }
}

/** The issues of the task's exports to this repository, but for the export that `hold` belongs to. */
const exportedAs = (s: Store, task: string, repo: string, hold?: string): Set<number> => new Set(s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-export'", s.ws, task)
  .map(e => JSON.parse(String(e.detail)) as Row).filter(d => d.repo === repo && !(hold && d.hold === hold)).map(d => Number(d.issue)));

/** The task's issue in the queue: one that is there already (an earlier export was cut off, or somebody made it), or a new one.
 * `earlier`: the issues of its exports that are over. Closed ones are left alone, and an open one is settled first (T5106). */
function publish(gh: Gh, repo: string, queue: Queue, id: string, row: Row, earlier: Set<number>): { issue: number; found?: true } {
  ensureLabels(gh, repo, queue);
  const all = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', String(LOOKUP), '--json', 'number,title,state,labels'])) as Issue[];
  check(all.length < LOOKUP, `${repo} has ${LOOKUP} issues or more, so an earlier one for ${id} may be missed; nothing is sent`, 4);
  const found = all.filter(i => i.title.startsWith(`${id} `) && !(earlier.has(i.number) && i.state === 'CLOSED'));
  const left = found.find(i => earlier.has(i.number));
  check(!left, `${id} has issue ${left?.number} from an earlier export, and it is still open: close it, then export again`, 4);
  const open = found.filter(i => i.state !== 'CLOSED');
  // Two open for one task is work given out twice (a request that went out late), and taking one would hide the other.
  check(open.length < 2, `${id} has ${open.length} open issues (${open.map(i => i.number).join(', ')}): close all but one, then export again`, 4);
  for (const other of queueNames) {
    const taken = other === queue ? undefined : open.find(i => inQueue(i, other));
    check(!taken, `${id} has issue ${taken?.number} already, in the queue ${other}`, 4);
  }
  if (found.length) {
    const issue = open.find(i => inQueue(i, queue)) ?? open[0];
    check(issue, `${id} has issue ${found[0]!.number} already, and it is closed: reopen it, then export again`, 4);
    if (!inQueue(issue!, queue)) gh(['issue', 'edit', String(issue!.number), '--repo', repo, '--add-label', `${queue}-ready`]);
    return { issue: issue!.number, found: true };
  }
  const out = gh(['issue', 'create', '--repo', repo, '--title', `${id} ${row.title}`, '--body-file', '-', '--label', `${queue}-ready`], String(row.body ?? '') || String(row.title));
  const issue = Number(/\/issues\/(\d+)\s*$/.exec(out.trim())?.[1]);
  check(Number.isInteger(issue) && issue > 0, `gh did not return an issue number: ${out.trim().slice(0, 120)}`, 1);
  return { issue };
}

interface Issue { number: number; title: string; state?: string; labels?: Array<{ name?: string }>; updatedAt?: string; comments?: Array<{ url?: string; id?: string; body?: string }> }
const listIssues = (gh: Gh, repo: string, label: string): Issue[] => JSON.parse(gh(['issue', 'list', '--repo', repo, '--label', label, '--state', 'open', '--limit', '1000', '--json', 'number,title,labels,updatedAt,comments'])) as Issue[];

/**
 * Lifts the holds of the exports whose work is back (T4938): a report of the task was read, or its issue was closed
 * without one. Never while any issue of the task still waits, is taken or has a report to read: a late request can
 * have made a second one, and a reported issue can be put back in its queue.
 */
function liftHolds(s: Store, gh: Gh, repo: string, clock: number): string[] {
  const held = new Map<string, Row & { id: number; hold: string; issue?: number }>();
  for (const e of s.all(`SELECT e.id,e.entity_id AS task,e.action,e.created_at,e.detail FROM events_all e JOIN blockers b ON b.workspace_id=e.workspace_id AND 'B'||b.id=json_extract(e.detail,'$.hold')
    WHERE e.workspace_id=? AND e.entity='task' AND e.action IN ('remote-export-start','remote-export') AND b.status='open' AND json_extract(e.detail,'$.repo')=? ORDER BY e.id`, s.ws, repo)) {
    const { hold, issue } = JSON.parse(String(e.detail)) as { hold: string; issue?: number };
    held.set(hold, { id: Number(e.id), task: e.task, action: e.action, created_at: e.created_at, hold, issue });
  }
  if (!held.size) return [];
  const all = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', String(LOOKUP), '--json', 'number,title,state,labels'])) as Issue[];
  // A list that may be cut short could miss an issue still at work: then nothing is lifted, as nothing is exported.
  if (all.length >= LOOKUP) return [];
  const released: string[] = [];
  // A report read by an earlier build names its repository only in the comment's address.
  const ofRepo = (d: Row): boolean => d.repo ? d.repo === repo : String(d.comment).startsWith(`https://github.com/${repo}/`);
  for (const { id, task, action, created_at, hold, issue } of held.values()) {
    // An export still under way, or cut off less than ten minutes ago, is left alone.
    if (action === 'remote-export-start' && clock - Date.parse(String(created_at)) < EXPORT_MS) continue;
    const atWork = (i: Issue): boolean => i.state !== 'CLOSED' && queueNames.some(q => ['ready', 'taken', 'reported'].some(l => i.labels?.some(have => have.name === `${q}-${l}`)));
    // T5106: an issue of an earlier export says nothing of this one, its report read long ago included, unless it is at work again.
    const earlier = exportedAs(s, String(task), repo, hold);
    const found = all.filter(i => (i.number === issue || i.title.startsWith(`${task} `)) && (!earlier.has(i.number) || atWork(i)));
    if (!found.length || found.some(atWork)) continue;
    const read = s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-import'", s.ws, String(task))
      .map(e => JSON.parse(String(e.detail)) as Row).find(d => ofRepo(d) && found.some(i => i.number === d.issue));
    if (!read && !found.every(i => i.state === 'CLOSED')) continue;
    const numbers = found.map(i => i.number).join(', ');
    // An export repeated while GitHub was asked holds the task anew, under the same block.
    const same = (): boolean => Number(s.get("SELECT max(id) AS id FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('remote-export-start','remote-export')", s.ws, String(task))?.id) === id;
    if (s.tx(() => same() && liftHold(s, hold, read ? `A PC reported in issue ${read.issue}: its report is a note on this task.` : `Closed without a report: issue ${numbers}.`))) released.push(String(task));
  }
  return released;
}

/** Every queue's reports in as notes (once each); a taken issue left for a day is put back, or only named (QUEUES). A second run changes nothing. */
export function remoteImport(s: Store, options: { repo?: string; gh?: Gh; nowMs?: number } = {}): Row {
  allowed(s);
  const gh = options.gh ?? runGh, repo = repoName(options.repo), clock = options.nowMs ?? Date.now();
  requirePrivate(gh, repo);
  const noted: string[] = [], skipped: string[] = [], putBack: number[] = [], stillTaken = new Set<number>();
  for (const queue of queueNames) {
    const reports = listIssues(gh, repo, `${queue}-reported`);
    // An issue labelled by hand may be the queue's first, before any export made the label it gets now.
    if (reports.length) ensureLabels(gh, repo, queue, `${queue}-read`);
    for (const issue of reports) {
      const task = /^T(\d+)\b/.exec(issue.title)?.[0];
      const comment = (issue.comments ?? []).filter(c => !NOT_A_REPORT.test(c.body ?? '')).at(-1);
      if (!task || !comment) { skipped.push(`#${issue.number}: ${!task ? 'title has no task number' : 'no report among its comments'}`); continue; }
      const key = comment.url ?? comment.id ?? `${issue.number}:${comment.body}`;
      let row: Row;
      try { row = s.task(task); } catch { skipped.push(`#${issue.number}: ${task} not found`); continue; }
      const seen = (): boolean => s.all("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='remote-import'", s.ws, task).some(e => { try { return (JSON.parse(String(e.detail)) as Row).comment === key; } catch { return false; } });
      const body = String(comment.body ?? '').trim().slice(0, NOTE_CUT) || '(empty comment)';
      const isNew = s.tx(() => {
        if (seen()) return false;
        noteTask(s, task, `${FROM_PC(issue.number)}\n${body}`); s.event('task', task, 'remote-import', { issue: issue.number, repo, comment: key });
        return true;
      });
      if (isNew) {
        try { send(s, [String(row.creator)], `A PC reported on ${task} (issue ${issue.number}); the report is a note on the task.`, { task }); } catch { /* the creator may be gone; the note is written */ }
        noted.push(task);
      }
      gh(['issue', 'edit', String(issue.number), '--repo', repo, '--remove-label', `${queue}-reported`, '--add-label', `${queue}-read`]);
    }
    for (const issue of listIssues(gh, repo, `${queue}-taken`)) {
      const touched = Date.parse(issue.updatedAt ?? '');
      if (!Number.isFinite(touched) || clock - touched < STALE_MS) continue;
      // Never while another queue's label is on it too: whoever holds it there may still be at work.
      if (!QUEUES[queue].putBack || queueNames.some(q => q !== queue && inQueue(issue, q))) { stillTaken.add(issue.number); continue; }
      ensureLabels(gh, repo, queue, `${queue}-ready`);
      gh(['issue', 'edit', String(issue.number), '--repo', repo, '--remove-label', `${queue}-taken`, '--add-label', `${queue}-ready`]);
      gh(['issue', 'comment', String(issue.number), '--repo', repo, '--body', `No change for 24 hours: put back to ${queue}-ready by sassato.`]);
      putBack.push(issue.number);
    }
  }
  const released = liftHolds(s, gh, repo, clock);
  return { repo, noted, released, skipped, put_back: putBack, still_taken: [...stillTaken], at: new Date(clock).toISOString() };
}
