import assert from 'node:assert/strict';
import test from 'node:test';
import { lastWords } from '../dist/withhold.js';

// Every key here is made up, and put together here so that no scanner takes the file for a leak.
const KEY = ['AI', 'za', 'Sy0'.repeat(12)].join(''), HIDDEN = '[a line left out: it may hold a key or a password]';

test("another program's last words are few, short and hold no key or address (T7161)", () => {
  assert.deepEqual(lastWords(''), []);
  assert.deepEqual(lastWords('\n  {\n}\n\u001b[2K\n'), []);
  assert.deepEqual(lastWords(Array.from({ length: 30 }, (_, n) => `line ${n}`).join('\r\n')), Array.from({ length: 8 }, (_, n) => `line ${n + 22}`));
  const [long] = lastWords('word '.repeat(5000)); assert.equal(long.length, 241); assert.ok(long.endsWith('…'));
  // Judged before it is cut: a key that begins before the cut and ends after it.
  assert.deepEqual(lastWords(`${'word '.repeat(46)}${KEY}`), [HIDDEN]);
  assert.deepEqual(lastWords(`one\nkey ${KEY}\ntwo\nthree`), ['one', HIDDEN, HIDDEN, 'three'], 'what follows a key may be the rest of it');
  assert.deepEqual(lastWords('Password:\n    tulip'), ['Password:', HIDDEN], 'a value below its name');
  // The name stands just before the lines that are shown.
  assert.equal(lastWords(['Password:', 'tulip', ...Array.from({ length: 7 }, (_, n) => `line ${n}`)].join('\n'))[0], HIDDEN);
  assert.deepEqual(lastWords(['-----BEGIN PRIVATE', ' KEY-----\nabc\n'].join('') + 'line\n'.repeat(20)), ['[left out: it holds a private key]']);
  assert.deepEqual(lastWords('See https://login.example.com/a?b=c, login.example.com/device or me@example.com'), ['See [address] [address] or [address]']);
  assert.deepEqual(lastWords(`digest ${'0a'.repeat(32)} differs`), ['digest [long value] differs']);
  for (const kept of ['Cannot find module file:///opt/cli/bundle/gemini.js', 'at /opt/node_modules/@google/gemini-cli/x.js', 'gemini-cli@0.74.1 needs Node 20', 'unshare: write failed /proc/self/uid_map: Operation not permitted'])
    assert.deepEqual(lastWords(kept), [kept]);
  // A crash as Node writes it: the message is not pushed out by the steps below it.
  const crash = ['file:///opt/cli.js:3', "throw new Error('No settings');", '      ^', '', 'Error: No settings', ...Array.from({ length: 12 }, (_, n) => `    at async run${n} (node:internal/x:${n}:2)`),
    '    at new Promise (<anonymous>)', '    at file:///opt/cli.js:3:7', '', 'Node.js v24.21.0'];
  assert.deepEqual(lastWords(crash.join('\n')), ['file:///opt/cli.js:3', "throw new Error('No settings');", 'Error: No settings', 'Node.js v24.21.0']);
  // Processor time, which other work on the machine does not lengthen.
  const started = process.cpuUsage();
  for (const run of ['a', 'a.', 'a@', 'a-', '://', 'password ', 'a.b/', '\n', 'a\n']) lastWords(run.repeat(260_000 / run.length));
  const { user, system } = process.cpuUsage(started);
  assert.ok(user + system < 10_000_000, 'no pattern runs away on long input');
});
