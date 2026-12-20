// Synthetic controller only. No CLI, launcher, enrollment, session or reuse path.
import { randomBytes } from 'node:crypto';
import { allocationAuthority } from './allocation-template.js';
import { firstUnusedAlias } from './allocation-number.js';
import { occupiedSeats, RESERVATION, reservations, sharedSeatConflict } from './allocation-holds.js';
import { activeStop } from './control.js';
import { check } from './errors.js';
import { holdActive } from './install-hold.js';
import { holdOf } from './kinds.js';
import { LIGHT_CATEGORIES, PICK_MIN_MB, readyRows } from './pick.js';
import { placementCheck, roleClasses } from './placement.js';
import type { Store, Row } from './storage.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { resourceConflict } from './supervisor-start.js';
import { pendingHandoff } from './tasks.js';
import { providerHold } from './usage-readings.js';
import { workspaceSettings } from './workspace-settings.js';

interface Fixture {
  synthetic: true;
  epoch: string;
  singleHost: true;
  memoryMB: number;
  highLoad: boolean;
  providerReady: boolean;
  cleanCheckouts: string[];
}

// Mirror principal_legacy_history, including deleted roles and archived records.
// Principal tombstones and padded historical spellings occupy numbers forever here.
function inventory(s: Store): string[] {
  return s.all(`SELECT alias FROM role_principals UNION SELECT actor FROM events_all
    UNION SELECT entity_id FROM events_all WHERE entity IN ('role','checkpoint','wip','notification-progress','waiter','wake-delivery','supervisor-start')
    UNION SELECT recipient FROM archive_receipts UNION SELECT sender FROM archive_messages
    UNION SELECT reviewed_by FROM tasks UNION SELECT relay FROM relay_actions`)
    .map(r => r.alias).filter(n => n && !n.startsWith('@'));
}

function capacity(s: Store, key: string, authority: ReturnType<typeof allocationAuthority>, now: number) {
  const { bounds, input } = authority;
  const seats = occupiedSeats(s);
  const conflict = sharedSeatConflict(seats, input.provider);
  check(!conflict, conflict ?? 'Shared limit reached', 4);
  check(seats.length < bounds.host, 'Host budget exhausted', 4);
  check(seats.filter(r => !r.provider || r.provider === input.provider).length < bounds.provider, 'Provider budget exhausted', 4);
  const local = seats.filter(r => r.workspace_id === s.ws).length;
  check(local < Math.min(16, bounds.workspace, bounds.controller), 'Workspace or controller budget exhausted', 4);
  const holds = s.all(`SELECT detail FROM (${reservations}) WHERE workspace_id=? AND json_extract(detail,'$.template')=?`, s.ws, key);
  check(holds.length < bounds.lifetime, 'Lifetime budget exhausted', 4);
  check(holds.length < bounds.template, 'Template budget exhausted', 4);
  const recent = s.get(`SELECT count(*) n FROM events_all WHERE
    ((entity='supervisor-start' AND action='requested') OR (entity=? AND action='reserved'))
    AND (julianday(created_at) IS NULL OR julianday(created_at)>=julianday(?,'unixepoch'))`,
  RESERVATION, (now - bounds.windowSeconds * 1000) / 1000);
  check(recent!.n < bounds.starts, 'Start rate exhausted', 4);
  const taken = new Set(holds.map(r => JSON.parse(r.detail).seat));
  let seat = 1;
  while (taken.has(seat)) seat++;
  return seat;
}

function demand(s: Store, task: string, version: number, io: Fixture, alias: string, authority: ReturnType<typeof allocationAuthority>) {
  const { input, range } = authority;
  const row = s.task(task);
  check(task === 'T' + row.id && row.version === version, 'Stale task', 4);
  check(!row.owner && !row.for_role && !pendingHandoff(s, row) && !holdOf(s, row) &&
    readyRows(s).rows.some(r => r.id === row.id), 'Task unavailable or named', 4);
  check(!s.get('SELECT 1 FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL', s.ws, row.id),
    'Task already bound', 4);
  check(!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='supervisor-placement'
    AND entity_id=? AND action='offered' AND json_extract(detail,'$.version')=?`, s.ws, task, version), 'Task offered', 4);
  // Count across slots. A new number must not reset the brake for this task.
  const since = new Date(Date.now() - 86_400_000).toISOString();
  check(!s.get(`SELECT 1 FROM events_all r JOIN events_all q ON q.id=json_extract(r.detail,'$.request')
    WHERE r.workspace_id=? AND r.entity='supervisor-start' AND r.action='refused'
    AND json_extract(q.detail,'$.task')=? AND r.created_at>=?`, s.ws, task, since),
  'Prior start refusal', 4);
  check(!s.get(`SELECT 1 FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND action='reservation-ended' AND created_at>=? LIMIT 1 OFFSET 1`, s.ws, task, since),
  'Two failed holds for this task', 4);
  check(input.classes.includes(row.needs) && (!row.effort || row.effort === input.effort) &&
    (!row.for_kind || row.for_kind === alias.replace(/-[0-9]+$/, '-*')), 'Preserve class, effort and kind', 4);
  const subject = { family: range.model, advisor_family: range.advisor, provider: input.provider };
  for (const act of row.work_type === 'review' ? ['take','read'] as const : ['take'] as const)
    check(!placementCheck(s, { act, role: alias, task: row, subject }).some(f => f.level === 'refuse'), 'Placement refused', 4);
  // Defer to ordinary placement for any potentially suitable existing worker. Never
  // interpret a busy, stopped or otherwise uncertain match as proof of shortage.
  const settings = workspaceSettings(s);
  check(settings.open_work_roles === null, 'Restricted open work list', 4);
  for (const role of new Set([...getSupervisorPolicy(s)!.worker_roles, ...(settings.placement_roles ?? [])])) {
    if (row.for_kind && role.replace(/-[0-9]+$/, '-*') !== row.for_kind) continue;
    check(!roleClasses(s, role).includes(row.needs), 'Existing worker takes priority', 4);
  }
  check(Number.isSafeInteger(io.memoryMB) && io.memoryMB >= PICK_MIN_MB &&
    (io.highLoad === false || (io.highLoad === true && !row.heavy && LIGHT_CATEGORIES.includes(row.category))), 'Machine capacity', 4);
  if (row.heavy) check(!s.get("SELECT 1 FROM jobs WHERE status IN ('waiting','running')") &&
    !s.get(`SELECT 1 FROM (${reservations}) WHERE json_extract(detail,'$.heavy')=1`), 'Heavy work already reserved', 4);
  return row;
}

export function reserveSynthetic(s: Store, key: string, task: string, version: number, io: Fixture) {
  return s.tx(() => {
    const policy = getSupervisorPolicy(s);
    check(io.synthetic === true && io.singleHost === true && policy && !s.relay && s.requireActor() === policy.controller_role &&
      s.get(`SELECT 1 FROM managed_controllers WHERE workspace_id=? AND id=? AND role=? AND created_at=? AND lock_path=?
        AND pid IS NULL AND process_start IS NULL`, s.ws, policy.controller_id, policy.controller_role, io.epoch, policy.controller_lock),
    'Synthetic controller required or stale epoch', 3);
    check(!activeStop(s) && !holdActive(s), 'STOP or install hold', 4);
    const authority = allocationAuthority(s, key, false);
    const { input, range, revisions, digest } = authority;
    check(io.providerReady === true && !providerHold(s, input.provider), 'Provider unavailable', 4);
    const alias = firstUnusedAlias(range, inventory(s));
    check(alias, 'No unused number', 4);
    const row = demand(s, task, version, io, alias, authority);
    const seat = capacity(s, key, authority, Date.now());
    check(Array.isArray(io.cleanCheckouts) && io.cleanCheckouts.every(id => typeof id === 'string' && id.length > 0),
      'Invalid clean checkout evidence', 4);
    const selected = input.pool.find((p: Row) => io.cleanCheckouts.includes(p.checkout) &&
      !s.get('SELECT 1 FROM checkout_bindings WHERE checkout_id=?', p.checkout) &&
      !resourceConflict(s, alias, p.checkout, task));
    check(selected, 'No clean unreserved checkout or task', 4);
    const id = randomBytes(16).toString('hex');
    const detail = { alias, incarnation: 1, seat, template: key, revisions, digest, task, version, heavy: row.heavy,
      hostLimit: authority.bounds.host, providerLimit: authority.bounds.provider,
      controller: policy.controller_id, epoch: io.epoch, provider: input.provider, checkout: selected.checkout, repository: selected.repository };
    s.run('INSERT INTO role_principals(principal_id,workspace_id,role_key,alias,incarnation) VALUES(?,?,?,?,1)', id, s.ws, '@'+id, alias);
    check(!activeStop(s), 'STOP', 4);
    const event = s.event(RESERVATION, id, 'reserved', detail);
    return { id, event, ...detail };
  });
}
