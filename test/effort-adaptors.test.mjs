// T6227: how a provider is told another effort, against a stand-in terminal and a stand-in app server on Unix sockets. No provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as http } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAdaptor, codexAdaptor } from '../dist/effort-adaptors.js';
import { promptBlocked, screenOf } from '../dist/terminal-screen.js';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'], RULE = '─'.repeat(120);
/** The bottom of Claude Code's screen as 2.1.358 drew it in a window of 40 by 120: the prompt between two rules, the cursor in it. */
const screen = ({ prompt = '', cursor = 3, foot = '⏵⏵ auto mode on' } = {}) =>
  `\x1b7\x1b[r\x1b8\x1b[?25h\x1b]0;Claude Code\x07\x1b[?1049h\x1b[2J\x1b[H\x1b[1mClaude Code\x1b[0m\x1b[3;2H● high was said here\x1b[36;1H\x1b[38;5;244m${RULE}\r\x1b[B\x1b[m❯\xa0${prompt}\r\x1b[B\x1b[0;38;5;244m${RULE}\x1b[40;3H\x1b[m${foot}\x1b[37;${cursor}H\x1b[?25h`;

function folder(t) { const dir = mkdtempSync(join(tmpdir(), 'effort-adaptor-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
/** What the holder does: the end of the log to whoever attaches, one at a time, and keys to the program, which answers in its log too. */
async function terminal(t, drawn, { at = 'medium', attached = false, answers = true, asks = false, log = drawn } = {}) {
  const directory = folder(t), keys = [], file = join(directory, 'terminal.log'); let text = log, level = at;
  writeFileSync(file, text);
  const server = createServer((socket) => {
    if (attached) return socket.end();
    socket.write(drawn.slice(-65536)); socket.on('error', () => {});
    socket.on('data', (data) => {
      keys.push(data.toString()); if (!answers) return;
      const step = data.toString() === '\x1b[1;2A' ? 1 : data.toString() === '\x1b[1;2B' ? -1 : 0; if (!step) return;
      level = LEVELS[LEVELS.indexOf(level) + step];
      const drawnNow = asks ? '\x1b[30;3H\x1b[1mChange effort level?' : `\x1b[35;101H◐ \x1b[103G${level}\x1b[m\x1b[37;3H`;
      text += drawnNow; writeFileSync(file, text); socket.write(drawnNow);
    });
  });
  await new Promise((done) => server.listen(join(directory, 'terminal.sock'), done)); t.after(() => server.close());
  return { keys, target: { directory, live: {} } };
}
// Time enough for a stand-in on a loaded machine to answer; one that has written nothing yet is refused for that.
const claude = claudeAdaptor({ settleMs: 500, stepMs: 1500 }), UP = '\x1b[1;2A', DOWN = '\x1b[1;2B';

test('Claude Code at an empty prompt gets one key for each level, up and down', async (t) => {
  for (const [from, to, want] of [['medium', 'high', [UP]], ['high', 'medium', [DOWN]], ['medium', 'max', [UP, UP, UP]]]) {
    const { keys, target } = await terminal(t, screen(), { at: from });
    assert.equal(await claude.waits(target), undefined); assert.deepEqual(keys, [], 'a look presses nothing');
    assert.equal(await claude.give(target, { from, to }), undefined); assert.deepEqual(keys, want);
  }
  const hint = await terminal(t, screen({ prompt: '\x1b[2mTry "how does it work?"\x1b[22m' }));
  assert.equal(await claude.give(hint.target, { from: 'medium', to: 'high' }), undefined); assert.equal(hint.keys.length, 1, 'a dim hint is not a line somebody wrote');
});

test('no key goes into a half-written line, an open question, a running turn or a terminal somebody is attached to', async (t) => {
  const question = `\x1b[2J\x1b[36;1H${RULE}\x1b[37;2HTrust this folder?\x1b[38;1H❯ No, exit\x1b[39;3HYes\x1b[38;3H`;
  await Promise.all([
    [screen({ prompt: 'please look at', cursor: 17 }), {}, /not empty/],
    [screen({ prompt: 'please look at', cursor: 3 }), {}, /not empty/],
    [screen() + '\x1b[37;3Hx', {}, /not empty/],
    [screen() + question, {}, /does not show an open prompt/],
    [screen({ foot: '⏵⏵ auto mode on · esc to interrupt' }), {}, /in a turn/],
    [screen() + '\x1b[5Z', {}, /cannot be followed/],
    [screen(), { attached: true }, /attached/],
    [screen(), { log: screen({ prompt: 'another log' }) }, /not whole/],
  ].map(async ([drawn, options, why]) => {
    const { keys, target } = await terminal(t, drawn, options);
    assert.match(await claude.waits(target), why); assert.match(await claude.give(target, { from: 'medium', to: 'high' }), why);
    assert.deepEqual(keys, []);
  }));
  const nowhere = folder(t); assert.match(await claude.give({ directory: nowhere, live: {} }, { from: 'medium', to: 'high' }), /cannot be used/);
  // Where the log lost its beginning, a prompt nobody drew since is unknown, not empty.
  assert.match(promptBlocked(screenOf(`\x1b[37;3H`, false)), /does not show/); assert.equal(promptBlocked(screenOf(screen(), true)), undefined);
});

test('Claude Code that asks first is not answered, and one that shows nothing gets no second key', async (t) => {
  const asks = await terminal(t, screen(), { asks: true });
  assert.match(await claude.give(asks.target, { from: 'medium', to: 'xhigh' }), /asks first/); assert.deepEqual(asks.keys, [UP, '\x1b']);
  const silent = await terminal(t, screen(), { answers: false });
  assert.equal(await claude.give(silent.target, { from: 'medium', to: 'xhigh' }), undefined, 'its next command tells'); assert.deepEqual(silent.keys, [UP]);
  assert.match(await claude.give(silent.target, { from: 'medium', to: 'ultra' }), /no step/);
});

/** An app server's WebSocket on a Unix socket, answering in pieces and with a ping between them. */
async function appServer(t, { status = 'idle', effort = 'medium', thread = 'thread-1', refuse = false, silent = false } = {}) {
  const directory = folder(t), asked = [], state = { status, effort };
  const server = http();
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`);
    const frame = (code, data, last = true) => Buffer.concat([Buffer.from(data.length < 126 ? [(last ? 128 : 0) | code, data.length] : [(last ? 128 : 0) | code, 126, data.length >> 8, data.length & 255]), data]);
    const say = (message) => { const data = Buffer.from(JSON.stringify(message)), half = data.length >> 1; socket.write(Buffer.concat([frame(1, data.subarray(0, half), false), frame(9, Buffer.from('p')), frame(0, data.subarray(half))])); };
    let kept = Buffer.alloc(0);
    socket.on('data', (part) => {
      kept = Buffer.concat([kept, part]);
      while (kept.length >= 2) {
        const long = (kept[1] & 127) === 126, at = long ? 4 : 2, size = long ? kept.readUInt16BE(2) : kept[1] & 127; if (kept.length < at + 4 + size) return;
        const mask = kept.subarray(at, at + 4), code = kept[0] & 15, data = Buffer.from(kept.subarray(at + 4, at + 4 + size).map((b, i) => b ^ mask[i % 4])); kept = kept.subarray(at + 4 + size);
        if (code !== 1) continue;
        const { id, method, params } = JSON.parse(data); asked.push([method, params]);
        if (id === undefined || silent) continue;
        say({ method: 'thread/status/changed', params: {} });
        if (method === 'initialize') say({ id, result: {} });
        else if (method === 'thread/read') say({ id, result: { thread: { id: thread, status: { type: state.status }, reasoningEffort: state.effort, preview: 'x'.repeat(300) } } });
        else if (refuse) say({ id, error: { code: -32600, message: 'requires experimentalApi capability' } });
        else { state.effort = params.effort; say({ id, result: {} }); }
      }
    });
  });
  mkdirSync(directory, { recursive: true });
  await new Promise((done) => server.listen(join(directory, 'codex.sock'), done)); t.after(() => { server.closeAllConnections(); server.close(); });
  return { asked, state, target: { directory, live: { thread: 'thread-1' } } };
}

test('Codex: only the effort of an idle conversation is updated, and read back', async (t) => {
  const codex = codexAdaptor(1500), f = await appServer(t);
  assert.equal(await codex.waits(f.target), undefined);
  assert.equal(await codex.give(f.target, { from: 'medium', to: 'high' }), undefined);
  assert.deepEqual(f.asked.filter(([m]) => m === 'thread/settings/update'), [['thread/settings/update', { threadId: 'thread-1', effort: 'high' }]]);
  assert.equal(f.asked.some(([m]) => m.startsWith('turn/')), false, 'no turn is started');
  assert.equal(await codex.read(f.target), 'high');
  for (const [options, why] of [[{ status: 'active' }, /is active/], [{ status: 'notLoaded' }, /is notLoaded/], [{ effort: 'low' }, /runs at low, not medium/]]) {
    const g = await appServer(t, options);
    assert.match(await codex.give(g.target, { from: 'medium', to: 'high' }), why); assert.equal(g.asked.some(([m]) => m === 'thread/settings/update'), false);
  }
  for (const [options, why] of [[{ refuse: true }, /experimentalApi/], [{ thread: 'another' }, /another conversation/], [{ silent: true }, /no answer/]]) {
    const g = await appServer(t, options);
    await assert.rejects(codexAdaptor(400).give(g.target, { from: 'medium', to: 'high' }), why); assert.equal(g.state.effort, 'medium');
  }
  await assert.rejects(codex.waits({ directory: folder(t), live: { thread: 'thread-1' } }), /ENOENT/);
});
