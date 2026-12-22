import { dirname } from 'node:path';
import { check } from './errors.js';
import { isGeminiWorkerPath } from './gemini-worker-file-tool.js';
import type { GeminiWorkerFileActivity } from './gemini-worker-tools.js';
import { safeSource } from './index-policy.js';

const roots = ['worktree', 'scratch'] as const;
const actions = ['read', 'changed'] as const;
const kinds = ['files', 'directories'] as const;
const invalid = 'Invalid Gemini worker completion report';
const outcomes = ['completed', 'blocked', 'incomplete'] as const;
const validations = ['passed', 'failed', 'not-run'] as const;
type PathDifference = {
  root: typeof roots[number]; action: typeof actions[number]; kind: typeof kinds[number];
  omitted: string[]; unverifiedCount: number;
};

export interface GeminiWorkerCompletion {
  task: string;
  outcome: typeof outcomes[number];
  validation: typeof validations[number];
  status: 'matched' | 'discrepant' | 'incomplete';
  evidence: { relay: 'complete' | 'truncated' | 'unavailable'; checkout: 'verified' | 'unavailable' };
  paths: Pick<GeminiWorkerFileActivity, 'worktree' | 'scratch'>;
  differences: PathDifference[];
  checkoutChangesWithoutToolEvidence: string[];
}

export const geminiWorkerCompletionInstructions = [
  'End with only a JSON object with outcome, validation, worktree and scratch.',
  'Use completed, blocked or incomplete for outcome, and passed, failed or not-run for validation.',
  'For each root, provide read and changed objects. Each has files and directories.',
  'List distinct paths relative to that root, using "." for the root directory and "none" for an empty list.',
  'Use JSON arrays for nonempty lists. Include the files and their containing directories.',
  'Include only paths actually touched. Omit file contents, credentials and personal information.',
].join('\n');

function fields(input: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = input as Record<string, unknown> | null;
  check(record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length === keys.length &&
    keys.every(key => Object.hasOwn(record, key)), invalid, 4);
  return record;
}

function choice<T extends string>(input: unknown, options: readonly T[]): T {
  const chosen = options.find(option => option === input);
  check(chosen, invalid, 4);
  return chosen;
}

function declaredPaths(input: unknown, kind: typeof kinds[number]): Set<string> {
  if (input === 'none') return new Set();
  check(Array.isArray(input) && input.length > 0 && input.length <= 1000 &&
    input.every(path => reportablePath(path, kind)), invalid, 4);
  return new Set(input);
}

function reportablePath(path: unknown, kind: typeof kinds[number]): path is string {
  return kind === 'directories' && path === '.' || isGeminiWorkerPath(path) && safeSource(path);
}

function emptyRoot(): GeminiWorkerFileActivity['worktree'] {
  return { read: { files: [], directories: [] }, changed: { files: [], directories: [] } };
}

/** Reconcile the worker's own declaration with independent evidence, keeping unverified names private. */
export function reconcileGeminiWorkerCompletion(task: string, text: string, activity?: GeminiWorkerFileActivity,
  checkoutChanges?: readonly string[]): GeminiWorkerCompletion {
  check(typeof text === 'string' && Buffer.byteLength(text) <= 128 * 1024, invalid, 4);
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { check(false, invalid, 4); }
  const report = fields(value, ['outcome', 'validation', ...roots]);
  const outcome = choice(report.outcome, outcomes);
  const validation = choice(report.validation, validations);
  const differences: PathDifference[] = [];
  const paths = { worktree: emptyRoot(), scratch: emptyRoot() };
  const checkoutPaths = [...new Set(checkoutChanges?.filter(path => reportablePath(path, 'files')))].sort();
  const checkout = checkoutChanges?.every(path => reportablePath(path, 'files')) ? 'verified' : 'unavailable';
  let relay: 'complete' | 'truncated' | 'unavailable' = activity ? (activity.truncated ? 'truncated' : 'complete') : 'unavailable';

  for (const root of roots) {
    const declared = fields(report[root], actions);
    for (const action of actions) {
      const lists = fields(declared[action], kinds);
      for (const kind of kinds) {
        const claimed = declaredPaths(lists[kind], kind);
        const observed = activity?.[root][action][kind] ?? [];
        const confirmed = new Set(observed.filter(path => reportablePath(path, kind)));
        if (observed.some(path => !reportablePath(path, kind))) relay = 'unavailable';
        if (root === 'worktree' && action === 'changed') {
          for (const path of checkoutPaths) confirmed.add(kind === 'files' ? path : dirname(path));
        }
        paths[root][action][kind] = [...confirmed].sort();
        const omitted = paths[root][action][kind].filter(path => !claimed.has(path));
        const unverifiedCount = [...claimed].filter(path => !confirmed.has(path)).length;
        if (omitted.length || unverifiedCount) differences.push({ root, action, kind, omitted, unverifiedCount });
      }
    }
  }
  const toolChanges = new Set(activity?.worktree.changed.files);
  const checkoutChangesWithoutToolEvidence = checkoutPaths.filter(path => !toolChanges.has(path));
  const status = relay !== 'complete' || checkout !== 'verified' ? 'incomplete' :
    differences.length || checkoutChangesWithoutToolEvidence.length ? 'discrepant' : 'matched';
  return { task, outcome, validation, status, evidence: { relay, checkout }, paths, differences, checkoutChangesWithoutToolEvidence };
}
