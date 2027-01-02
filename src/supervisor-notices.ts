import type { Store, Row } from './storage.js';

/** T5985: a ping's deadline is two minutes from the wake that gave it to the session. Until a wake has, it is this long from the asking. */
export const PING_DEADLINE_MS = 120_000, PING_UNSEEN_MS = 15 * 60_000;

const marked = (s: Store, ping: string, action: 'delivered' | 'overtaken'): boolean =>
  !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-ping' AND entity_id=? AND action=? LIMIT 1", s.ws, ping, action);
export const pingDelivered = (s: Store, ping: Row): boolean => marked(s, String(ping.id), 'delivered');
export const pingOvertaken = (s: Store, ping: Row): boolean => marked(s, String(ping.id), 'overtaken');

/** Only the last request in the acting generation's current epoch can be outstanding.
 * Retain superseded rows for diagnosis without treating them as acknowledged. */
export function currentPing(s: Store, role: string): Row | undefined {
  const ping = s.get(`SELECT p.* FROM supervisor_pings p
    LEFT JOIN managed_workers w ON w.workspace_id=p.workspace_id AND w.role=p.role
    WHERE p.workspace_id=? AND p.role=? AND p.generation=coalesce(w.generation,0)
      AND p.ping_epoch=coalesce(w.ping_epoch,0) AND (w.id IS NULL OR w.state IN ('running','draining'))
    ORDER BY p.rowid DESC LIMIT 1`, s.ws, role);
  if (!ping) return;
  if (s.get("SELECT 1 FROM sessions WHERE workspace_id=? AND role=? AND started_at>? LIMIT 1", s.ws, role, ping.requested_at)) return;
  if (pingOvertaken(s, ping)) return;
  return ping;
}

interface PingWake { role: string; nonce?: string; ping_deadline?: string; digest?: { entries: { kind: string; summary: string }[] } }
/** The outstanding ping a wake result carries. */
function carried(s: Store, result: PingWake): Row | undefined {
  const ping = currentPing(s, result.role);
  return ping && !ping.acknowledged_at && (result.nonce === ping.nonce || result.digest?.entries.some(e => e.kind === 'supervisor-ping' && e.summary.includes(String(ping.nonce)))) ? ping : undefined;
}
/** The deadline a wake shows for the ping it gives now: only the first wake that gives a ping sets it. */
export function showPing(s: Store, result: PingWake, clock: number): void {
  const ping = carried(s, result);
  if (!ping || pingDelivered(s, ping)) return;
  const deadline = new Date(clock + PING_DEADLINE_MS).toISOString();
  if (result.nonce === ping.nonce) result.ping_deadline = deadline;
  for (const entry of result.digest?.entries ?? []) if (entry.kind === 'supervisor-ping') entry.summary = entry.summary.replace(/deadline \S+/, `deadline ${deadline}`);
}
/** Records that the session has been given its ping, and starts its two minutes. In the write that saves the wake's cursor, after its text is out. */
export function deliverPing(s: Store, result: PingWake, clock: number): void {
  const ping = carried(s, result);
  if (!ping || pingDelivered(s, ping)) return;
  s.run('UPDATE supervisor_pings SET deadline=? WHERE workspace_id=? AND id=?', new Date(clock + PING_DEADLINE_MS).toISOString(), s.ws, ping.id);
  s.event('supervisor-ping', String(ping.id), 'delivered', { role: result.role, generation: ping.generation });
}
/**
 * How many pings the session was given and let pass since `since` (its last write or start). An answer to one answers all
 * before it. One it was never given is not counted: a long turn is no silence. `late` says when a ping is past its time.
 */
export function missedPings(s: Store, ping: Row, since: number, late: (ping: Row) => boolean): number {
  return s.all('SELECT * FROM supervisor_pings WHERE workspace_id=? AND role=? AND generation=? AND ping_epoch=? AND acknowledged_at IS NULL AND requested_at>=?', s.ws, ping.role, ping.generation, ping.ping_epoch, new Date(since).toISOString())
    .filter(p => late(p) && pingDelivered(s, p) && !pingOvertaken(s, p)).length;
}

/** Compare the send event with the exact block, so a later block cannot revive an earlier warning.
 * Older builds also recorded the watcher flag and used this fixed message format. */
export function noticeBody(s: Store, id: number, body: string): string {
  if (!body.startsWith('Supervisor: replacing ')) return body;
  const sent = s.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'", s.ws, 'M'+id);
  if (!sent) return body;
  const detail = JSON.parse(sent.detail);
  if (!detail.watcher) return body;
  const role = detail.replacement_block?.role ?? /^Supervisor: replacing (\S+) stopped \(/.exec(body)?.[1];
  if (!role) return body;
  const block = s.get("SELECT id,action FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action IN ('blocked','cleared') ORDER BY id DESC LIMIT 1", s.ws, role);
  if (block?.action === 'blocked' && (detail.replacement_block ? block.id === detail.replacement_block.id : block.id < sent.id)) return body;
  return `Overtaken: the replacement warning for ${role} no longer applies. No action on this message.`;
}
