import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { check } from './errors.js';
import { runGeminiWorkerFileTool, type GeminiFileRequest } from './gemini-worker-file-tool.js';
import { checkGeminiWorkerGuards, stageGeminiWorkerGuards } from './gemini-worker-guards.js';
import { requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';

interface PathList { files: string[]; directories: string[] }
interface RootActivity { read: PathList; changed: PathList }
export interface GeminiWorkerFileActivity { worktree: RootActivity; scratch: RootActivity; truncated: boolean }

const maxActivityPaths = 1000;
const maxActivityBytes = 64 * 1024;

function listPaths(paths: Set<string>): PathList {
  const files = [...paths].sort();
  return { files, directories: [...new Set(files.map(file => dirname(file)))].sort() };
}

/** Prepare file tools after the launcher has admitted the operator-approved worker profile. */
export function stageGeminiWorkerTools(profile: Readonly<WorkerProfile>, python: string, mayUseTools: () => boolean) {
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
  const worktreePaths = { read: new Set<string>(), changed: new Set<string>() };
  const scratchPaths = { read: new Set<string>(), changed: new Set<string>() };
  let pathCount = 0, pathBytes = 0, truncated = false;

  function record({ root, operation, path }: Pick<GeminiFileRequest, 'root' | 'operation' | 'path'>): void {
    const rootPaths = root === 'worktree' ? worktreePaths : scratchPaths;
    const paths = operation === 'read' ? rootPaths.read : rootPaths.changed;
    if (paths.has(path)) return;
    const bytes = Buffer.byteLength(path) + 1;
    if (pathCount === maxActivityPaths || pathBytes + bytes > maxActivityBytes) {
      truncated = true;
      return;
    }
    paths.add(path);
    pathCount++;
    pathBytes += bytes;
  }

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
        let target: Pick<GeminiFileRequest, 'root' | 'operation' | 'path'> | undefined;
        const result = runGeminiWorkerFileTool({
          python, purpose, worktreeFd: worktreeRoot, scratchFd: scratchRoot,
          authorize(request) {
            if (!rootsMatch() || !guards.authorize(request) || !rootsMatch() || !mayUseTools()) return false;
            const { root, operation, path } = request;
            target = { root, operation, path };
            return true;
          },
        }, input);
        if (result.status === 'ok' && target) record(target);
        return result;
      },
      activity: (): GeminiWorkerFileActivity => ({
        worktree: { read: listPaths(worktreePaths.read), changed: listPaths(worktreePaths.changed) },
        scratch: { read: listPaths(scratchPaths.read), changed: listPaths(scratchPaths.changed) },
        truncated,
      }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
