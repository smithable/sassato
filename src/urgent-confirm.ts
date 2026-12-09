import { Store, type Row } from './storage.js';
import { reportIssue } from './feedback.js';
import { send, processIdentity } from './coordination.js';
import { readFileSync } from 'node:fs';
import { DIGEST_SETTLE_SECONDS } from './mail-wait.js';
import { nudgeChain, workspaceSettings, DEFAULT_URGENT_CONFIRM_SECONDS, DEFAULT_BUSY_CAP_MINUTES } from './workspace-settings.js';
import { busyOf } from './busy.js';

/** T2582: an urgent send from an agent stays and looks for the mail's receipt, then escalates when none comes. */
const EVERY_MS = 5000;

/** Received: the recipient's wake delivered the mail (a delivery row, or a wake result naming it), or its receipt is read or done. */
/** `sentEvent`: the id of the mail's own sent event; a delivery of it comes after it, so the wake-delivery look is bounded by id (T2568's class: it ran over every delivery of the role). */
export function received(s: Store, messageId: string, role: string, sentEvent = 0): boolean {
  const n = Number(messageId.replace(/^M/, ''));
  const receipt = s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, n, role);
  if (receipt && receipt.state !== 'unread' && receipt.state !== undefined) return true;
  if (s.get(`SELECT 1 FROM scored_wake_delivery d JOIN events e ON e.id=d.event_id WHERE d.workspace_id=? AND d.role=? AND e.entity='message' AND e.entity_id=? AND e.action='sent'`, s.ws, role, messageId)) return true;
  // T2619: the wake saves its progress, with the mail ids it printed, after the text was delivered: that event is the receipt, not the later ack.
  if (s.get(`SELECT 1 FROM events e, json_each(CASE WHEN json_valid(e.detail) THEN e.detail ELSE '{}' END,'$.delivered') j WHERE e.workspace_id=? AND e.id>? AND e.entity='notification-progress' AND e.entity_id=? AND e.action='saved' AND j.value=? LIMIT 1`, s.ws, sentEvent, role, messageId)) return true;
  return !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND entity='wake-delivery' AND entity_id=? AND action IN ('pending','consumed') AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.result.message.id')=? ELSE 0 END LIMIT 1`, s.ws, sentEvent, role, messageId);
}

/** The running build's id (dist/build-info.json); undefined when the file is absent. */
export function ownBuild(): string | undefined {
  try { return JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8')).build; } catch { return undefined; }
}

/** Roles whose newest waiter event is an armed waiter, still running, started by another build than this one (or by one that recorded none). A dead one is a real alarm. */
function onOtherBuild(s: Store, roles: string[], mine: string | undefined): string[] {
  if (!mine) return [];
  return roles.filter(r => {
    const last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, r);
    if (last?.action !== 'armed') return false;
    let armed: { pid?: unknown; identity?: unknown; build?: unknown };
    try { armed = JSON.parse(String(last.detail)) ?? {}; } catch { return false; }
    return typeof armed.identity === 'string' && processIdentity(Number(armed.pid)) === armed.identity && armed.build !== mine;
  });
}

export interface Confirmed { received: boolean; waited: number; waiting: string[]; busy?: { role: string; minutes: number }[]; stale_build?: string[]; issue?: string; escalated_to?: string; escalation?: string; cut?: boolean; }

/** Wait for every agent recipient of a sent urgent mail; humans are never waited on. The wait is the recipient's digest settle plus the setting, counted from the send (T2619). `sleep`, `everyMs` and `settle` are for tests. */
export async function confirmUrgent(s: Store, mail: Row, options: { seconds?: number; everyMs?: number; settle?: number; sleep?: (ms: number) => Promise<void>; onBusy?: (role: string, minutes: number) => void } = {}): Promise<Confirmed | undefined> {
  const actor = s.requireActor(), settings = workspaceSettings(s);
  const settle = options.settle ?? Number(process.env.SASSATO_URGENT_SETTLE ?? DIGEST_SETTLE_SECONDS), seconds = (options.seconds ?? settings.urgent_confirm_seconds ?? DEFAULT_URGENT_CONFIRM_SECONDS) + settle, every = options.everyMs ?? EVERY_MS;
  if (s.role(actor).kind === 'human' || seconds <= settle) return undefined;
  let waiting = (mail.recipients as string[]).filter(r => s.role(r).kind !== 'human' && r !== actor);
  if (!waiting.length) return undefined;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const cap = settings.busy_cap_minutes ?? DEFAULT_BUSY_CAP_MINUTES, mine = ownBuild(), began = Date.now(); let waited = 0; // the build is read at the start: an install during the wait must not make every waiter look old
  const sentEvent = Number(s.get(`SELECT min(id) id FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'`, s.ws, mail.id)?.id ?? 0);
  // A Bash call cut mid-wait (SIGTERM, SIGINT, SIGHUP) says so and exits 5: no issue, no escalation (Fable's read of T2582).
  const cut = (signal: string) => { console.error(`sassato: confirmation cut after ${Math.round((Date.now() - began) / 1000)} s: ${mail.id} not yet received by ${waiting.join(', ')}; look with sassato sent (${signal})`); process.exit(5); };
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const, handlers = signals.map(sig => { const h = () => cut(sig); process.once(sig, h); return h; });
  const MINUTE = 60_000, ceiling = began + seconds * 1000 + cap * MINUTE, handled = new Set<string>(), busy: { role: string; minutes: number }[] = [], stale: string[] = [];
  let issue: Row | undefined, escalatedTo: string | undefined, escalationId: string | undefined; const alarmed: string[] = [];
  try {
  // T2764: every recipient is judged at its own deadline: the send plus the window, counted from when it became free; a fresh busy mark holds the alarm until the cap runs out. A ceiling (the window plus one cap) stops busy and free marks from putting an alarm off for ever.
  const deadline = (r: string) => { const b = busyOf(s, r, cap), base = began + seconds * 1000; return Math.min(b?.state === 'free' ? Math.max(began, Date.parse(b.at)) + seconds * 1000 : b?.state === 'busy' && !b.stale ? Math.max(base, Date.parse(b.at) + cap * MINUTE) : base, ceiling); };
  const raise = (late: string[]) => {
    const old = onOtherBuild(s, late, mine); stale.push(...old); old.forEach(r => handled.add(r));
    const names = late.filter(r => !old.includes(r)); if (!names.length) return;
    const text = names.join(', '), next = nudgeChain(settings).find(r => r !== actor && !names.includes(r) && !(mail.recipients as string[]).includes(r) && s.role(r).kind === 'agent');
    // One transaction: the issue record and the single escalation mail, which is not confirmed again.
    s.tx(() => {
      const raised = reportIssue(s, `urgent ${mail.id} to ${text} not received in ${Math.round((Date.now() - began) / 1000)} s`, { cost: 0, ...(next ? { to: next } : {}) });
      const sent = next ? send(s, [next], `${actor}'s urgent ${mail.id} to ${text} was not received in ${Math.round((Date.now() - began) / 1000)} s (issue ${raised.id}). Reach ${text} by a direct message if you can, and look at why its waiter did not deliver.`, { urgent: true }) : undefined;
      issue ??= raised; if (next && !escalatedTo) { escalatedTo = next; escalationId = String(sent!.id); }
    });
    names.forEach(r => handled.add(r)); alarmed.push(...names);
  };
  for (;;) {
    waiting = waiting.filter(r => !received(s, mail.id as string, r, sentEvent));
    waited = Math.round((Date.now() - began) / 1000);
    const now = Date.now(), pending = waiting.filter(r => !handled.has(r)), late = pending.filter(r => now >= deadline(r));
    for (const r of pending) { const b = busyOf(s, r, cap); if (now >= began + seconds * 1000 && b?.state === 'busy' && !b.stale && !busy.some(x => x.role === r)) { busy.push({ role: r, minutes: b.minutes }); options.onBusy?.(r, b.minutes); } }
    if (late.length) raise(late);
    const open = pending.filter(r => !late.includes(r));
    if (!open.length) break;
    await sleep(Math.max(1, Math.min(every, Math.min(...open.map(deadline)) - now)));
  }
  } finally { signals.forEach((sig, i) => process.removeListener(sig, handlers[i]!)); }
  if (!waiting.length && !alarmed.length && !stale.length) return { received: true, waited, waiting }; // an alarm already raised is never taken back by a late receipt
  return { received: false, waited, waiting: alarmed, ...(busy.length ? { busy } : {}), ...(stale.length ? { stale_build: stale } : {}), ...(issue ? { issue: String(issue.id) } : {}), ...(escalatedTo ? { escalated_to: escalatedTo, escalation: escalationId } : {}) };
}
