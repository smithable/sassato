import { realpathSync, statSync } from 'node:fs';
import { registeredCheckout } from './checkouts.js';
import { activeStop } from './control.js';
import { check, id } from './errors.js';
import { holdActive } from './install-hold.js';
import { assertOrdinaryLaunchAllowed } from './launch-admission.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import type { Store } from './storage.js';
import { sessionsGone } from './supervisor-sessions.js';
import { providerHold } from './usage-readings.js';

interface GeminiLaunchProfile {
  workspace: string;
  role: string;
  task: string;
  checkout: string;
  model: string;
  worktree: string;
}

type LaunchPurpose = 'review' | 'worker';

// Launchers hold the role lock and check the task rules for their own purpose. A preview only checks eligibility.
export function checkGeminiLaunchContext(store: Store, profile: GeminiLaunchProfile, role: string,
  purpose: LaunchPurpose, usesProvider: boolean): void {
  check(profile.workspace === store.workspace && profile.role === role,
    `Gemini ${purpose} profile belongs to a different role or workspace`, 4);
  check(!activeStop(store, [role]) && !holdActive(store), `STOP or an install hold prevents Gemini ${purpose}`, 4);
  if (usesProvider) check(!providerHold(store, 'gemini'), 'Gemini provider usage is on hold', 4);
  assertOrdinaryLaunchAllowed(store, role);

  const config = store.role(role);
  const checkout = registeredCheckout(store, profile.checkout);
  assertPhysicalIdentity(JSON.parse(checkout.identity));
  check(config.kind === 'agent' && !config.viewer && config.provider === 'gemini' && config.model === profile.model &&
    config.working_dir === profile.worktree && checkout.root === profile.worktree &&
    realpathSync(profile.worktree) === profile.worktree && statSync(profile.worktree).isDirectory(),
    `Gemini role configuration or worktree differs from the ${purpose} profile`, 4);
}

export function checkGeminiLaunchReservations(store: Store, profile: Pick<GeminiLaunchProfile, 'role' | 'checkout' | 'task'>, purpose: LaunchPurpose): void {
  const { role, checkout, task } = profile;
  check(sessionsGone(store, role) &&
    !store.get(`SELECT 1 FROM managed_workers WHERE role=? OR checkout_id=? OR
      (workspace_id=? AND json_extract(context,'$.task_id')=?)`, role, checkout, store.ws, task) &&
    !store.get(`SELECT 1 FROM events WHERE id IN (SELECT max(id) FROM events
      WHERE entity='supervisor-start' GROUP BY workspace_id,entity_id) AND action='requested'
      AND (entity_id=? OR json_extract(detail,'$.checkout')=? OR (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`,
      role, checkout, store.ws, task) &&
    !store.get(`SELECT 1 FROM events_all WHERE entity='allocation-reservation' AND action='reserved'
      AND (json_extract(detail,'$.alias')=? OR json_extract(detail,'$.checkout')=? OR
        (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`, role, checkout, store.ws, task) &&
    !store.get('SELECT id FROM checkout_bindings WHERE released_at IS NULL AND (checkout_id=? OR role=? OR (workspace_id=? AND task_id=?))',
      checkout, role, store.ws, id(task, 'T')),
    `Gemini ${purpose} conflicts with an existing session, start or checkout binding`, 4);
}
