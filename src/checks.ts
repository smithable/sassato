import type { Store, Row } from './storage.js';
import { check, text } from './errors.js';
import { readReferences } from './pull-requests.js';
import { lasted, quietAt, quietTasks } from './stalls.js';
import { waiterSpans } from './stats-time.js';
import { DEFAULT_NUDGE_MINUTES, nudgePace, PACES, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

/**
 * Session checks (docs/session-checks.md): sassato looks in its own records for what seems off, asks the role
 * concerned in a wake it was getting anyway, and keeps the answer. Events only, entity 'check', entity_id the
 * role asked: 'asked', 'missed' and 'explained', each naming the item by its key.
 */
export type CheckKind = 'done' | 'quiet' | 'checkpoint' | 'mail' | 'merge';

const RULES: Record<CheckKind, string> = {
  done: 'A finished task says what it led to.',
  quiet: 'A held task gets notes, or a block saying why not.',
  checkpoint: 'Checkpoint at least hourly.',
  mail: 'Mail that asks is answered or acknowledged.',
  merge: 'An approval names the head it read.',
};

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** An item is asked about at most this often. */
const ASKS = 2;

interface Item {
  key: string; kind: CheckKind; seen: string;
  /** When the time that must pass before the first ask began, and how much of it. */
  from: number; need: number;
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

const noteOf = (detail: string): string => String(JSON.parse(detail).note ?? '');

/** Whether a text names what a task led to: a pull request, or another task. */
function namesResult(words: string, task: string, settings: WorkspaceSettings): boolean {
  const { refs, unresolved } = readReferences(words, settings.pull_repositories);
  return refs.length > 0 || unresolved || (words.match(/\bT[1-9]\d*\b/g) ?? []).some((id) => id !== task);
}

/** The commits a text names: hexadecimal words with a digit in them. */
const commits = (words: string): string[] => (words.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter((word) => /[0-9]/.test(word));

/** Everything about one role that seems off now, due or not. An item that is no longer here is cleared. */
function items(s: Store, role: string, settings: WorkspaceSettings, since: { id: number; at: number }): Item[] {
  const found: Item[] = [];

  for (const done of s.all(`SELECT e.id,e.entity_id,e.detail,e.created_at FROM events e JOIN tasks t ON t.workspace_id=e.workspace_id AND 'T'||t.id=e.entity_id
      WHERE e.workspace_id=? AND e.id>? AND e.entity='task' AND e.action='completed' AND e.actor=? AND t.status='done' AND t.kind='work' ORDER BY e.id`, s.ws, since.id, role)) {
    const task = String(done.entity_id);
    const notes = s.all(`SELECT id,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('note','submitted') ORDER BY id`, s.ws, task);
    const before = notes.filter((note) => Number(note.id) < Number(done.id)).at(-1);
    // A reference it was closed with is a result. Else the last note before it, or a note since, has to name one.
    if (JSON.parse(done.detail).ref) continue;
    const said = [before ? noteOf(before.detail) : '',
      ...notes.filter((note) => Number(note.id) > Number(done.id)).map((note) => noteOf(note.detail))];
    if (said.some((words) => namesResult(words, task, settings))) continue;
    found.push({ key: `done:E${done.id}`, kind: 'done', seen: `${task} done, its last note names no pull request or other task`, from: Date.parse(done.created_at), need: 0 });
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
    found.push({ key: `checkpoint:${saved ? `E${saved.id}` : 'none'}`, kind: 'checkpoint', seen: `holding ${held.map((task) => `T${task.id}`).join(', ')}, no checkpoint for an hour`,
      from: Math.max(saved ? Date.parse(saved.created_at) : 0, taken, since.at), need: HOUR });
  }

  for (const mail of s.all(`SELECT m.id,m.sender,m.urgent,m.created_at FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
      WHERE r.workspace_id=? AND r.recipient=? AND r.state IN ('unread','read') AND (m.urgent=1 OR m.reply=1) AND m.sender!=? AND m.created_at>=? ORDER BY m.id`,
      s.ws, role, role, new Date(since.at).toISOString())) {
    found.push({ key: `mail:M${mail.id}`, kind: 'mail', seen: `M${mail.id} from ${mail.sender} (${mail.urgent ? 'urgent' : 'needs-reply'}) not acknowledged`,
      from: Date.parse(mail.created_at), need: mail.urgent ? interval(settings) : stallNeed(settings) });
  }

  for (const note of s.all(`SELECT e.id,e.entity_id,e.detail,e.created_at FROM events e JOIN tasks t ON t.workspace_id=e.workspace_id AND 'T'||t.id=e.entity_id
      WHERE e.workspace_id=? AND e.id>? AND e.entity='task' AND e.action='note' AND e.actor=? AND t.kind='work' ORDER BY e.id`, s.ws, since.id, role)) {
    const words = noteOf(note.detail);
    if (!/(?<!\b(?:not|not yet|to be) )\bmerged\b/i.test(words)) continue;
    // A note that names no commit says nothing an approval could be matched with.
    const named = commits(words);
    if (!named.length) continue;
    const approved = s.all(`SELECT detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-approved'`, s.ws, note.entity_id)
      .some((review) => commits(noteOf(review.detail)).some((head) => named.some((commit) => commit.startsWith(head) || head.startsWith(commit))));
    if (approved) continue;
    found.push({ key: `merge:E${note.id}`, kind: 'merge', seen: `${note.entity_id} noted as merged, no approved review on it names a commit of that note`, from: Date.parse(note.created_at), need: 0 });
  }
  return found;
}

export const quietKey = (quiet: { id: string; written: string }): string => `quiet:${quiet.id}:${quiet.written}`;

interface History { asks: { id: number; at: number }[]; missed: number; why?: string }

function history(s: Store, role: string): Map<string, History> {
  const items = new Map<string, History>();
  for (const event of s.all(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity='check' AND entity_id=? ORDER BY id`, s.ws, role)) {
    const detail = JSON.parse(event.detail), key = String(detail.key);
    let item = items.get(key);
    if (!item) items.set(key, item = { asks: [], missed: 0 });
    if (event.action === 'asked') item.asks.push({ id: Number(event.id), at: Date.parse(event.created_at) });
    else if (event.action === 'missed') item.missed++;
    else item.why = String(detail.why);
  }
  return items;
}

/** Whether the stall mail leaves a quiet task to its check: the owner has answered, or has been or can still be
 * asked and has not missed it. `unasked` says that twice the stall time has passed with no wake to carry an ask. */
export function leftToCheck(s: Store, role: string, key: string, unasked: () => boolean): boolean {
  const item = history(s, role).get(key);
  if (item?.why !== undefined) return true;
  if (item?.missed) return false;
  return item ? true : !unasked();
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
  if (!s.snapshot(due)) return [];
  return s.tx(() => {
    const settings = workspaceSettings(s), since = checksSince(s, settings);
    if (!since || !due()) return [];
    const quiet = quietAt(settings.quiet_hours), known = history(s, role), asks: Ask[] = [];
    let spans: ReturnType<typeof waiterSpans> | undefined;
    const passed = (from: number, need: number): boolean => {
      if (!need) return true;
      if (now - from < need) return false;
      spans ??= waiterSpans(s, role, from - 30 * 24 * HOUR, now);
      return lasted(from, now, need, quiet, spans);
    };
    for (const item of items(s, role, settings, since)) {
      const asked = known.get(item.key) ?? { asks: [], missed: 0 };
      if (asked.why !== undefined) continue;
      const last = asked.asks.at(-1);
      if (!last) { if (!passed(item.from, item.need)) continue; }
      else {
        if (asked.missed >= ASKS || !passed(last.at, interval(settings))) continue;
        s.event('check', role, 'missed', { key: item.key, ask: `E${last.id}` });
        if (asked.asks.length >= ASKS) continue;
      }
      const seen = item.seen, rule = RULES[item.kind];
      asks.push({ event: `E${s.event('check', role, 'asked', { key: item.key, kind: item.kind, seen })}`, seen, rule, again: !!last });
    }
    return asks;
  });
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
    const key = String(JSON.parse(asked!.detail).key);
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
