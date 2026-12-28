import { type Row, type Store } from './storage.js';
import { mergeStats } from './merges.js';
import { check, name } from './errors.js';
import { verifyOf } from './verify-line.js';

/**
 * A read-only report from what sassato already stores (T1241): how long mail stayed unread, urgent
 * mail left unacknowledged, mail the role's saved cursor passed while it was still unread, time idle
 * with ready work, and how long review requests and questions to a human waited. No new tables;
 * what cannot be computed from the records is named in `not_stored`.
 */
export type StatsOptions = { since?: string; role?: string; now?: Date };

const MINUTE = 60_000;
const URGENT_ACK_MINUTES = 30;
const PASSED_MINUTES = 30;
const NAMED = 5;

type Wait = { minutes: number; open: boolean };
const classOf = (m: Row): 'now' | 'urgent' | 'needs-reply' | 'ordinary' =>
  m.immediate ? 'now' : m.urgent ? 'urgent' : m.reply ? 'needs-reply' : 'ordinary';
const elapsed = (from: string | number, to: string | number) => Math.max(0, new Date(to).getTime() - new Date(from).getTime());
const minutes = (from: string | number, to: string | number) => Math.round(elapsed(from, to) / MINUTE);
function summary(waits: Wait[]) {
  const sorted = waits.map(w => w.minutes).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = !sorted.length ? null : sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return { count: waits.length, open: waits.filter(w => w.open).length, median_minutes: median, longest_minutes: sorted.at(-1) ?? null };
}

export function stats(s: Store, options: StatsOptions = {}): Row {
  const now = (options.now ?? new Date()).toISOString();
  check(options.since === undefined || !Number.isNaN(Date.parse(options.since)), 'Use --since with a date, such as 2026-11-22', 2);
  const since = options.since === undefined ? '' : new Date(options.since).toISOString();
  const role = options.role === undefined ? undefined : name(options.role);
  if (role !== undefined) s.role(role);
  return s.snapshot(() => {
    // Mail: one row per receipt, with the message's class and its 'sent' event id (the cursor position).
    const mail = s.all(`SELECT m.id, m.sender, m.created_at, m.urgent, m.reply, m.immediate, r.recipient, r.read_at, r.done_at,
        (SELECT e.id FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='message' AND e.action='sent' AND e.entity_id='M'||m.id) AS event_id
      FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id
      JOIN roles ro ON ro.workspace_id=r.workspace_id AND ro.name=r.recipient AND ro.kind='agent'
      WHERE m.workspace_id=? AND m.created_at>=? ${role ? 'AND r.recipient=?' : ''} ORDER BY m.id`, ...[s.ws, since, ...(role ? [role] : [])]);
    const byRole = new Map<string, Record<string, Wait[]>>();
    const unread: Row[] = [];
    for (const m of mail) {
      const wait = { minutes: minutes(m.created_at, m.read_at ?? now), open: m.read_at === null };
      const classes = byRole.get(m.recipient) ?? {};
      (classes[classOf(m)] ??= []).push(wait);
      byRole.set(m.recipient, classes);
      unread.push({ message: `M${m.id}`, from: m.sender, to: m.recipient, class: classOf(m), ...wait });
    }
    const unreadByRole = [...byRole].sort(([a], [b]) => a.localeCompare(b)).map(([recipient, classes]) => ({
      role: recipient, ...Object.fromEntries(Object.entries(classes).map(([k, waits]) => [k, summary(waits)])),
    }));
    const longestUnread = unread.sort((a, b) => b.minutes - a.minutes).slice(0, NAMED);

    const urgentLate = mail.filter(m => (m.urgent || m.immediate) && elapsed(m.created_at, m.done_at ?? now) > URGENT_ACK_MINUTES * MINUTE)
      .map(m => ({ message: `M${m.id}`, to: m.recipient, minutes: minutes(m.created_at, m.done_at ?? now), open: m.done_at === null }))
      .sort((a, b) => b.minutes - a.minutes);

    // The T1233 symptom: a cursor the role saved reached past the message while it stayed unread for
    // 30 minutes or more after. Saves since 0.1.3 name the mail their wake listed, which splits the
    // listed-but-unread from the never listed; older saves leave it unknown.
    const saves = s.all(`SELECT id, entity_id AS role, created_at, json_extract(detail,'$.cursor') AS cursor, json_extract(detail,'$.delivered') AS delivered, json_extract(detail,'$.delivered_cut') AS cut FROM events
      WHERE workspace_id=? AND entity='notification-progress' AND action='saved' ${role ? 'AND entity_id=?' : ''} ORDER BY id`, ...[s.ws, ...(role ? [role] : [])]);
    const savesByRole = new Map<string, Row[]>();
    for (const save of saves) {
      const list = savesByRole.get(save.role) ?? [];
      list.push({ ...save, delivered: save.delivered === null ? null : new Set(JSON.parse(save.delivered) as string[]), cut: Boolean(save.cut) });
      savesByRole.set(save.role, list);
    }
    const passed: Row[] = [];
    for (const m of mail) {
      if (m.event_id === null) continue;
      const save = (savesByRole.get(m.recipient) ?? []).find(x => Number(x.cursor) >= Number(m.event_id) && x.created_at >= m.created_at);
      if (!save || (m.read_at !== null && m.read_at <= save.created_at)) continue;
      const after = minutes(save.created_at, m.read_at ?? now);
      if (elapsed(save.created_at, m.read_at ?? now) >= PASSED_MINUTES * MINUTE) passed.push({ message: `M${m.id}`, to: m.recipient, class: classOf(m), unread_minutes_after: after, open: m.read_at === null, listed: listedBefore(savesByRole.get(m.recipient) ?? [], `M${m.id}`, Number(m.event_id), m.read_at ?? now) });
    }
    passed.sort((a, b) => b.unread_minutes_after - a.unread_minutes_after);

    // Idle with ready work: each wake for the role's own work records since when it was idle with it, and the
    // ready tasks it named, so a spell can be checked against them (T1534).
    const idle = new Map<string, Map<number, Wait>>(), ready = new Map<string, Set<string>>();
    for (const row of s.all(`SELECT entity_id AS role, json_extract(detail,'$.idle_delivery.since') AS since_ms,
        json_extract(detail,'$.idle_delivery.delivered') AS delivered_ms, json_extract(detail,'$.idle_delivery.tasks') AS tasks FROM events
      WHERE workspace_id=? AND entity='notification-progress' AND action='saved' AND created_at>=?
        AND json_extract(detail,'$.idle_delivery.kind')='own-work' ${role ? 'AND entity_id=?' : ''}`, ...[s.ws, since, ...(role ? [role] : [])])) {
      const spells = idle.get(row.role) ?? new Map<number, Wait>();
      spells.set(Number(row.since_ms), { minutes: minutes(Number(row.since_ms), Number(row.delivered_ms)), open: false });
      idle.set(row.role, spells);
      const named = ready.get(row.role) ?? new Set<string>();
      try { for (const task of JSON.parse(row.tasks ?? '[]')) if (typeof task?.id === 'string') named.add(task.id); } catch { /* an unreadable list names nothing */ }
      ready.set(row.role, named);
    }
    const idleWithWork = [...idle].sort(([a], [b]) => a.localeCompare(b))
      .map(([r, spells]) => ({ role: r, ...summary([...spells.values()]), tasks: [...(ready.get(r) ?? [])] }));

    // Review requests: from each submit to the next verdict on that task.
    const reviewEvents = s.all(`SELECT entity_id AS task, actor, action, created_at FROM events_all WHERE workspace_id=? AND entity='task'
      AND action IN ('submitted','review-approved','review-rejected') AND created_at>=? ORDER BY id`, s.ws, since);
    const asked = new Map<string, Row>();
    const reviews: Row[] = [];
    for (const e of reviewEvents) {
      if (e.action === 'submitted') { asked.set(e.task, e); continue; }
      const submit = asked.get(e.task);
      if (!submit) continue;
      asked.delete(e.task);
      if (!role || submit.actor === role || e.actor === role) reviews.push({ task: e.task, author: submit.actor, reviewer: e.actor, minutes: minutes(submit.created_at, e.created_at), open: false });
    }
    for (const submit of asked.values()) if (!role || submit.actor === role) reviews.push({ task: submit.task, author: submit.actor, reviewer: null, minutes: minutes(submit.created_at, now), open: true });
    reviews.sort((a, b) => b.minutes - a.minutes);

    const questions = s.all(`SELECT id, task_id, asked_by, created_at, answered_at, status FROM questions
      WHERE workspace_id=? AND created_at>=? AND status IN ('pending','answered') ${role ? 'AND asked_by=?' : ''} ORDER BY id`, ...[s.ws, since, ...(role ? [role] : [])])
      .map(q => ({ question: `H${q.id}`, task: `T${q.task_id}`, asked_by: q.asked_by, minutes: minutes(q.created_at, q.answered_at ?? now), open: q.status === 'pending' }))
      .sort((a, b) => b.minutes - a.minutes);

    // Refused take, note, done, ask-human and add, kept apart because a refusal writes nothing else (T1387).
    const refusals = s.all(`SELECT role, verb, task, reason, code, created_at FROM refusals WHERE workspace_id=? AND created_at>=? ${role ? 'AND role=?' : ''} ORDER BY id DESC`, ...[s.ws, since, ...(role ? [role] : [])])
      .map(r => ({ role: r.role, verb: r.verb, task: r.task, reason: r.reason, code: r.code, at: r.created_at }));

    return {
      since: since || null, role: role ?? null, generated_at: now,
      mail_unread: { by_role: unreadByRole, longest: longestUnread },
      urgent_unacknowledged: { threshold_minutes: URGENT_ACK_MINUTES, count: urgentLate.length, longest: urgentLate.slice(0, NAMED) },
      passed_unread: { threshold_minutes: PASSED_MINUTES, count: passed.length, by_role: countBy(passed, 'to'), listed: countBy(passed, 'listed'), longest: passed.slice(0, NAMED) },
      idle_with_work: idleWithWork,
      reviews: { ...summary(reviews as Wait[]), longest: reviews.slice(0, NAMED) },
      human_questions: { ...summary(questions as Wait[]), longest: questions.slice(0, NAMED) },
      refused_writes: { count: refusals.length, by_role: countBy(refusals, 'role'), by_verb: countBy(refusals, 'verb'), latest: refusals.slice(0, NAMED) },
      not_stored: [
        'refused writes before schema 19 (take, note, done) and schema 39 (ask-human, add): a refusal wrote nothing then',
        'which mail a wake digest listed, before 0.1.3: older saved cursors do not name it, so those deliveries are listed as unknown',
        'how long a role was idle with work before its first own-work wake after a restart, and idle time with no wake at all (a waiter not armed)',
      ],
    };
  });
}

/** Whether a wake listed the mail between its sending and its reading: yes when a save names it; no only when
 * every save in that time names its whole list; otherwise unknown (an older build, a save without a list, a cut list). */
function listedBefore(saves: Row[], id: string, sentEvent: number, until: string): 'yes' | 'no' | 'unknown' {
  // The start is by event order (a save after the mail's own event); the end by time, as reading writes no event.
  const between = saves.filter(x => Number(x.id) > sentEvent && x.created_at <= until);
  if (between.some(x => x.delivered?.has(id))) return 'yes';
  return between.length && between.every(x => x.delivered !== null && !x.cut) ? 'no' : 'unknown';
}

function countBy(rows: Row[], key: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) out[row[key]] = (out[row[key]] ?? 0) + 1;
  return out;
}

const span = (m: number | null) => m === null ? '-' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`;
const open = (row: Row) => row.open ? ' (still open)' : '';

/** One screen of text. */
export function formatStats(r: Row): string {
  const lines = [`Stats${r.role ? ` for ${r.role}` : ''}${r.since ? ` since ${String(r.since).endsWith('T00:00:00.000Z') ? String(r.since).slice(0, 10) : String(r.since).slice(0, 16).replace('T', ' ') + ' UTC'}` : ''}.`, '', 'Mail unread, per delivery (one per recipient; count · median · longest; open = still unread):'];
  for (const row of r.mail_unread.by_role) {
    const parts = ['now', 'urgent', 'needs-reply', 'ordinary'].filter(k => row[k]).map(k => `${k} ${row[k].count} · ${span(row[k].median_minutes)} · ${span(row[k].longest_minutes)}${row[k].open ? ` · ${row[k].open} open` : ''}`);
    lines.push(`  ${row.role}: ${parts.join('; ')}`);
  }
  if (!r.mail_unread.by_role.length) lines.push('  none');
  for (const m of r.mail_unread.longest) lines.push(`  longest: ${m.message} ${m.class} ${m.from}→${m.to} ${span(m.minutes)}${open(m)}`);
  lines.push('', `Urgent deliveries not acknowledged within ${r.urgent_unacknowledged.threshold_minutes} minutes: ${r.urgent_unacknowledged.count}`);
  for (const m of r.urgent_unacknowledged.longest) lines.push(`  ${m.message} to ${m.to}: ${span(m.minutes)}${open(m)}`);
  lines.push('', `Deliveries a saved cursor passed while it stayed unread ${r.passed_unread.threshold_minutes}+ minutes: ${r.passed_unread.count}${r.passed_unread.count ? ` (${Object.entries(r.passed_unread.by_role).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`);
  if (r.passed_unread.count) lines.push(`  listed by a wake before it was read: ${['yes', 'no', 'unknown'].map(k => `${k} ${r.passed_unread.listed[k] ?? 0}`).join(', ')}`);
  for (const m of r.passed_unread.longest) lines.push(`  ${m.message} ${m.class} to ${m.to}: unread ${span(m.unread_minutes_after)} after, listed ${m.listed}${open(m)}`);
  lines.push('', 'Idle with ready work before a wake (spells · median · longest):');
  for (const row of r.idle_with_work) {
    const tasks = row.tasks.length ? ` · ready: ${row.tasks.slice(0, 8).join(', ')}${row.tasks.length > 8 ? ` and ${row.tasks.length - 8} more` : ''}` : '';
    lines.push(`  ${row.role}: ${row.count} · ${span(row.median_minutes)} · ${span(row.longest_minutes)}${tasks}`);
  }
  if (!r.idle_with_work.length) lines.push('  none');
  for (const [title, key, who] of [['Review requests', 'reviews', (x: Row) => `${x.task} by ${x.author}${x.reviewer ? `, read by ${x.reviewer}` : ''}`], ['Questions to a human', 'human_questions', (x: Row) => `${x.question} on ${x.task} from ${x.asked_by}`]] as const) {
    const w = r[key];
    lines.push('', `${title}: ${w.count} · median ${span(w.median_minutes)} · longest ${span(w.longest_minutes)}${w.open ? ` · ${w.open} open` : ''}`);
    for (const x of w.longest) lines.push(`  ${who(x)}: ${span(x.minutes)}${open(x)}`);
  }
  const refused = r.refused_writes;
  const counts = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ');
  lines.push('', `Refused take, note, done, ask-human and add: ${refused.count}${refused.count ? ` (${counts(refused.by_role)}; ${counts(refused.by_verb)})` : ''}`);
  for (const x of refused.latest) lines.push(`  ${x.at} ${x.role} ${x.verb}${x.task ? ` ${x.task}` : ''}: ${x.reason}`);
  lines.push('', 'Not stored, so not counted:', ...r.not_stored.map((x: string) => `  ${x}`));
  return lines.join('\n');
}

/** The spans in which a role held each task: from its own claim to the task's completion, drop, hand-over, release,
 * submission or another's claim (used by stats --day and by the token spread of stats tasks). */
type HeldTask = { task: string; from: number; to: number };
export function heldTasks(s: Store, role: string, until: string): HeldTask[] {
  return heldTasksByRole(s, [role], until).get(role)!;
}

export function heldTasksByRole(s: Store, roles: string[], until: string): Map<string, HeldTask[]> {
  const spans = new Map<string, HeldTask[]>(roles.map(role => [role, []]));
  if (!roles.length) return spans;
  const open = new Map<string, { role: string; from: number }>();
  for (const e of s.all(`SELECT entity_id,action,actor,created_at FROM events_all WHERE workspace_id=? AND entity='task'
      AND action IN ('claimed','completed','dropped','handed-off','released','submitted') AND created_at<? ORDER BY id`, s.ws, until)) {
    const task = String(e.entity_id), previous = open.get(task);
    const role = e.action === 'claimed' && spans.has(e.actor) ? String(e.actor) : undefined;
    if (previous && previous.role === role) continue;
    const at = Date.parse(e.created_at);
    if (previous) { spans.get(previous.role)!.push({ task, from: previous.from, to: at }); open.delete(task); }
    if (role !== undefined) open.set(task, { role, from: at });
  }
  for (const [task, { role, from }] of open) spans.get(role)!.push({ task, from, to: Infinity });
  return spans;
}

/**
 * T3033: one row per closing, written in the done's own transaction, with the figures sassato has then: the holder's
 * role and the model and effort its role record names, minutes from the first take of this closing (after its last
 * reopen) to done, minutes blocked in that time, refused writes on it, review verdicts, the feedback mark with the
 * note that holds its Verify line, and the questions on it a human answered: event and question numbers only, so the words
 * are read where they are kept when stats tasks runs, and said remove reaches every copy. Reopenings, later feedback tasks and tokens are counted when
 * stats tasks runs, since they come after.
 */
export function recordClosing(s: Store, row: Row): void {
  const task = `T${row.id}`, closedAt = String(row.completed_at), closed = Date.parse(closedAt);
  const holder = row.owner ?? s.requireActor();
  const role = s.get('SELECT provider,model,reasoning_effort FROM roles WHERE workspace_id=? AND name=?', s.ws, holder) ?? {};
  const events = s.all(`SELECT id,action,created_at,CASE WHEN json_valid(detail) THEN json_extract(detail,'$.after.status') END AS status FROM events_all
    WHERE workspace_id=? AND entity='task' AND entity_id=? ORDER BY id`, s.ws, task);
  const start = events.map(e => e.action).lastIndexOf('reopened') + 1, closing = events.slice(start);
  const taken = closing.find(e => e.action === 'claimed')?.created_at ?? null;
  const from = taken ? Date.parse(taken) : Date.parse(closing[0]?.created_at ?? closedAt);
  let blockedMs = 0, blockedSince: number | null = null;
  const add = (a: number, b: number) => { blockedMs += Math.max(0, Math.min(b, closed) - Math.max(a, from)); };
  for (const e of closing) {
    if (e.status === null) continue;
    const at = Date.parse(e.created_at);
    if (blockedSince !== null && e.status !== 'blocked') { add(blockedSince, at); blockedSince = null; }
    else if (blockedSince === null && e.status === 'blocked') blockedSince = at;
  }
  const since = closing[0]?.created_at ?? closedAt;
  const refused = Number(s.get("SELECT count(*) AS n FROM refusals WHERE workspace_id=? AND task=? AND verb IN ('take','note','done') AND created_at>=?", s.ws, task, since)?.n ?? 0);
  const rounds = closing.filter(e => e.action === 'review-approved' || e.action === 'review-rejected').length;
  const answered = s.all(`SELECT q.id FROM questions q JOIN roles r ON r.workspace_id=q.workspace_id AND r.name=q.answered_by AND r.kind='human'
    WHERE q.workspace_id=? AND q.task_id=? AND q.status='answered' ORDER BY q.id`, s.ws, row.id).map(q => `H${q.id}`);
  // The newest note or submission of this closing whose text holds a Verify line in its form (the line done checked).
  const verifyNote = row.johan_feedback ? s.all(`SELECT id,detail FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('note','submitted')
    AND id>? AND json_valid(detail) AND json_extract(detail,'$.aside') IS NULL ORDER BY id DESC`, s.ws, task, start ? Number(events[start - 1].id) : 0)
    .find(e => verifyOf([String(JSON.parse(e.detail).note ?? '')]))?.id ?? null : null;
  s.run(`INSERT INTO task_closings(workspace_id,task_id,closed_at,role,provider,model,effort,task_effort,category,size,taken_at,minutes,blocked_minutes,refusals,review_rounds,johan_feedback,verify_note,answered_questions)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, s.ws, row.id, closedAt, holder, role.provider ?? null, role.model ?? null, role.reasoning_effort ?? null,
    row.effort ?? null, row.category ?? null, row.size ?? null, taken, taken ? minutes(taken, closedAt) : null, Math.round(blockedMs / MINUTE), refused, rounds,
    row.johan_feedback ? 1 : 0, verifyNote, JSON.stringify(answered));
}

const SESSION_ID = /^[A-Za-z0-9._:@-]{1,200}$/;
/**
 * T3033: token figures per session span, from a helper outside sassato (lines of role, session id, from, to, input,
 * output, cached; tab or space separated; # starts a comment). All lines or none: a bad line refuses the file with its
 * number. A span already imported (same role, session, from and to) takes the newer figures.
 */
export function importTokens(s: Store, content: string): Row {
  const rows: (string | number)[][] = [];
  content.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const f = line.split(/\s+/), where = `Line ${i + 1}`;
    check(f.length === 7, `${where}: give role, session id, from, to, input, output, cached (7 fields, ${f.length} given)`, 2);
    const [role, session, fromAt, toAt, ...counts] = f;
    s.role(name(role));
    check(SESSION_ID.test(session), `${where}: a session id is letters, digits and . _ : @ - (at most 200)`, 2);
    check(!Number.isNaN(Date.parse(fromAt)) && !Number.isNaN(Date.parse(toAt)), `${where}: from and to are times, such as 2026-12-11T08:00:00Z`, 2);
    check(Date.parse(fromAt) <= Date.parse(toAt), `${where}: from is after to`, 2);
    check(counts.every(c => /^\d{1,15}$/.test(c)), `${where}: input, output and cached are whole numbers`, 2);
    rows.push([role, session, new Date(fromAt).toISOString(), new Date(toAt).toISOString(), ...counts.map(Number)]);
  });
  return s.tx(() => {
    const actor = s.requireActor(), at = new Date().toISOString();
    let added = 0;
    for (const r of rows) {
      const known = s.get('SELECT 1 FROM token_spans WHERE workspace_id=? AND role=? AND session_id=? AND from_at=? AND to_at=?', s.ws, ...r.slice(0, 4));
      s.run(`INSERT INTO token_spans(workspace_id,role,session_id,from_at,to_at,input,output,cached,imported_by,imported_at) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(workspace_id,role,session_id,from_at,to_at) DO UPDATE SET input=excluded.input,output=excluded.output,cached=excluded.cached,imported_by=excluded.imported_by,imported_at=excluded.imported_at`, s.ws, ...r, actor, at);
      if (!known) added++;
    }
    s.event('stats', 'tokens', 'imported', { spans: rows.length, added, replaced: rows.length - added });
    return { spans: rows.length, added, replaced: rows.length - added };
  });
}

type Tokens = { input: number; output: number; cached: number };
/** Each span's figures spread over the tasks its role held in that time, kept per role and task (role|T1): the span is cut where a hold begins or ends,
 * each piece goes in equal parts to the tasks held through it, and a piece in which none was held stays unassigned. */
function spreadTokens(s: Store, until: string): { byTask: Map<string, Tokens>; unassigned: Tokens } {
  const byTask = new Map<string, Tokens>(), unassigned = { input: 0, output: 0, cached: 0 }, held = new Map<string, ReturnType<typeof heldTasks>>();
  const put = (t: Tokens, r: Row, share: number) => { t.input += r.input * share; t.output += r.output * share; t.cached += r.cached * share; };
  for (const r of s.all('SELECT role,from_at,to_at,input,output,cached FROM token_spans WHERE workspace_id=? ORDER BY id', s.ws)) {
    if (!held.has(r.role)) held.set(r.role, heldTasks(s, r.role, until));
    const a = Date.parse(r.from_at), b = Date.parse(r.to_at), holds = held.get(r.role)!;
    if (b <= a) { // A span with no length goes to what was held at its moment.
      const at = holds.filter(h => h.from <= a && a < h.to);
      if (!at.length) put(unassigned, r, 1);
      for (const h of at) { const t = byTask.get(`${r.role}|${h.task}`) ?? { input: 0, output: 0, cached: 0 }; put(t, r, 1 / at.length); byTask.set(`${r.role}|${h.task}`, t); }
      continue;
    }
    const cuts = [...new Set([a, b, ...holds.flatMap(h => [h.from, h.to]).filter(x => x > a && x < b)])].sort((x, y) => x - y);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const share = (cuts[i + 1] - cuts[i]) / (b - a), through = holds.filter(h => h.from <= cuts[i] && cuts[i + 1] <= h.to);
      if (!through.length) { put(unassigned, r, share); continue; }
      for (const h of through) { const t = byTask.get(`${r.role}|${h.task}`) ?? { input: 0, output: 0, cached: 0 }; put(t, r, share / through.length); byTask.set(`${r.role}|${h.task}`, t); }
    }
  }
  return { byTask, unassigned };
}

const median = (values: number[]) => {
  const v = values.filter(x => Number.isFinite(x)).sort((a, b) => a - b), mid = v.length >> 1;
  return !v.length ? null : v.length % 2 ? Math.round(v[mid]) : Math.round((v[mid - 1] + v[mid]) / 2);
};
const total = (t: Tokens | undefined) => t ? Math.round(t.input + t.output) : NaN;
export type TaskStatsOptions = { since?: string; now?: Date };

/** T3033: closed tasks since a date, each with its latest closing's figures, and the sums per category, size, model and effort. */
export function taskStats(s: Store, options: TaskStatsOptions = {}): Row {
  check(options.since === undefined || !Number.isNaN(Date.parse(options.since)), 'Use --since with a date, such as 2026-11-22', 2);
  const since = options.since === undefined ? '' : new Date(options.since).toISOString(), now = (options.now ?? new Date()).toISOString();
  return s.snapshot(() => {
    // A task reopened and not closed again is not counted until its next done. A close confirmed by a second session
    // (T3105) counts from the confirm, as the closed-since list does (T3201).
    const rows = s.all(`SELECT c.* FROM task_closings c JOIN tasks t ON t.workspace_id=c.workspace_id AND t.id=c.task_id AND t.status='done' AND t.closing_since IS NULL
      WHERE c.workspace_id=? AND c.id=(SELECT max(id) FROM task_closings x WHERE x.workspace_id=c.workspace_id AND x.task_id=c.task_id)
      AND coalesce(t.confirmed_at,c.closed_at)>=? ORDER BY coalesce(t.confirmed_at,c.closed_at)`, s.ws, since);
    // Every reopen in the task's history, from before schema 34 too (a reopen follows a closing).
    const reopened = new Map<string, number>();
    for (const r of s.all(`SELECT entity_id,count(*) AS n FROM events_all WHERE workspace_id=? AND entity='task' AND action='reopened' GROUP BY entity_id`, s.ws)) reopened.set(r.entity_id, Number(r.n));
    const verifyNotes = new Map<number, string>(s.all(`SELECT c.verify_note AS id,e.detail FROM task_closings c JOIN events e ON e.workspace_id=c.workspace_id AND e.id=c.verify_note
      WHERE c.workspace_id=? AND json_valid(e.detail)`, s.ws).map(e => [Number(e.id), String(JSON.parse(e.detail).note ?? '')]));
    // Feedback tasks (their title starts Feedback) that name a task by its number.
    const named = new Map<string, number>();
    for (const f of s.all("SELECT title,body FROM tasks WHERE workspace_id=? AND title LIKE 'Feedback%'", s.ws))
      for (const id of new Set(`${f.title}\n${f.body}`.match(/\bT\d+\b/g) ?? [])) named.set(id, (named.get(id) ?? 0) + 1);
    const { byTask, unassigned } = spreadTokens(s, now);
    // A human's answers as they are kept now (a removed one reads as its removal).
    const answers = new Map<string, string>(s.all("SELECT id,answer FROM questions WHERE workspace_id=? AND status='answered'", s.ws).map(q => [`H${q.id}`, String(q.answer ?? '')]));
    const tasks = rows.map(r => {
      // The holder's own tokens on the task: another role that held it before (a reopen, a hand-over) is not credited to this model.
      const id = `T${r.task_id}`, t = byTask.get(`${r.role}|${id}`);
      return { task: id, closed_at: r.closed_at, role: r.role, provider: r.provider, model: r.model, effort: r.task_effort ?? r.effort, category: r.category, size: r.size,
        minutes: r.minutes, blocked_minutes: r.blocked_minutes, refusals: r.refusals, review_rounds: r.review_rounds, reopenings: reopened.get(id) ?? 0, feedback: named.get(id) ?? 0,
        tokens: t ? { input: Math.round(t.input), output: Math.round(t.output), cached: Math.round(t.cached) } : null,
        johan_feedback: Boolean(r.johan_feedback), verify: r.verify_note === null ? null : verifyOf([verifyNotes.get(Number(r.verify_note)) ?? '']),
        human_answers: (JSON.parse(r.answered_questions) as string[]).map(q => ({ question: q, answer: answers.get(q) ?? null })) };
    });
    const group = (key: 'category' | 'size' | 'model' | 'effort') => {
      const groups = new Map<string, Row[]>();
      for (const t of tasks) { const k = t[key] ?? 'unset'; groups.set(k, [...(groups.get(k) ?? []), t]); }
      return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([value, list]) => ({
        [key]: value, count: list.length, median_minutes: median(list.map(t => t.minutes ?? NaN)), median_tokens: median(list.map(t => total(t.tokens ?? undefined))),
        review_rounds: list.reduce((n, t) => n + t.review_rounds, 0), refusals: list.reduce((n, t) => n + t.refusals, 0),
        reopenings: list.reduce((n, t) => n + t.reopenings, 0), feedback: list.reduce((n, t) => n + t.feedback, 0),
        johan_feedback: list.filter(t => t.johan_feedback).length,
      }));
    };
    return {
      since: since || null, generated_at: now, count: tasks.length,
      by_category: group('category'), by_size: group('size'), by_model: group('model'), by_effort: group('effort'),
      merged: mergeStats(s, since),
      tokens_unassigned: { input: Math.round(unassigned.input), output: Math.round(unassigned.output), cached: Math.round(unassigned.cached) },
      tasks,
      not_stored: [
        'tasks closed before schema 34: no row was written at their done',
        'reads given only in mail or notes (not sassato review verdicts) are not review rounds',
        'tokens of a session before its role took a task, or while it held none, are unassigned; tokens are what import-tokens was given',
        'a pull request that two models wrote counts for both; one merged without sassato merge record, and not filled in, is in no count',
        'a task closes with its holder\'s tokens on it; tokens another role spent while it held the task are not in its figures',
      ],
    };
  });
}

/** One screen of text. */
export function formatTaskStats(r: Row): string {
  const lines = [`Closed tasks${r.since ? ` since ${String(r.since).slice(0, 10)}` : ''}: ${r.count}.`];
  const head = 'count · median minutes · median tokens · review rounds · refusals · reopenings · feedback';
  for (const key of ['category', 'size', 'model', 'effort']) {
    lines.push('', `By ${key} (${head}):`);
    for (const g of r[`by_${key}`]) lines.push(`  ${g[key]}: ${g.count} · ${g.median_minutes ?? '-'} · ${g.median_tokens ?? '-'} · ${g.review_rounds} · ${g.refusals} · ${g.reopenings} · ${g.feedback}`);
    if (!r[`by_${key}`].length) lines.push('  none');
  }
  const m = r.merged;
  lines.push('', `Merged pull requests per model (merged · bugs that name one as their cause): ${m.count} merged, ${m.bugs} bugs.`, ...m.by_model.map((g: Row) => `  ${g.model}: ${g.merged} · ${g.bugs}`));
  if (m.bugs_of_unrecorded) lines.push(`  Bugs whose pull request is not recorded: ${m.bugs_of_unrecorded}`);
  const u = r.tokens_unassigned;
  lines.push('', `Tokens in no held task: input ${u.input}, output ${u.output}, cached ${u.cached}`, '', 'Not stored, so not counted:', ...r.not_stored.map((x: string) => `  ${x}`));
  return lines.join('\n');
}
