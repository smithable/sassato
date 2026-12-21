import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { processIdentity } from './coordination.js';
import { check } from './errors.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerAuthority, checkGeminiWorkerCheckout,
  requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { stageGeminiWorkerRuntime } from './gemini-worker-runtime.js';
import { acquireLaunchLock } from './launch.js';
import type { Store } from './storage.js';

interface WorkerProcess {
  pid: number;
  start: string;
}

function providerChild(launcher: WorkerProcess, command: Buffer, executable: { dev: bigint; ino: bigint }): WorkerProcess | undefined {
  try {
    const children = `/proc/${launcher.pid}/task/${launcher.pid}/children`;
    const pid = Number(readFileSync(children, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid < 1) return;
    const start = processIdentity(pid);
    if (!start || !readFileSync(`/proc/${pid}/cmdline`).equals(command)) return;
    const running = statSync(`/proc/${pid}/exe`, { bigint: true });
    if (running.dev !== executable.dev || running.ino !== executable.ino) return;
    if (readFileSync(children, 'utf8').trim() === String(pid) &&
      processIdentity(pid) === start && processIdentity(launcher.pid) === launcher.start) return { pid, start };
  } catch { /* Missing process evidence never authorizes tools. */ }
}

/** Exercise launcher admission and relay discovery without starting a model session. */
export async function preflightGeminiWorker(store: Store, profile: Readonly<WorkerProfile>, python: string): Promise<WorkerProcess> {
  requireApprovedGeminiWorkerProfile(profile);
  const release = acquireLaunchLock(store, profile.role);
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  let runtime: Awaited<ReturnType<typeof stageGeminiWorkerRuntime>> | undefined;
  let closed: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let provider: WorkerProcess | undefined;
  let observeProvider: (() => WorkerProcess | undefined) | undefined;
  const ownsProcess = () => {
    const observed = !abort.signal.aborted && observeProvider?.();
    if (!observed) return false;
    provider ??= observed;
    return provider.pid === observed.pid && provider.start === observed.start;
  };
  const authority = () => store.snapshot(() => checkGeminiWorkerAuthority(store, profile.role, profile));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const staged = runtime = await stageGeminiWorkerRuntime(store, profile, python, ownsProcess);
    checkGeminiWorkerCheckout(store, profile);
    const argv = [staged.executable, ...staged.args, 'mcp', 'list'];
    const command = Buffer.from(argv.join('\0') + '\0');
    const executable = statSync(staged.executable, { bigint: true });
    const result = await new Promise<string | null>(resolve => {
      store.tx(() => {
        checkGeminiWorkerAssignment(store, profile.role, profile);
        check(!abort.signal.aborted, 'Gemini worker preflight was interrupted before launch', 4);
        const child = execFile('/usr/bin/unshare', [
          '--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL',
          '--', ...argv,
        ], {
          cwd: staged.cwd, env: staged.env, timeout: 20_000,
          maxBuffer: 64 * 1024, killSignal: 'SIGKILL',
        }, (error, stdout, stderr) => resolve(error ? null : stdout + stderr));
        closed = new Promise(resolveClose => child.once('close', resolveClose));
        // execFile's AbortSignal sends SIGTERM, which unshare blocks while waiting for its namespace child.
        abort.signal.addEventListener('abort', () => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, { once: true });
        child.stdin?.end();
        const pid = child.pid;
        const start = pid === undefined ? null : processIdentity(pid);
        check(pid && start, 'Gemini worker preflight could not verify its namespace launcher', 4);
        observeProvider = () => providerChild({ pid, start }, command, executable);
      });
      timer = setInterval(() => {
        try { authority(); }
        catch { interrupt(); }
        ownsProcess();
      }, 100);
    });
    check(!abort.signal.aborted, 'Gemini worker preflight stopped because admission changed or it was interrupted', 4);
    check(provider, 'Gemini worker preflight could not verify the provider process', 4);
    check(result !== null && staged.authenticated() && /sassato-worker-files:[^\r\n]* - Connected/.test(result),
      'Gemini worker preflight did not verify relay discovery', 4);
    authority();
    return provider;
  } finally {
    clearInterval(timer);
    interrupt();
    try { await closed; }
    finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      try { await runtime?.close(); }
      finally { release(); }
    }
  }
}
