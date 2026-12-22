import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeSource, sensitivePath } from './index-policy.js';

const helper = fileURLToPath(new URL('../bin/gemini-worker-file-tool.py', import.meta.url));
const fileLimit = 64 * 1024;
const transportLimit = 512 * 1024;

interface Target { root: 'worktree' | 'scratch'; path: string }
export type GeminiFileRequest = (Target & { operation: 'read' }) | (Target & { operation: 'create'; text: string }) |
  (Target & { operation: 'replace'; text: string; expectedSha256: string });
type Result = { status: 'ok'; text?: string; sha256?: string } | { status: 'denied' | 'unavailable' | 'stale' | 'busy' };

interface FileTool {
  python: string;
  purpose: 'builder' | 'reviewer';
  worktreeFd: number;
  scratchFd: number;
  authorize(request: Readonly<GeminiFileRequest>): boolean;
}

export function isGeminiWorkerPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && !/[\x00-\x1f\x7f\\]/.test(path) &&
    path.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase()) &&
      !part.startsWith('.sassato-file-edit-')) && !sensitivePath(path);
}

function parseRequest(input: unknown): Readonly<GeminiFileRequest> | undefined {
  if (!input || typeof input !== 'object') return;
  const { operation, root, path, text, expectedSha256 } = input as Record<string, unknown>;
  if ((root !== 'worktree' && root !== 'scratch') || !isGeminiWorkerPath(path)) return;
  if (operation === 'read' && Object.keys(input).length === 3) return Object.freeze({ operation, root, path });
  if (typeof text !== 'string' || Buffer.byteLength(text) > fileLimit || !safeSource(text)) return;
  if (operation === 'create' && Object.keys(input).length === 4) return Object.freeze({ operation, root, path, text });
  if (operation === 'replace' && Object.keys(input).length === 5 && typeof expectedSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(expectedSha256)) return Object.freeze({ operation, root, path, text, expectedSha256 });
}

/** Execute an authorized request on session-owned roots. Other tools that write there must share its lock. */
export function runGeminiWorkerFileTool(tool: FileTool, input: unknown): Result {
  const request = parseRequest(input);
  if (!request || (tool.purpose === 'reviewer' && request.operation !== 'read' && request.root === 'worktree')) {
    return { status: 'denied' };
  }
  try { if (tool.authorize(request) !== true) return { status: 'denied' }; }
  catch { return { status: 'denied' }; }
  if (process.platform !== 'linux' || !isAbsolute(tool.python) ||
    ![tool.worktreeFd, tool.scratchFd].every(fd => Number.isInteger(fd) && fd >= 0 && fd < 2 ** 31)) {
    return { status: 'unavailable' };
  }

  const result = spawnSync(tool.python, ['-I', '-B', helper, tool.purpose], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    stdio: ['pipe', 'pipe', 'ignore', tool.worktreeFd, tool.scratchFd],
    input: JSON.stringify(request), encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    maxBuffer: transportLimit, shell: false,
  });
  if (result.error || result.status !== 0) return { status: 'unavailable' };
  try {
    const reply = JSON.parse(result.stdout);
    if (reply?.status === 'denied' || reply?.status === 'unavailable' || reply?.status === 'stale' || reply?.status === 'busy') {
      return { status: reply.status };
    }
    if (reply?.status !== 'ok') return { status: 'unavailable' };
    if (request.operation !== 'read' && Object.keys(reply).length === 1) return { status: 'ok' };
    if (request.operation === 'read' && typeof reply.text === 'string' && Buffer.byteLength(reply.text) <= fileLimit &&
      safeSource(reply.text)) return { status: 'ok', text: reply.text, sha256: createHash('sha256').update(reply.text).digest('hex') };
  } catch { return { status: 'unavailable' }; }
  return { status: 'denied' };
}
