import { Store, type Row } from './storage.js';
import { reportIssue } from './feedback.js';
import { send } from './coordination.js';
import { nudgeChain, workspaceSettings, DEFAULT_URGENT_CONFIRM_SECONDS } from './workspace-settings.js';

/** T2582: an urgent send from an agent stays and looks for the mail's receipt, then escalates when none comes. */
const EVERY_MS = 5000;

/** Received: the recipient's wake delivered the mail (a delivery row, or a wake result naming it), or its receipt is read or done. */
export function received(s: Store, messageId: string, role: string): boolean {
  const n = Number(messageId.replace(/^M/, ''));
  const receipt = s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, n, role);
  if (receipt && receipt.state !== 'unread' && receipt.state !== undefined) return true;
  if (s.get(`SELECT 1 FROM scored_wake_delivery d JOIN events e ON e.id=d.event_id WHERE d.workspace_id=? AND d.role=? AND e.entity='message' AND e.entity_id=? AND e.action='sent'`, s.ws, role, messageId)) return true;
  return !!s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='wake-delivery' AND entity_id=? AND action IN ('pending','consumed') AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.result.message.id')=? ELSE 0 END LIMIT 1`, s.ws, role, messageId);
}

export interface Confirmed { received: boolean; waited: number; waiting: string[]; issue?: string; escalated_to?: string; }

/** Wait for every agent recipient of a sent urgent mail; humans are never waited on. `sleep` and `everyMs` are for tests. */
export async function confirmUrgent(s: Store, mail: Row, options: { seconds?: number; everyMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<Confirmed | undefined> {
  const actor = s.requireActor(), settings = workspaceSettings(s);
  const seconds = options.seconds ?? settings.urgent_confirm_seconds ?? DEFAULT_URGENT_CONFIRM_SECONDS, every = options.everyMs ?? EVERY_MS;
  if (s.role(actor).kind === 'human' || !seconds) return undefined;
  let waiting = (mail.recipients as string[]).filter(r => s.role(r).kind !== 'human' && r !== actor);
  if (!waiting.length) return undefined;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const began = Date.now(); let waited = 0;
  for (;;) {
    waiting = waiting.filter(r => !received(s, mail.id as string, r));
    waited = Math.round((Date.now() - began) / 1000);
    if (!waiting.length || Date.now() - began >= seconds * 1000) break;
    await sleep(Math.min(every, seconds * 1000 - (Date.now() - began)));
  }
  if (!waiting.length) return { received: true, waited, waiting };
  // One transaction: the issue record and the single escalation mail, which is not confirmed again.
  const names = waiting.join(', '), next = nudgeChain(settings).find(r => r !== actor && !waiting.includes(r) && !(mail.recipients as string[]).includes(r) && s.role(r).kind === 'agent');
  return s.tx(() => {
    const issue = reportIssue(s, `urgent ${mail.id} to ${names} not received in ${waited} s`, { cost: 0, ...(next ? { to: next } : {}) });
    if (next) send(s, [next], `${actor}'s urgent ${mail.id} to ${names} was not received in ${waited} s (issue ${issue.id}). Reach ${names} by a direct message if you can, and look at why its waiter did not deliver.`, { urgent: true });
    return { received: false, waited, waiting, issue: String(issue.id), ...(next ? { escalated_to: next } : {}) };
  });
}
