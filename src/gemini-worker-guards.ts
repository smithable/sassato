import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { check } from './errors.js';
import { readApprovedGeminiGuard, type GeminiGuard } from './gemini-review-runtime.js';
import type { GeminiFileRequest } from './gemini-worker-file-tool.js';
import { insideCheckout } from './repository-identity.js';

interface GuardOptions {
  policyRoot: string;
  worktree: string;
  scratch: string;
  guards: readonly GeminiGuard[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const message = (value: unknown) => value === undefined || typeof value === 'string';

function allows(stdout: string): boolean {
  if (!stdout.trim()) return true;
  const value: unknown = JSON.parse(stdout);
  if (!object(value) || Object.keys(value).some(key =>
    !['continue','decision','reason','suppressOutput','systemMessage','hookSpecificOutput'].includes(key)) ||
    (value.continue !== undefined && value.continue !== true) ||
    (value.decision !== undefined && value.decision !== 'approve') || !message(value.reason) ||
    (value.suppressOutput !== undefined && typeof value.suppressOutput !== 'boolean') || !message(value.systemMessage)) return false;
  const hook = value.hookSpecificOutput;
  if (hook === undefined) return true;
  return object(hook) && Object.keys(hook).every(key =>
    ['hookEventName','permissionDecision','permissionDecisionReason','additionalContext'].includes(key)) &&
    hook.hookEventName === 'PreToolUse' && (hook.permissionDecision === undefined || hook.permissionDecision === 'allow') &&
    message(hook.permissionDecisionReason) && message(hook.additionalContext);
}

export function checkGeminiWorkerGuards({ policyRoot, worktree, guards }: Omit<GuardOptions, 'scratch'>) {
  check([policyRoot, worktree].every(path => isAbsolute(path) && realpathSync(path) === path),
    'Gemini worker guard directories must be absolute physical paths', 4);
  const policy = lstatSync(policyRoot);
  check(policy.isDirectory() && policy.uid === process.getuid?.() && (policy.mode & 0o077) === 0 &&
    !insideCheckout(worktree, policyRoot),
    'Gemini worker guards require a private launcher directory outside tool roots', 4);
  const names = guards.map(guard => basename(guard.path));
  check(names.length >= 1 && names.length <= 16 && new Set(names).size === names.length &&
    names.every(name => /^[a-z0-9][a-z0-9-]*\.mjs$/.test(name)),
    'Gemini worker guards require unique approved module files', 4);
  return guards.map((guard, index) => ({
    name: names[index], digest: guard.digest, bytes: readApprovedGeminiGuard(guard),
  }));
}

/** Prepare guards inside a launcher-owned directory that neither file-tool root exposes. */
export function stageGeminiWorkerGuards(options: GuardOptions) {
  const { policyRoot, worktree, scratch } = options;
  check(isAbsolute(scratch) && realpathSync(scratch) === scratch && !insideCheckout(scratch, policyRoot),
    'Gemini worker guards require a private launcher directory outside tool roots', 4);
  const approved = checkGeminiWorkerGuards(options);
  const directory = mkdtempSync(join(policyRoot, 'guards-'));
  const staged = approved.map(({ name, digest }) => ({ path: join(directory, name), digest }));
  try {
    for (const [index, guard] of staged.entries()) {
      writeFileSync(guard.path, approved[index].bytes, { flag: 'wx', mode: 0o400 });
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  function authorize(request: Readonly<GeminiFileRequest>): boolean {
    const root = request.root === 'worktree' ? worktree : scratch;
    const read = request.operation === 'read';
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: read ? 'Read' : 'Write', cwd: worktree, scratch,
      tool_input: { file_path: join(root, request.path), ...(read ? {} : { content: request.text }) },
    });
    const deadline = performance.now() + 2000;
    try {
      return staged.every(guard => {
        readApprovedGeminiGuard(guard);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return false;
        const result = spawnSync(process.execPath, [guard.path], {
          cwd: worktree, input, stdio: ['pipe','pipe','ignore'], encoding: 'utf8',
          // Node startup and the guard's decision share the remaining request budget.
          timeout: remaining, maxBuffer: 8 * 1024, killSignal: 'SIGKILL', shell: false,
          env: { HOME: directory, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        });
        return !result.error && result.status === 0 && allows(result.stdout) && performance.now() < deadline;
      });
    } catch { return false; }
  }
  return { directory, authorize };
}
