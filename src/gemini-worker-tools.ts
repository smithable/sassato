import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readlinkSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { check } from './errors.js';
import { runGeminiWorkerFileTool } from './gemini-worker-file-tool.js';
import { checkGeminiWorkerGuards, stageGeminiWorkerGuards } from './gemini-worker-guards.js';
import { requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';

/** Prepare file tools after the launcher has admitted the operator-approved worker profile. */
export function stageGeminiWorkerTools(profile: Readonly<WorkerProfile>, python: string) {
  requireApprovedGeminiWorkerProfile(profile);
  check(Date.now() < profile.expiresAt, 'Gemini worker profile is expired', 4);
  const { toolPolicy, worktree, purpose } = profile;
  check(toolPolicy && isAbsolute(python), 'Gemini worker tools require an approved tool policy and absolute runtime path', 4);
  checkGeminiWorkerGuards({ policyRoot: toolPolicy.directory, worktree, guards: toolPolicy.guards });
  const directory = mkdtempSync(join(toolPolicy.directory, 'worker-tools-'));
  const scratch = join(directory, 'scratch');
  let worktreeFd: number | undefined;
  let scratchFd: number | undefined;
  let closed = false;

  function close(): void {
    if (closed) return;
    closed = true;
    try { if (worktreeFd !== undefined) closeSync(worktreeFd); }
    finally {
      try { if (scratchFd !== undefined) closeSync(scratchFd); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    }
  }

  try {
    mkdirSync(scratch, { mode: 0o700 });
    const guards = stageGeminiWorkerGuards({ policyRoot: directory, worktree, scratch, guards: toolPolicy.guards });
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const worktreeRoot = worktreeFd = openSync(worktree, flags);
    const scratchRoot = scratchFd = openSync(scratch, flags);
    const rootsMatch = () => readlinkSync(`/proc/self/fd/${worktreeRoot}`) === worktree &&
      readlinkSync(`/proc/self/fd/${scratchRoot}`) === scratch;
    check(rootsMatch(), 'Gemini worker tool roots changed during staging', 4);

    return {
      run(input: unknown) {
        if (closed) return { status: 'unavailable' } as const;
        return runGeminiWorkerFileTool({
          python, purpose, worktreeFd: worktreeRoot, scratchFd: scratchRoot,
          authorize: request => rootsMatch() && guards.authorize(request) && rootsMatch(),
        }, input);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
