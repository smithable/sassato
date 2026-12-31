// T3448: which pull request a task led to, who wrote it and who read it. A merge script records each merge once
// (merge record); older ones are filled in from GitHub (merge fill), where what cannot be told stays empty.
import { spawnSync } from 'node:child_process';
import type { Row, Store } from './storage.js';
import { check, integer, now, text } from './errors.js';
import { pullName, readReferences, type PullRef } from './pull-requests.js';
import { workspaceSettings } from './workspace-settings.js';
import { snapshotOf } from './placement.js';

export interface Author { model: string; effort: string | null; role: string | null }
const SHA = /^[0-9a-f]{7,64}$/i, FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** One pull request, written whole: owner/repo#N, a short name of pull_repositories with #N, #N or N for the default, or its URL. */
export function pullRef(s: Store, value: string): PullRef {
  const given = String(value).trim(), refs = /\s/.test(given) ? [] : readReferences(/^\d{1,7}$/.test(given) ? `#${given}` : given, workspaceSettings(s).pull_repositories).refs;
  check(refs.length === 1 && refs[0].number > 0, `${given.slice(0, 120) || 'An empty text'} names no one pull request; write owner/repo#12, a name in pull_repositories with #12, or its URL`, 2);
  return refs[0];
}

/** One spelling per model, so that a commit's trailer and a role's record count together: Claude Opus 5.5 is claude-opus-5-5,
 * Astra 6.3 is gpt-6.3-astra. A family with no version (Opus) keeps its family word; "Claude" alone names no model. */
export function modelKey(value: string): string {
  const words = value.replace(/<[^>]*>/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
  const claude = /^(?:claude )?(opus|sonnet|haiku|fable) (\d+)(?:\.(\d+))?$/.exec(words), gpt = /^(?:gpt )?(astra|sol) (\d+(?:\.\d+)?)$/.exec(words);
  const key = claude ? `claude-${claude[1]}-${claude[2]}${claude[3] ? `-${claude[3]}` : ''}` : gpt ? `gpt-${gpt[2]}-${gpt[1]}` : words.replace(/^claude (?=(?:opus|sonnet|haiku|fable)$)/, '');
  check(key !== 'claude' && /^[a-z0-9][a-z0-9._:/-]{0,99}$/.test(key), `${value.slice(0, 120)} names no model; write it as claude-opus-5-5 or "Claude Opus 5.5"`, 2);
  return key;
}

/** A model as a record names it; one that cannot be read is no model, never a refusal. */
const recordedModel = (value: unknown): string | undefined => { try { return value ? modelKey(String(value)) : undefined; } catch { return undefined; } };

const find = (s: Store, pull: PullRef): Row | undefined => s.get('SELECT * FROM merges WHERE workspace_id=? AND repository=? AND number=?', s.ws, pull.repo, pull.number);
const authorsOf = (s: Store, merge: number): Author[] => s.all('SELECT model,effort,role FROM merge_authors WHERE merge_id=? ORDER BY model,role', merge).map(a => ({ ...a }) as Author);
const tasksOf = (s: Store, merge: number): Row[] => s.all(`SELECT t.id,t.title,t.status,t.owner FROM merge_tasks m JOIN tasks t ON t.workspace_id=m.workspace_id AND t.id=m.task_id
  WHERE m.merge_id=? ORDER BY t.id`, merge).map(t => ({ ...t, id: `T${t.id}` }));
const readersOf = (s: Store, merge: number): string[] => s.all('SELECT reader FROM merge_readers WHERE merge_id=? ORDER BY reader', merge).map(r => String(r.reader));
const view = (s: Store, row: Row): Row => ({ pull: pullName({ repo: row.repository, number: row.number }), commit: row.commit_sha, merged_at: row.merged_at,
  authors: authorsOf(s, row.id), readers: readersOf(s, row.id), source: row.source, recorded_by: row.recorded_by, recorded_at: row.recorded_at });

/** The merges a task led to, for show. */
export const mergesOf = (s: Store, task: number): Row[] => s.all(`SELECT g.* FROM merge_tasks m JOIN merges g ON g.id=m.merge_id WHERE m.workspace_id=? AND m.task_id=?
  ORDER BY g.merged_at,g.id`, s.ws, task).map(row => view(s, row));

/** The effort the holder's session ran at when it last wrote on the task; null when nobody recorded it, undefined for one the supervisor did not start. */
function ranAt(s: Store, task: Row): string | null | undefined {
  const last = s.get(`SELECT json_extract(detail,'$.actor_model') AS ran FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND actor=?
    AND json_type(detail,'$.actor_model')='object' ORDER BY id DESC LIMIT 1`, s.ws, `T${task.id}`, task.owner);
  return last && JSON.parse(String(last.ran)).effort;
}
/** The holder of a task now, with its role's model and the effort it ran at; an ordinary session's is the task's or its role's. */
function holder(s: Store, task: Row): Author | undefined {
  const role = task.owner ? s.get("SELECT name,model,reasoning_effort FROM roles WHERE workspace_id=? AND name=? AND kind='agent'", s.ws, task.owner) : undefined;
  const model = recordedModel(role?.model);
  if (!model) return undefined;
  const ran = ranAt(s, task);
  return { model, effort: ran === undefined ? task.effort ?? role!.reasoning_effort ?? null : ran, role: String(role!.name) };
}

export interface MergeOptions { commit: string; tasks?: string[]; models?: string[]; effort?: string; readers?: string[]; mergedAt?: string }
/**
 * Keeps one merge. Run again with the same it changes nothing; tasks and readers given later are added. --model states
 * the authors and replaces what was there; without it each newly named task adds its holder. Another commit for the same
 * pull request, or the same commit for another, is refused. A filled-in merge becomes a recorded one.
 */
export function recordMerge(s: Store, value: string, options: MergeOptions): Row {
  const pull = pullRef(s, value), commit = options.commit.toLowerCase();
  check(FULL_SHA.test(commit), '--commit takes the whole merge commit (40 characters)', 2);
  check(options.mergedAt === undefined || !Number.isNaN(Date.parse(options.mergedAt)), '--merged-at takes a time, such as 2026-12-15T06:30:00Z', 2);
  const readers = [...new Set(options.readers ?? [])];
  for (const r of readers) check(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(r), `A reader is one word, such as a role or a model: ${r.slice(0, 80)}`, 2);
  check(options.effort === undefined || /^[a-z]{1,16}$/.test(options.effort), '--effort is one word, such as medium', 2);
  check(options.effort === undefined || options.models?.length, '--effort says the effort of --model; give both', 2);
  return s.tx(() => {
    const actor = s.requireActor(), rows = [...new Set(options.tasks ?? [])].map(t => s.task(t)), before = find(s, pull);
    check(!before?.commit_sha || before.commit_sha === commit, `${pullName(pull)} is recorded as merged at ${before?.commit_sha}, not ${commit}`, 4);
    const other = s.get('SELECT repository,number FROM merges WHERE workspace_id=? AND repository=? AND commit_sha=? AND number<>?', s.ws, pull.repo, commit, pull.number);
    check(!other, `${commit} is recorded as the merge of ${other && pullName({ repo: other.repository, number: other.number })}`, 4);
    const was = before && JSON.stringify([view(s, before), tasksOf(s, before.id).map(t => t.id)]);
    const at = options.mergedAt === undefined ? now() : new Date(options.mergedAt).toISOString();
    const id = before ? Number(before.id) : s.run('INSERT INTO merges(workspace_id,repository,number,commit_sha,merged_at,source,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?)',
      s.ws, pull.repo, pull.number, commit, at, 'recorded', actor, now()).lastInsertRowid;
    if (before && (before.source === 'filled' || !before.commit_sha)) s.run("UPDATE merges SET commit_sha=?,source='recorded',recorded_by=?,recorded_at=? WHERE id=?", commit, actor, now(), id);
    const added = rows.filter(t => s.run('INSERT OR IGNORE INTO merge_tasks(merge_id,workspace_id,task_id) VALUES(?,?,?)', id, s.ws, t.id).changes);
    // A stated model that a named task's holder runs takes that holder's role and effort.
    const holders = added.flatMap(t => holder(s, t) ?? []);
    if (options.models?.length) setAuthors(s, id, options.models.map(m => { const model = modelKey(m), h = holders.find(x => x.model === model); return { model, effort: options.effort ?? h?.effort ?? null, role: h?.role ?? null }; }), true);
    else setAuthors(s, id, holders);
    for (const r of readers) s.run('INSERT OR IGNORE INTO merge_readers(merge_id,reader) VALUES(?,?)', id, r);
    const row = s.get('SELECT * FROM merges WHERE id=?', id)!, after = view(s, row), tasks = tasksOf(s, id).map(t => t.id);
    const changed = was !== JSON.stringify([after, tasks]);
    // T4154: each author role's model and advisor as it is at the record, beside the trailer's model, for the placement check.
    const roles = [...new Set((after.authors as Author[]).map(a => a.role).filter((r): r is string => !!r && !!s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=?', s.ws, r)))];
    const authorModels = Object.fromEntries(roles.map(r => [r, snapshotOf(s, r)]));
    if (changed) s.event('merge', String(after.pull), before ? 'updated' : 'recorded', { ...after, tasks, ...(was ? { before: JSON.parse(was) } : {}), ...(roles.length ? { author_models: authorModels } : {}) });
    return { ...after, tasks, changed };
  });
}
function setAuthors(s: Store, merge: number, authors: Author[], replace = false): void {
  const known = authorsOf(s, merge), key = (a: Author) => a.model;
  // The same models stated again keep the role and effort already known for them.
  const next = [...new Map([...(replace ? [] : known), ...authors.map(a => { const k = known.find(x => x.model === a.model); return k ? { ...k, effort: a.effort ?? k.effort } : a; })].map(a => [key(a), a])).values()];
  s.run('DELETE FROM merge_authors WHERE merge_id=?', merge);
  for (const a of next) s.run('INSERT INTO merge_authors(merge_id,model,effort,role) VALUES(?,?,?,?)', merge, a.model, a.effort, a.role);
}

/** Takes back a merge recorded by mistake; the history keeps what it said. Its recorder or a human. */
export function removeMerge(s: Store, value: string, reason: string): Row {
  const pull = pullRef(s, value); text(reason, 'reason', 2000);
  return s.tx(() => {
    const row = find(s, pull), actor = s.requireActor(); check(row, `${pullName(pull)} is not recorded`, 3);
    check(row.recorded_by === actor || s.acts(actor), `${pullName(pull)} was recorded by ${row.recorded_by}: only that role or a human removes it`, 3);
    const before: Row = { ...view(s, row), tasks: tasksOf(s, row.id).map(t => t.id) };
    for (const table of ['merge_tasks', 'merge_authors', 'merge_readers']) s.run(`DELETE FROM ${table} WHERE merge_id=?`, row.id);
    s.run('DELETE FROM merges WHERE id=?', row.id);
    s.event('merge', String(before.pull), 'removed', { reason, before });
    return { pull: before.pull, removed: true, reason };
  });
}

/** From a pull request or a merge commit (seven characters or more) to its tasks, authors, readers and the bugs it caused. */
export function showMerge(s: Store, value: string): Row {
  return s.snapshot(() => {
    let row: Row | undefined, named = value;
    if (SHA.test(value) && !/^\d{7}$/.test(value)) {
      const rows = s.all('SELECT * FROM merges WHERE workspace_id=? AND substr(commit_sha,1,?)=? ORDER BY id LIMIT 2', s.ws, value.length, value.toLowerCase());
      check(rows.length < 2, `${value} begins more than one recorded merge commit; give more of it`, 2);
      row = rows[0];
    } else { const pull = pullRef(s, value); named = pullName(pull); row = find(s, pull); }
    check(row, `${named} is not recorded (sassato merge record, or merge fill for older ones)`, 3);
    const caused = s.all('SELECT id,title,status FROM tasks WHERE workspace_id=? AND caused_by=? COLLATE NOCASE ORDER BY id', s.ws, pullName({ repo: row.repository, number: row.number }));
    return { ...view(s, row), tasks: tasksOf(s, row.id), caused: caused.map(t => ({ ...t, id: `T${t.id}` })) };
  });
}

/** Merged pull requests per model (or per role that wrote them), and the bugs whose task names one of them as its cause (update T1 --caused-by). */
export function mergeStats(s: Store, since: string, by: 'model' | 'role' = 'model'): Row {
  const rows = s.all('SELECT id,repository,number FROM merges WHERE workspace_id=? AND merged_at>=?', s.ws, since);
  const recorded = new Set(s.all('SELECT repository,number FROM merges WHERE workspace_id=?', s.ws).map(m => pullName({ repo: m.repository, number: m.number }).toLowerCase()));
  const bugs = new Map<string, number>(); let elsewhere = 0;
  for (const b of s.all("SELECT caused_by,created_at FROM tasks WHERE workspace_id=? AND caused_by IS NOT NULL AND status<>'dropped'", s.ws)) {
    const key = String(b.caused_by).toLowerCase(); bugs.set(key, (bugs.get(key) ?? 0) + 1);
    if (!recorded.has(key) && b.created_at >= since) elsewhere++;
  }
  const models = new Map<string, { merged: number; bugs: number }>(); let caused = 0;
  for (const m of rows) {
    const n = bugs.get(pullName({ repo: m.repository, number: m.number }).toLowerCase()) ?? 0; caused += n;
    const names = [...new Set(authorsOf(s, m.id).map(a => a[by] ?? 'unknown'))];
    for (const name of names.length ? names : ['unknown']) { const g = models.get(name) ?? { merged: 0, bugs: 0 }; g.merged++; g.bugs += n; models.set(name, g); }
  }
  return { count: rows.length, bugs: caused, bugs_of_unrecorded: elsewhere, [`by_${by}`]: [...models].sort(([a], [b]) => a.localeCompare(b)).map(([name, g]) => ({ [by]: name, ...g })) };
}

interface PullRecord { number: number; title: string; headRefName: string; body: string; mergedAt: string; mergeCommit: { oid: string } | null }
export type Gh = (args: string[]) => string;
const runGh: Gh = args => {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20, shell: false, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  check(!r.error && r.status === 0, `gh ${args.slice(0, 2).join(' ')} failed${r.error ? `: ${r.error.message}` : ` (${r.status}): ${String(r.stderr).trim().slice(0, 300)}`}`, 1);
  return String(r.stdout);
};

const numbers = (found: Iterable<RegExpMatchArray>) => [...new Set([...found].map(m => Number(m[1])))];
/** The tasks a pull request names: its branch's, else its title's, else its text's "Task: T1" lines or the only one its text names. */
export function namedTasks(pull: Pick<PullRecord, 'title' | 'headRefName' | 'body'>): { from: 'branch' | 'title' | 'text' | null; tasks: number[] } {
  const branch = numbers(pull.headRefName.matchAll(/(?<![a-z0-9])t(\d{1,7})(?![a-z0-9])/gi));
  if (branch.length) return { from: 'branch', tasks: branch };
  const title = numbers(pull.title.matchAll(/\bT(\d{1,7})\b/g));
  if (title.length) return { from: 'title', tasks: title };
  const lines = numbers([...pull.body.matchAll(/^\s*Tasks?:(.*)$/gim)].flatMap(l => [...l[1].matchAll(/\bT(\d{1,7})\b/g)])), all = numbers(pull.body.matchAll(/\bT(\d{1,7})\b/g));
  return lines.length ? { from: 'text', tasks: lines } : all.length === 1 ? { from: 'text', tasks: all } : { from: null, tasks: [] };
}

/**
 * Who wrote an older pull request, as the records tell it: the role its branch begins with (role/… or role-t1-…). The
 * model is the one that role closed this task with, else the family word its name begins with. Its closings of other tasks
 * tell nothing: a worker's slot is used again and its model changes. A branch that names no role tells nobody: whoever
 * closed the task need not have written it.
 */
function olderAuthors(s: Store, branch: string, tasks: Row[], mergedAt: string): Author[] {
  const first = /^([a-z][a-z0-9_-]*?)(?:\/|-t\d)/i.exec(branch)?.[1].toLowerCase();
  if (!first) return [];
  const role = s.get("SELECT name FROM roles WHERE workspace_id=? AND name=? AND kind='agent'", s.ws, first)?.name as string | undefined;
  const closings = role ? s.all('SELECT task_id,model,coalesce(task_effort,effort) AS effort,closed_at FROM task_closings WHERE workspace_id=? AND role=? AND model IS NOT NULL ORDER BY id', s.ws, role) : [];
  const out = new Map<string, Author>();
  for (const t of tasks) {
    const own = closings.filter(c => c.task_id === t.id), c = own.find(x => x.closed_at >= mergedAt) ?? own.at(-1), model = recordedModel(c?.model);
    if (c && model) out.set(model, { model, effort: c.effort, role: role! });
  }
  if (out.size) return [...out.values()];
  const model = /^(opus|sonnet|haiku|fable|astra|sol)(?=-|\d|$)/.exec(first)?.[1];
  return model ? [{ model, effort: null, role: role ?? null }] : [];
}

export interface FillOptions { repo: string; limit?: number; apply?: boolean; gh?: Gh }
/** Older merged pull requests of one repository, newest first: a preview, or with apply the rows themselves. One already kept is left as it is. */
export function fillMerges(s: Store, options: FillOptions): Row {
  const pull = pullRef(s, `${options.repo}#1`), limit = integer(options.limit ?? 100, 'limit', 1, 5000);
  const pulls = JSON.parse((options.gh ?? runGh)(['pr', 'list', '--repo', pull.repo, '--state', 'merged', '--limit', String(limit), '--json', 'number,title,headRefName,body,mergedAt,mergeCommit'])) as PullRecord[];
  const work = (): Row => {
    const items: Row[] = []; let kept = 0;
    for (const p of pulls) {
      const ref = { repo: pull.repo, number: p.number };
      if (find(s, ref)) { kept++; continue; }
      const mergedAt = new Date(p.mergedAt).toISOString(), named = namedTasks({ title: p.title, headRefName: p.headRefName, body: p.body ?? '' });
      // A number that is no task here, or one made after the merge, is not what the pull request was done for.
      const tasks = named.tasks.flatMap(n => s.get("SELECT * FROM tasks WHERE workspace_id=? AND id=? AND created_at<=?", s.ws, n, mergedAt) ?? []);
      const authors = olderAuthors(s, p.headRefName, tasks, mergedAt), commit = p.mergeCommit?.oid ?? null;
      items.push({ pull: pullName(ref), commit, merged_at: mergedAt, tasks: tasks.map(t => `T${t.id}`), from: tasks.length ? named.from : null, authors });
      if (!options.apply) continue;
      const id = s.run('INSERT INTO merges(workspace_id,repository,number,commit_sha,merged_at,source,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?)',
        s.ws, ref.repo, ref.number, commit, mergedAt, 'filled', s.requireActor(), now()).lastInsertRowid;
      for (const t of tasks) s.run('INSERT INTO merge_tasks(merge_id,workspace_id,task_id) VALUES(?,?,?)', id, s.ws, t.id);
      setAuthors(s, id, authors);
    }
    const with_task = items.filter(i => i.tasks.length).length, with_model = items.filter(i => i.authors.length).length;
    if (options.apply && items.length) s.event('merge', pull.repo, 'filled', { pulls: items.map(i => i.pull), with_task, with_model });
    return { repository: pull.repo, applied: Boolean(options.apply), read: pulls.length, already_kept: kept, count: items.length, with_task, with_model, items };
  };
  return options.apply ? s.tx(work) : s.snapshot(work);
}

const authorText = (authors: Author[]) => authors.map(a => `${a.model}${a.effort ? ` (${a.effort})` : ''}${a.role ? ` as ${a.role}` : ''}`).join(', ') || 'model unknown';
const taskText = (tasks: (string | Row)[]) => tasks.map(t => typeof t === 'string' ? t : `${t.id} ${t.status}: ${String(t.title).replace(/\s+/g, ' ').slice(0, 160)}`);
export function formatMerge(m: Row): string {
  if (m.removed) return `${m.pull} removed.`;
  const head = `${m.pull} merged ${String(m.merged_at).slice(0, 16).replace('T', ' ')} UTC at ${m.commit ?? 'an unknown commit'}`;
  if (m.changed !== undefined) return `${head}${m.changed ? ' recorded' : ': already recorded'} · ${m.tasks.join(', ') || 'no task'} · ${authorText(m.authors)}${m.readers.length ? ` · read by ${m.readers.join(', ')}` : ''}`;
  return [head, `Written by: ${authorText(m.authors)}`, `Read by: ${m.readers.join(', ') || 'not recorded'}`, 'Tasks:', ...(m.tasks.length ? taskText(m.tasks) : ['none known']).map(x => `  ${x}`),
    ...(m.caused.length ? ['Bugs that name it as their cause:', ...taskText(m.caused).map(x => `  ${x}`)] : []), ...(m.source === 'filled' ? ['Filled in afterwards from the pull request and the task records.'] : [])].join('\n');
}
export function formatFill(r: Row): string {
  return [...r.items.map((i: Row) => `${i.pull} · ${i.tasks.length ? `${i.tasks.join(', ')} (${i.from})` : 'no task'} · ${authorText(i.authors)}`),
    `${r.repository}: ${r.read} merged pull requests read, ${r.already_kept} already kept, ${r.count} ${r.applied ? 'filled in' : 'to fill in'}; ${r.with_task} with a task, ${r.with_model} with a model.${r.applied || !r.count ? '' : ' Nothing is written yet: run it again with --apply.'}`].join('\n');
}
