// What nobody has looked at (T2270, docs/forgotten.md): a read-only listing beside prune. Prune asks what may be
// closed or corrected; this asks what was left lying. Each section is one rule, and nothing is changed.
import type { Row, Store } from './storage.js';
import { lastMark } from './words.js';
import { check, integer } from './errors.js';
import { contextLine } from './context-brief.js';
import { clip } from './prune.js';

export const FORGOTTEN_SECTIONS = ['unowned','parked-words','unread','unhandled','quiet-topics','questions','feedback'] as const;
export const UNHANDLED_HOURS = 4, UNREAD_DAYS = 2, PENDING_DAYS = 3, ANSWER_DAYS = 1, FEEDBACK_DAYS = 2;
const DAY = 86_400_000;
const open = "t.status NOT IN ('done','dropped')";
const lastEvent = "coalesce((SELECT max(e.created_at) FROM events e WHERE e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id),t.updated_at)";
export interface ForgottenData { days: number; sections: Record<string, Row[]> }

/**
 * Mail a role has read and then left, oldest read first (T2283): unacknowledged ${UNHANDLED_HOURS} hours after the read,
 * with nothing by that role since the read that is about it. About it: a mail or a task note of the role's that
 * names its M number, or, for mail on a task, a mail --re that task or a note on it. A human's inbox is not chased.
 */
export function unhandledMail(s: Store, role?: string): Row[] {
  const rows = s.all(`SELECT m.id,m.sender,m.task_id,m.urgent,m.reply,r.recipient,r.read_at FROM receipts r
    JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id JOIN roles o ON o.workspace_id=r.workspace_id AND o.name=r.recipient
    WHERE r.workspace_id=? AND r.state='read' AND o.kind!='human' AND r.read_at<?${role === undefined ? '' : ' AND r.recipient=?'}
    AND NOT EXISTS(SELECT 1 FROM messages a WHERE a.workspace_id=m.workspace_id AND a.sender=r.recipient AND a.task_id=m.task_id AND a.created_at>=r.read_at)
    AND NOT EXISTS(SELECT 1 FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='task' AND e.entity_id='T'||m.task_id AND e.action='note' AND e.actor=r.recipient AND e.created_at>=r.read_at)
    ORDER BY r.read_at,m.id`, s.ws, new Date(Date.now() - UNHANDLED_HOURS * 3_600_000).toISOString(), ...(role === undefined ? [] : [role]));
  // What each role has named since its oldest read, gathered once: a scan per mail would grow with both.
  const named = new Map<string, Map<number, string>>();
  const since = (recipient: string, from: string) => {
    const latest = new Map<number, string>();
    for (const x of [
      ...s.all('SELECT body AS text,created_at FROM messages WHERE workspace_id=? AND sender=? AND created_at>=?', s.ws, recipient, from),
      ...s.all("SELECT detail AS text,created_at FROM events WHERE workspace_id=? AND entity='task' AND action='note' AND actor=? AND created_at>=?", s.ws, recipient, from),
    ]) for (const hit of String(x.text).matchAll(/\bM([1-9]\d*)\b/g)) {
      const n = Number(hit[1]);
      if (String(x.created_at) > (latest.get(n) ?? '')) latest.set(n, String(x.created_at));
    }
    return latest;
  };
  return rows.filter((m) => {
    // Rows come oldest read first, so a role's first row sets how far back its words are gathered.
    let latest = named.get(m.recipient);
    if (!latest) named.set(m.recipient, latest = since(m.recipient, m.read_at));
    return !((latest.get(Number(m.id)) ?? '') >= m.read_at);
  });
}

export function forgotten(s: Store, options: { days?: number; sections?: string } = {}): ForgottenData {
  const quiet = integer(options.days ?? 7, 'days', 1, 3650);
  const wanted = options.sections === undefined ? [...FORGOTTEN_SECTIONS] : options.sections.split(',');
  check(wanted.length > 0 && wanted.every((x) => (FORGOTTEN_SECTIONS as readonly string[]).includes(x)), `--section takes ${FORGOTTEN_SECTIONS.join(', ')}`);
  return s.snapshot(() => {
    const at = Date.now(), before = (n: number) => new Date(at - n * DAY).toISOString();
    const row = (id: string, since: string, holder: unknown, text: unknown, rule: string): Row =>
      ({ id, age_days: Math.floor((at - Date.parse(since)) / DAY), since, holder: holder ?? null, text: clip(text), rule });
    const task = (r: Row, rule: string, since: string): Row => row(`T${r.id}`, since, r.owner ?? r.for_role, r.title, rule);
    const rules: Record<string, () => Row[]> = {
      unowned: () => s.all(`SELECT t.id,t.title,t.owner,t.for_role,t.priority,${lastEvent} AS last FROM tasks t WHERE t.workspace_id=? AND t.kind='work' AND ${open} AND t.owner IS NULL AND ${lastEvent}<?`, s.ws, before(quiet))
        .map((r) => task(r, `no owner, nothing recorded for ${quiet}+ days (priority ${r.priority})`, r.last)),
      // Parked: no owner and priority 0 or less. A human's words are an answered question on it, or a decision fact it cites.
      'parked-words': () => {
        const decisions = new Set(s.all("SELECT key FROM facts WHERE workspace_id=? AND key LIKE 'decisions.%'", s.ws).map((f) => String(f.key)));
        return s.all(`SELECT t.id,t.title,t.body,t.owner,t.for_role,${lastEvent} AS last,(SELECT max(q.id) FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='answered') AS answered
          FROM tasks t WHERE t.workspace_id=? AND t.kind='work' AND ${open} AND t.owner IS NULL AND t.priority<=0`, s.ws).flatMap((r) => {
          // A key ends where its own characters end, so a sentence's full stop is not part of it.
          const cited = (`${r.title}\n${r.body}`.match(/\bdecisions\.[\w./-]*\w/g) ?? []).find((k) => decisions.has(k));
          const mark = lastMark(s, Number(r.id));
          const words = r.answered ? `H${r.answered} is answered on it` : mark ? `${mark} marked newer words on it` : cited ? `it cites ${cited}` : undefined;
          return words ? [task(r, `parked, and ${words}`, r.last)] : [];
        });
      },
      // No mail text: a listing for everyone only points at a message; show reads it.
      unread: () => {
        const mail = s.all(`SELECT m.id,m.sender,m.urgent,m.reply,m.created_at,m.task_id,r.recipient FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
          WHERE r.workspace_id=? AND r.state='unread' AND m.created_at<? ORDER BY m.created_at,m.id`, s.ws, before(UNREAD_DAYS));
        const roles = new Map<string, Row[]>();
        for (const m of mail) roles.set(m.recipient, [...(roles.get(m.recipient) ?? []), m]);
        return [
          ...[...roles].map(([role, own]) => row(role, own[0].created_at, null, `${own.length} unread, oldest M${own[0].id}`, `unread ${UNREAD_DAYS}+ days`)),
          ...[...new Map(mail.filter((m) => m.urgent || m.reply).map((m) => [m.id, m])).values()].map((m) => row(`M${m.id}`, m.created_at, mail.filter((o) => o.id === m.id).map((o) => o.recipient).join(', '),
            `from ${m.sender}${m.task_id ? ` on T${m.task_id}` : ''}`, m.urgent ? 'urgent, still unread' : 'needs a reply, still unread')),
        ];
      },
      unhandled: () => unhandledMail(s).map((m) => row(`M${m.id}`, m.read_at, m.recipient, `from ${m.sender}${m.task_id ? ` on T${m.task_id}` : ''}`, `read ${UNHANDLED_HOURS}+ h ago, not handled`)),
      // A topic is quiet only when neither it nor an open task linked to it has moved.
      'quiet-topics': () => s.all(`SELECT t.id,t.title,t.owner,t.for_role,${lastEvent} AS last FROM tasks t WHERE t.workspace_id=? AND t.kind='topic' AND t.status='open'`, s.ws).flatMap((r) => {
        const linked = s.all(`SELECT t.id,${lastEvent} AS last FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND l.target='T'||t.id WHERE l.workspace_id=? AND l.topic_id=? AND l.status='linked' AND ${open}`, s.ws, r.id);
        const last = [r.last, ...linked.map((l) => l.last)].sort().pop() as string;
        return linked.length && last < before(quiet) ? [task(r, `${linked.length} open task(s) linked, nothing recorded for ${quiet}+ days`, last)] : [];
      }),
      questions: () => [
        ...s.all(`SELECT q.id,q.task_id,q.question,q.created_at,b.waiting_on FROM questions q JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id
          WHERE q.workspace_id=? AND q.status='pending' AND ${open} AND q.created_at<?`, s.ws, before(PENDING_DAYS))
          .map((r) => row(`H${r.id}`, r.created_at, r.waiting_on, r.question, `on T${r.task_id}, pending ${PENDING_DAYS}+ days`)),
        // Answered, and nothing recorded on the task since: no note, no change of status. A lease renewal says nothing.
        ...s.all(`SELECT q.id,q.task_id,q.answer,q.answered_at,t.owner,t.for_role FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id
          JOIN events a ON a.workspace_id=q.workspace_id AND a.entity='question' AND a.entity_id='H'||q.id AND a.action='answered'
          WHERE q.workspace_id=? AND q.status='answered' AND ${open} AND q.answered_at<?
          AND NOT EXISTS(SELECT 1 FROM events e WHERE e.workspace_id=q.workspace_id AND e.id>a.id AND e.entity='task' AND e.entity_id='T'||t.id AND e.action NOT IN ('renewed','answered-in-fact'))`, s.ws, before(ANSWER_DAYS))
          .map((r) => row(`H${r.id}`, r.answered_at, r.owner ?? r.for_role, r.answer, `answered, nothing recorded on T${r.task_id} since`)),
      ],
      // By title, the form the rules prescribe for feedback filed as a task.
      feedback: () => s.all(`SELECT t.id,t.title,t.owner,t.for_role,t.created_at FROM tasks t WHERE t.workspace_id=? AND t.kind='work' AND ${open} AND t.owner IS NULL AND t.title LIKE 'Feedback%' AND t.created_at<?
        AND NOT EXISTS(SELECT 1 FROM events e WHERE e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id AND e.action='note' AND e.actor<>t.creator)`, s.ws, before(FEEDBACK_DAYS))
        .map((r) => task(r, `feedback nobody took or answered for ${FEEDBACK_DAYS}+ days`, r.created_at)),
    };
    const sections: Record<string, Row[]> = {};
    for (const name of wanted) sections[name] = rules[name]().sort((a, b) => String(a.since).localeCompare(String(b.since)) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
    return { days: quiet, sections };
  });
}

export function renderForgotten(data: ForgottenData, options: { limit?: number; lineLength?: number } = {}): string {
  const shown = integer(options.limit ?? 10, 'limit', 1, 1000), lineLength = integer(options.lineLength ?? 160, 'line length', 60, 1000);
  const lines = [`Forgotten (read-only; quiet age ${data.days} days). Oldest first; nothing was changed.`];
  for (const [name, rows] of Object.entries(data.sections)) {
    lines.push(`${name} (${rows.length}):`);
    for (const r of rows.slice(0, shown)) {
      const head = `${r.id} · ${r.age_days}d${r.holder ? ` · ${r.holder}` : ''} · `, tail = ` · ${r.rule}`;
      const room = Math.max(lineLength - head.length - tail.length, 12), text = contextLine(r.text, 1000);
      lines.push(head + (text.length > room ? `${text.slice(0, room - 1)}…` : text) + tail);
    }
    if (rows.length > shown) lines.push(`${rows.length - shown} more: sassato forgotten --section ${name} --limit ${Math.min(rows.length, 1000)}`);
  }
  return lines.join('\n');
}
