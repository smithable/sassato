import type { ExecFileException } from 'node:child_process';

/** How a worker's CLI ended, in our own words alone: its output can hold the assignment, file text or credentials. */
export interface GeminiWorkerStop { exit: number | null; signal: string | null; reason: string; relay: boolean; ms: number }

const unknown = 'no known reason';
/** The exit codes the pinned CLI gives a meaning (0.74.1: the subclasses of FatalError, ExitCodes and RELAUNCH_EXIT_CODE). */
const exits: ReadonlyMap<number, string> = new Map([
  [41, 'sign-in refused'], [42, 'input refused'], [44, 'sandbox failed'], [52, 'settings refused'], [53, 'turn limit reached'],
  [54, 'a tool failed'], [55, 'folder not trusted'], [130, 'cancelled'], [199, 'asked to be started again'],
]);
/** What an exit without a meaning is known by. The first that matches counts, and only its words leave the launcher. */
const signs: readonly (readonly [RegExp, string])[] = [
  [/^unshare: /m, 'the sandbox could not be made'],
  [/Gemini worker inference was refused or unavailable/, 'the model channel refused or failed'],
  [/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/, 'a part of the CLI is missing'],
  [/JavaScript heap out of memory/, 'out of memory'],
  [/\b(?:EACCES|EPERM)\b/, 'access to a file or socket was denied'],
  [/\b(?:ENOENT|ENOTDIR)\b/, 'a file or folder is missing'],
  [/\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b/, 'no connection'],
];

export function geminiWorkerStop(error: ExecFileException | null, output: string, relay: boolean, ms: number): GeminiWorkerStop {
  const code: unknown = error ? error.code : 0;
  const exit = typeof code === 'number' ? code : null;
  const reason = exit === 0 ? 'it ended as if all went well'
    : exit !== null ? exits.get(exit) ?? signs.find(([sign]) => sign.test(output))?.[1] ?? unknown
    : code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'its output passed the limit'
    : typeof code === 'string' ? 'it could not be started'
    : error?.killed ? 'stopped by the launcher' : unknown;
  return { exit, signal: error?.signal ?? null, reason, relay, ms };
}

export function geminiWorkerStopText({ exit, signal, reason, relay, ms }: GeminiWorkerStop): string {
  return `${exit === null ? signal ?? 'no exit code' : `exit ${exit}`} after ${(ms / 1000).toFixed(1)} s, ${reason}; ` +
    `the relay ${relay ? 'was' : 'was never'} authenticated`;
}
