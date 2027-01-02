import { Store, type Row } from './storage.js';
import { reportIssue } from './feedback.js';
import { send, processIdentity } from './coordination.js';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DIGEST_SETTLE_SECONDS } from './mail-wait.js';
import { escalateTo, nudgeChain, workspaceSettings, DEFAULT_URGENT_CONFIRM_SECONDS, DEFAULT_BUSY_CAP_MINUTES } from './workspace-settings.js';
import { busyOf } from './busy.js';
import { pendingLauncher } from './control.js';

/** T2582: look for an agent's urgent-mail receipt, then escalate when none comes. */
const EVERY_MS = 5000;

/** Start the receipt check after storing the mail (T3056). Wait for process startup, without waiting for the receipt. */
export async function startUrgentConfirmation(s: Store, mail: Row): Promise<void> {
  const actor = s.requireActor();
  const seconds = workspaceSettings(s).urgent_confirm_seconds ?? DEFAULT_URGENT_CONFIRM_SECONDS;
  if (s.acts(actor) || seconds <= 0 ||
      !(mail.kind || (mail.recipients as string[]).some(r => r !== actor && s.role(r).kind === 'agent'))) return;
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./urgent-confirm-worker.js', import.meta.url)), s.path, s.workspace, actor, s.relay ?? '', String(mail.id),
  ], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

/** Received: the recipient's wake delivered the mail (a delivery row, or a wake result naming it), or its receipt is read or done. */
/** `sentEvent`: the id of the mail's own sent event; a delivery of it comes after it, so the wake-delivery look is bounded by id (T2568's class: it ran over every delivery of the role). */
export function received(s: Store, messageId: string, role: string, sentEvent = 0): boolean {
  const n = Number(messageId.replace(/^M/, ''));
  // T4245: a kind has received its mail when a claim of it was delivered, or its current claimer received it.
  if (role.endsWith('-*')) {
    if (s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND (delivered_at IS NOT NULL OR done_at IS NOT NULL)', s.ws, n)) return true;
    const holder = s.get('SELECT role FROM kind_claims WHERE workspace_id=? AND message_id=? AND released_at IS NULL', s.ws, n);
    return !!holder && received(s, messageId, String(holder.role), sentEvent);
  }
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

/** T2620: the digest settle the recipient's running waiter was armed with (wake --settle); undefined when it recorded none or none is running. */
export function armedSettle(s: Store, role: string): number | undefined {
  const last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action IN ('armed','ended') ORDER BY id DESC LIMIT 1", s.ws, role);
  if (last?.action !== 'armed') return undefined;
  try { const v = JSON.parse(String(last.detail))?.settle; return typeof v === 'number' && v >= 0 ? v : undefined; } catch { return undefined; }
}

/** T5985: minutes a Codex worker's staged wake has waited for its turn to end, while its launcher still watches and lives; the mail comes with that wake or the next. */
function inTurn(s: Store, role: string): number | undefined {
  const last = (entity: string) => s.get('SELECT action,created_at FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1', s.ws, entity, role);
  const wake = last('wake-delivery');
  return wake?.action === 'pending' && last('wake-enrollment')?.action === 'opened' && pendingLauncher(s, role, false) ? Math.max(0, Math.floor((Date.now() - Date.parse(wake.created_at)) / 60_000)) : undefined;
}

export interface Confirmed { received: boolean; waited: number; waiting: string[]; busy?: { role: string; minutes: number }[]; stale_build?: string[]; issue?: string; escalated_to?: string; escalation?: string; cut?: boolean; }

const LATE_RECEIPTS = "FROM events_all WHERE workspace_id=? AND entity='urgent-receipt' AND entity_id=? AND action='late'";
const HOUR_MS = 60 * 60 * 1000;

/** Called under the alarm's write transaction, so concurrent confirmations cannot file a second issue. */
function recordLate(s: Store, role: string, message: string, began: number, at: number, reportTo?: string): { role: string; issue?: string } | undefined {
  if (s.get(`SELECT 1 ${LATE_RECEIPTS} AND created_at>=? AND json_extract(detail,'$.message')=? LIMIT 1`,
    s.ws, role, new Date(began).toISOString(), message)) return;
  const observed = new Date(at).toISOString();
  let issue: string | undefined;
  if (reportTo) {
    const earlier = s.all(`SELECT json_extract(detail,'$.message') AS message ${LATE_RECEIPTS}
      AND created_at>=? AND created_at<=? ORDER BY created_at DESC,id DESC LIMIT 2`,
      s.ws, role, new Date(at - HOUR_MS).toISOString(), observed);
    const day = new Date(at); day.setHours(0, 0, 0, 0);
    const nextDay = new Date(day); nextDay.setDate(nextDay.getDate() + 1);
    if (earlier.length === 2 && !s.get(`SELECT 1 ${LATE_RECEIPTS} AND created_at>=? AND created_at<?
      AND json_extract(detail,'$.issue') IS NOT NULL LIMIT 1`, s.ws, role, day.toISOString(), nextDay.toISOString())) {
      const mails = [earlier[1].message, earlier[0].message, message];
      issue = String(reportIssue(s, `${role} was late receiving three urgent mails within one hour (${mails.join(', ')})`, { to: reportTo }).id);
    }
  }
  s.event('urgent-receipt', role, 'late', { message, waited_seconds: Math.round((at - began) / 1000), ...(issue ? { issue } : {}) }, observed);
  return { role, issue };
}

/** Wait for every agent recipient of a sent urgent mail; humans are never waited on. The wait is the recipient's digest settle plus the setting, counted from the send (T2619). `sleep`, `everyMs` and `settle` are for tests. */
export async function confirmUrgent(s: Store, mail: Row, options: { seconds?: number; everyMs?: number; settle?: number; sleep?: (ms: number) => Promise<void>; onBusy?: (role: string, minutes: number) => void } = {}): Promise<Confirmed | undefined> {
  const actor = s.requireActor(), settings = workspaceSettings(s);
  const settle = options.settle ?? Number(process.env.SASSATO_URGENT_SETTLE ?? DIGEST_SETTLE_SECONDS), confirm = options.seconds ?? settings.urgent_confirm_seconds ?? DEFAULT_URGENT_CONFIRM_SECONDS, every = options.everyMs ?? EVERY_MS;
  // T2620: each recipient's window is the setting plus the settle its own waiter was armed with (the default when it recorded none).
  if (s.acts(actor) || confirm <= 0) return undefined;
  let waiting = [...(mail.recipients as string[]).filter(r => s.role(r).kind !== 'human' && r !== actor), ...(mail.kind ? [String(mail.kind)] : [])];
  if (!waiting.length) return undefined;
  const windows = new Map(waiting.map(r => [r, confirm + (options.settle ?? armedSettle(s, r) ?? settle)] as const)), seconds = (r: string) => windows.get(r) ?? confirm + settle;   // read once: a waiter that ends during the wait must not stretch its window
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const cap = settings.busy_cap_minutes ?? DEFAULT_BUSY_CAP_MINUTES, mine = ownBuild();
  const sentAt = Date.parse(mail.created_at), began = Number.isFinite(sentAt) ? sentAt : Date.now();
  let waited = 0; // the build is read at the start: an install during the wait must not make every waiter look old
  const sentEvent = Number(s.get(`SELECT min(id) id FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'`, s.ws, mail.id)?.id ?? 0);
  // A Bash call cut mid-wait (SIGTERM, SIGINT, SIGHUP) says so and exits 5: no issue, no escalation (from the read of T2582).
  const cut = (signal: string) => { console.error(`sassato: confirmation cut after ${Math.round((Date.now() - began) / 1000)} s: ${mail.id} not yet received by ${waiting.join(', ')}; look with sassato sent (${signal})`); process.exit(5); };
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const, handlers = signals.map(sig => { const h = () => cut(sig); process.once(sig, h); return h; });
  const handled = new Set<string>(), busy: { role: string; minutes: number }[] = [], stale: string[] = [];
  let issue: string | undefined, escalatedTo: string | undefined, escalationId: string | undefined; const alarmed: string[] = [];
  try {
  // T2764: every recipient is judged at its own deadline: the send plus the window; one that became free during the window gets its window from then, at most one window more. At the deadline a fresh busy mark is told to the sender and not waited on (the mail waits for the end of its turn); free, unmarked or stale-busy is alarmed.
  const deadline = (r: string) => { const b = busyOf(s, r, cap), window = seconds(r) * 1000, base = began + window; return b?.state === 'free' ? Math.min(Math.max(base, Date.parse(b.at) + window), base + window) : base; };
  const raise = (late: string[], at: number) => {
    const old = onOtherBuild(s, late, mine); stale.push(...old); old.forEach(r => handled.add(r));
    const names = late.filter(r => !old.includes(r)); if (!names.length) return;
    const next = nudgeChain(settings).find(r => r !== actor && !names.includes(r) && !(mail.recipients as string[]).includes(r) && s.role(r).kind === 'agent');
    const issueRole = next ?? escalateTo(settings, actor);
    // Keep the immediate escalation mail. The issue is for the recurring pattern, and is only filed once per day.
    s.tx(() => {
      const recorded = names.map(r => recordLate(s, r, String(mail.id), began, at, issueRole)).filter(r => r !== undefined);
      const issues = recorded.flatMap(r => r.issue ? [r.issue] : []);
      if (next && recorded.length) {
        const text = recorded.map(r => r.role).join(', ');
        const ref = issues.length ? ` (${issues.join(', ')})` : '';
        const sent = send(s, [next], `${actor}'s urgent ${mail.id} to ${text} was not received in ${Math.round((at - began) / 1000)} s${ref}. Reach ${text} by a direct message if you can, and look at why its waiter did not deliver.`, { urgent: true });
        if (!escalatedTo) { escalatedTo = next; escalationId = String(sent.id); }
      }
      if (issues.length) issue ??= issues[0];
    });
    names.forEach(r => handled.add(r)); alarmed.push(...names);
  };
  for (;;) {
    waiting = waiting.filter(r => !received(s, mail.id as string, r, sentEvent));
    waited = Math.round((Date.now() - began) / 1000);
    const now = Date.now(), pending = waiting.filter(r => !handled.has(r)), late = pending.filter(r => now >= deadline(r));
    const alarm = late.filter(r => { const b = busyOf(s, r, cap); if (b?.state === 'busy' && !b.stale) { busy.push({ role: r, minutes: b.minutes }); handled.add(r); options.onBusy?.(r, b.minutes); return false; } const turn = inTurn(s, r); if (turn !== undefined && turn < cap) { busy.push({ role: r, minutes: turn }); handled.add(r); options.onBusy?.(r, turn); return false; } return true; });
    if (alarm.length) raise(alarm, now);
    const open = pending.filter(r => !late.includes(r));
    if (!open.length) break;
    await sleep(Math.max(1, Math.min(every, Math.min(...open.map(deadline)) - now)));
  }
  } finally { signals.forEach((sig, i) => process.removeListener(sig, handlers[i]!)); }
  if (!waiting.length && !alarmed.length && !stale.length) return { received: true, waited, waiting }; // an alarm already raised is never taken back by a late receipt
  return { received: false, waited, waiting: alarmed, ...(busy.length ? { busy } : {}), ...(stale.length ? { stale_build: stale } : {}), ...(issue ? { issue } : {}), ...(escalatedTo ? { escalated_to: escalatedTo, escalation: escalationId } : {}) };
}
