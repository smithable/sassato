// A cancelled first intent can keep its slot without owning an active process.
// Admission never repairs, unblocks or retires that record.
import type { Row, Store } from './storage.js';
import { check, AppError } from './errors.js';
import { activeStop } from './control.js';
import { inspectCheckout } from './checkouts.js';
import { assertNoOrdinaryLauncher } from './launch-admission.js';
import { assertPhysicalIdentity, insideCheckout } from './repository-identity.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { proveGone, type RetireIo } from './supervisor-retire.js';
import { sessionsGone } from './supervisor-sessions.js';
import { systemdUnits } from './supervisor-unit.js';
import { allowedKind } from './supervisor-kind.js';
import { openStart, rolesAsked, takesPlace, type Asked } from './supervisor-start.js';

export interface Reservation { role: string; worker: string; generation: number; transition: string; block: number }
export type Observation = Pick<RetireIo, 'units' | 'read'>;
export class RecoveryBlocked extends AppError {
  constructor(readonly worker: string, readonly role: string, readonly generation: number, reason: string) {
    super(`${role} generation ${generation}: ${reason}. Keep the reservation. Have the operator verify exit and resolve the incident before a fresh request.`, 4);
  }
}

/** Only an explicitly cancelled, never registered first launch with its own standing block.
 * Positive process evidence is the same as for retirement. We require no outstanding work on its behalf. */
function inspect(s: Store, w: Row, t: Row, target: string, checkout: string, task: string, io: Observation, confirmed?: Reservation[]): Reservation {
  const block = s.get("SELECT id,action,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action IN ('blocked','cleared') ORDER BY id DESC LIMIT 1",s.ws,w.role);
  const payload = JSON.parse(t.payload), context = JSON.parse(w.context);
  check(w.state === 'blocked' && t.state === 'blocked' && w.generation === 1 && t.retry_count === 0 &&
    payload.initial_launch === true && payload.operation === 'launch' && payload.cancelled === true && payload.suspended_from === 'starting' &&
    t.bootstrap_pid === null && t.bootstrap_start === null && t.bootstrap_released_at === null && t.launch_token_hash === null &&
    w.pid === null && w.process_start === null && !w.binding_id && !w.external_id &&
    block?.action === 'blocked' && JSON.parse(block.detail).transition === t.id &&
    s.get('SELECT count(*) n FROM managed_transitions WHERE worker_id=?',w.id)?.n === 1,
    'Uncertain spawn has no verified cancellation and block',4);
  check(allowedKind(s,w.role,context) && context.checkout_id === w.checkout_id && context.task_id !== task &&
    JSON.stringify(payload.context) === JSON.stringify(context) && w.checkout_id !== checkout && w.role !== target &&
    !context.task_versions.some((row: Row) => 'T'+row.id === task),
    'Reservation identity or separation is unproven',4);
  check(!activeStop(s,[w.role,target]) && !openStart(s,w.role) && sessionsGone(s,w.role), 'STOP, pending request or uncertain session',4);
  check(!s.get("SELECT 1 FROM supervisor_waiters WHERE role=? AND ended_at IS NULL",w.role) &&
    s.get("SELECT action FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1",s.ws,w.role)?.action !== 'opened' &&
    !s.get("SELECT 1 FROM jobs WHERE status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]') LIMIT 1") &&
    !s.get('SELECT 1 FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)',w.role,w.checkout_id),
    'Waiter, job or checkout binding remains',4);
  assertNoOrdinaryLauncher(s,w.role);
  const item = {role:w.role,worker:w.id,generation:w.generation,transition:t.id,block:block.id};
  // A cancelled and frozen generation cannot acquire a process through Sassato. Do the slow
  // systemd and process reads outside the writer transaction. Recheck the exact reservation in it.
  assertPhysicalIdentity(context.identity);
  if (confirmed) {
    check(confirmed.some(row => JSON.stringify(row) === JSON.stringify(item)), 'Unverified reservation changed', 4);
    return item;
  }
  const a = inspectCheckout(s,w.checkout_id,context.working_dir), b = inspectCheckout(s,checkout);
  check(!insideCheckout(a.checkout_root,b.checkout_root) && !insideCheckout(b.checkout_root,a.checkout_root) &&
    (a.root_device !== b.root_device || a.root_inode !== b.root_inode) &&
    (a.git_device !== b.git_device || a.git_inode !== b.git_inode), 'Checkout resources overlap',4);
  proveGone(w,[t],io.units ?? systemdUnits,io.read);
  return item;
}

/** Shared by the read-only checklist, a new human request and the service under both policy locks. */
export function reservations(s: Store, target: string, checkout: string, task: string, io: Observation = {}, confirmed?: Reservation[]): Reservation[] {
  const policy = getSupervisorPolicy(s);
  if (!policy) return []; // The checklist and controller check policy existence independently.
  const held: Reservation[] = [];
  const workers = s.all('SELECT * FROM managed_workers WHERE workspace_id=? OR controller_id=? ORDER BY role',s.ws,policy.controller_id);
  for (const w of workers) {
    if (w.role === target) continue; // An interrupted start has its own existing outcome path.
    try {
      check(w.workspace_id === s.ws && w.controller_id === policy.controller_id && policy.worker_roles.includes(w.role),'Worker is outside controller policy',4);
      const t = s.get('SELECT * FROM managed_transitions WHERE worker_id=? AND generation=? ORDER BY created_at DESC,rowid DESC LIMIT 1',w.id,w.generation);
      check(t,'Missing generation transition',4);
      const starting = (JSON.parse(t.payload).suspended_from ?? w.state) === 'starting';
      if (starting ? t.bootstrap_pid && t.bootstrap_start : w.pid && w.process_start) continue;
      held.push(inspect(s,w,t,target,checkout,task,io,confirmed));
      const pending = rolesAsked(s).filter(role => role !== target && !workers.some(worker => worker.role === role));
      check(!takesPlace(s)(target) || [...workers.map(worker => worker.role as string), ...pending].filter(takesPlace(s)).length < policy.maximum_workers,'No spare capacity counting every reserved generation',4);
      check(!pending.some(role => openStart(s,role)?.checkout === checkout), 'Another pending start reserves this checkout', 4);
      check(!activeStop(s,[policy.controller_role]),'Controller STOP',4);
    } catch (error) {
      throw new RecoveryBlocked(w.id,w.role,w.generation,error instanceof AppError ? error.message : 'Cannot verify process or checkout separation');
    }
  }
  check(!confirmed || JSON.stringify(held) === JSON.stringify(confirmed), 'Verified reservation set changed', 4);
  return held;
}

export function verifyReservations(s: Store, target: string, request: Asked, io: Observation, confirmed?: Reservation[]): Reservation[] {
  const actual = reservations(s,target,request.checkout,request.task,io,confirmed);
  if (!actual.length && !request.reservations?.length) return [];
  const row = s.get("SELECT e.id FROM events e JOIN roles r ON r.workspace_id=e.workspace_id AND r.name=e.actor WHERE e.workspace_id=? AND e.id=? AND e.entity='supervisor-start' AND e.entity_id=? AND e.action='requested' AND r.kind='human'",s.ws,request.id,target);
  const held = (actual[0] ?? request.reservations![0])!;
  if (!row || JSON.stringify(openStart(s,target)) !== JSON.stringify(request) || JSON.stringify(actual) !== JSON.stringify(request.reservations))
    throw new RecoveryBlocked(held.worker,held.role,held.generation,'Request predates the verified reservations or they changed');
  return actual;
}
