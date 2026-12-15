import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const attendedDriver = resolve('test/fixtures/attended-driver.py');

export function attendedPython(bin) {
  const found = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  const wrapper = join(bin, 'python3');
  copyFileSync(resolve('test/fixtures/admission-python.py'), wrapper);
  chmodSync(wrapper, 0o700);
  return found.stdout.trim();
}

export function cleanAttended(python, db) {
  const result = spawnSync(python, ['-B', resolve('test/fixtures/attended_cleanup.py'), db], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}

export function recordedHolderRunning(record) {
  const [pid, start] = readFileSync(record, 'utf8').trim().split(' ');
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
    return fields[0] !== 'Z' && fields[19] === start;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    return false;
  }
}
