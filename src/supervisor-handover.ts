// A handover that is half done is said once (T3136): a generation asked to hand over that has not written ready in the set
// time, or one that wrote ready and is still not replaced. One log line and one urgent mail to the first of the nudge chain
// that is neither the role nor the supervisor. Nothing here ends or starts anything (H332: no forced end without ready).
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { activeStop } from './control.js';
import { nudgeChain, workspaceSettings } from './workspace-settings.js';
import { launchAnchor, type Replacement } from './supervisor-replace.js';
import { askerRoles } from './supervised.js';

export const HANDOVER_LATE_MS = 15 * 60_000;
/** The words of a request to hand over, in the mail the supervised prompt answers to. */
const ASKS = /\bhand(?:ing)?[\s-]*over\b/i;

export interface LateHandover { key: string; generation: number; since: string; text: string }

/** The half-done handover of the role's current generation, if there is one: asked and not ready, or ready and not replaced. */
export function lateHandover(s: Store, role: string, now: number, answer: Replacement): LateHandover | undefined {
  const w = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w) return undefined;
  const anchor = launchAnchor(s, w.id, w.generation);
  const old = (at: string) => now - Date.parse(at) >= HANDOVER_LATE_MS;
  const said = (key: string) => !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='handover-late' AND json_extract(detail,'$.key')=? LIMIT 1", s.ws, role, key);
  if (w.state === 'running') {
    const askers = askerRoles(s, role);
    const asked = s.all(`SELECT m.id,m.sender,m.body,e.created_at FROM messages m
      JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.recipient=?
      JOIN events e ON e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent'
      WHERE m.workspace_id=? AND m.urgent=1 AND e.id>? ORDER BY m.id DESC`, role, s.ws, anchor)
      // The newest matching request old enough: one that only mentions a hand-over neither hides a later real one nor is said after it.
      .find((m: Row) => askers.includes(m.sender) && ASKS.test(m.body) && old(m.created_at));
    if (!asked || said(`asked:${w.generation}:M${asked.id}`)) return undefined;
    return { key: `asked:${w.generation}:M${asked.id}`, generation: w.generation, since: asked.created_at,
      text: `${role}: generation ${w.generation} was asked to hand over by ${asked.sender} (M${asked.id}, ${asked.created_at}) and has not written ready. It is not ended without ready; look at its window.` };
  }
  if (w.state === 'ready' && answer.verdict === 'stands down') {
    const ready = s.get(`SELECT e.created_at FROM events e JOIN managed_transitions m ON m.id=e.entity_id WHERE e.workspace_id=? AND e.entity='managed-transition'
      AND e.action='supervised-ready' AND m.worker_id=? AND m.generation=? AND e.id>? ORDER BY e.id DESC LIMIT 1`, s.ws, w.id, w.generation, anchor);
    if (!ready || !old(ready.created_at) || said(`ready:${w.generation}`)) return undefined;
    return { key: `ready:${w.generation}`, generation: w.generation, since: ready.created_at,
      text: `${role}: generation ${w.generation} wrote ready at ${ready.created_at} and is not replaced: ${answer.because.join('; ')}.` };
  }
  return undefined;
}

/** Said once per key: the event is written whether or not anyone could be told, so the log line is once too. */
export function reportLateHandover(s: Store, role: string, late: LateHandover): Row | undefined {
  const actor = s.requireActor();
  return s.tx(() => {
    if (activeStop(s, [role, actor])) return undefined;
    if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='handover-late' AND json_extract(detail,'$.key')=? LIMIT 1", s.ws, role, late.key)) return undefined;
    const to = nudgeChain(workspaceSettings(s)).find((r) => r !== role && r !== actor);
    const mail = to ? send(s, [to], `Handover half done: ${late.text}`, { urgent: true, watcher: true }) : undefined;
    s.event('supervisor', role, 'handover-late', { key: late.key, generation: late.generation, since: late.since, to: to ?? null, mail: mail ? Number(String(mail.id).slice(1)) : null });
    return { key: late.key, to: to ?? null, mail: mail?.id ?? null };
  });
}
