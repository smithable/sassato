import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { processIdentity } from './coordination.js';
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

/**
 * Touches the role's beat file. It holds the waiter's process (T2684): pid, the identity that tells the very process
 * from a reused pid, and when it started. A failure never costs the wait.
 */
export function touchBeat(s: Store, role: string, at = Date.now(), phase?: 'boot-cleanup'): void {
  const file = beatFile(s, role);
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ at, phase, pid: process.pid, identity: processIdentity(process.pid), started: new Date(at - process.uptime() * 1000).toISOString() }));
    renameSync(tmp, file); // a reader sees the whole file or the old one, never half
  } catch { /* the wait goes on */ }
}

function liveBeat(s: Store, role: string): { pid: number; started: string; phase?: string } | undefined {
  const file = beatFile(s, role);
  if (!file) return undefined;
  try {
    const beat = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof beat.identity !== 'string' || !Number.isSafeInteger(beat.pid) || processIdentity(beat.pid) !== beat.identity) return undefined;
    return { pid: beat.pid, started: String(beat.started ?? ''), phase: beat.phase };
  } catch { return undefined; }
}

export function waitingForBoot(s: Store, role: string): boolean {
  return liveBeat(s, role)?.phase === 'boot-cleanup';
}

/** The live waiter in another process, including one still waiting for boot cleanup. */
export function runningWaiter(s: Store, role: string): { pid: number; started: string } | undefined {
  const beat = liveBeat(s, role);
  if (beat && beat.pid !== process.pid) return { pid: beat.pid, started: beat.started };
}

/**
 * T4322: whether a waiter armed for the role can still be running: a live beat (any process, this one too). A store
 * with no file has no beats to read, so it is taken to be alive: nothing is known against it.
 */
export function waiterAlive(s: Store, role: string): boolean {
  return beatFile(s, role) === undefined || liveBeat(s, role) !== undefined;
}

/** A waiter that ends takes its own beat away, so the next one is never refused for it. Another process's beat stays. */
export function dropBeat(s: Store, role: string): void {
  const file = beatFile(s, role);
  if (!file) return;
  try { if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) rmSync(file, { force: true }); } catch { /* nothing of ours to remove */ }
}

/** When the role's waiter last beat, as the file's modification time. */
export function beatAt(s: Store, role: string): number | undefined {
  const file = beatFile(s, role);
  if (!file) return undefined;
  try { return statSync(file).mtimeMs; } catch { return undefined; }
}
