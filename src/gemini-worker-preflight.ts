import { execFile } from 'node:child_process';
import { processIdentity } from './coordination.js';
import { check } from './errors.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerAuthority, checkGeminiWorkerCheckout,
  requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { stageGeminiWorkerRuntime } from './gemini-worker-runtime.js';
import { acquireLaunchLock } from './launch.js';
import type { Store } from './storage.js';

/** Exercise launcher admission and relay discovery without starting a model session. */
export async function preflightGeminiWorker(store: Store, profile: Readonly<WorkerProfile>, python: string): Promise<void> {
  requireApprovedGeminiWorkerProfile(profile);
  const release = acquireLaunchLock(store, profile.role);
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  let runtime: Awaited<ReturnType<typeof stageGeminiWorkerRuntime>> | undefined;
  let closed: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pid: number | undefined, identity: string | null = null;
  const ownsProcess = () => !abort.signal.aborted && pid !== undefined && identity !== null && processIdentity(pid) === identity;
  const authority = () => store.snapshot(() => checkGeminiWorkerAuthority(store, profile.role, profile));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const staged = runtime = await stageGeminiWorkerRuntime(store, profile, python, ownsProcess);
    checkGeminiWorkerCheckout(store, profile);
    const result = await new Promise<string | null>(resolve => {
      store.tx(() => {
        checkGeminiWorkerAssignment(store, profile.role, profile);
        check(!abort.signal.aborted, 'Gemini worker preflight was interrupted before launch', 4);
        const child = execFile('/usr/bin/unshare', [
          '--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL',
          '--', staged.executable, ...staged.args, 'mcp', 'list',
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
        pid = child.pid;
        identity = pid === undefined ? null : processIdentity(pid);
        check(identity, 'Gemini worker preflight could not verify its child process', 4);
      });
      timer = setInterval(() => {
        try { authority(); }
        catch { interrupt(); }
      }, 100);
    });
    check(!abort.signal.aborted, 'Gemini worker preflight stopped because admission changed or it was interrupted', 4);
    check(result !== null && staged.authenticated() && /sassato-worker-files:[^\r\n]* - Connected/.test(result),
      'Gemini worker preflight did not verify relay discovery', 4);
    authority();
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
