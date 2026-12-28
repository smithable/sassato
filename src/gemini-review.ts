import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, mkdtempSync, openSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Row, Store } from './storage.js';
import { AppError, check, id, integer, name, now, safe } from './errors.js';
import { launchDirectory, assertNoOrdinaryLauncher, assertOrdinaryLaunchAllowed } from './launch-admission.js';
import { activeStop } from './control.js';
import { holdActive } from './install-hold.js';
import { providerHold } from './usage-readings.js';
import { sessionsGone } from './supervisor-sessions.js';
import { checkGeminiReviewClaim, claimGeminiReview, completeGeminiReviewClaim, pendingHandoff, taskView, workOnly } from './tasks.js';
import { registeredCheckout } from './checkouts.js';
import { countBusyJobs } from './jobs.js';
import { runningWaiter } from './waiter-beat.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import { openReviewCredential, readGeminiFile, stageGeminiReview, type ReviewCredential, type ReviewFiles } from './gemini-review-runtime.js';
import { parseReviewProfile, type ReviewProfile } from './gemini-review-profile.js';
import { checkRunningStandingUse, checkStandingGrant, finishStandingUse, recordStandingRefusal, reserveStandingUse, startStandingUse, type EffectiveAction } from './standing-grants.js';

const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');
const maxOutput = 64 * 1024;
type Release = (store: Store, role: string) => () => void;

function requireFreshProfile(p: ReviewProfile): void {
  check(Date.now() < p.expiresAt, 'Gemini review profile is expired', 4);
}

function allowed(store: Store, p: ReviewProfile, role: string, claimVersion?: number, authorizeStanding?: () => void): void {
  check(p.workspace === store.workspace && p.role === role,
    'Gemini review profile belongs to a different role or workspace', 4);
  check(!activeStop(store, [role]) && !holdActive(store), 'STOP or an install hold prevents Gemini review', 4);
  if (p.vertex) check(!providerHold(store, 'gemini'), 'Gemini provider usage is on hold', 4);
  assertOrdinaryLaunchAllowed(store, role);
  const config = store.role(role);
  const checkout = registeredCheckout(store, p.checkout);
  assertPhysicalIdentity(JSON.parse(checkout.identity));
  check(config.kind === 'agent' && !config.viewer && config.provider === 'gemini' && config.model === p.model &&
    config.working_dir === p.worktree && checkout.root === p.worktree && realpathSync(p.worktree) === p.worktree && statSync(p.worktree).isDirectory(),
    'Gemini role configuration or worktree differs from the review profile', 4);
  const row = store.task(p.task);
  if (p.claimOpen && claimVersion === undefined) checkGeminiReviewClaim(store, row, role, p.taskVersion, authorizeStanding);
  else check(row.version === (claimVersion ?? p.taskVersion) && row.owner === role && row.for_role === role && row.status === 'doing' &&
    Date.parse(row.lease_until) > Date.now() && !row.human_only && !pendingHandoff(store, row) &&
    !store.get("SELECT id FROM blockers WHERE workspace_id=? AND task_id=? AND status='open'", store.ws, row.id),
    'Gemini review requires the current, unblocked named assignment', 4);
  assertUnboundReview(store, role, p.task, checkout.id);
}

function assertUnboundReview(store: Store, role: string, task: string, checkout: string): void {
  const taskNumber = id(task, 'T');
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
      checkout, role, store.ws, taskNumber),
    'Gemini review conflicts with an existing session, start or checkout binding', 4);
}

function acceptedClaim(store: Store, role: string, task: string, version: number, event: string): Row {
  const verified = store.get(`SELECT id,entity_id,actor,detail FROM events_all WHERE workspace_id=? AND id=?
    AND entity='gemini-review' AND action='advisory-verified'`, store.ws, id(event, 'E'));
  const result = verified && JSON.parse(verified.detail);
  check(verified && result?.role === role && result.task === task && result.profile_version === version - 1 &&
    result.advisory_withheld === undefined && (result.claim_version ?? version) === version,
    'No accepted Gemini advisory matches this role, task and claim', 4);
  const consumed = store.get(`SELECT id,actor,detail FROM events_all WHERE workspace_id=? AND entity='gemini-review'
    AND entity_id=? AND action='consumed' AND id<?`, store.ws, verified.entity_id, verified.id);
  const launch = consumed && JSON.parse(consumed.detail);
  check(consumed && launch?.mode === 'vertex' && launch.role === role && launch.task === task &&
    launch.version === result.profile_version && launch.claim_version === version &&
    consumed.actor === verified.actor && launch.relayed_by === result.relayed_by,
    'Accepted advisory does not prove a launcher-owned claim', 4);
  const claim = store.get(`SELECT actor,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND action='gemini-review-claimed' AND id<? AND json_extract(detail,'$.after.version')=?`,
    store.ws, task, consumed.id, version);
  const claimed = claim && JSON.parse(claim.detail);
  check(claim?.actor === verified.actor && claimed?.role === role && claimed.relayed_by === result.relayed_by &&
    claimed.before?.version === launch.version && claimed.before?.status === 'open' &&
    claimed.after?.owner === role && claimed.after?.status === 'doing',
    'Accepted advisory does not match the recorded Gemini claim', 4);
  return { digest: verified.entity_id, checkout: launch.checkout, actor: verified.actor, relay: result.relayed_by };
}

function assertSettledReviewUse(store: Store, role: string, task: string, evidence: Row, checkout: string): void {
  const uses = store.all(`SELECT u.request_digest,u.started_at,u.finished_at,u.outcome,g.human,g.relay,
      json_extract(g.scope,'$.actions[' || u.action_index || ']') AS target
    FROM standing_grant_uses u JOIN standing_grants g ON u.grant_id=g.id
    WHERE g.workspace_id=? AND (u.request_digest=? OR u.finished_at IS NULL)`, store.ws, evidence.digest);
  for (const use of uses) {
    const target = JSON.parse(use.target);
    if (use.request_digest === evidence.digest) {
      check(use.started_at && use.finished_at && use.outcome === 'succeeded' && use.human === evidence.actor &&
        use.relay === evidence.relay && target?.kind === 'gemini-review' && target.role === role &&
        target.task === id(task, 'T') && target.checkout === checkout,
        'The matching standing grant use did not finish as a successful review', 4);
    } else {
      check(target?.kind !== 'gemini-review' || (target.role !== role && target.task !== id(task, 'T') &&
        target.checkout !== checkout), 'A standing review use is still in flight or unreconciled', 4);
    }
  }
}

export function reconcileGeminiReview(store: Store, role: string, task: string, event: string, version: number, followUp: string): Row {
  const operator = store.requireHuman();
  name(role); id(task, 'T'); id(followUp, 'T'); integer(version, 'claim version', 2);
  check(task !== followUp, 'Name the task that received the advisory as the follow-up', 2);
  check(process.platform === 'linux' && store.path !== ':memory:', 'Gemini reconciliation requires persistent Linux launch admission', 4);
  return store.tx(() => {
    check(!activeStop(store, [role, operator]) && !holdActive(store), 'STOP or an install hold prevents Gemini reconciliation', 4);
    const evidence = acceptedClaim(store, role, task, version, event);
    const row = store.task(task);
    if (row.status === 'done') {
      const last = store.get(`SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
        AND action='completed' ORDER BY id DESC LIMIT 1`, store.ws, task);
      const closed = last && JSON.parse(last.detail);
      check(closed?.advisory_event === event && closed.claimed_version === version && closed.role === role &&
        closed.ref === followUp && closed.after?.completed_at === row.completed_at && row.closed_by === role,
        'This task was completed under a different claim or disposition', 4);
      return taskView(row);
    }
    check(row.version === version && row.owner === role && row.for_role === role && row.status === 'doing' &&
      Date.parse(row.lease_until) <= Date.now(), 'Gemini reconciliation requires the exact expired, unchanged claim', 4);
    workOnly(store.task(followUp));
    const worker = store.workRole(role);
    check(worker.kind === 'agent' && worker.provider === 'gemini', 'The advisory must name a Gemini worker', 3);
    const checkout = store.get('SELECT id FROM registry_checkouts WHERE root=? AND superseded_at IS NULL', worker.working_dir);
    check(checkout && (!evidence.checkout || evidence.checkout === checkout.id),
      'The registered Gemini checkout is missing or changed', 4);
    registeredCheckout(store, checkout.id);
    assertNoOrdinaryLauncher(store, role);
    assertUnboundReview(store, role, task, checkout.id);
    check(!runningWaiter(store, role), 'A waiter is still active for the Gemini role', 4);
    check(countBusyJobs(store, role) === 0, 'Waiting, running or unreconciled jobs block Gemini reconciliation', 4);
    check(!store.get(`SELECT 1 FROM tasks WHERE owner=? AND status IN ('doing','review') AND lease_until>?
      AND (workspace_id!=? OR id!=?) LIMIT 1`, role, now(), store.ws, row.id), 'The Gemini role has another active claim', 4);
    assertSettledReviewUse(store, role, task, evidence, checkout.id);
    return completeGeminiReviewClaim(store, task, { role, claimVersion: version, event }, followUp)!;
  });
}

// With no configured or inherited auth, Gemini CLI 0.74.1 reports this
// error after SessionStart and before refreshing auth or dispatching a request.
const noAuthExit = 41;
function reachedAuthBoundary(log: string): boolean {
  if (log.includes('Invalid configuration in ')) return false;
  const start = log.lastIndexOf('\n{') + 1;
  try {
    const report = JSON.parse(log.slice(start));
    return typeof report.session_id === 'string' && !Object.hasOwn(report, 'response') &&
      report.error?.code === noAuthExit && report.error.type === 'Error' &&
      typeof report.error.message === 'string' &&
      report.error.message.startsWith('Please set an Auth method in your ');
  } catch { return false; }
}

function reportedVertex400(diagnostics: string): boolean {
  const start = diagnostics.search(/^\{/m);
  if (start < 0) return false;
  try {
    const report = JSON.parse(diagnostics.slice(start));
    const error = report?.error;
    return report && Object.keys(report).length === 2 &&
      typeof report.session_id === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(report.session_id) &&
      error && Object.keys(error).length === 3 && error.type === 'Error' &&
      typeof error.message === 'string' && error.code === 400;
  } catch { return false; }
}

export interface Advisory { covered: string[]; unproven: string[]; improvement: string }
function advisoryResult(output: string, secrets: string[]): Advisory {
  try {
    const report = JSON.parse(output);
    check(typeof report.response === 'string' && !report.error, 'Expected a Gemini advisory');
    const body = report.response.trim().replace(/^```json\s*([\s\S]*?)\s*```$/i, '$1');
    const value = JSON.parse(body);
    const line = (text: unknown): text is string => typeof text === 'string' &&
      text.trim().length > 0 && text.length <= 1_000 && !/[\x00-\x1f\x7f]/.test(text);
    const list = (items: unknown): items is string[] => Array.isArray(items) && items.length <= 12 && items.every(line);
    check(value && Object.keys(value).length === 3 && list(value.covered) && list(value.unproven) &&
      line(value.improvement), 'Unexpected advisory structure');
    const advisory: Advisory = { covered: value.covered, unproven: value.unproven, improvement: value.improvement };
    const texts = [...advisory.covered, ...advisory.unproven, advisory.improvement];
    check(!texts.some(text => secrets.some(secret => text.includes(secret))), 'Credential in Gemini advisory');
    safe(advisory);
    return advisory;
  } catch {
    check(false, 'Gemini review did not return a publishable advisory', 4);
  }
}

const reviewAbort = {
  admission: 'Gemini review stopped because launch admission changed',
  signal: 'Gemini review was interrupted',
  output: 'Gemini review stopped at its output limit',
  spawn: 'Gemini review child could not start',
} as const;
type ReviewAbort = keyof typeof reviewAbort;

interface StandingLaunch { grant: string; use: number; action: EffectiveAction; started: boolean; closed: boolean }
interface VerifiedAdvisory { advisory: Advisory; admissionStopped: boolean }

async function run(store: Store, p: ReviewProfile, staged: ReviewFiles, credential?: ReviewCredential, claimVersion?: number, standing?: StandingLaunch): Promise<VerifiedAdvisory | undefined> {
  const child = store.tx(() => {
    allowed(store, p, p.role, claimVersion);
    const input = staged.plain && openSync(staged.plain.input, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (standing) startStandingUse(store, standing.grant, standing.use, standing.action);
      requireFreshProfile(p);
      if (standing) standing.started = true;
      return spawn(staged.executable, staged.args, {
        cwd: staged.plain?.cwd ?? staged.directory,
        env: staged.plain?.env ?? { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        detached: true, shell: false, stdio: [input ?? 'ignore', 'pipe', 'pipe', ...(credential ? [credential.fd] : [])],
      });
    } finally { if (input !== undefined) closeSync(input); }
  });
  const result = await new Promise<{ code: number | null; aborted?: ReviewAbort; output: string; diagnostics: string }>(resolve => {
    let count = 0, aborted: ReviewAbort | undefined;
    const output: Buffer[] = [], diagnostics: Buffer[] = [];
    function abort(reason: ReviewAbort) {
      if (aborted) return;
      aborted = reason;
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already closed. */ }
    }
    const timer = setInterval(() => {
      try {
        allowed(store, p, p.role, claimVersion);
        if (standing) checkRunningStandingUse(store, standing.grant, standing.use, standing.action);
      } catch { abort('admission'); }
    }, 100);
    const interrupt = () => abort('signal');
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
    function collect(target: Buffer[], chunk: Buffer) {
      count += chunk.length;
      if (count > maxOutput) { abort('output'); return; }
      target.push(chunk);
    }
    child.stdout!.on('data', (chunk: Buffer) => collect(output, chunk));
    child.stderr!.on('data', (chunk: Buffer) => collect(diagnostics, chunk));
    child.once('error', () => abort('spawn'));
    child.once('close', code => {
      if (standing) standing.closed = true;
      clearInterval(timer);
      process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
      resolve({ code, aborted, output: Buffer.concat(output).toString('utf8'),
        diagnostics: Buffer.concat(diagnostics).toString('utf8') });
    });
  });
  if (credential) {
    const admissionStopped = !!standing && result.aborted === 'admission' && result.code === 0;
    if (result.aborted && !admissionStopped) check(false, reviewAbort[result.aborted], 4);
    check(!result.diagnostics.includes('Invalid configuration in '), 'Gemini review CLI configuration was rejected', 4);
    const startup = staged.hookRan();
    if (result.code !== 0) {
      // POSIX keeps the low byte of a numeric exit, so 144 alone proves no HTTP status.
      if (startup && result.code === (400 & 0xff) && !result.output.trim() && reportedVertex400(result.diagnostics)) {
        check(false, 'Gemini review reported structured Vertex status 400 after the startup hook', 4);
      }
      const how = result.code === null ? 'ended by signal' : `exited with code ${result.code}`;
      check(false, `Gemini review child ${how} ${startup ? 'after' : 'before'} the startup hook`, 4);
    }
    check(startup, 'Gemini review did not verify its startup hook', 4);
    if (!standing) allowed(store, p, p.role, claimVersion);
    return { advisory: advisoryResult(result.output, credential.secrets), admissionStopped };
  }
  check(!result.aborted && result.code === noAuthExit && !result.output.trim() &&
    reachedAuthBoundary(result.diagnostics) && staged.hookRan(),
    'Offline Gemini preflight stopped or did not verify startup and the no-auth boundary', 4);
  allowed(store, p, p.role, claimVersion);
}

export async function launchGeminiReview(store: Store, role: string, path: string, expected: string, lock: Release, live: boolean, grant?: string) {
  let release: (() => void) | undefined, standing: StandingLaunch | undefined;
  let directory: string | undefined, credential: ReviewCredential | undefined;
  try {
    store.requireHuman(grant !== undefined);
    name(role);
    check(process.platform === 'linux' && store.path !== ':memory:', 'Gemini review requires persistent Linux launch admission', 4);
    check(!grant || live, 'Standing review grants require live Vertex review', 4);
    if (!grant) release = lock(store, role);
    const body = readGeminiFile(path, 16 * 1024);
    check(digest(body) === expected, 'Gemini review profile digest differs from the human-approved digest', 4);
    const p = parseReviewProfile(body, live);
    requireFreshProfile(p);
    check(!grant || p.claimOpen, 'Standing review grants require a named open claim', 4);
    const action = { kind: 'gemini-review', profile: p } as const;
    const authorizeStanding = grant ? () => checkStandingGrant(store, grant, action) : undefined;
    if (authorizeStanding) {
      check(p.role === role, 'Gemini review profile names a different role', 4);
      authorizeStanding();
      release = lock(store, role);
    }
    allowed(store, p, role, undefined, authorizeStanding);
    const input = readGeminiFile(p.input, 32 * 1024);
    check(digest(input) === p.inputDigest && input.length > 0, 'Gemini review input differs from its profile', 4);
    const prompt = new TextDecoder('utf-8', { fatal: true }).decode(input);
    check(!prompt.includes('\0'), 'Gemini review input must be UTF-8 text', 4);
    safe(prompt);
    const base = p.runtimeMode === 'plain' ? p.worktree : launchDirectory(store.path, store.workspace);
    directory = mkdtempSync(join(base, '.gemini-review-'));
    const staged = stageGeminiReview(directory, p, input);
    if (p.vertex && !grant) credential = openReviewCredential(p.vertex);
    const { claim, use } = store.tx(() => {
      requireFreshProfile(p);
      allowed(store, p, role, undefined, authorizeStanding);
      check(!store.get("SELECT id FROM events_all WHERE workspace_id=? AND entity='gemini-review' AND entity_id=? AND action='consumed'", store.ws, expected),
        'Gemini review profile was already consumed', 4);
      const claim = p.claimOpen ? claimGeminiReview(store, p.task, role, p.taskVersion, authorizeStanding) : undefined;
      const use = grant ? reserveStandingUse(store, grant, action, expected) : undefined;
      if (p.vertex && grant) credential = openReviewCredential(p.vertex);
      store.event('gemini-review', expected, 'consumed', {
        role, task: p.task, version: p.taskVersion, mode: live ? 'vertex' : 'offline',
        ...(p.runtimeMode ? { runtime_mode: p.runtimeMode } : {}),
        ...(claim ? { claim_version: claim.version, checkout: p.checkout } : {}),
      });
      return { claim, use };
    });
    if (grant && use !== undefined) standing = { grant, use, action, started: false, closed: false };
    let verified: VerifiedAdvisory | undefined;
    try {
      verified = await run(store, p, staged, credential, claim?.version, standing);
    } catch (error) {
      if (standing?.started && !standing.closed) throw error;
      try {
        store.tx(() => {
          claim?.release();
          if (standing) finishStandingUse(store, standing.grant, standing.use, 'failed');
        });
      }
      catch { check(false, 'Gemini review failed and its claim could not be released; inspect the task before retrying', 4); }
      throw error;
    }
    if (!verified) return { role, task: p.task, provider: 'gemini', status: 'offline-preflight-verified', modelResponse: false };
    const { advisory, admissionStopped } = verified;
    const denied = store.tx(() => {
      let denied: AppError | undefined;
      try {
        check(!admissionStopped, reviewAbort.admission, 4);
        allowed(store, p, role, claim?.version);
        if (standing) checkRunningStandingUse(store, standing.grant, standing.use, standing.action);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        denied = error;
      }
      if (standing) {
        // A verified provider result ends the action even if release is denied.
        finishStandingUse(store, standing.grant, standing.use, 'succeeded');
        if (denied) recordStandingRefusal(store, standing.grant, 'admission', denied.code);
      }
      const event = `E${store.event('gemini-review', expected, 'advisory-verified', {
        role, task: p.task, profile_version: p.taskVersion,
        ...(claim ? { claim_version: claim.version } : {}),
        ...(denied ? { advisory_withheld: true } : { advisory_digest: digest(JSON.stringify(advisory)) }),
      })}`;
      if (denied) claim?.release();
      else if (claim && !completeGeminiReviewClaim(store, p.task, { role, claimVersion: claim.version, event }, undefined, true)) {
        claim.release(event);
      }
      return denied;
    });
    if (denied) check(false, 'Gemini advisory withheld because authorization changed before acceptance', denied.code);
    return { role, task: p.task, provider: 'gemini', status: 'review-completed', modelResponse: true, advisory };
  } catch (error) {
    if (grant && !standing) recordStandingRefusal(store, grant, 'admission', error instanceof AppError ? error.code : 1);
    throw error;
  } finally {
    try {
      if (credential) closeSync(credential.fd);
    } finally {
      if (!standing?.started || standing.closed) {
        try { if (directory) rmSync(directory, { recursive: true, force: true }); }
        finally { release?.(); }
      }
    }
  }
}
