import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { check, id, name } from './errors.js';
import { checkGeminiLaunchContext, checkGeminiLaunchReservations } from './gemini-launch-admission.js';
import { readGeminiFile, type GeminiGuard, type PinnedGeminiRuntime } from './gemini-review-runtime.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { slotOf } from './kinds.js';
import { launchLockPath } from './launch-admission.js';
import { authorsOf, placementCheck } from './placement.js';
import type { Row, Store } from './storage.js';
import { listBlockers, pendingHandoff } from './tasks.js';

interface WorkerToolPolicy {
  readonly directory: string;
  readonly guards: readonly Readonly<GeminiGuard>[];
  readonly cli?: Readonly<PinnedGeminiRuntime>;
}

export interface WorkerProfile {
  version: 1;
  purpose: 'builder' | 'reviewer';
  workspace: string;
  role: string;
  task: string;
  taskVersion: number;
  worktree: string;
  checkout: string;
  head: string;
  model: string;
  expiresAt: number;
  runtimeMode: 'sandbox' | 'plain';
  toolPolicy?: WorkerToolPolicy;
}

const approvedProfiles = new WeakSet<Readonly<WorkerProfile>>();

function parseToolPolicy(input: unknown): WorkerToolPolicy {
  const policy = input as Partial<WorkerToolPolicy> | null;
  check(policy && typeof policy === 'object' && Object.keys(policy).length === (Object.hasOwn(policy, 'cli') ? 3 : 2) &&
    typeof policy.directory === 'string' && isAbsolute(policy.directory) && !policy.directory.includes('\0') &&
    Array.isArray(policy.guards) && policy.guards.length >= 1 && policy.guards.length <= 16 &&
    policy.guards.every(guard => guard && typeof guard === 'object' && Object.keys(guard).length === 2 &&
      typeof guard.path === 'string' && isAbsolute(guard.path) && !guard.path.includes('\0') &&
      typeof guard.digest === 'string' && /^[a-f0-9]{64}$/.test(guard.digest)), 'Invalid Gemini worker tool policy', 4);
  const cli = policy.cli;
  if (Object.hasOwn(policy, 'cli')) {
    check(cli && typeof cli === 'object' && Object.keys(cli).length === 2 &&
      typeof cli.runtime === 'string' && isAbsolute(cli.runtime) && !cli.runtime.includes('\0') &&
      typeof cli.bundleDigest === 'string' && /^[a-f0-9]{64}$/.test(cli.bundleDigest),
      'Invalid Gemini worker CLI pin', 4);
  }
  const guards = Object.freeze(policy.guards.map(guard => Object.freeze({ path: guard.path, digest: guard.digest })));
  return Object.freeze({ directory: policy.directory, guards,
    ...(cli ? { cli: Object.freeze({ runtime: cli.runtime, bundleDigest: cli.bundleDigest }) } : {}) });
}

function parseProfile(body: Buffer): WorkerProfile {
  let value: WorkerProfile;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
  catch { check(false, 'Invalid Gemini worker profile JSON', 4); }
  const keys = ['version','purpose','workspace','role','task','taskVersion','worktree','checkout','head','model','expiresAt','runtimeMode'];
  if (value && Object.hasOwn(value, 'toolPolicy')) keys.push('toolPolicy');
  check(value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
    value.version === 1 && (value.purpose === 'builder' || value.purpose === 'reviewer') &&
    (value.runtimeMode === 'sandbox' || value.runtimeMode === 'plain'), 'Invalid Gemini worker profile', 4);
  name(value.workspace); name(value.role); id(value.task, 'T');
  check(Number.isSafeInteger(value.taskVersion) && value.taskVersion > 0 && Number.isSafeInteger(value.expiresAt),
    'Invalid Gemini worker task version or expiry', 4);
  check(typeof value.worktree === 'string' && isAbsolute(value.worktree) && !value.worktree.includes('\0') &&
    typeof value.checkout === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.checkout) &&
    typeof value.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.head) &&
    typeof value.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(value.model),
    'Invalid Gemini worker checkout, commit or model', 4);
  if (Object.hasOwn(value, 'toolPolicy')) value.toolPolicy = parseToolPolicy(value.toolPolicy);
  return value;
}

function checkReviewer(store: Store, profile: Readonly<WorkerProfile>, task: Row): void {
  check(task.status === 'review' && task.owner && task.owner !== profile.role,
    'Gemini reviewer requires a submitted task owned by another role', 4);
  const submission = store.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='task'
    AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1`, store.ws, profile.task);
  check(submission, 'Gemini reviewer requires a recorded submission', 4);
  const { reviewers = [], reviewer_kinds = [] } = JSON.parse(submission.detail) as {
    reviewers?: string[]; reviewer_kinds?: string[];
  };
  check(!(reviewers.length || reviewer_kinds.length) || reviewers.includes(profile.role) ||
    reviewer_kinds.some(kind => slotOf(store, profile.role, kind)),
    'Gemini reviewer is outside the submitted review assignment', 4);
  check(!authorsOf(store, task).some(author => author.role === profile.role || author.family === 'gemini'),
    'Gemini workers cannot review their own work', 4);
  const refused = placementCheck(store, { act: 'read', role: profile.role, task }).filter(item => item.level === 'refuse');
  check(!refused.length, 'Gemini worker review placement is refused', 4);
}

export function readGeminiWorkerProfile(store: Store, file: string, digest: string): Readonly<WorkerProfile> {
  store.requireHuman();
  check(process.platform === 'linux' && store.path !== ':memory:', 'Gemini worker requires persistent Linux launch admission', 4);
  const body = readGeminiFile(file, 16 * 1024);
  check(createHash('sha256').update(body).digest('hex') === digest, 'Gemini worker profile digest differs from the supplied digest', 4);
  const profile = Object.freeze(parseProfile(body));
  approvedProfiles.add(profile);
  return profile;
}

export function requireApprovedGeminiWorkerProfile(profile: Readonly<WorkerProfile>): void {
  check(approvedProfiles.has(profile), 'Gemini worker profile was not loaded from operator-approved bytes', 4);
}

export function checkGeminiWorkerAuthority(store: Store, role: string, profile: Readonly<WorkerProfile>): void {
  requireApprovedGeminiWorkerProfile(profile);
  check(Date.now() < profile.expiresAt, 'Gemini worker profile is expired', 4);
  checkGeminiLaunchContext(store, profile, role, 'worker', true);
  const task = store.task(profile.task);
  check(task.version === profile.taskVersion && task.kind === 'work' && !task.human_only &&
    !pendingHandoff(store, task) && !listBlockers(store, { task: profile.task, limit: 1 }).length,
    'Gemini worker requires the current, unblocked task assignment', 4);
  if (profile.purpose === 'reviewer') checkReviewer(store, profile, task);
  else check(task.status === 'doing' && task.owner === role && (!task.for_role || task.for_role === role) &&
    task.work_type !== 'review' && Date.parse(task.lease_until) > Date.now(),
    'Gemini builder requires the current leased build assignment', 4);
}

/** A launcher repeats these checks under the role lock and a database transaction before starting a process. */
export function checkGeminiWorkerAssignment(store: Store, role: string, profile: Readonly<WorkerProfile>): void {
  checkGeminiWorkerAuthority(store, role, profile);
  checkGeminiLaunchReservations(store, profile, 'worker');
  check(!store.get(`SELECT 1 FROM checkout_bindings WHERE checkout_id=?
    AND (workspace_id<>? OR task_id<>? OR role<>?) LIMIT 1`, profile.checkout, store.ws, id(profile.task, 'T'), role),
    'Gemini worker worktree was bound to a different assignment', 4);
}

/** The Git probe can run under the role lock before taking SQLite's writer lock. */
export function checkGeminiWorkerCheckout(store: Store, profile: Readonly<WorkerProfile>): void {
  const checkout = inspectCheckout(store, profile.checkout, profile.worktree);
  check(checkout.git_dir !== checkout.git_common_dir && checkout.head === profile.head &&
    dirtyManifest(profile.worktree).length === 0, 'Gemini worker requires a clean linked worktree at the profiled commit', 4);
}

export function previewGeminiWorker(store: Store, role: string, file: string, digest: string) {
  const profile = readGeminiWorkerProfile(store, file, digest);
  return store.snapshot(() => {
    checkGeminiWorkerAssignment(store, role, profile);
    check(!lstatSync(launchLockPath(store, role), { throwIfNoEntry: false }), 'A launch lock already exists for the Gemini role', 4);
    checkGeminiWorkerCheckout(store, profile);
    if (profile.toolPolicy) {
      checkGeminiWorkerGuards({ policyRoot: profile.toolPolicy.directory, worktree: profile.worktree, guards: profile.toolPolicy.guards });
    }

    return { status: 'profile-checked', provider: 'gemini', role, task: profile.task, taskVersion: profile.taskVersion,
      purpose: profile.purpose, head: profile.head, runtimeMode: profile.runtimeMode,
      requiredAccess: profile.purpose === 'reviewer' ? 'read-only' : 'worktree-write',
      ...(profile.toolPolicy ? { toolPolicy: 'verified' } : {}) };
  });
}
