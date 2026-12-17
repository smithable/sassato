import type { Store, Row } from './storage.js';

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
  if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-ping' AND entity_id=? AND action='overtaken' LIMIT 1", s.ws, ping.id)) return;
  return ping;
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
