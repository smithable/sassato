import type { DatabaseSync } from 'node:sqlite';

export function isSqliteBusy(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  if (typeof code === 'number') return [5, 6].includes(code & 255);
  return /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String((error as Error)?.message ?? error));
}

/** A best-effort write can give up its turn without delaying a running process or signal. */
export function withoutBusyWait<T>(db: DatabaseSync, fn: () => T): T {
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  db.exec('PRAGMA busy_timeout=0');
  try { return fn(); }
  finally { db.exec(`PRAGMA busy_timeout=${timeout}`); }
}

/** Runs fn again after a pause while the database is busy: at most 40 tries (about ten minutes), then the error is the caller's. */
export async function retryBusy<T>(fn: () => T | Promise<T>, pause: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<T> {
  for (let tries = 1; ; tries++) {
    try { return await fn(); } catch (error) {
      if (!isSqliteBusy(error) || tries >= 40) throw error;
      await pause(Math.min(15_000, 1000 * tries));
    }
  }
}
