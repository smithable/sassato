// T2228 step 2a: what a same-role replacement would need, read and logged, never acted on. Nothing here signals,
// spawns or writes; step 2b adds the actuation behind a human-only flag. Each read is a value or 'unreadable';
// anything unreadable, held or unknown makes the answer "stands down because X" (Fable's M9187 and M9207).
import type { Row, Store } from './storage.js';
import { sessionState } from './coordination.js';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { getNotificationProgress } from './notification-progress.js';
import { supervisorDigest as digest } from './supervisor-snapshot.js';
import { processObservation, attendedConfiguration } from './attended.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import type { Look } from './supervisor-service.js';

export type Unreadable = 'unreadable';
/** Every read behind a replacement, each logged with its value so a week of logs shows how often it would act and why not. */
export interface Reads {
  role: string;
  launched: { generation: number; state: string; external_id: string | null } | 'not launched by the supervisor' | Unreadable;
  boundary: 'acknowledged with a saved checkpoint' | 'proven gone' | 'not at a boundary' | Unreadable;
  descendants: number | Unreadable; // live members of the worker's process group beyond its leader
  jobs: number; // sassato jobs waiting or running for the role
  locks: string[] | Unreadable; // protected lock files held now
  stop: boolean;
  matches: { owner: boolean; checkout: boolean; dirty: boolean; configuration: boolean; cursor: boolean } | Unreadable;
}
export interface Replacement { verdict: 'would replace' | 'stands down'; because: string[]; planned: boolean }

const readOr = <T>(fn: () => T): T | Unreadable => { try { return fn(); } catch { return 'unreadable'; } };

/** The reads, from sassato and process information only: no state of the service's own. */
export function readReplacement(s: Store, role: string, look: Look, locks: string[] | Unreadable): Reads {
  const policy = readOr(() => getSupervisorPolicy(s));
  const w = readOr(() => s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role));
  const mine = w && w !== 'unreadable' && policy && policy !== 'unreadable' && w.controller_id === policy.controller_id ? w : undefined;
  const ctx = mine ? readOr(() => JSON.parse(mine.context) as Row) : undefined;
  const launched: Reads['launched'] = w === 'unreadable' || policy === 'unreadable' ? 'unreadable'
    : mine ? { generation: mine.generation, state: mine.state, external_id: mine.external_id ?? null } : 'not launched by the supervisor';
  const gone = mine ? readOr(() => mine.pid && mine.process_start ? sessionState({ pid: mine.pid, process_start: mine.process_start, ended_at: null }) === 'stale' : false) : false;
  const boundary: Reads['boundary'] = !mine || gone === 'unreadable' ? 'unreadable'
    : gone ? 'proven gone'
      : mine.state === 'ready' && look.checkpoint_minutes !== null && look.waiter !== 'armed' ? 'acknowledged with a saved checkpoint' : 'not at a boundary';
  const descendants = mine ? readOr(() => Math.max(0, processObservation(mine).live_members.length - 1)) : 'unreadable';
  const matches: Reads['matches'] = !mine || !ctx || ctx === 'unreadable' ? 'unreadable' : readOr(() => {
    const identity = inspectCheckout(s, ctx.checkout_id, ctx.working_dir);
    const owned = s.all("SELECT id,version,status,owner FROM tasks WHERE workspace_id=? AND owner=? AND status NOT IN ('done','dropped') ORDER BY id", s.ws, role);
    return {
      owner: digest(owned) === digest(ctx.task_versions),
      checkout: digest(identity) === digest(ctx.identity),
      dirty: digest(dirtyManifest(identity.checkout_root)) === digest(ctx.manifest),
      configuration: digest(attendedConfiguration(s, role)) === ctx.configuration_digest || mine.configuration_digest === ctx.configuration_digest,
      cursor: digest(getNotificationProgress(s, role)) === digest(ctx.notification_progress),
    };
  });
  return { role, launched, boundary, descendants, jobs: look.jobs, locks, stop: look.stop, matches };
}

/** Pure: the answer from the reads. Nothing unreadable, held or unknown passes. */
export function decideReplacement(r: Reads): Replacement {
  const because: string[] = [];
  if (r.stop) because.push('a STOP is active');
  if (r.launched === 'unreadable') because.push('the role’s launch record is unreadable');
  else if (r.launched === 'not launched by the supervisor') because.push('the session was not launched by the supervisor');
  if (r.boundary === 'unreadable') because.push('the boundary cannot be read');
  else if (r.boundary === 'not at a boundary') because.push('the worker has not acknowledged a boundary with a saved checkpoint');
  if (r.descendants === 'unreadable') because.push('the worker’s process group cannot be read');
  else if (r.descendants > 0) because.push(`${r.descendants} live descendant(s) of the recorded process`);
  if (r.jobs) because.push(`${r.jobs} sassato job(s) waiting or running for the role`);
  if (r.locks === 'unreadable') because.push('the lock table cannot be read');
  else if (r.locks.length) because.push(`protected lock(s) held: ${r.locks.join(', ')}`);
  if (r.matches === 'unreadable') because.push('owner, checkout, dirty state, configuration or cursor cannot be read');
  else for (const [k, ok] of Object.entries(r.matches)) if (!ok) because.push(`${k} differs from the launch record`);
  const planned = r.boundary === 'acknowledged with a saved checkpoint';
  return because.length ? { verdict: 'stands down', because, planned } : { verdict: 'would replace', because, planned };
}
