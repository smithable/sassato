import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { CHECKOUT_REBIND, registeredCheckout } from './checkouts.js';
import { activeStop } from './control.js';
import { check, id, name, now, text } from './errors.js';
import { holdActive } from './install-hold.js';
import { firstBusyJob } from './jobs.js';
import { assertNoOrdinaryLauncher } from './launch-admission.js';
import { assertPhysicalIdentity, checkoutFingerprint, insideCheckout, probeRepositoryIdentity, repositoryFingerprint, type RepositoryIdentity } from './repository-identity.js';
import type { Store } from './storage.js';
import { upkeepDone } from './standing-grants.js';
import { acquireSupervisorLock, requireSupervisorLease } from './supervisor-locks.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { RETIRE_WAIT_SECONDS } from './supervisor-retire.js';
import { assertRawSessionsGone, currentRetirement, sessionsGone } from './supervisor-sessions.js';
import { START } from './supervisor-start.js';
import { blockedRole } from './supervisor-successor.js';

interface Approval {
  checkout: string;
  retirement: string;
  fingerprint: string;
  reason: string;
}

function retiredCheckout(s: Store, role: string) {
  const target = s.role(role), policy = getSupervisorPolicy(s);
  check(target.kind === 'agent' && !target.viewer && policy && policy.worker_roles.includes(role),
    'Only an existing worker in the supervisor policy has a start checkout to rebind', 4);
  check(!activeStop(s, [role, s.requireActor(), policy.controller_role]), 'A STOP is active', 4);
  check(!holdActive(s), 'An install hold is active', 4);
  check(!s.get('SELECT 1 FROM managed_workers WHERE role=?', role), 'The role still has a managed generation', 4);
  const retirement = currentRetirement(s, role);
  check(retirement && !blockedRole(s, role), 'The role needs a current verified retirement with no block, later session or waiter', 4);
  const retired = JSON.parse(retirement.detail);
  check(typeof retired.checkout_id === 'string' && typeof retired.worker_id === 'string' &&
    Number.isSafeInteger(retired.generation) && retired.generation > 0,
    'The retirement does not identify a verified generation and checkout', 4);
  const checkout = registeredCheckout(s, retired.checkout_id), directory = target.working_dir;
  check(typeof directory === 'string' && isAbsolute(directory) && directory === checkout.root,
    'The configured start folder must equal the root of the retired checkout', 4);
  const repository = s.get('SELECT * FROM registry_repositories WHERE id=?', checkout.repository_id);
  check(repository && policy.repository_ids.includes(repository.id), 'Retired checkout repository is outside the supervisor policy', 4);
  check(s.get('SELECT count(*) n FROM project_checkouts WHERE checkout_id=?', checkout.id)?.n === 1,
    'Another project shares the retired checkout', 4);
  check(!s.all("SELECT workspace_id,name,working_dir FROM roles WHERE kind='agent' AND working_dir IS NOT NULL AND NOT (workspace_id=? AND name=?)", s.ws, role)
    .some(other => insideCheckout(directory, other.working_dir)), 'Another role uses the start folder', 4);
  check(!s.get("SELECT 1 FROM managed_workers WHERE checkout_id=?", checkout.id)
    && !s.get("SELECT 1 FROM checkout_bindings WHERE released_at IS NULL AND (role=? OR checkout_id=?)", role, checkout.id),
    'A checkout binding or managed reservation remains', 4);
  check(!s.get(`SELECT 1 FROM events e WHERE e.entity=? AND e.action='requested'
    AND (e.entity_id=? OR json_extract(e.detail,'$.checkout')=?)
    AND NOT EXISTS (SELECT 1 FROM events later WHERE later.workspace_id=e.workspace_id AND later.entity=e.entity
      AND later.entity_id=e.entity_id AND later.id>e.id) LIMIT 1`, START, role, checkout.id),
    'A pending supervised start reserves this role or checkout', 4);
  check(sessionsGone(s, role), 'The role has a live or unknown session', 4);
  check(!s.get('SELECT 1 FROM supervisor_waiters WHERE role=? AND ended_at IS NULL', role)
    && !s.get(`SELECT 1 FROM events e WHERE e.entity='wake-enrollment' AND e.entity_id=? AND e.action='opened'
      AND NOT EXISTS (SELECT 1 FROM events later WHERE later.workspace_id=e.workspace_id AND later.entity=e.entity
        AND later.entity_id=e.entity_id AND later.id>e.id) LIMIT 1`, role),
    'The role still has an open waiter or waiter enrollment', 4);
  check(!s.get("SELECT 1 FROM jobs WHERE role=? AND (status IN ('waiting','running') OR (orphans IS NOT NULL AND orphans!='[]'))", role)
    && !s.get("SELECT 1 FROM job_bookings WHERE role=? AND status='waiting'", role),
    'The role still has a job, booking or reported orphan', 4);
  assertNoOrdinaryLauncher(s, role);
  return { target, policy, retirement, checkout, directory, repository };
}

function readGitLink(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), buffer = Buffer.alloc(4097);
    check(stat.isFile() && stat.size <= 4096, 'The Git worktree link is not a small regular file', 4);
    const bytes = readSync(fd, buffer);
    check(bytes === stat.size, 'The Git worktree link changed while it was read', 4);
    return text(buffer.toString('utf8', 0, bytes).replace(/\r?\n$/, ''), 'Git worktree link', 4096);
  } finally { closeSync(fd); }
}

function assertWorktreeLinks(identity: RepositoryIdentity): void {
  assertPhysicalIdentity(identity);
  const marker = join(identity.checkout_root, '.git'), prefix = 'gitdir: ';
  const link = readGitLink(marker);
  check(link.startsWith(prefix) && realpathSync(resolve(identity.checkout_root, link.slice(prefix.length))) === identity.git_dir
    && resolve(identity.git_dir, readGitLink(join(identity.git_dir, 'gitdir'))) === marker,
    'The start folder and Git worktree must name each other', 4);
}

function replacement(s: Store, retired: ReturnType<typeof retiredCheckout>): RepositoryIdentity {
  check(realpathSync(retired.directory) === retired.directory, 'Use the original canonical start folder, not a redirected path', 4);
  const before = JSON.parse(retired.checkout.identity) as RepositoryIdentity;
  check(before.checkout_root === retired.directory && before.git_dir === retired.checkout.git_dir
    && checkoutFingerprint(before) === retired.checkout.fingerprint
    && repositoryFingerprint(before) === retired.repository.fingerprint,
    'The prior checkout identity is inconsistent', 4);
  const next = probeRepositoryIdentity(retired.directory);
  const worktrees = join(next.git_common_dir, 'worktrees');
  check(next.working_dir === retired.directory && next.checkout_root === retired.directory && next.head
    && next.git_common_dir === retired.repository.common_dir && repositoryFingerprint(next) === retired.repository.fingerprint
    && next.git_dir !== worktrees && insideCheckout(worktrees, next.git_dir),
    'The replacement must be a linked worktree of the same registered repository, at the same start folder', 4);
  check((before.root_device !== next.root_device || before.root_inode !== next.root_inode)
    && (before.git_dir !== next.git_dir || before.git_device !== next.git_device || before.git_inode !== next.git_inode),
    'The start folder and its Git checkout have not both been replaced', 4);
  assertWorktreeLinks(next);
  assertRawSessionsGone(retired.directory);
  assertFreeIdentity(s, retired.checkout.id, next);
  return next;
}

function assertFreeIdentity(s: Store, old: string, next: RepositoryIdentity): void {
  check(!s.get(`SELECT 1 FROM registry_checkouts WHERE fingerprint=?
    OR (superseded_at IS NULL AND id<>? AND (root=? OR git_dir=?))`,
    checkoutFingerprint(next), old, next.checkout_root, next.git_dir),
    'The replacement identity or its paths are already registered', 4);
}

export function previewCheckoutRebind(s: Store, requested: string) {
  const role = name(requested), retired = retiredCheckout(s, role), next = replacement(s, retired);
  return { role, checkout: retired.checkout.id, retirement: `E${retired.retirement.id}`,
    directory: retired.directory, fingerprint: checkoutFingerprint(next) };
}

export function rebindCheckout(s: Store, requested: string, approval: Approval, lockWaitSeconds = RETIRE_WAIT_SECONDS) {
  s.requireHuman();
  const role = name(requested), reason = text(approval.reason, 'reason', 2000), expected = id(approval.retirement, 'E');
  check(/^[0-9a-f]{64}$/.test(approval.fingerprint), 'Use the replacement fingerprint from the preview');
  text(approval.checkout, 'checkout ID', 100);
  const before = retiredCheckout(s, role);
  check(before.retirement.id === expected && before.checkout.id === approval.checkout,
    'The checkout or retirement changed since the preview', 4);
  const controller = acquireSupervisorLock(before.policy.controller_lock, 'exclusive', lockWaitSeconds);
  try {
    const maintenance = acquireSupervisorLock(before.policy.maintenance_lock, 'exclusive', lockWaitSeconds);
    try {
      const next = replacement(s, before), fingerprint = checkoutFingerprint(next);
      check(fingerprint === approval.fingerprint, 'The replacement identity changed since the preview', 4);
      return s.tx(() => {
        s.requireHuman();
        requireSupervisorLease(controller, 'exclusive');
        requireSupervisorLease(maintenance, 'exclusive');
        check(!firstBusyJob(s), 'Running or unknown job inventory blocks checkout rebind', 4);
        check(JSON.stringify(retiredCheckout(s, role)) === JSON.stringify(before),
          'The role, checkout or retirement changed during rebinding', 4);
        assertWorktreeLinks(next);
        assertFreeIdentity(s, before.checkout.id, next);
        const at = now(), checkout = randomUUID();
        s.run('UPDATE registry_checkouts SET superseded_at=? WHERE id=?', at, before.checkout.id);
        s.run('INSERT INTO registry_checkouts(id,repository_id,fingerprint,root,git_dir,identity,created_at) VALUES(?,?,?,?,?,?,?)',
          checkout, before.repository.id, fingerprint, next.checkout_root, next.git_dir, JSON.stringify(next), at);
        s.run('INSERT INTO project_checkouts VALUES(?,?)', before.checkout.project_id, checkout);
        const evidence = { previous_checkout: before.checkout.id, checkout, retirement: expected, reason,
          repository_id: before.repository.id, directory: before.directory,
          previous_fingerprint: before.checkout.fingerprint, fingerprint };
        const approvalQuestion = s.approvedRelay()?.question;
        const event = s.event(CHECKOUT_REBIND, role, 'rebound', { ...evidence, ...(approvalQuestion ? { approval_question: approvalQuestion } : {}) });
        upkeepDone(s, 'supervise rebind-checkout', [role]);
        return { role, ...evidence, retirement: approval.retirement, event: `E${event}` };
      });
    } finally { maintenance.close(); }
  } finally { controller.close(); }
}
