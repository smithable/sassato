import { execFile, type ExecFileException } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { withLevel } from './category-levels.js';
import { bindCheckout, bindGeminiReviewerCheckout, currentBinding, releaseCheckout } from './checkouts.js';
import { endSession, processIdentity, registerSession } from './coordination.js';
import { AppError, check, fail } from './errors.js';
import type { GeminiWorkerCompletion } from './gemini-worker-completion.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerAuthority, checkGeminiWorkerCheckout,
  claimGeminiWorkerTask, geminiWorkerClaim, keepGeminiWorkerClaim, parseGeminiWorkerProfile, readGeminiWorkerAssignment, readGeminiWorkerProfile,
  requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { admitBuild, recordStandingRefusal, type BuildUse } from './standing-grants.js';
import { readGeminiFile } from './gemini-review-runtime.js';
import { gatedCommand, recordSpawn } from './gemini-spawn.js';
import { stageGeminiWorkerRuntime } from './gemini-worker-runtime.js';
import { geminiWorkerStop, type GeminiWorkerStop } from './gemini-worker-stop.js';
import type { VertexLauncherTransport } from './gemini-worker-vertex.js';
import { acquireLaunchLock } from './launch.js';
import type { Store } from './storage.js';
import { effortRank } from './task-levels.js';
import { releaseInterruptedClaim, REVIEW_SEVERITIES, reviewTask } from './tasks.js';
import { lastWords } from './withhold.js';

interface WorkerProcess {
  pid: number;
  start: string;
}
interface WorkerExecutable { dev: bigint; ino: bigint }
type StagedRuntime = Awaited<ReturnType<typeof stageGeminiWorkerRuntime>>;
type WorkerTransport = Pick<VertexLauncherTransport, 'canRun' | 'send'>;
/** `still`: asked in the transaction that records the launch, for what the command was made from. */
interface WorkerCommand { args: readonly string[]; input?: Buffer; maxBuffer?: number; still?: () => void }
interface WorkerOutput { stdout: string; stderr: string }
interface WorkerEnd extends WorkerOutput { error: ExecFileException | null; ms: number }

const effortGuidance: ReadonlyMap<string, string> = new Map([
  ['low', 'Focus on the specific change and its direct checks.'],
  ['medium', 'Check the main path, its failure cases, and relevant callers.'],
  ['high', 'Trace affected callers, access boundaries, and regressions before concluding.'],
  ['xhigh', 'Trace affected callers and competing failure paths, including retries, races, and recovery.'],
  ['max', 'Examine all affected callers, security boundaries, failure paths, and recovery within the assignment scope.'],
]);

function verifyProvider(process: WorkerProcess, command: Buffer, executable: WorkerExecutable): WorkerProcess | undefined {
  const { pid, start } = process;
  try {
    if (processIdentity(pid) !== start || !readFileSync(`/proc/${pid}/cmdline`).equals(command)) return;
    const running = statSync(`/proc/${pid}/exe`, { bigint: true });
    if (running.dev === executable.dev && running.ino === executable.ino && processIdentity(pid) === start) return process;
  } catch { /* Missing process evidence never authorizes tools. */ }
}

function providerChild(launcher: WorkerProcess, command: Buffer, executable: WorkerExecutable): WorkerProcess | undefined {
  try {
    const children = `/proc/${launcher.pid}/task/${launcher.pid}/children`;
    const pid = Number(readFileSync(children, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid < 1) return;
    const start = processIdentity(pid);
    if (!start) return;
    const provider = verifyProvider({ pid, start }, command, executable);
    if (readFileSync(children, 'utf8').trim() === String(pid) &&
      processIdentity(pid) === start && processIdentity(launcher.pid) === launcher.start) return provider;
  } catch { /* Missing process evidence never authorizes tools. */ }
}

function howEnded(error: ExecFileException | null): string {
  if (!error) return 'exited with code 0';
  if (typeof error.code === 'number') return `exited with code ${error.code}`;
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'was ended for writing more than the launcher reads';
  if (error.killed) return "was ended at the launcher's time limit";
  return error.signal ? `was ended by ${error.signal}` : 'could not be run';
}

/** Why a run that is not accepted stopped, for the operator. The CLI's own words come last, and only as `lastWords` lets them. */
function failedRun({ error, stderr }: WorkerEnd, { reason, relay, ms }: GeminiWorkerStop,
  seen: { provider: boolean; signInFailed: boolean; refusedStatus?: number }): string {
  const words = lastWords(stderr);
  return [
    `Gemini worker CLI ${howEnded(error)} ${relay ? 'after its file relay had signed in' : 'and its file relay never signed in to the launcher'}.`,
    ...(seen.provider ? [] : ['It ended before the launcher could verify its process.']),
    ...(relay ? [] : ['Nobody signs that relay in by hand: the CLI starts it with a one-use ticket. The operator who prepared the profile can '
      + 'mend it there (the pinned CLI, the runtime mode); if the profile is right, it is a fault in Sassato.']),
    `The CLI ran for ${(ms / 1000).toFixed(1)} s: ${reason}.`,
    ...(seen.signInFailed ? ["The launcher's own sign-in to Vertex was refused or out of reach. The human whose Google sign-in is in the profile's ADC "
      + "file can mend it by signing in again; the operator then prepares a profile with the new file's digest."] : []),
    ...(seen.refusedStatus === undefined ? [] : [`Vertex answered the last request to the model with status ${seen.refusedStatus}.`]),
    ...(words.length ? ['The last lines the CLI wrote on stderr:', ...words.map(line => `  | ${line}`)] : ['The CLI wrote nothing on stderr.']),
  ].join('\n');
}

/** Exercise launcher admission and relay discovery without starting a model session. */
export function preflightGeminiWorker(store: Store, profile: Readonly<WorkerProfile>, python: string): Promise<WorkerProcess> {
  return runGeminiWorker(store, profile, python, () => ({ args: ['mcp', 'list'] }), (_staged, output, provider) => {
    check(/sassato-worker-files:[^\r\n]* - Connected/.test(output.stdout + output.stderr),
      'Gemini worker preflight did not verify relay discovery', 4);
    return provider;
  });
}

/** Rehearse the headless completion protocol with the offline launcher and synthetic authorization. */
export function rehearseGeminiWorkerCompletion(store: Store, profile: Readonly<WorkerProfile>, python: string,
  transport?: WorkerTransport): Promise<GeminiWorkerCompletion> {
  return completeGeminiWorker(store, profile, python, transport);
}

/** The bytes the grant judges are the ones the launch reads again by the same digest. */
function openStandingBuild(store: Store, role: string, file: string, digest: string, grant: string): BuildUse {
  try {
    store.requireHuman(true);
    const body = readGeminiFile(file, 16 * 1024);
    check(createHash('sha256').update(body).digest('hex') === digest, 'Gemini worker profile digest differs from the supplied digest', 4);
    const profile = parseGeminiWorkerProfile(body);
    check(profile.role === role, 'Gemini worker profile names a different role', 4);
    return admitBuild(store, grant, profile, digest);
  } catch (error) {
    recordStandingRefusal(store, grant, 'admission', error instanceof AppError ? error.code : 1);
    throw error;
  }
}

/** Launch one profile, approved by the operator or covered by a standing grant, with the scoped launcher-owned Vertex transport. */
export async function launchGeminiWorker(store: Store, role: string, file: string, digest: string, grant?: string): Promise<GeminiWorkerCompletion> {
  const standing = grant === undefined ? undefined : openStandingBuild(store, role, file, digest, grant);
  const profile = readGeminiWorkerProfile(store, file, digest);
  check(profile.role === role, 'Gemini worker profile names a different role', 4);
  check(profile.vertex && profile.assignment && profile.toolPolicy?.cli,
    'Gemini worker launch requires an approved Vertex scope, assignment and pinned CLI', 4);
  requireUnusedGeminiWorkerProfile(store, digest);
  try {
    return await completeGeminiWorker(store, profile, '/usr/bin/python3', {
      canRun: () => true,
      send: (url, init) => fetch(url, init),
    }, digest, standing);
  } catch (error) {
    // The worker has ended and its checkout is released, so only the launch can still give its own claim back.
    try {
      const claim = geminiWorkerClaim(profile);
      if (standing && claim) store.tx(() => releaseInterruptedClaim(store, profile.task, role, claim.version));
      else claim?.release();
    }
    // A use on a standing grant stays open then, so that nothing starts on it before somebody has looked.
    catch { check(false, 'Gemini worker failed and its claim could not be released; inspect the task before retrying', 4); }
    if (standing?.begun()) standing.end('failed');
    else if (grant !== undefined) recordStandingRefusal(store, grant, 'admission', error instanceof AppError ? error.code : 1);
    throw error;
  }
}

function requireUnusedGeminiWorkerProfile(store: Store, digest: string): void {
  check(!store.get(`SELECT id FROM events_all WHERE workspace_id=? AND entity='gemini-worker'
    AND entity_id=? AND action='consumed'`, store.ws, digest), 'Gemini worker profile was already consumed', 4);
}

/** A build runs at the task's own effort or at the least its MUST or its category's level asks for, whichever is higher; a read at the task's own. */
function workerEffort(store: Store, profile: Readonly<WorkerProfile>): string | null {
  const task = store.task(profile.task), wanted: string | null = task.effort ?? task.must_effort ?? null;
  const least: string | null = profile.purpose === 'builder' ? withLevel(store, task).must_effort ?? null : null;
  return least !== null && (wanted === null || effortRank(least) > effortRank(wanted)) ? least : wanted;
}

async function completeGeminiWorker(store: Store, profile: Readonly<WorkerProfile>, python: string,
  transport?: WorkerTransport, launchDigest?: string, standing?: BuildUse): Promise<GeminiWorkerCompletion> {
  const effort = workerEffort(store, profile);
  const guidance = effort === null ? undefined : effortGuidance.get(effort);
  check(effort === null || guidance, 'Unsupported Gemini worker task effort', 4);
  const report = await runGeminiWorker(store, profile, python, staged => ({
    args: ['--approval-mode', 'default', '--model', profile.model, '--output-format', 'json',
      '--prompt', [
        'Work on the approved assignment provided on standard input.',
        ...(guidance ? [`Task effort ${effort}. ${guidance}`] : []),
        staged.completionInstructions,
      ].join('\n\n')],
    input: readGeminiWorkerAssignment(profile),
    maxBuffer: 256 * 1024,
    still: () => check(workerEffort(store, profile) === effort, 'The effort asked of this task changed while its launch was made ready; launch it again', 4),
  }), async (staged, output) => {
    let envelope: { response?: unknown; error?: unknown } | null;
    try { envelope = JSON.parse(output.stdout); }
    catch { check(false, 'Invalid Gemini worker CLI completion envelope', 4); }
    check(typeof envelope?.response === 'string' && !Object.hasOwn(envelope, 'error'),
      'Invalid Gemini worker CLI completion envelope', 4);
    await staged.close();
    return staged.reconcileCompletion(envelope.response);
  }, transport, launchDigest, standing);
  return store.tx(() => {
    checkGeminiWorkerAuthority(store, profile.role, profile, transport ? true : undefined);
    standing?.check();
    const claim = geminiWorkerClaim(profile);
    const action = launchDigest === undefined ? 'gemini-worker-completion-rehearsed' : 'gemini-worker-completed';
    const event = store.event('task', profile.task, action, {
      role: profile.role, purpose: profile.purpose, task_version: profile.taskVersion,
      ...(claim ? { claim_version: claim.version } : {}),
      checkout: profile.checkout, head: profile.head, runtime_mode: profile.runtimeMode, report,
      ...(effort === null ? {} : { task_effort: effort }),
      ...(launchDigest === undefined ? {} : { profile_digest: launchDigest }),
    });
    standing?.end('succeeded');
    const review = report.review;
    if (launchDigest !== undefined && review && review.verdict !== 'incomplete') {
      checkGeminiWorkerCheckout(store, profile);
      const operator = store.requireHuman();
      store.actor = profile.role;
      try {
        reviewTask(store, profile.task, {
          approve: review.verdict === 'approve',
          expected_version: profile.taskVersion,
          severity: REVIEW_SEVERITIES.findLast(level => review.findings.some(finding => finding.severity === level)) ?? 'none',
          note: [
            `Reviewed commit ${profile.head} at task version ${profile.taskVersion}. Completion evidence E${event}.`,
            ...review.findings.map(finding =>
              `[${finding.severity}] ${finding.path ? `${finding.path}${finding.line === null ? '' : `:${finding.line}`} ` : ''}${finding.summary}`),
          ].join('\n'),
        });
      } finally { store.actor = operator; }
    }
    return report;
  });
}

async function runGeminiWorker<T>(store: Store, profile: Readonly<WorkerProfile>, python: string,
  prepare: (staged: StagedRuntime) => WorkerCommand,
  finish: (staged: StagedRuntime, output: WorkerOutput, provider: WorkerProcess) => T | Promise<T>,
  transport?: WorkerTransport, launchDigest?: string, standing?: BuildUse): Promise<T> {
  requireApprovedGeminiWorkerProfile(profile);
  check(!profile.claimOpen || launchDigest !== undefined, 'Only the operator launch claims an open Gemini worker task', 4);
  const operator = store.requireHuman();
  const release = acquireLaunchLock(store, profile.role);
  const vertex = transport ? true : undefined;
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  let runtime: StagedRuntime | undefined;
  let closed: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let provider: WorkerProcess | undefined;
  let observeProvider: (() => WorkerProcess | undefined) | undefined;
  let reservation: { binding: string; session: string } | undefined;
  let registrationFailure: unknown;
  let failed = false;

  function workerTransaction<T>(run: () => T): T {
    store.actor = profile.role;
    try { return store.tx(run); }
    finally { store.actor = operator; }
  }

  function reserveWorker(process: WorkerProcess) {
    return workerTransaction(() => {
      checkGeminiWorkerAssignment(store, profile.role, profile, vertex, standing !== undefined);
      const current = observeProvider?.();
      check(current?.pid === process.pid && current.start === process.start, 'Gemini worker process changed before registration', 4);
      const session = randomUUID();
      const registered = registerSession(store, { provider: 'gemini', external_id: session, pid: process.pid });
      check(registered.process_start === process.start, 'Gemini worker session has a different process start', 4);
      const input = { checkout: profile.checkout, directory: profile.worktree, task: profile.task, session };
      const binding = profile.purpose === 'reviewer'
        ? bindGeminiReviewerCheckout(store, input, profile.taskVersion)
        : bindCheckout(store, { ...input, provider: 'gemini' });
      const reserved = { binding: String(binding.id), session };
      if (standing && launchDigest) store.event('gemini-worker', launchDigest, 'bound', reserved);
      return reserved;
    });
  }

  const ownsProcess = () => {
    const observed = !abort.signal.aborted && observeProvider?.();
    if (!observed) return false;
    provider ??= observed;
    if (provider.pid !== observed.pid || provider.start !== observed.start) return false;
    if (!reservation) {
      try { reservation = reserveWorker(provider); }
      catch (error) {
        // A CLI that died while it was being registered is told by how it ended, and may run no tool.
        if (processIdentity(observed.pid) !== observed.start) return false;
        registrationFailure = error;
        interrupt();
        return false;
      }
    }
    if (!store.get(`SELECT 1 FROM checkout_bindings b JOIN sessions s ON s.id=b.session_row_id
      WHERE b.id=? AND b.workspace_id=? AND b.released_at IS NULL AND s.ended_at IS NULL
      AND s.external_id=? AND s.pid=? AND s.process_start=?`,
      reservation.binding, store.ws, reservation.session, observed.pid, observed.start)) {
      interrupt();
      return false;
    }
    return true;
  };
  const authority = () => store.snapshot(() => { checkGeminiWorkerAuthority(store, profile.role, profile, vertex); standing?.check(); });
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const staged = runtime = await stageGeminiWorkerRuntime(store, profile, python, ownsProcess, transport);
    const invocation = prepare(staged);
    const argv = [staged.executable, ...staged.args, ...invocation.args];
    const command = Buffer.from(argv.join('\0') + '\0');
    const executable = statSync(staged.executable, { bigint: true });
    const sandbox = profile.runtimeMode === 'sandbox';
    const [program, ...args] = sandbox ? [
      '/usr/bin/unshare', '--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL',
      '--', ...argv,
    ] : argv;
    const result = await new Promise<WorkerEnd>(resolve => {
      const claim = store.tx(() => {
        checkGeminiWorkerAssignment(store, profile.role, profile, vertex, standing !== undefined);
        check(!abort.signal.aborted, 'Gemini worker preflight was interrupted before launch', 4);
        invocation.still?.();
        let claim: ReturnType<typeof claimGeminiWorkerTask>;
        if (launchDigest !== undefined) {
          requireUnusedGeminiWorkerProfile(store, launchDigest);
          standing?.begin();
          claim = claimGeminiWorkerTask(store, profile);
          store.event('gemini-worker', launchDigest, 'consumed', {
            role: profile.role, task: profile.task, task_version: profile.taskVersion, checkout: profile.checkout,
            gated: true, model: profile.model,
            ...(claim ? { claim_version: claim.version } : {}),
          });
        }
        return claim;
      });
      if (claim) keepGeminiWorkerClaim(profile, claim);
      // The use, the profile and the claim are on record before anything runs: a launcher killed from here on leaves them open.
      authority();
      const began = performance.now();
      const child = execFile('/usr/bin/python3', gatedCommand(0, [program, ...args]), {
        cwd: staged.cwd, env: staged.env, ...(launchDigest === undefined ? { timeout: 20_000 } : {}),
        maxBuffer: invocation.maxBuffer ?? 64 * 1024, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr, ms: Math.round(performance.now() - began) }));
      closed = new Promise(resolveClose => child.once('close', resolveClose));
      // execFile's AbortSignal sends SIGTERM, which unshare blocks while waiting for its namespace child.
      abort.signal.addEventListener('abort', () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        // Keep the namespace launcher alive to reap the verified provider.
        if (sandbox && provider && processIdentity(provider.pid) === provider.start) {
          try { process.kill(provider.pid, 'SIGKILL'); return; }
          catch { /* The namespace launcher still owns the child. */ }
        }
        child.kill('SIGKILL');
      }, { once: true });
      child.stdin?.on('error', interrupt);
      const launched = store.tx(() => {
        authority();
        return recordSpawn(store, profile.role, launchDigest ?? randomUUID(), child.pid);
      });
      child.stdin!.write('1');
      child.stdin!.end(invocation.input);
      observeProvider = sandbox
        ? () => providerChild(launched, command, executable)
        : () => verifyProvider(launched, command, executable);
      timer = setInterval(() => {
        try {
          authority();
          ownsProcess();
        }
        catch { interrupt(); }
      }, 100);
    });
    if (registrationFailure) throw registrationFailure;
    check(!abort.signal.aborted, 'Gemini worker preflight stopped because admission changed or it was interrupted', 4);
    if (!provider || result.error || !staged.authenticated()) {
      const stop = geminiWorkerStop(result.error, result.stderr + result.stdout, staged.authenticated(), result.ms);
      if (launchDigest !== undefined) try {
        store.tx(() => store.event('task', profile.task, 'gemini-worker-stopped', { role: profile.role, profile_digest: launchDigest, ...stop }));
      } catch { /* The message below still says why. */ }
      fail(failedRun(result, stop, { provider: provider !== undefined, ...staged.inferenceFault() }), 4);
    }
    authority();
    const completed = await finish(staged, result, provider);
    check(!abort.signal.aborted, 'Gemini worker preflight stopped before completion was accepted', 4);
    authority();
    return completed;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearInterval(timer);
    interrupt();
    try { await closed; }
    finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      try { await runtime?.close(); }
      // A worker that died breaks its relay's connection: why it died is what is said, and the staging is gone either way.
      catch (error) { if (!failed) throw error; }
      finally {
        try {
          if (reservation) {
            const { binding, session } = reservation;
            workerTransaction(() => {
              const current = currentBinding(store, profile.task);
              check(current.id === binding && current.provider_session_id === session,
                'Gemini worker checkout binding was replaced during launch', 4);
              const record = store.get('SELECT ended_at FROM sessions WHERE id=? AND workspace_id=? AND external_id=?',
                current.session_row_id, store.ws, session);
              check(record, 'Gemini worker session was replaced during launch', 4);
              if (!record.ended_at) endSession(store, session);
              releaseCheckout(store);
            });
          }
        } finally { release(); }
      }
    }
  }
}
