import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { readReferences } from './pull-requests.js';
import type { Report } from './report.js';
import { lasted, quietAt, quietTasks } from './stalls.js';
import { waiterSpans } from './stats-time.js';
import { OWN_WRITE } from './mail-wait.js';
import { DEFAULT_NUDGE_MINUTES, nudgePace, PACES, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

/**
 * Session checks (docs/session-checks.md): sassato looks in its own records for what seems off, asks the role
 * concerned in a wake it was getting anyway, and keeps the answer. Events only, entity 'check', entity_id the
 * role asked: 'asked', 'missed' and 'explained', each naming the item by its key.
 */
export type CheckKind = 'done' | 'quiet' | 'checkpoint' | 'mail' | 'merge' | 'push' | 'question';

const RULES: Record<CheckKind, string> = {
  done: 'A finished task says what it led to.',
  quiet: 'A held task gets notes, or a block saying why not.',
  checkpoint: 'Checkpoint at least hourly.',
  mail: 'Mail that asks is answered or acknowledged.',
  merge: 'An approval names the head it read.',
  push: 'Work on a task only while holding it.',
  question: 'A question to a human is recorded before it is asked.',
};

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** An item is asked about at most this often. */
const ASKS = 2;
/** A wake looks this far back for finished tasks and merged notes: they are asked about at the next one. */
const LOOKBACK = 7 * 24 * HOUR;
/** How long after a write of its own a role counts as working, not waiting (as in the stats time table). */
const WORKING = 15 * MINUTE;

interface Item {
  key: string; kind: CheckKind; seen: string;
  /** When the time that must pass before the first ask began, and how much of it. */
  from: number; need: number;
  /** Count only the time the role was working. */
  working?: boolean;
}
export interface Ask { event: string; seen: string; rule: string; again: boolean }

/** The record at which the checks were last turned on; undefined while they are off. */
export function checksSince(s: Store, settings: WorkspaceSettings = workspaceSettings(s)): { id: number; at: number } | undefined {
  if (!settings.checks) return undefined;
  const on = s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'
    AND json_extract(detail,'$.settings.checks') AND NOT coalesce(json_extract(detail,'$.before.checks'),0)
    ORDER BY id DESC LIMIT 1`, s.ws);
  return on ? { id: Number(on.id), at: Date.parse(on.created_at) } : undefined;
}

const stallNeed = (settings: WorkspaceSettings): number => PACES[settings.pace].stallHours * HOUR;
/** The nudge interval; with the nudge off, its default. */
const interval = (settings: WorkspaceSettings): number => (nudgePace(settings).minutes || DEFAULT_NUDGE_MINUTES) * MINUTE;

/** The kinds read from one record: only those a week old or newer are first asked about. */
const FROM_RECORD: CheckKind[] = ['done', 'merge', 'push', 'question'];

const noteOf = (detail: string): string => String(JSON.parse(detail).note ?? '');

/** Whether a text names what a task led to: a pull request, another task, a commit, a question or a fact. */
function namesResult(words: string, task: string, settings: WorkspaceSettings, facts: Set<string>): boolean {
  const { refs, unresolved } = readReferences(words, settings.pull_repositories);
  return refs.length > 0 || unresolved || /#[1-9]\d*\b|\bH[1-9]\d*\b/.test(words) || commits(words).length > 0
    || (words.match(/\bT[1-9]\d*\b/g) ?? []).some((id) => id !== task)
    || (words.match(/[\w-]+(?:\.[\w-]+)*/g) ?? []).some((word) => facts.has(word));
}

/** The commits a text names: hexadecimal words with a digit and a letter in them, so that a date or a count is none. */
const commits = (words: string): string[] => (words.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter((word) => /[0-9]/.test(word) && /[a-f]/.test(word));

/** Everything about one role that seems off now, due or not. An item that is no longer here is cleared. */
function items(s: Store, role: string, settings: WorkspaceSettings, since: { id: number; at: number }, after = 0): Item[] {
  const found: Item[] = [], recent = new Date(after).toISOString();
  // A one-word key would be found in ordinary text.
  const facts = new Set(s.all('SELECT key FROM facts WHERE workspace_id=?', s.ws).map((fact) => String(fact.key)).filter((key) => /[.-]/.test(key)));

  for (const done of s.all(`SELECT e.id,e.entity_id,e.detail,e.created_at FROM events e JOIN tasks t ON t.workspace_id=e.workspace_id AND 'T'||t.id=e.entity_id
      WHERE e.workspace_id=? AND e.id>? AND e.entity='task' AND e.action='completed' AND e.actor=? AND e.created_at>=? AND t.status='done' AND t.kind='work' AND t.title NOT LIKE 'Feedback%'
        AND NOT EXISTS (SELECT 1 FROM events l WHERE l.workspace_id=e.workspace_id AND l.entity='task' AND l.entity_id=e.entity_id AND l.action='completed' AND l.id>e.id)
      ORDER BY e.id`, s.ws, since.id, role, recent)) {
    const task = String(done.entity_id);
    const notes = s.all(`SELECT id,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('note','submitted') AND json_extract(detail,'$.aside') IS NULL ORDER BY id`, s.ws, task);
    const before = notes.filter((note) => Number(note.id) < Number(done.id)).at(-1);
    // A reference it was closed with is a result. Else the last note before it, or a note since, has to name one.
    if (JSON.parse(done.detail).ref) continue;
    // So is an answer a human gave on the task.
    if (s.get(`SELECT 1 AS found FROM questions WHERE workspace_id=? AND task_id=? AND status='answered'`, s.ws, Number(task.slice(1)))) continue;
    const said = [before ? noteOf(before.detail) : '',
      ...notes.filter((note) => Number(note.id) > Number(done.id)).map((note) => noteOf(note.detail))];
    if (said.some((words) => namesResult(words, task, settings, facts))) continue;
    found.push({ key: `done:E${done.id}`, kind: 'done', seen: `${task} done, its last note names no result`, from: Date.parse(done.created_at), need: 0 });
  }

  for (const quiet of quietTasks(s)) {
    if (quiet.owner !== role) continue;
    found.push({ key: quietKey(quiet), kind: 'quiet', seen: `${quiet.id} doing, no write on it for ${PACES[settings.pace].stallHours} h`,
      from: Math.max(Date.parse(quiet.written), since.at), need: stallNeed(settings) });
  }

  // The longest-held task counts, so that taking another does not start the hour again.
  const held = s.all(`SELECT t.id,coalesce((SELECT max(created_at) FROM events WHERE workspace_id=t.workspace_id AND entity='task' AND entity_id='T'||t.id
      AND action IN ('claimed','handed-off')),t.created_at) AS taken FROM tasks t WHERE t.workspace_id=? AND t.owner=? AND t.status='doing' AND t.kind='work'`, s.ws, role);
  if (held.length) {
    const saved = s.get(`SELECT id,created_at FROM events WHERE workspace_id=? AND entity='checkpoint' AND entity_id=? AND action='saved' ORDER BY id DESC LIMIT 1`, s.ws, role);
    const taken = Math.min(...held.map((task) => Date.parse(task.taken)));
    // One item per saved checkpoint, whatever is closed or taken after it.
    const savedAt = saved ? Date.parse(saved.created_at) : 0;
    const key = saved ? `checkpoint:E${saved.id}` : 'checkpoint:none';
    found.push({ key, kind: 'checkpoint', seen: `holding ${held.map((task) => `T${task.id}`).join(', ')}, no checkpoint for an hour of work`,
      from: Math.max(savedAt, taken, since.at), need: HOUR, working: true });
  }

  for (const mail of s.all(`SELECT m.id,m.sender,m.urgent,m.created_at FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
      WHERE r.workspace_id=? AND r.recipient=? AND r.state IN ('unread','read') AND (m.urgent=1 OR m.reply=1) AND m.sender!=? AND m.created_at>=? ORDER BY m.id`,
      s.ws, role, role, new Date(since.at).toISOString())) {
    found.push({ key: `mail:M${mail.id}`, kind: 'mail', seen: `M${mail.id} from ${mail.sender} (${mail.urgent ? 'urgent' : 'needs-reply'}) not acknowledged`,
      from: Date.parse(mail.created_at), need: mail.urgent ? interval(settings) : stallNeed(settings) });
  }

  const reports = s.all(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND id>? AND entity='report' AND entity_id=? AND created_at>=? ORDER BY id`, s.ws, since.id, role, recent)
    .map((row) => ({ id: Number(row.id), kind: String(row.action), at: Date.parse(row.created_at), ...JSON.parse(row.detail) as Report & { task?: string; held?: boolean } }))
    .filter((step) => step.state !== 'failed');
  const approves = (task: string, head: string, before = Number.MAX_SAFE_INTEGER): boolean =>
    s.all(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-approved' AND id<?`, s.ws, task, before)
      .some((review) => commits(noteOf(review.detail)).some((named) => head.startsWith(named) || named.startsWith(head)));
  const reviewed = (task: string, before: number): boolean =>
    !!s.get(`SELECT 1 AS found FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND id<? AND action IN ('submitted','review-approved','review-rejected')`, s.ws, task, before);
  /** The tasks whose submission or notes name a pull request. */
  const naming = ({ repo, pr }: { repo?: string; pr?: number }): string[] => {
    if (!repo || !pr) return [];
    return s.all(`SELECT DISTINCT entity_id,detail FROM events WHERE workspace_id=? AND entity='task' AND action IN ('submitted','note') AND json_extract(detail,'$.aside') IS NULL AND (detail LIKE ? OR detail LIKE ?)`, s.ws, `%#${pr}%`, `%/pull/${pr}%`)
      .filter((row) => readReferences(noteOf(row.detail), settings.pull_repositories).refs.some((ref) => ref.number === pr && ref.repo.toLowerCase() === repo.toLowerCase()))
      .map((row) => String(row.entity_id));
  };
  /**
   * The tasks a merge belongs to: its branch's, else those that name the pull request. None when the records give
   * the pull request to other tasks than the branch's: the merge ran from another checkout, so only a head the command
   * names counts, against those tasks.
   */
  const tasksOf = (step: { task?: string; repo?: string; pr?: number; pinned?: boolean }): string[] => {
    const named = naming(step);
    if (!step.task) return named;
    if (!named.length || named.includes(step.task)) return [step.task];
    // A head the command itself pins to is the pull request's, whichever checkout it ran in.
    return step.pinned ? named : [];
  };

  for (const step of reports) {
    if (step.kind === 'push' && step.task && step.held === false) {
      const key = `push:${step.task}:${step.branch}`;
      if (!found.some((item) => item.key === key)) found.push({ key, kind: 'push', seen: `${step.branch} pushed, and ${step.task} was not held by you`, from: step.at, need: 0 });
    }
    if (step.kind === 'merge' && step.head) {
      const head = step.head, tasks = [...new Set(tasksOf(step))].filter((task) => reviewed(task, step.id));
      const key = `merge:${step.repo ?? ''}:${head}`;
      if (tasks.length && !tasks.some((task) => approves(task, head, step.id)) && !found.some((item) => item.key === key)) {
        found.push({ key, kind: 'merge', seen: `a merge run at ${head.slice(0, 12)} (${tasks.join(', ')}), a head no approved review on it names`, from: step.at, need: 0 });
      }
    }
  }

  const humans = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws).map((row) => String(row.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (humans.length) {
    const waiting = new RegExp(`(?<!\\b(?:not|no longer|nothing) )\\bwait(?:s|ing)? on (?:${humans.join('|')})(?![\\w-])`, 'i');
    // A question number, or a task only a human can do, is the record.
    const recorded = (words: string): boolean => /\bH[1-9]\d*\b/.test(words) || (words.match(/\bT[1-9]\d*\b/g) ?? [])
      .some((task) => !!s.get('SELECT 1 AS found FROM tasks WHERE workspace_id=? AND id=? AND human_only=1', s.ws, Number(task.slice(1))));
    const asked = (words: string): boolean => waiting.test(words) && !recorded(words);
    for (const note of s.all(`SELECT id,entity_id,detail,created_at FROM events WHERE workspace_id=? AND id>? AND entity='task' AND action='note' AND actor=? AND created_at>=? ORDER BY id`, s.ws, since.id, role, recent)) {
      if (asked(noteOf(note.detail))) found.push({ key: `question:E${note.id}`, kind: 'question', seen: `your note on ${note.entity_id} (E${note.id}) says it waits on a human and names no question`, from: Date.parse(note.created_at), need: 0 });
    }
    for (const mail of s.all('SELECT id,body,created_at FROM messages WHERE workspace_id=? AND sender=? AND created_at>=? ORDER BY id', s.ws, role, new Date(Math.max(since.at, after)).toISOString())) {
      if (asked(String(mail.body))) found.push({ key: `question:M${mail.id}`, kind: 'question', seen: `your M${mail.id} says it waits on a human and names no question`, from: Date.parse(mail.created_at), need: 0 });
    }
  }

  for (const note of s.all(`SELECT e.id,e.entity_id,e.detail,e.created_at FROM events e JOIN tasks t ON t.workspace_id=e.workspace_id AND 'T'||t.id=e.entity_id
      WHERE e.workspace_id=? AND e.id>? AND e.entity='task' AND e.action='note' AND e.actor=? AND e.created_at>=? AND t.kind='work'
        AND EXISTS (SELECT 1 FROM events v WHERE v.workspace_id=e.workspace_id AND v.entity='task' AND v.entity_id=e.entity_id AND v.id<e.id AND v.action IN ('submitted','review-approved','review-rejected'))
      ORDER BY e.id`, s.ws, since.id, role, recent)) {
    const words = noteOf(note.detail);
    if (!/(?<!\b(?:not|not yet|to be) )\bmerged\b/i.test(words)) continue;
    // A note that names no commit says nothing an approval could be matched with.
    const named = commits(words);
    if (!named.length) continue;
    // A merge a hook reported is judged from that record, not from the note about it.
    if (reports.some((step) => step.kind === 'merge' && step.head && tasksOf(step).includes(String(note.entity_id)) && named.some((commit) => step.head!.startsWith(commit) || commit.startsWith(step.head!)))) continue;
    const approved = s.all(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-approved'`, s.ws, note.entity_id)
      .some((review) => commits(noteOf(review.detail)).some((head) => named.some((commit) => commit.startsWith(head) || head.startsWith(commit))));
    if (approved) continue;
    found.push({ key: `merge:E${note.id}`, kind: 'merge', seen: `${note.entity_id} noted as merged, no approved review on it names a commit of that note`, from: Date.parse(note.created_at), need: 0 });
  }
  return found;
}

export const quietKey = (quiet: { id: string; written: string }): string => `quiet:${quiet.id}:${quiet.written}`;

interface History { asks: { id: number; at: number }[]; missed: number; why?: string }

function history(s: Store, role: string, after = 0): Map<string, History> {
  const items = new Map<string, History>();
  for (const event of s.all(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity='check' AND entity_id=? AND id>? ORDER BY id`, s.ws, role, after)) {
    const detail = JSON.parse(event.detail), key = String(detail.key);
    let item = items.get(key);
    if (!item) items.set(key, item = { asks: [], missed: 0 });
    if (event.action === 'asked') item.asks.push({ id: Number(event.id), at: Date.parse(event.created_at) });
    else if (event.action === 'missed') item.missed++;
    else item.why = String(detail.why);
  }
  return items;
}

/** Whether the stall mail leaves a quiet task to its check: the owner has answered, or has not missed the ask and
 * the task is not yet `overdue` (twice the stall time on the clock, so that an owner that stops waking is named). */
export function leftToCheck(s: Store, role: string, key: string, since: number, overdue: boolean): boolean {
  const item = history(s, role, since).get(key);
  if (item?.why !== undefined) return true;
  return !item?.missed && !overdue;
}

/** When the role was working: the stretch after each write of its own. */
function workingSpans(s: Store, role: string, from: number): { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  for (const write of s.all(`SELECT created_at FROM events WHERE workspace_id=? AND actor=? AND created_at>=? AND entity!='idle' AND ${OWN_WRITE} ORDER BY id`,
      s.ws, role, new Date(from - WORKING).toISOString())) {
    const at = Date.parse(write.created_at), last = spans.at(-1);
    if (last && at <= last.to) last.to = at + WORKING;
    else spans.push({ from: at, to: at + WORKING });
  }
  return spans;
}

/**
 * The asks a wake of the acting role carries, recorded here. Nothing while the checks are off, inside the quiet
 * hours, or for a human.
 */
export function askChecks(s: Store, now: number): Ask[] {
  const role = s.requireActor();
  const due = (): boolean => {
    const settings = workspaceSettings(s);
    return !!settings.checks && s.role(role).kind !== 'human' && !quietAt(settings.quiet_hours)(now);
  };
  // What there is to record: an ask, a miss of the one before, or both.
  type Step = { item: Item; missed?: number; ask: boolean };
  const plan = (): Step[] => {
    if (!due()) return [];
    const settings = workspaceSettings(s), since = checksSince(s, settings);
    if (!since) return [];
    const quiet = quietAt(settings.quiet_hours), known = history(s, role, since.id);
    let waited: ReturnType<typeof waiterSpans> | undefined;
    const passed = (from: number, need: number, working?: boolean): boolean => {
      if (!need) return true;
      if (now - from < need) return false;
      return lasted(from, now, need, quiet, working ? workingSpans(s, role, from) : (waited ??= waiterSpans(s, role, now - 2 * LOOKBACK, now, false)));
    };
    // Twice as far back as a first ask goes, so that one already asked is not lost before its miss and repeat.
    return items(s, role, settings, since, now - 2 * LOOKBACK).flatMap((item): Step[] => {
      const asked = known.get(item.key);
      if (!asked) {
        const old = FROM_RECORD.includes(item.kind) && item.from < now - LOOKBACK;
        return !old && passed(item.from, item.need, item.working) ? [{ item, ask: true }] : [];
      }
      const last = asked.asks.at(-1)!;
      if (asked.why !== undefined || asked.missed >= ASKS || !passed(last.at, interval(settings))) return [];
      return [{ item, missed: last.id, ask: asked.asks.length < ASKS }];
    });
  };
  // Most wakes have nothing to record: look without the write lock first, and again inside it.
  if (!s.snapshot(plan).length) return [];
  return s.tx(() => plan().flatMap(({ item, missed, ask }) => {
    if (missed !== undefined) s.event('check', role, 'missed', { key: item.key, ask: `E${missed}` });
    if (!ask) return [];
    const { key, kind, seen } = item;
    return [{ event: `E${s.event('check', role, 'asked', { key, kind, seen })}`, seen, rule: RULES[kind], again: missed !== undefined }];
  }));
}

/** A role's answer to an ask, or a human's for it. It closes the item. */
export function explain(s: Store, ask: string, why: string): Row {
  const actor = s.requireActor(), words = text(why, 'explanation', 500);
  check(/^E[1-9]\d*$/.test(ask), 'Name the ask by its event, such as E123');
  return s.tx(() => {
    const asked = s.get(`SELECT entity_id,detail FROM events WHERE workspace_id=? AND id=? AND entity='check' AND action='asked'`, s.ws, Number(ask.slice(1)));
    check(asked, `${ask} is not an ask in this workspace`, 3);
    const role = String(asked!.entity_id);
    check(role === actor || s.role(actor).kind === 'human', `${ask} was asked of ${role}`, 3);
    const key = String(JSON.parse(asked!.detail).key), since = checksSince(s)?.id ?? 0;
    check(Number(ask.slice(1)) > since, `${ask} was asked before the checks were last turned on`, 4);
    check(history(s, role, since).get(key)?.why === undefined, `${ask} is answered already`, 4);
    return { event: `E${s.event('check', role, 'explained', { key, ask, why: words })}`, ask, role };
  });
}

/** What was asked, answered and missed. Read-only; nothing is mailed. */
export function listChecks(s: Store, options: { since?: string; role?: string } = {}): Row[] {
  const from = options.since === undefined ? 0 : Date.parse(options.since);
  check(Number.isFinite(from), '--since takes a date such as 2027-01-31');
  if (options.role !== undefined) s.role(options.role);
  const settings = workspaceSettings(s), since = checksSince(s, settings);
  const roles = options.role !== undefined ? [options.role]
    : s.all(`SELECT DISTINCT entity_id FROM events WHERE workspace_id=? AND entity='check' ORDER BY entity_id`, s.ws).map((row) => String(row.entity_id));
  return roles.flatMap((role) => {
    const open = since ? new Set(items(s, role, settings, since).map((item) => item.key)) : undefined;
    return [...history(s, role)].flatMap(([key, item]) => {
      const first = item.asks[0];
      if (!first || item.asks.at(-1)!.at < from) return [];
      const seen = JSON.parse(s.get('SELECT detail FROM events WHERE id=?', first.id)!.detail).seen;
      const state = item.why !== undefined ? 'explained' : item.missed >= ASKS ? 'missed' : open && !open.has(key) ? 'cleared' : 'open';
      return [{ role, seen, asks: item.asks.map((ask) => `E${ask.id}`), asked_at: new Date(first.at).toISOString(), state, missed: item.missed, ...(item.why !== undefined ? { why: item.why } : {}) }];
    });
  });
}

export function renderChecks(rows: Row[]): string {
  if (!rows.length) return 'No session check has asked anything.';
  return rows.map((row) => `${row.asks.join(', ')} · ${row.role} · ${row.state}${row.missed && row.state !== 'missed' ? ' (missed once)' : ''} · ${row.asked_at.slice(0, 16)}Z · ${row.seen}${row.why !== undefined ? ` · ${row.why}` : ''}`).join('\n');
}
