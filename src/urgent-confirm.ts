import { Store, type Row } from './storage.js';
import { reportIssue } from './feedback.js';
import { send } from './coordination.js';
import { nudgeChain, workspaceSettings, DEFAULT_URGENT_CONFIRM_SECONDS } from './workspace-settings.js';

/** T2582: an urgent send from an agent stays and looks for the mail's receipt, then escalates when none comes. */
const EVERY_MS = 5000;

/** Received: the recipient's wake delivered the mail (a delivery row, or a wake result naming it), or its receipt is read or done. */
/** `sentEvent`: the id of the mail's own sent event; a delivery of it comes after it, so the wake-delivery look is bounded by id (T2568's class: it ran over every delivery of the role). */
export function received(s: Store, messageId: string, role: string, sentEvent = 0): boolean {
  const n = Number(messageId.replace(/^M/, ''));
  const receipt = s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, n, role);
  if (receipt && receipt.state !== 'unread' && receipt.state !== undefined) return true;
  if (s.get(`SELECT 1 FROM scored_wake_delivery d JOIN events e ON e.id=d.event_id WHERE d.workspace_id=? AND d.role=? AND e.entity='message' AND e.entity_id=? AND e.action='sent'`, s.ws, role, messageId)) return true;
  return !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND id>? AND entity='wake-delivery' AND entity_id=? AND action IN ('pending','consumed') AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.result.message.id')=? ELSE 0 END LIMIT 1`, s.ws, sentEvent, role, messageId);
}

export interface Confirmed { received: boolean; waited: number; waiting: string[]; issue?: string; escalated_to?: string; escalation?: string; cut?: boolean; }

/** Wait for every agent recipient of a sent urgent mail; humans are never waited on. `sleep` and `everyMs` are for tests. */
export async function confirmUrgent(s: Store, mail: Row, options: { seconds?: number; everyMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<Confirmed | undefined> {
  const actor = s.requireActor(), settings = workspaceSettings(s);
  const seconds = options.seconds ?? settings.urgent_confirm_seconds ?? DEFAULT_URGENT_CONFIRM_SECONDS, every = options.everyMs ?? EVERY_MS;
  if (s.role(actor).kind === 'human' || !seconds) return undefined;
  let waiting = (mail.recipients as string[]).filter(r => s.role(r).kind !== 'human' && r !== actor);
  if (!waiting.length) return undefined;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const began = Date.now(); let waited = 0;
  const sentEvent = Number(s.get(`SELECT min(id) id FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'`, s.ws, mail.id)?.id ?? 0);
  // A Bash call cut mid-wait (SIGTERM, SIGINT, SIGHUP) says so and exits 5: no issue, no escalation (Fable's read of T2582).
  const cut = (signal: string) => { console.error(`sassato: confirmation cut after ${Math.round((Date.now() - began) / 1000)} s: ${mail.id} not yet received by ${waiting.join(', ')}; look with sassato sent (${signal})`); process.exit(5); };
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const, handlers = signals.map(sig => { const h = () => cut(sig); process.once(sig, h); return h; });
  try {
  for (;;) {
    waiting = waiting.filter(r => !received(s, mail.id as string, r, sentEvent));
    waited = Math.round((Date.now() - began) / 1000);
    if (!waiting.length || Date.now() - began >= seconds * 1000) break;
    await sleep(Math.min(every, seconds * 1000 - (Date.now() - began)));
  }
  } finally { signals.forEach((sig, i) => process.removeListener(sig, handlers[i]!)); }
  if (!waiting.length) return { received: true, waited, waiting };
  // One transaction: the issue record and the single escalation mail, which is not confirmed again.
  const names = waiting.join(', '), next = nudgeChain(settings).find(r => r !== actor && !waiting.includes(r) && !(mail.recipients as string[]).includes(r) && s.role(r).kind === 'agent');
  return s.tx(() => {
    const issue = reportIssue(s, `urgent ${mail.id} to ${names} not received in ${waited} s`, { cost: 0, ...(next ? { to: next } : {}) });
    const escalation = next ? send(s, [next], `${actor}'s urgent ${mail.id} to ${names} was not received in ${waited} s (issue ${issue.id}). Reach ${names} by a direct message if you can, and look at why its waiter did not deliver.`, { urgent: true }) : undefined;
    return { received: false, waited, waiting, issue: String(issue.id), ...(next ? { escalated_to: next, escalation: String(escalation!.id) } : {}) };
  });
}
