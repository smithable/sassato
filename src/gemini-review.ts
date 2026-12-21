import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, mkdtempSync, openSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './storage.js';
import { AppError, check, name, safe } from './errors.js';
import { launchDirectory, assertOrdinaryLaunchAllowed } from './launch-admission.js';
import { activeStop } from './control.js';
import { holdActive } from './install-hold.js';
import { providerHold } from './usage-readings.js';
import { sessionsGone } from './supervisor-sessions.js';
import { checkGeminiReviewClaim, claimGeminiReview, pendingHandoff } from './tasks.js';
import { registeredCheckout } from './checkouts.js';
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
  check(sessionsGone(store, role) &&
    !store.get(`SELECT 1 FROM events WHERE id IN (SELECT max(id) FROM events
      WHERE entity='supervisor-start' GROUP BY workspace_id,entity_id) AND action='requested'
      AND (entity_id=? OR json_extract(detail,'$.checkout')=? OR (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`,
      role, p.checkout, store.ws, p.task) &&
    !store.get(`SELECT 1 FROM events_all WHERE entity='allocation-reservation' AND action='reserved'
      AND (json_extract(detail,'$.alias')=? OR json_extract(detail,'$.checkout')=? OR
        (workspace_id=? AND json_extract(detail,'$.task')=?)) LIMIT 1`, role, p.checkout, store.ws, p.task) &&
    !store.get('SELECT id FROM checkout_bindings WHERE released_at IS NULL AND (checkout_id=? OR role=? OR (workspace_id=? AND task_id=?))',
      p.checkout, role, store.ws, row.id),
    'Gemini review conflicts with an existing session, start or checkout binding', 4);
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
        ...(claim ? { claim_version: claim.version } : {}),
      });
      return { claim, use };
    });
    if (grant && use !== undefined) standing = { grant, use, action, started: false, closed: false };
    let verified: VerifiedAdvisory | undefined;
    try {
      verified = await run(store, p, staged, credential, claim?.version, standing);
    } catch (error) {
      if (standing?.started && !standing.closed) throw error;
      try { claim?.release(); }
      catch { check(false, 'Gemini review failed and its claim could not be released; inspect the task before retrying', 4); }
      if (standing) finishStandingUse(store, standing.grant, standing.use, 'failed');
      throw error;
    }
    if (!verified) return { role, task: p.task, provider: 'gemini', status: 'offline-preflight-verified', modelResponse: false };
    const { advisory, admissionStopped } = verified;
    const denied = store.tx(() => {
      let denied: AppError | undefined;
      if (standing) {
        try {
          check(!admissionStopped, reviewAbort.admission, 4);
          allowed(store, p, role, claim?.version);
          checkRunningStandingUse(store, standing.grant, standing.use, standing.action);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          denied = error;
        }
        // A verified provider result ends the action even if release is denied.
        finishStandingUse(store, standing.grant, standing.use, 'succeeded');
        if (denied) {
          claim?.release();
          recordStandingRefusal(store, standing.grant, 'admission', denied.code);
        }
      }
      store.event('gemini-review', expected, 'advisory-verified', {
        role, task: p.task, profile_version: p.taskVersion, ...(denied ? { advisory_withheld: true } : {}),
      });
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
