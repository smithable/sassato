import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { Store } from './storage.js';

/**
 * T2664: a waiter polls for hours without writing anything, so a frozen one looked like a quiet one (T2569: a waiter
 * ran 10 h while four urgent mails waited). A waiter that asks for nudges touches this file now and then; a look at
 * the stalls reads its age. A file beside the database, not an event: no write in the log's hot path, no migration.
 */
export const BEAT_EVERY = 60_000;
/** A beat older than this means the loop is not polling (it polls twice a second). */
export const BEAT_STALE = 10 * 60_000;

export function beatFile(s: Store, role: string): string | undefined {
  return s.path === ':memory:' ? undefined : join(dirname(s.path), 'waiter-beats', createHash('sha256').update(JSON.stringify([basename(s.path), s.workspace, role])).digest('hex').slice(0, 40));
}

/** Touches the role's beat file. A failure never costs the wait. */
export function touchBeat(s: Store, role: string, at = Date.now()): void {
  const file = beatFile(s, role);
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, String(at)); } catch { /* the wait goes on */ }
}

/** When the role's waiter last beat, as the file's modification time. */
export function beatAt(s: Store, role: string): number | undefined {
  const file = beatFile(s, role);
  if (!file) return undefined;
  try { return statSync(file).mtimeMs; } catch { return undefined; }
}
