import { activeStop } from './control.js';
import { check } from './errors.js';
import { kindsOf, kindValue, slotsOf } from './kinds.js';
import type { Row, Store } from './storage.js';
import { positivelyGone } from './supervisor-monitor.js';
import { workspaceSettings } from './workspace-settings.js';

/**
 * T4245 (T4155 slice 2): mail to a kind (NAME-*). The message names one kind; one eligible slot claims it, and only that
 * open claim holds a receipt, so every path that reads receipts works on it unchanged. A claim is bound to the claiming
 * generation (or unmanaged session), confirmed only after its text was delivered, and given back to the kind when it was
 * not delivered in time, when its generation or session ended, when its slot is no longer eligible, or by hand-back.
 */
export const SHORT_MS = 10 * 60_000, LONG_MS = 60 * 60_000;
/** Urgent, now and needs-reply mail expire, cool down and are reported unclaimed after ten minutes; ordinary after sixty. */
export const expiryOf = (m: Row): number => Number(m.urgent) === 1 || Number(m.reply) === 1 || Number(m.immediate) === 1 ? SHORT_MS : LONG_MS;
const iso = (ms: number) => new Date(ms).toISOString();

export type Reason = 'not delivered' | 'generation ended' | 'session ended' | 'handed back' | 'not eligible';
export interface Binding { worker_id?: string; generation?: number; session_started?: string }

/** Roles that never take kind mail: guard relays, human relays and humans (also when the membership changes later). */
function barred(s: Store): Set<string> {
  const settings = workspaceSettings(s);
  const humans = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws).map(r => String(r.name));
  return new Set([...settings.guard_relays, ...Object.values(settings.human_relays).flat(), ...humans]);
}

/** The kind of a message, when it is kind mail. */
export function kindOf(s: Store, message: number): string | undefined {
  return s.get('SELECT kind FROM kind_mail WHERE workspace_id=? AND message_id=?', s.ws, message)?.kind as string | undefined;
}

/** Who may receive mail for the kind, leaving out the sender, the named recipients, relays and humans; and who is live. */
export function kindPool(s: Store, kind: string, exclude: string[]): { eligible: string[]; live: string[]; left: { role: string; why: string }[] } {
  kindValue(kind);
  const found = slotsOf(s, kind), out = barred(s), left = [...found.left], eligible: string[] = [];
  for (const role of found.slots) {
    if (exclude.includes(role)) left.push({ role, why: 'the sender or a named recipient of this mail' });
    else if (out.has(role)) left.push({ role, why: 'a guard relay, a human relay or a human' });
    else eligible.push(role);
  }
  return { eligible, live: eligible.filter(r => bindingOf(s, r) !== undefined), left };
}

/** The role's current binding as the database sees it: its managed generation, else its open session. */
function bindingOf(s: Store, role: string): Binding | undefined {
  const w = s.get("SELECT id,generation FROM managed_workers WHERE workspace_id=? AND role=? AND state IN ('running','draining')", s.ws, role);
  if (w) return { worker_id: String(w.id), generation: Number(w.generation) };
  if (s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role)) return undefined;
  const open = s.get('SELECT started_at FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', s.ws, role);
  return open ? { session_started: String(open.started_at) } : undefined;
}

/**
 * The caller's binding: for a managed role, the generation its own credentials prove (a process of an earlier
 * generation, or with no credentials, has none); else the role's open session.
 */
export function callerBinding(s: Store, role: string): Binding | undefined {
  const b = bindingOf(s, role);
  if (b?.worker_id) { if (s.caller !== role) return undefined; try { s.authenticateManaged(); } catch { return undefined; } }
  return b;
}
const sameBinding = (c: Row, b: Binding | undefined): boolean => !!b && (b.worker_id !== undefined
  ? c.worker_id === b.worker_id && Number(c.generation) === b.generation
  : c.worker_id === null && c.session_started === b.session_started);

/**
 * Proof that a claim's generation ended: its record is gone or holds another generation, or it exited. A running record
 * whose process is positively gone counts only for the supervisor, which owns reconciling worker records; an identity
 * that cannot be read proves nothing.
 */
export function generationEnded(s: Store, worker: string, generation: number, supervisor = false): boolean {
  const w = s.get('SELECT generation,state,pid,process_start FROM managed_workers WHERE workspace_id=? AND id=?', s.ws, worker);
  if (!w || Number(w.generation) !== generation || w.state === 'exited') return true;
  return supervisor && typeof w.pid === 'number' && typeof w.process_start === 'string' && positivelyGone(w.pid, w.process_start);
}
function sessionEnded(s: Store, role: string, started: string): boolean {
  const open = s.get('SELECT started_at FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', s.ws, role);
  return !open || String(open.started_at) !== started;
}

/** Gives an active claim back to the kind: its receipt goes, the claim row and the events keep the history. */
export function releaseClaim(s: Store, claim: Row, reason: Reason, note?: string, now = Date.now()): boolean {
  const at = iso(now);
  const changed = s.run('UPDATE kind_claims SET released_at=?,release_reason=?,release_note=?,released_by=? WHERE workspace_id=? AND id=? AND released_at IS NULL AND done_at IS NULL',
    at, reason, note ?? null, s.requireActor(), s.ws, claim.id).changes;
  if (!changed) return false;
  s.run('DELETE FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, claim.message_id, claim.role);
  const kind = kindOf(s, Number(claim.message_id));
  s.event('message', `M${claim.message_id}`, 'released', { role: claim.role, claim: Number(claim.id), reason, ...(note ? { note } : {}) });
  s.event('message', `M${claim.message_id}`, 'offered', { kind });
  return true;
}

function eligible(s: Store, role: string, kind: string): boolean {
  return kindsOf(s, role).includes(kind) && !barred(s).has(role) && !activeStop(s, [role]);
}

/**
 * Releases what is due among the active claims (on `kinds`, or every kind): not delivered by its expiry, its generation
 * or session ended, or (for `role`'s own undelivered claims) no longer eligible. Runs inside the caller's write.
 */
export function sweepClaims(s: Store, options: { kinds?: string[]; role?: string; supervisor?: boolean; keep?: ReadonlySet<string>; now?: number } = {}): Row[] {
  const now = options.now ?? Date.now(), out: Row[] = [];
  if (options.kinds && !options.kinds.length) return out;
  const claims = s.all(`SELECT c.*,k.kind FROM kind_claims c JOIN kind_mail k ON k.workspace_id=c.workspace_id AND k.message_id=c.message_id
    WHERE c.workspace_id=? AND c.released_at IS NULL AND c.done_at IS NULL${options.kinds ? ` AND k.kind IN (${options.kinds.map(() => '?').join(',')})` : ''} ORDER BY c.id`,
    s.ws, ...(options.kinds ?? []));
  for (const c of claims) {
    if (options.keep?.has(String(c.role))) continue;
    const reason: Reason | undefined = !c.delivered_at && Date.parse(c.expires_at) <= now ? 'not delivered'
      : c.worker_id !== null ? (generationEnded(s, String(c.worker_id), Number(c.generation), options.supervisor) ? 'generation ended' : undefined)
      : sessionEnded(s, String(c.role), String(c.session_started)) ? 'session ended' : undefined;
    const late = reason ?? (c.role === options.role && !c.delivered_at && !eligible(s, String(c.role), String(c.kind)) ? 'not eligible' : undefined);
    if (late && releaseClaim(s, c, late, undefined, now)) out.push({ ...c, release_reason: late });
  }
  return out;
}

/** Kind mail the role may claim now, oldest first. */
/**
 * A kind message's claim cycle: how many claims it has had. A launcher offers a message once per cycle, so a slot that
 * lost the race offers it again after the winner gives it back, and one whose offer nobody claimed does not spin.
 */
/** The sender's notice for its unclaimed kind mail: fixed text, never the mail's own. */
export function unclaimedNotice(role: string, workspace: string): string {
  return `your mail to a kind is still unclaimed: no slot took it in time. sassato sent --claims --as ${role} --workspace ${workspace}`;
}

/** Offers a staged wake still may make: the message is still claimable by the role, in the same claim cycle. */
export function offersStanding(s: Store, role: string, offers: { id: string; offer?: string }[]): Set<string> {
  const open = new Set(claimable(s, role, Date.now(), 1000).map(m => `M${m.message_id}`));
  return new Set(offers.filter(o => open.has(o.id) && o.offer === offerKey(s, Number(o.id.slice(1)))).map(o => o.id));
}

export function offerKey(s: Store, messageId: number): string {
  return `M${messageId}@${Number(s.get('SELECT count(*) AS n FROM kind_claims WHERE workspace_id=? AND message_id=?', s.ws, messageId)!.n)}`;
}

export function claimable(s: Store, role: string, now = Date.now(), limit = 20): Row[] {
  const kinds = kindsOf(s, role);
  if (!kinds.length || barred(s).has(role) || activeStop(s, [role])) return [];
  return s.all(`SELECT k.message_id,k.kind,m.sender,m.urgent,m.reply,m.immediate FROM kind_mail k JOIN messages m ON m.workspace_id=k.workspace_id AND m.id=k.message_id
    WHERE k.workspace_id=? AND k.kind IN (${kinds.map(() => '?').join(',')}) AND m.sender!=?
      AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=k.workspace_id AND c.message_id=k.message_id AND c.released_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.workspace_id=k.workspace_id AND r.message_id=k.message_id AND r.recipient=?)
      AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=k.workspace_id AND c.message_id=k.message_id AND c.role=? AND c.release_reason='handed back')
    ORDER BY k.message_id`, s.ws, ...kinds, role, role, role)
    .filter(m => !s.get(`SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=? AND release_reason IN ('not delivered','not eligible') AND released_at>?`,
      s.ws, m.message_id, role, iso(now - expiryOf(m))))
    .slice(0, limit);
}

/**
 * Sweeps, then claims what the role may claim, in the caller's write transaction (never inside a read snapshot): each
 * claim writes the claim row, the role's receipt and a `claimed` event. `only` limits it to those messages (an offer).
 */
export function claimKindMail(s: Store, role: string, options: { now?: number; only?: number[]; binding?: Binding } = {}): Row[] {
  const now = options.now ?? Date.now(), binding = options.binding ?? callerBinding(s, role);
  if (!binding) return [];
  sweepClaims(s, { kinds: kindsOf(s, role), role, now });
  const out: Row[] = [];
  for (const m of claimable(s, role, now)) {
    if (options.only && !options.only.includes(Number(m.message_id))) continue;
    s.db.exec('SAVEPOINT kind_claim');
    try {
      const at = iso(now);
      const id = s.run('INSERT INTO kind_claims(workspace_id,message_id,role,worker_id,generation,session_started,claimed_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',
        s.ws, m.message_id, role, binding.worker_id ?? null, binding.generation ?? null, binding.session_started ?? null, at, iso(now + expiryOf(m))).lastInsertRowid;
      s.run('INSERT INTO receipts(workspace_id,message_id,recipient) VALUES(?,?,?)', s.ws, m.message_id, role);
      s.event('message', `M${m.message_id}`, 'claimed', { role, claim: id, kind: m.kind, ...binding });
      s.db.exec('RELEASE kind_claim');
      out.push({ message: `M${m.message_id}`, claim: id, kind: m.kind });
    } catch (error) {
      s.db.exec('ROLLBACK TO kind_claim'); s.db.exec('RELEASE kind_claim');
      // Another slot's claim came first: this one writes nothing for it.
      if (!/UNIQUE constraint failed: kind_claims/.test(String((error as Error).message))) throw error;
    }
  }
  return out;
}

/** The role's active claim on a message, when it is bound to the caller. */
export function boundClaim(s: Store, role: string, message: number, binding = callerBinding(s, role)): Row | undefined {
  const c = s.get('SELECT * FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=? AND released_at IS NULL AND done_at IS NULL', s.ws, message, role);
  return c && sameBinding(c, binding) ? c : undefined;
}
/**
 * Before a wake prints mail: gives back the role's own claims that are due (its slot no longer eligible before the first
 * delivery, among them), then answers whether a message may be shown to this caller: anything but kind mail, a named
 * recipient's copy, or kind mail under its active claim bound to this generation or session.
 */
export function kindMailGate(s: Store, role: string, sweep = true): (id: string) => boolean {
  // A role that lost its kind still has its claims swept: its kinds are read from the claims, not from the role.
  if (sweep) sweepOwn(s, role);
  const binding = callerBinding(s, role);
  return (id: string) => {
    if (!/^M[1-9][0-9]*$/.test(id)) return true;
    const n = Number(id.slice(1));
    if (!kindOf(s, n)) return true;
    if (!s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=?', s.ws, n, role))
      return !!s.get('SELECT 1 FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, n, role);
    return !!boundClaim(s, role, n, binding) || !!s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=? AND done_at IS NOT NULL', s.ws, n, role);
  };
}

/** Sweeps the kinds of the role's own active claims (a role that lost its kind included), in a write. */
export function sweepOwn(s: Store, role: string): void {
  const held = s.all(`SELECT DISTINCT k.kind FROM kind_claims c JOIN kind_mail k ON k.workspace_id=c.workspace_id AND k.message_id=c.message_id
    WHERE c.workspace_id=? AND c.role=? AND c.released_at IS NULL AND c.done_at IS NULL`, s.ws, role).map(r => String(r.kind));
  if (held.length) s.tx(() => sweepClaims(s, { kinds: held, role }));
}

/**
 * SQL for receipts r that a reader may see: any but an active kind claim's, which only when bound to the caller (and,
 * with `delivered`, only once a wake delivered it). Takes the returned params after the query's own.
 */
export function visibleReceipt(s: Store, role: string, delivered: boolean): { sql: string; params: (string | number | null)[] } {
  const b = callerBinding(s, role);
  return {
    sql: ` AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=r.workspace_id AND c.message_id=r.message_id AND c.role=r.recipient
      AND c.released_at IS NULL AND c.done_at IS NULL AND (${delivered ? 'c.delivered_at IS NULL OR ' : ''}NOT (c.worker_id IS ? AND c.generation IS ? AND c.session_started IS ?)))`,
    params: [b?.worker_id ?? null, b?.generation ?? null, b?.session_started ?? null],
  };
}

/**
 * A claimed event, read by a waiter as the mail's own sent event, so the mail wakes its claimer like named mail. Another
 * role's claim, a claim given back and one already delivered are passed over (undefined).
 */
export function claimedAsSent(s: Store, role: string, event: Row): Row | undefined {
  if (event.entity !== 'message' || event.action !== 'claimed') return event;
  let detail: Row; try { detail = JSON.parse(event.detail); } catch { return undefined; }
  if (detail.role !== role) return undefined;
  const claim = s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND id=? AND role=? AND released_at IS NULL AND done_at IS NULL AND delivered_at IS NULL', s.ws, detail.claim, role);
  const sent = claim && s.get("SELECT id,entity,entity_id,actor,action,detail,created_at FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent' ORDER BY id LIMIT 1", s.ws, event.entity_id);
  return sent ? { ...sent, id: event.id } : undefined;
}

/** The role's active claim on a message, bound or not. */
export function activeClaim(s: Store, role: string, message: number): Row | undefined {
  return s.get('SELECT * FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=? AND released_at IS NULL AND done_at IS NULL', s.ws, message, role);
}

/** The claim ids of the role's active claims on these messages (for a delivery that will be confirmed). */
export function claimsFor(s: Store, role: string, messages: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of messages) {
    const c = /^M[1-9][0-9]*$/.test(id) ? activeClaim(s, role, Number(id.slice(1))) : undefined;
    if (c) out[id] = Number(c.id);
  }
  return out;
}

/**
 * Confirms delivery after the output, by exact claim: only the same claim, still active, bound to the caller and not yet
 * delivered. Anything else (released, re-claimed, another generation) changes nothing and is recorded as stale.
 */
export function confirmDelivered(s: Store, role: string, claims: Record<string, number>, now = Date.now()): string[] {
  const binding = callerBinding(s, role), stale: string[] = [];
  for (const [message, claim] of Object.entries(claims)) {
    const c = s.get('SELECT * FROM kind_claims WHERE workspace_id=? AND id=? AND message_id=? AND role=?', s.ws, claim, Number(message.slice(1)), role);
    const ok = c && c.released_at === null && c.done_at === null && sameBinding(c, binding)
      && (c.delivered_at !== null || s.run('UPDATE kind_claims SET delivered_at=? WHERE workspace_id=? AND id=? AND released_at IS NULL AND done_at IS NULL AND delivered_at IS NULL', iso(now), s.ws, claim).changes === 1);
    if (!ok) { stale.push(message); s.event('message', message, 'delivery-stale', { role, claim }); }
  }
  return stale;
}

/**
 * Before an acknowledgement: kind mail the role ever claimed is acknowledged only through its active claim bound to the
 * caller, which then ends as done; another generation's, or a released claim's, is refused naming who holds it now. A
 * named recipient of the same message never has a claim (a trigger), so its own receipt goes the ordinary way.
 */
export function acknowledgeClaim(s: Store, role: string, message: number, at: string): void {
  const kind = kindOf(s, message);
  if (!kind || !s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=?', s.ws, message, role)) return;
  sweepClaims(s, { kinds: [kind], role });
  const c = boundClaim(s, role, message);
  if (!c) {
    const now = s.get('SELECT role FROM kind_claims WHERE workspace_id=? AND message_id=? AND released_at IS NULL', s.ws, message);
    check(!!s.get('SELECT 1 FROM kind_claims WHERE workspace_id=? AND message_id=? AND role=? AND done_at IS NOT NULL', s.ws, message, role),
      `M${message} is not yours to acknowledge: your claim on it was given back${now ? `; it is now ${now.role}'s` : ' and it waits for a slot'}`, 3);
    return;
  }
  s.run('UPDATE kind_claims SET done_at=?,delivered_at=coalesce(delivered_at,?) WHERE workspace_id=? AND id=?', at, at, s.ws, c.id);
}

/** A hand-back by the bound claimer, with its reason. */
export function handBack(s: Store, messageId: string, reason: string): Row {
  const role = s.requireActor(), message = Number(messageId.replace(/^M/, ''));
  check(/^M?[1-9][0-9]*$/.test(messageId), 'Give a message id: M1', 2);
  return s.tx(() => {
    check(kindOf(s, message), `${messageId} is not mail to a kind`, 2);
    sweepClaims(s, { kinds: [kindOf(s, message)!], role });
    const c = boundClaim(s, role, message);
    check(c, `${messageId} has no claim of yours to hand back`, 3);
    releaseClaim(s, c!, 'handed back', reason);
    return { message: `M${message}`, claim: Number(c!.id), handed_back: true, reason };
  });
}

/** When the role's waiter must look again with no write: an expiry, the end of its own cooldown, an unclaimed notice due. */
export function kindDue(s: Store, role: string, now = Date.now()): number {
  const kinds = kindsOf(s, role);
  let due = Infinity;
  if (kinds.length) {
    const marks = kinds.map(() => '?').join(',');
    for (const c of s.all(`SELECT c.expires_at FROM kind_claims c JOIN kind_mail k ON k.workspace_id=c.workspace_id AND k.message_id=c.message_id
      WHERE c.workspace_id=? AND k.kind IN (${marks}) AND c.released_at IS NULL AND c.done_at IS NULL AND c.delivered_at IS NULL`, s.ws, ...kinds)) due = Math.min(due, Date.parse(c.expires_at));
    for (const c of s.all(`SELECT c.released_at,m.urgent,m.reply,m.immediate FROM kind_claims c JOIN messages m ON m.workspace_id=c.workspace_id AND m.id=c.message_id
      WHERE c.workspace_id=? AND c.role=? AND c.release_reason IN ('not delivered','not eligible') AND c.released_at>?
        AND NOT EXISTS (SELECT 1 FROM kind_claims o WHERE o.workspace_id=c.workspace_id AND o.message_id=c.message_id AND o.released_at IS NULL)`, s.ws, role, iso(now - LONG_MS))) {
      const end = Date.parse(c.released_at) + expiryOf(c);
      if (end > now) due = Math.min(due, end);
    }
  }
  for (const m of unclaimedSent(s, role)) if (!m.noticed) due = Math.min(due, Date.parse(m.created_at) + expiryOf(m));
  return due;
}

/**
 * Kind mail the role sent that no slot holds now (never claimed, or released), with whether it was already noticed.
 * CROSS JOIN keeps SQLite on the few kind mails first (T5100): left to choose, it read every message in the workspace, in
 * every waiter and after every write.
 */
function unclaimedSent(s: Store, role: string): Row[] {
  return s.all(`SELECT m.id,m.created_at,m.urgent,m.reply,m.immediate,k.kind,
      EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='unclaimed') AS noticed
    FROM kind_mail k CROSS JOIN messages m ON m.workspace_id=k.workspace_id AND m.id=k.message_id
    WHERE k.workspace_id=? AND m.sender=? AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=k.workspace_id AND c.message_id=k.message_id AND c.released_at IS NULL)
    ORDER BY m.id`, s.ws, role);
}

/**
 * Writes the once-only `unclaimed` notice for kind mail past its time with no slot holding it; the notice wakes its
 * sender (RELEVANT_EVENTS) and shows in coordinators' status. Runs inside the caller's write.
 */
export function noticeUnclaimed(s: Store, sender?: string, now = Date.now()): string[] {
  const senders = sender ? [sender] : s.all('SELECT DISTINCT m.sender FROM kind_mail k JOIN messages m ON m.workspace_id=k.workspace_id AND m.id=k.message_id WHERE k.workspace_id=?', s.ws).map(r => String(r.sender));
  const out: string[] = [];
  for (const who of senders) for (const m of unclaimedSent(s, who)) {
    if (m.noticed || Date.parse(m.created_at) + expiryOf(m) > now) continue;
    const pool = kindPool(s, String(m.kind), [who, ...s.all('SELECT recipient FROM receipts WHERE workspace_id=? AND message_id=?', s.ws, m.id).map(r => String(r.recipient))]);
    s.event('message', `M${m.id}`, 'unclaimed', { sender: who, kind: m.kind, live: pool.live });
    out.push(`M${m.id}`);
  }
  return out;
}

/** Unclaimed kind mail for coordinators' status. */
export function unclaimedKindMail(s: Store): Row[] {
  return s.all(`SELECT 'M'||m.id AS id,m.sender,k.kind,m.created_at FROM kind_mail k CROSS JOIN messages m ON m.workspace_id=k.workspace_id AND m.id=k.message_id
    WHERE k.workspace_id=? AND NOT EXISTS (SELECT 1 FROM kind_claims c WHERE c.workspace_id=k.workspace_id AND c.message_id=k.message_id AND c.released_at IS NULL)
      AND EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='unclaimed')
    ORDER BY m.id LIMIT 50`, s.ws);
}

/** The claim history of a message, for show and sent. */
export function claimsOf(s: Store, message: number): Row[] {
  return s.all('SELECT role,claimed_at,delivered_at,done_at,released_at,release_reason,release_note FROM kind_claims WHERE workspace_id=? AND message_id=? ORDER BY id', s.ws, message);
}
