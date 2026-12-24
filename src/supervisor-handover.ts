// A handover that is half done is said once (T3136): a generation asked to hand over that has not written ready in the set
// time, or one that wrote ready and is still not replaced. One log line and one urgent mail to the first of the nudge chain
// that is neither the role nor the supervisor. Nothing here ends or starts anything (H332: no forced end without ready).
import type { Row, Store } from './storage.js';
import { send } from './coordination.js';
import { check, text } from './errors.js';
import { activeStop } from './control.js';
import { nudgeChain, workspaceSettings } from './workspace-settings.js';
import { launchAnchor, type Replacement } from './supervisor-replace.js';
import { askerRoles } from './supervisor-policy.js';
import { NOT_WITHDRAWN } from './supervised.js';

export const HANDOVER_LATE_MS = 15 * 60_000;

export interface LateHandover { key: string; generation: number; since: string; text: string }

/** The half-done handover of the role's current generation, if there is one: asked and not ready, or ready and not replaced. */
export function lateHandover(s: Store, role: string, now: number, answer: Replacement): LateHandover | undefined {
  const w = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  if (!w) return undefined;
  const anchor = launchAnchor(s, w.id, w.generation);
  const old = (at: string) => now - Date.parse(at) >= HANDOVER_LATE_MS;
  const said = (key: string) => !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor' AND entity_id=? AND action='handover-late' AND json_extract(detail,'$.key')=? LIMIT 1", s.ws, role, key);
  if (w.state === 'running') {
    // T5100: only mail sent since the launch, by its number: messages and their events are numbered in the same order.
    const first = s.get("SELECT entity_id FROM events WHERE workspace_id=? AND entity='message' AND action='sent' AND id>? ORDER BY id LIMIT 1", s.ws, anchor);
    if (!first) return undefined;
    const askers = askerRoles(s, role);
    const asked = s.all(`SELECT m.id,m.sender,m.body,e.created_at FROM messages m
      JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.recipient=?
      JOIN events e ON e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent'
      WHERE m.workspace_id=? AND m.urgent=1 AND m.handover=1 AND m.id>=? AND e.id>? AND ${NOT_WITHDRAWN} ORDER BY m.id DESC`, role, s.ws, Number(String(first.entity_id).slice(1)), anchor)
      // T3154: only a marked request (send --handover) counts; a mail that only mentions a hand-over is none. The newest one old enough.
      .find((m: Row) => askers.includes(m.sender) && old(m.created_at));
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

/**
 * T3259: a request to hand over sent by mistake is withdrawn by its asker or a human: each open request from the actor (a
 * human, any) to the role's current generation is marked withdrawn, one event each, and the worker gets one urgent mail
 * to write no ready for it. The generation is then as never asked. A request already acted on is refused: the generation
 * wrote ready, or it was sent to an earlier generation, which a replacement followed. `only` names one request (T4728).
 */
export function withdrawHandover(s: Store, role: string, reason: string, only?: string): Row {
  const actor = s.requireActor(), why = text(reason, 'reason', 500).trim(), human = s.acts(actor);
  return s.tx(() => {
    const w = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    check(w, `${role} has no supervised generation: there is no request to withdraw`, 4);
    const anchor = launchAnchor(s, w.id, w.generation);
    const open = s.all(`SELECT m.id,e.id event FROM messages m
      JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.recipient=?
      JOIN events e ON e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent'
      WHERE m.workspace_id=? AND m.handover=1 AND (?=1 OR m.sender=?) AND ${NOT_WITHDRAWN} ORDER BY m.id`, role, s.ws, human ? 1 : 0, actor);
    const mine = open.filter((m: Row) => m.event > anchor && (!only || only === `M${m.id}`)), names = mine.map((m: Row) => `M${m.id}`);
    if (!mine.length) {
      const earlier = open.at(-1);
      check(!earlier, `Not withdrawn: M${earlier?.id} was sent to an earlier generation of ${role}, and generation ${w.generation} started after it: it was acted on`, 4);
      check(false, `Not withdrawn: no open request to hand over from ${human ? 'anyone' : actor} to ${role}'s generation ${w.generation}`, 4);
    }
    // T3267: the words follow the state; only ready says the generation wrote ready.
    check(w.state === 'running', w.state === 'ready'
      ? `Not withdrawn: ${role}'s generation ${w.generation} is ready (it wrote ready after ${names.join(', ')}): the request was acted on`
      : `Not withdrawn: ${role}'s generation ${w.generation} is ${w.state}, not running: ${names.join(', ')} cannot be withdrawn now`, 4);
    for (const m of mine) s.event('message', `M${m.id}`, 'handover-withdrawn', { role, generation: w.generation, by: actor, reason: why });
    // Worded so an older generation, which still reads urgent mail's words, finds no request in it; the reason stays in the event.
    const mail = send(s, [role], `${names.join(', ')} is withdrawn by ${actor}: it was sent by mistake. Write no ready for it; carry on with your work.`, { urgent: true });
    return { role, generation: w.generation, withdrawn: names, mail: mail.id };
  });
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
