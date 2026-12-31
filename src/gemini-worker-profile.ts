import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { check, id, name, safe } from './errors.js';
import { checkGeminiLaunchContext, checkGeminiLaunchReservations } from './gemini-launch-admission.js';
import { isGeminiVertexProfile } from './gemini-review-profile.js';
import { readGeminiFile, type GeminiGuard, type PinnedGeminiRuntime, type VertexProfile } from './gemini-review-runtime.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { checkGeminiWorkerReviewer, checkGeminiWorkerTask } from './gemini-worker-task-admission.js';
import { launchLockPath } from './launch-admission.js';
import { geminiModelRefusal } from './model-needs.js';
import type { Store } from './storage.js';
import { checkGeminiWorkerClaim, claimGeminiWorker } from './tasks.js';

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
  assignment?: Readonly<{ path: string; digest: string }>;
  vertex?: Readonly<VertexProfile>;
  /** The launch claims the builder's open task itself, at `taskVersion`. */
  claimOpen?: true;
}

const approvedProfiles = new WeakSet<Readonly<WorkerProfile>>();
type WorkerClaim = ReturnType<typeof claimGeminiWorker>;
/** The claim a launch made for its profile. While there is one, every check asks for it and not for the open task. */
const claims = new WeakMap<Readonly<WorkerProfile>, WorkerClaim>();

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

/** Reads a profile; it approves nothing. */
export function parseGeminiWorkerProfile(body: Buffer): WorkerProfile {
  let value: WorkerProfile;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
  catch { check(false, 'Invalid Gemini worker profile JSON', 4); }
  const keys = ['version','purpose','workspace','role','task','taskVersion','worktree','checkout','head','model','expiresAt','runtimeMode'];
  if (value && Object.hasOwn(value, 'toolPolicy')) keys.push('toolPolicy');
  if (value && Object.hasOwn(value, 'assignment')) keys.push('assignment');
  if (value && Object.hasOwn(value, 'vertex')) keys.push('vertex');
  if (value?.claimOpen === true && value.purpose === 'builder') keys.push('claimOpen');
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
  if (Object.hasOwn(value, 'assignment')) {
    const assignment = value.assignment;
    check(assignment && typeof assignment === 'object' && Object.keys(assignment).length === 2 &&
      typeof assignment.path === 'string' && isAbsolute(assignment.path) && !assignment.path.includes('\0') &&
      typeof assignment.digest === 'string' && /^[a-f0-9]{64}$/.test(assignment.digest), 'Invalid Gemini worker assignment input', 4);
    value.assignment = Object.freeze({ path: assignment.path, digest: assignment.digest });
  }
  if (Object.hasOwn(value, 'vertex')) {
    const vertex = value.vertex;
    check(value.toolPolicy && isGeminiVertexProfile(vertex) && !vertex.adc.includes('\0'),
      'Invalid private Vertex AI worker profile', 4);
    value.vertex = Object.freeze(vertex);
  }
  return value;
}

export function readGeminiWorkerProfile(store: Store, file: string, digest: string): Readonly<WorkerProfile> {
  store.requireHuman();
  check(process.platform === 'linux' && store.path !== ':memory:', 'Gemini worker requires persistent Linux launch admission', 4);
  const body = readGeminiFile(file, 16 * 1024);
  check(createHash('sha256').update(body).digest('hex') === digest, 'Gemini worker profile digest differs from the supplied digest', 4);
  const profile = Object.freeze(parseGeminiWorkerProfile(body));
  approvedProfiles.add(profile);
  return profile;
}

export function requireApprovedGeminiWorkerProfile(profile: Readonly<WorkerProfile>): void {
  check(approvedProfiles.has(profile), 'Gemini worker profile was not loaded from operator-approved bytes', 4);
}

/** Claims in the transaction just before the worker starts. The launch keeps the claim only once that transaction is written. */
export function claimGeminiWorkerTask(store: Store, profile: Readonly<WorkerProfile>): WorkerClaim | undefined {
  requireApprovedGeminiWorkerProfile(profile);
  return profile.claimOpen && claimGeminiWorker(store, profile.task, profile.role, profile.taskVersion);
}

export function keepGeminiWorkerClaim(profile: Readonly<WorkerProfile>, claim: WorkerClaim): void {
  claims.set(profile, claim);
}

export function geminiWorkerClaim(profile: Readonly<WorkerProfile>): WorkerClaim | undefined {
  return claims.get(profile);
}

export function readGeminiWorkerAssignment(profile: Readonly<WorkerProfile>): Buffer {
  requireApprovedGeminiWorkerProfile(profile);
  check(profile.assignment, 'Gemini worker completion requires an approved assignment input', 4);
  const { path, digest } = profile.assignment;
  const bytes = readGeminiFile(path, 32 * 1024);
  check(createHash('sha256').update(bytes).digest('hex') === digest, 'Gemini worker assignment input differs from its profile', 4);
  let taskText: string;
  try { taskText = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { check(false, 'Gemini worker assignment must be UTF-8 text', 4); }
  check(taskText.trim() && !taskText.includes('\0'), 'Gemini worker assignment must be nonempty UTF-8 text', 4);
  safe(taskText);
  return bytes;
}

export function checkGeminiWorkerAuthority(store: Store, role: string, profile: Readonly<WorkerProfile>, vertex?: true): void {
  requireApprovedGeminiWorkerProfile(profile);
  check(Date.now() < profile.expiresAt, 'Gemini worker profile is expired', 4);
  checkGeminiLaunchContext(store, profile, role, 'worker', true);
  check(!vertex || profile.vertex, 'Gemini worker transport requires an approved Vertex scope', 4);
  const refusal = geminiModelRefusal(profile.model, vertex);
  check(refusal === undefined, refusal ?? '', 4);
  const task = store.task(profile.task);
  const claim = claims.get(profile);
  checkGeminiWorkerTask(store, task, claim?.version ?? profile.taskVersion);
  if (profile.purpose === 'reviewer') checkGeminiWorkerReviewer(store, role, task);
  else if (profile.claimOpen && !claim) checkGeminiWorkerClaim(store, task, role, profile.taskVersion);
  else check(task.status === 'doing' && task.owner === role && (!task.for_role || task.for_role === role) &&
    task.work_type !== 'review' && Date.parse(task.lease_until) > Date.now(),
    'Gemini builder requires the current leased build assignment', 4);
}

/**
 * A launcher repeats these checks under the role lock and a database transaction before starting a process.
 * `standing`: a building job on a standing grant may use the folder of the role's own earlier jobs once they are released (T7055):
 * the role's folder is fixed, and the folder is clean at the profile's commit.
 */
export function checkGeminiWorkerAssignment(store: Store, role: string, profile: Readonly<WorkerProfile>, vertex?: true, standing = false): void {
  checkGeminiWorkerAuthority(store, role, profile, vertex);
  checkGeminiLaunchReservations(store, profile, 'worker');
  check(!store.get(`SELECT 1 FROM checkout_bindings WHERE checkout_id=?
    AND (workspace_id<>? OR role<>? OR task_id<>? AND (NOT ? OR released_at IS NULL)) LIMIT 1`,
    profile.checkout, store.ws, role, id(profile.task, 'T'), standing ? 1 : 0),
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
    if (profile.assignment) readGeminiWorkerAssignment(profile);
    if (profile.toolPolicy) {
      checkGeminiWorkerGuards({ policyRoot: profile.toolPolicy.directory, worktree: profile.worktree, guards: profile.toolPolicy.guards });
    }

    return { status: 'profile-checked', provider: 'gemini', role, task: profile.task, taskVersion: profile.taskVersion,
      purpose: profile.purpose, head: profile.head, runtimeMode: profile.runtimeMode,
      requiredAccess: profile.purpose === 'reviewer' ? 'read-only' : 'worktree-write',
      ...(profile.toolPolicy ? { toolPolicy: 'verified' } : {}) };
  });
}
