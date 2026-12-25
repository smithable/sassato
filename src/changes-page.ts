// What was merged lately, for a local page that a viewer role reads (T3798). Work that nobody reviewed as safe to show, and
// every security finding, gives its task number and nothing else until it is proven to be in the running release.
import { createHash } from 'node:crypto';
import { type Store, type Row } from './storage.js';
import { check, text } from './errors.js';
import { pullName } from './pull-requests.js';
import { readEvidence, type ReleaseEvidence } from './release-evidence.js';
import { ownRole } from './said.js';
import { shown } from './said-replies.js';
import { closingNotes, verifyOf } from './verify-line.js';
import { workspaceSettings } from './workspace-settings.js';

const DAYS = 31, ROWS = 1000;
const mergesOf = (s: Store, task: number): Row[] => s.all('SELECT g.* FROM merge_tasks m JOIN merges g ON g.id=m.merge_id WHERE m.workspace_id=? AND m.task_id=? ORDER BY g.repository COLLATE NOCASE,g.number', s.ws, task);

/** All of a task that the page would show. A review holds for exactly this: a new title, Verify line or pull request needs another. */
function facts(s: Store, task: Row): { verify: string | null; merges: Row[]; digest: string } {
  const verify = verifyOf(closingNotes(s, `T${task.id}`)), merges = mergesOf(s, task.id);
  const shownWhole = [task.title, verify, task.category ?? null, Boolean(task.human_feedback), merges.map((m) => [String(m.repository).toLowerCase(), m.number, m.commit_sha])];
  return { verify, merges, digest: createHash('sha256').update(JSON.stringify(shownWhole)).digest('hex') };
}

const lastMark = (s: Store, task: number): Row | undefined => {
  const row = s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='disclosure' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, `T${task}`);
  return row && JSON.parse(row.detail);
};

/**
 * 'disclose T1 safe|security REASON'. Any role may call a task a security finding. Safe is the word of someone who read what
 * would be shown and did not do the work. A task that was ever marked security is made safe only by a human.
 */
export function disclose(s: Store, ref: string, value: string, reason: string): Row {
  check(value === 'safe' || value === 'security', 'disclose T1 takes safe or security, then the reason', 2); text(reason, 'reason', 2000);
  return s.tx(() => {
    const actor = s.requireActor(), task = s.task(ref), id = `T${task.id}`, { merges, digest } = facts(s, task);
    if (value === 'safe' && !s.acts(actor)) {
      const wrote = merges.some((m) => m.recorded_by === actor || s.get('SELECT 1 AS v FROM merge_authors WHERE merge_id=? AND role=?', m.id, actor));
      check(task.owner !== actor && !wrote, `${id} is your own work: another role or a human reviews it as safe to show`, 3);
      const finding = s.get("SELECT 1 AS v FROM events_all WHERE workspace_id=? AND entity='disclosure' AND entity_id=? AND json_extract(detail,'$.value')='security' LIMIT 1", s.ws, id);
      check(!finding, `${id} was marked security: only a human makes it safe to show`, 3);
    }
    s.event('disclosure', id, 'marked', { value, reason, digest });
    return { task: id, disclosure: value, by: actor };
  });
}

/** A task is released when it is closed and every one of its merges is proven to be in the running release. */
const released = (task: Row, merges: Row[], evidence: ReleaseEvidence): boolean => task.status === 'done' && merges.length > 0 &&
  merges.every((m) => m.commit_sha && evidence.contains.get(String(m.repository).toLowerCase())?.has(m.commit_sha));

/** 'changes-page --since DATE': the merged pull requests of at most the last 31 days, newest first, and apart from them the bare
 * numbers of the tasks that are held back. A pull request is shown only when every task it is for may be. */
export function changesPage(s: Store, since: string, at = Date.now()): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor(), settings = workspaceSettings(s);
    check(s.role(reader).viewer === 1 && (settings.changes_viewers ?? []).includes(reader), 'The changes are read only by a viewer role a human named with workspace set --changes-viewers', 3);
    const from = Date.parse(since);
    check(!Number.isNaN(from) && at - from <= DAYS * 86_400_000, `--since takes a date of the last ${DAYS} days, such as 2026-12-10`, 2);
    const evidence = readEvidence(settings.release_evidence, at, settings.release_repositories), judged = new Map<number, { open: boolean; verify: string | null }>();
    const judge = (task: Row) => {
      let result = judged.get(task.id);
      if (!result) {
        const { verify, merges, digest } = facts(s, task), mark = lastMark(s, task.id);
        const finding = mark?.value === 'security' || String(task.area ?? '').split(',').includes('security');
        result = { open: released(task, merges, evidence) || (!finding && mark?.value === 'safe' && mark.digest === digest), verify };
        judged.set(task.id, result);
      }
      return result;
    };
    const rows = s.all('SELECT * FROM merges WHERE workspace_id=? AND merged_at>=? ORDER BY merged_at DESC,id DESC LIMIT ?', s.ws, new Date(from).toISOString(), ROWS + 1);
    const changes: Row[] = [], withheld = new Set<number>();
    for (const merge of rows.slice(0, ROWS)) {
      const tasks = s.all('SELECT t.* FROM merge_tasks m JOIN tasks t ON t.workspace_id=m.workspace_id AND t.id=m.task_id WHERE m.merge_id=? ORDER BY t.id', merge.id);
      // Without a task nobody can have reviewed it, and it has no words to show either.
      if (!tasks.length) continue;
      if (!tasks.every((task) => judge(task).open)) { for (const task of tasks) withheld.add(task.id); continue; }
      const commits = evidence.contains.get(String(merge.repository).toLowerCase());
      changes.push({
        pull: pullName({ repo: merge.repository, number: merge.number }), merged_at: merge.merged_at,
        // 'elsewhere': this repository is not part of the release. Without proof it is unknown; 'waiting' also needs a history that reaches back to the merge.
        release: evidence.state !== 'current' ? 'unknown' : !commits ? 'elsewhere' : commits.has(merge.commit_sha) ? 'released' : merge.commit_sha && merge.merged_at >= evidence.history_from! ? 'waiting' : 'unknown',
        tasks: tasks.map((task) => {
          const title = shown(task.title), verify = shown(judge(task).verify ?? '');
          return { id: `T${task.id}`, title: title.text, verify: verify.text || null, feedback: Boolean(task.human_feedback), category: task.category ?? null };
        }),
      });
    }
    return { since: new Date(from).toISOString(), evidence: { state: evidence.state, checked_at: evidence.checked_at }, changes, withheld: [...withheld].sort((a, b) => a - b).map((id) => `T${id}`), more: rows.length > ROWS };
  });
}

export const renderChangesPage = (result: Row): string => [
  ...(result.changes as Row[]).map((c) => `${c.merged_at} ${c.pull} (${c.release})${(c.tasks as Row[]).map((t) => `\n  ${t.id} ${t.title ?? '(title withheld)'}${t.verify ? `\n    Verify: ${t.verify}` : ''}`).join('')}`),
  ...((result.withheld as string[]).length ? [`Held back until released or reviewed as safe: ${(result.withheld as string[]).join(', ')}`] : []),
  `Release evidence: ${(result.evidence as Row).state}${result.more ? '; more changes than are shown' : ''}`,
].join('\n');
