// What a local timer proved about the running release (T3798): web/release-evidence.mjs writes it, changes-page reads it.
import { lstatSync, readFileSync } from 'node:fs';

/** Older than this it proves nothing: the timer runs every ten minutes, and a release can be taken back. */
export const EVIDENCE_MINUTES = 30;
const MAX_BYTES = 4 << 20, FULL_SHA = /^[0-9a-f]{40}$/;
/** The two repositories a release is made of, both of them and no other. */
export const RELEASE_REPOSITORIES = ['smithable/smithable-cloud', 'smithable/smithable'];

export interface ReleaseEvidence { state: 'current' | 'missing' | 'stale' | 'failed'; checked_at: string | null; history_from: string | null; contains: Map<string, Set<string>> }
const none = (state: ReleaseEvidence['state'], checked_at: string | null = null): ReleaseEvidence => ({ state, checked_at, history_from: null, contains: new Map() });

/**
 * The commits proven to be in the running release, by repository, whole from history_from on. Whatever is not exactly the file
 * the timer writes, recent and this user's own, proves nothing, and neither does any part of a file with a part wrong.
 */
export function readEvidence(path: string | null | undefined, at = Date.now()): ReleaseEvidence {
  if (!path) return none('missing');
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > MAX_BYTES || (file.mode & 0o022) !== 0 || (process.getuid && file.uid !== process.getuid())) return none('failed');
    const value = JSON.parse(readFileSync(path, 'utf8')), checked = Date.parse(value?.checked_at);
    if (value?.version !== 1 || typeof value.checked_at !== 'string' || Number.isNaN(checked)) return none('failed');
    if (value.proven !== true) return none('failed', value.checked_at);
    // A time ahead of the clock is no proof of a recent check.
    if (checked > at + 60_000 || at - checked > EVIDENCE_MINUTES * 60_000) return none('stale', value.checked_at);
    const contains = new Map<string, Set<string>>();
    if (Object.keys(value.repositories).sort().join() !== [...RELEASE_REPOSITORIES].sort().join()) return none('failed', value.checked_at);
    for (const repository of RELEASE_REPOSITORIES) {
      const commits = value.repositories[repository];
      if (!Array.isArray(commits) || !commits.length || !commits.every((c) => typeof c === 'string' && FULL_SHA.test(c))) return none('failed', value.checked_at);
      contains.set(repository, new Set(commits));
    }
    if (typeof value.history_from !== 'string' || !(Date.parse(value.history_from) < checked)) return none('failed', value.checked_at);
    return { state: 'current', checked_at: value.checked_at, history_from: new Date(value.history_from).toISOString(), contains };
  } catch (error) {
    return none((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'failed');
  }
}
