// Preload for a command under test: its first wait for the write lock lasts a tenth of a second and says so in the file
// SASSATO_TEST_FIRST_LOCK; every later one is the command's ordinary wait. The lock itself is another connection's.
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

const exec = DatabaseSync.prototype.exec;
let first = true;
DatabaseSync.prototype.exec = function (sql) {
  if (!first || sql !== 'BEGIN IMMEDIATE') return exec.call(this, sql);
  first = false;
  const timeout = this.prepare('PRAGMA busy_timeout').get().timeout;
  exec.call(this, 'PRAGMA busy_timeout=100');
  try { return exec.call(this, sql); }
  catch (error) { writeFileSync(process.env.SASSATO_TEST_FIRST_LOCK, 'busy'); throw error; }
  finally { exec.call(this, `PRAGMA busy_timeout=${timeout}`); }
};
