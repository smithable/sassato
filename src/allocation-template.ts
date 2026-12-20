// Approving a template conveys no budget, enablement, enrollment or start authority.
import { check, name, safe } from './errors.js';
import type { Row, Store } from './storage.js';
import { registeredCheckout } from './checkouts.js';
import { classesFor, familyOf } from './placement.js';
import { firstUnusedAlias } from './allocation-number.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { supervisorDigest } from './supervisor-snapshot.js';
import { workspaceSettings } from './workspace-settings.js';

const entity = 'allocation-template';

function directHuman(s: Store): void {
  check(!s.relay, 'Template changes cannot be relayed', 3);
  s.requireHuman();
}

function fields(value: unknown, keys: string[]): asserts value is Row {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)),
  'Missing or unknown template field');
}

function latest(s: Store, key: string) {
  return s.get('SELECT id,action,detail FROM events_all WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1',
    s.ws, entity, name(key));
}

function validate(s: Store, input: unknown) {
  fields(input, ['version','workspace','controller','expires','provider','model','advisor','effort',
    'classes','first','last','seats','pool','launch','gates']);
  const p = getSupervisorPolicy(s);
  check(p && input.version === 1 && input.workspace === s.workspace && input.controller === p.controller_id,
    'Wrong template version, workspace or controller');
  check(typeof input.expires === 'string' && Date.parse(input.expires) > Date.now() &&
    new Date(input.expires).toISOString() === input.expires, 'Invalid or expired template');
  const { provider, model, advisor, first, last, seats, pool, launch, gates } = input;
  const family = familyOf(model);
  check(family && typeof model === 'string' &&
    /^(gpt-[0-9]+(?:\.[0-9]+)?-(astra|sol|terra)|claude-(sonnet|opus)-[0-9]+(?:-[0-9]+)*)$/.test(model),
    'Specify a versioned worker model');
  check(advisor === null || (family === 'sonnet' && typeof advisor === 'string' &&
    /^claude-opus-[0-9]+(?:-[0-9]+)*$/.test(advisor)), 'Invalid advisor');
  const range = { provider, model: family, advisor: familyOf(advisor), first, last };
  firstUnusedAlias(range, []);
  const allowed = classesFor(provider, model, advisor);
  check(Array.isArray(input.classes) && input.classes.length && new Set(input.classes).size === input.classes.length &&
    input.classes.every((c: unknown) => typeof c === 'string' && allowed.includes(c)), 'Invalid work classes');
  check(['low','medium','high','xhigh','max'].includes(input.effort), 'Explicit effort required');
  fields(launch, ['sandbox','tools','approval']);
  check(launch.sandbox === 'read-only' && launch.approval === 'never' &&
    Array.isArray(launch.tools) && !launch.tools.length, 'Only isolated fixture launch settings supported');
  fields(gates, ['supervision','lifecycle','placement','start']);
  check(Object.values(gates).every(v => v === true), 'Explicit worker gates required');
  check(Number.isSafeInteger(seats) && seats > 0 && seats <= last - first + 1 &&
    Array.isArray(pool) && pool.length >= seats && pool.length <= 32, 'Invalid seats or checkout pool');
  const ids = new Set<string>();
  const checkouts = pool.map((item: unknown) => {
    fields(item, ['repository','checkout']);
    check(p.repository_ids.includes(item.repository) && !ids.has(item.checkout), 'Unauthorized or duplicate checkout');
    ids.add(item.checkout);
    const row = registeredCheckout(s, item.checkout);
    check(row.repository_id === item.repository, 'Checkout belongs to another repository');
    return row;
  });
  return { range, digest: supervisorDigest({ input, policy: p, checkouts }) };
}

function checkCapacity(s: Store, key: string, seats: number): void {
  const others = s.all(`SELECT detail FROM events_all WHERE action='approved' AND id IN (
    SELECT max(id) FROM events_all WHERE workspace_id=? AND entity=? AND entity_id<>? GROUP BY entity_id)`,
  s.ws, entity, key);
  // Expiry freezes use. Only explicit revocation releases a template's configured seats.
  for (const row of others) seats += JSON.parse(row.detail).input.seats;
  const p = getSupervisorPolicy(s);
  check(p && seats + p.worker_roles.length <= 32 && seats + (workspaceSettings(s).supervised_roles ?? []).length <= 16,
    'Template seats exceed enrollment limits');
}

// The event ID is the revision, including after a revocation. Never fall back to a prior approval.
export function approveTemplate(s: Store, key: string, input: unknown, expected: number): number {
  directHuman(s);
  safe(input);
  const copy = JSON.parse(JSON.stringify(input));
  return s.tx(() => {
    directHuman(s);
    check((latest(s, key)?.id ?? 0) === expected, 'Stale template revision', 4);
    const { digest } = validate(s, copy);
    checkCapacity(s, key, copy.seats);
    return s.event(entity, key, 'approved', { input: copy, digest, previous: expected });
  });
}

export function revokeTemplate(s: Store, key: string, expected: number): number {
  directHuman(s);
  return s.tx(() => {
    directHuman(s);
    const row = latest(s, key);
    check(row && row.action === 'approved' && row.id === expected, 'Stale template revision', 4);
    return s.event(entity, key, 'revoked', { previous: expected });
  });
}

// Call inside the reservation transaction and recheck before consuming the reservation.
export function readTemplate(s: Store, key: string, expected: number) {
  const row = latest(s, key);
  check(row && row.action === 'approved' && row.id === expected, 'Template absent, revoked or superseded', 4);
  const { input, digest } = JSON.parse(row.detail);
  const validated = validate(s, input);
  check(validated.digest === digest, 'Template configuration changed', 4);
  checkCapacity(s, key, input.seats);
  return { input, ...validated };
}
