import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiWorkerStop, geminiWorkerStopText } from '../dist/gemini-worker-stop.js';

const failed = fields => Object.assign(new Error('Command failed: private words'), { code: 1, killed: false, signal: null, ...fields });

test('an exit without a meaning is known by a sign in the output, and only our words leave (T7114)', () => {
  for (const [output, reason] of [
    ['unshare: unshare failed: Operation not permitted', 'the sandbox could not be made'],
    ['{"error":"Gemini worker inference was refused or unavailable"}', 'the model channel refused or failed'],
    ["code: 'ERR_MODULE_NOT_FOUND' /home/private", 'a part of the CLI is missing'],
    ['FATAL ERROR: JavaScript heap out of memory', 'out of memory'],
    ["EACCES: permission denied, open '/home/private'", 'access to a file or socket was denied'],
    ["ENOENT: no such file or directory, open '/home/private'", 'a file or folder is missing'],
    ['connect ECONNREFUSED 127.0.0.1:1', 'no connection'],
    ['private words of no known kind', 'no known reason'],
  ]) {
    const stop = geminiWorkerStop(failed({}), output, false, 740);
    assert.deepEqual(stop, { exit: 1, signal: null, reason, relay: false, ms: 740 });
    assert.equal(geminiWorkerStopText(stop), `exit 1 after 0.7 s, ${reason}; the relay was never authenticated`);
  }
});

test("the CLI's own exit code counts before any sign, and an end by the launcher is told apart (T7114)", () => {
  const reason = (error, output = '') => geminiWorkerStop(error, output, true, 0).reason;
  assert.equal(reason(failed({ code: 41 }), 'ENOENT'), 'sign-in refused');
  assert.equal(reason(failed({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGKILL' })), 'its output passed the limit');
  assert.equal(reason(failed({ code: 'ENOENT' })), 'it could not be started');
  assert.equal(reason(failed({ code: null, killed: true, signal: 'SIGKILL' })), 'stopped by the launcher');
  assert.equal(reason(failed({ code: null, signal: 'SIGSEGV' })), 'no known reason');
  assert.equal(reason(null), 'it ended as if all went well');
});
