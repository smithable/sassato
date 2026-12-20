import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Store } from './storage.js';
import { check, id, integer, name, safe } from './errors.js';
import { launchDirectory, assertOrdinaryLaunchAllowed } from './launch-admission.js';
import { activeStop } from './control.js';
import { holdActive } from './install-hold.js';
import { providerHold } from './usage-readings.js';
import { sessionsGone } from './supervisor-sessions.js';
import { checkGeminiReviewClaim, claimGeminiReview, pendingHandoff } from './tasks.js';
import { registeredCheckout } from './checkouts.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import { openReviewCredential, readGeminiFile, stageGeminiReview, type ReviewCredential, type ReviewFiles, type VertexProfile } from './gemini-review-runtime.js';

const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');
const maxOutput = 64 * 1024;
type Release = (store: Store, role: string) => () => void;

interface ReviewProfile {
  workspace: string; role: string; task: string; taskVersion: number; worktree: string; checkout: string;
  model: string; expiresAt: number; input: string; inputDigest: string;
  runtime: string; bundleDigest: string; vertex?: VertexProfile; claimOpen?: true; guards: { path: string; digest: string }[];
}

function profile(body: Buffer, live: boolean): ReviewProfile {
  const value = JSON.parse(body.toString('utf8'));
  const keys = ['version','workspace','role','task','taskVersion','worktree','checkout','model','expiresAt','input','inputDigest','runtime','bundleDigest','guards'];
  if (live) keys.push('vertex');
  if (live && value?.claimOpen === true) keys.push('claimOpen');
  check(value && typeof value === 'object' && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
    value.version === 1, live ? 'Invalid live Gemini review profile' : 'Invalid offline Gemini review profile', 4);
  name(value.workspace); name(value.role); id(value.task, 'T');
  integer(value.taskVersion, 'task version', 1);
  check(typeof value.checkout === 'string' && /^[a-f0-9-]{36}$/.test(value.checkout), 'Invalid Gemini review checkout', 4);
  integer(value.expiresAt, 'profile expiry', 1);
  check(typeof value.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(value.model), 'Invalid Gemini review model', 4);
  for (const key of ['worktree','input','runtime'])
    check(typeof value[key] === 'string' && isAbsolute(value[key]), 'Gemini review paths must be absolute', 4);
  for (const key of ['inputDigest','bundleDigest'])
    check(typeof value[key] === 'string' && /^[0-9a-f]{64}$/.test(value[key]), 'Invalid Gemini review digest', 4);
  check(Array.isArray(value.guards) && value.guards.length >= 1 && value.guards.length <= 16 &&
    value.guards.every((guard: { path?: string; digest?: string }) => guard && Object.keys(guard).length === 2 &&
      typeof guard.path === 'string' && isAbsolute(guard.path) && typeof guard.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(guard.digest)) && new Set(value.guards.map((guard: { path: string }) => guard.path)).size === value.guards.length,
    'Gemini review requires the approved guard scripts', 4);
  if (live) {
    const vertex = value.vertex;
    check(vertex && Object.keys(vertex).length === 5 &&
      typeof vertex.project === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertex.project) &&
      typeof vertex.location === 'string' && /^(?:global|[a-z]+-[a-z]+[0-9])$/.test(vertex.location) &&
      typeof vertex.serviceAccount === 'string' &&
      /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(vertex.serviceAccount) &&
      typeof vertex.adc === 'string' && isAbsolute(vertex.adc) &&
      typeof vertex.adcDigest === 'string' && /^[0-9a-f]{64}$/.test(vertex.adcDigest),
      'Invalid private Vertex AI review profile', 4);
  }
  return value;
}

function allowed(store: Store, p: ReviewProfile, role: string, claimVersion?: number): void {
  check(p.workspace === store.workspace && p.role === role && Date.now() < p.expiresAt,
    'Gemini review profile is expired or belongs to a different role or workspace', 4);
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
  if (p.claimOpen && claimVersion === undefined) checkGeminiReviewClaim(store, row, role, p.taskVersion);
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

async function run(store: Store, p: ReviewProfile, staged: ReviewFiles, credential?: ReviewCredential, claimVersion?: number): Promise<Advisory | undefined> {
  const child = store.tx(() => {
    allowed(store, p, p.role, claimVersion);
    return spawn(staged.executable, staged.args, {
      cwd: staged.directory, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe', ...(credential ? [credential.fd] : [])],
    });
  });
  const result = await new Promise<{ code: number | null; stopped: boolean; output: string; diagnostics: string }>(resolve => {
    let count = 0, stopped = false;
    const output: Buffer[] = [], diagnostics: Buffer[] = [];
    function abort() {
      if (stopped) return;
      stopped = true;
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already closed. */ }
    }
    const timer = setInterval(() => {
      try { allowed(store, p, p.role, claimVersion); } catch { abort(); }
    }, 100);
    const deadline = setTimeout(abort, 60_000);
    process.on('SIGINT', abort); process.on('SIGTERM', abort);
    function collect(target: Buffer[], chunk: Buffer) {
      count += chunk.length;
      if (count > maxOutput) { abort(); return; }
      target.push(chunk);
    }
    child.stdout!.on('data', (chunk: Buffer) => collect(output, chunk));
    child.stderr!.on('data', (chunk: Buffer) => collect(diagnostics, chunk));
    child.on('error', abort);
    child.once('close', code => {
      clearInterval(timer); clearTimeout(deadline);
      process.off('SIGINT', abort); process.off('SIGTERM', abort);
      resolve({ code, stopped, output: Buffer.concat(output).toString('utf8'),
        diagnostics: Buffer.concat(diagnostics).toString('utf8') });
    });
  });
  if (credential) {
    check(!result.stopped && result.code === 0 && staged.hookRan() && !result.diagnostics.includes('Invalid configuration in '),
      'Gemini review stopped or did not complete', 4);
    allowed(store, p, p.role, claimVersion);
    return advisoryResult(result.output, credential.secrets);
  }
  check(!result.stopped && result.code === noAuthExit && !result.output.trim() &&
    reachedAuthBoundary(result.diagnostics) && staged.hookRan(),
    'Offline Gemini preflight stopped or did not verify startup and the no-auth boundary', 4);
  allowed(store, p, p.role, claimVersion);
}

export async function launchGeminiReview(store: Store, role: string, path: string, expected: string, lock: Release, live: boolean) {
  store.requireHuman();
  name(role);
  check(process.platform === 'linux' && store.path !== ':memory:', 'Gemini review requires persistent Linux launch admission', 4);
  const release = lock(store, role);
  let directory: string | undefined, credential: ReviewCredential | undefined;
  try {
    const body = readGeminiFile(path, 16 * 1024);
    check(digest(body) === expected, 'Gemini review profile digest differs from the human-approved digest', 4);
    const p = profile(body, live);
    allowed(store, p, role);
    const input = readGeminiFile(p.input, 32 * 1024);
    check(digest(input) === p.inputDigest && input.length > 0, 'Gemini review input differs from its profile', 4);
    const prompt = new TextDecoder('utf-8', { fatal: true }).decode(input);
    check(!prompt.includes('\0'), 'Gemini review input must be UTF-8 text', 4);
    safe(prompt);
    directory = mkdtempSync(join(launchDirectory(store.path, store.workspace), '.gemini-review-'));
    const staged = stageGeminiReview(directory, p, input);
    if (p.vertex) credential = openReviewCredential(p.vertex);
    const claim = store.tx(() => {
      allowed(store, p, role);
      check(!store.get("SELECT id FROM events_all WHERE workspace_id=? AND entity='gemini-review' AND entity_id=? AND action='consumed'", store.ws, expected),
        'Gemini review profile was already consumed', 4);
      const claim = p.claimOpen ? claimGeminiReview(store, p.task, role, p.taskVersion) : undefined;
      store.event('gemini-review', expected, 'consumed', {
        role, task: p.task, version: p.taskVersion, mode: live ? 'vertex' : 'offline',
        ...(claim ? { claim_version: claim.version } : {}),
      });
      return claim;
    });
    let advisory: Advisory | undefined;
    try {
      advisory = await run(store, p, staged, credential, claim?.version);
    } catch (error) {
      try { claim?.release(); }
      catch { check(false, 'Gemini review failed and its claim could not be released; inspect the task before retrying', 4); }
      throw error;
    }
    return advisory
      ? { role, task: p.task, provider: 'gemini', status: 'review-completed', modelResponse: true, advisory }
      : { role, task: p.task, provider: 'gemini', status: 'offline-preflight-verified', modelResponse: false };
  } finally {
    try {
      if (credential) closeSync(credential.fd);
    } finally {
      try { if (directory) rmSync(directory, { recursive: true, force: true }); }
      finally { release(); }
    }
  }
}
