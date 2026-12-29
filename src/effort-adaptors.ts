// T6227: how each provider's live session is given another effort, through what the provider documents for it.
// Claude Code: Shift+Up and Shift+Down at its prompt, one level a press, for this session only and saved nowhere.
// Codex: thread/settings/update on the session's own app server, for the turns after it. Neither starts a turn.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Change, Live } from './effort-change.js';
import { runtimeDirectory } from './supervised-launch.js';
import { EFFORT_RANK as RANK } from './task-effort.js';
import { promptBlocked, screenOf } from './terminal-screen.js';

export interface Adaptor {
  /** Why the session is not at rest now, where the provider itself says so. */
  waits?(at: Target): Promise<string | undefined>;
  /** Why nothing was changed, or undefined once the change was given. Throws when that is not known. */
  give(at: Target, change: Change): Promise<string | undefined>;
  /** The level the provider says the session has, where it can be asked. Claude's own next command shows it instead. */
  read?(at: Target): Promise<string | undefined>;
}
export interface Target { live: Live; directory: string }
export type Adaptors = Record<string, Adaptor>;
export const targetOf = (db: string, live: Live): Target => ({ live, directory: runtimeDirectory(db, live.id, live.generation) });

const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'], UP = '\x1b[1;2A', DOWN = '\x1b[1;2B';
/** What the terminal wrote, without its control sequences. */
const plain = (bytes: string): string => bytes.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[[(][0-9;?<>=]*[A-Za-z]|\x1b[=>78]|[\x0e\x0f]/g, ' ').replace(/\s+/g, ' ');
/** The level the line at the prompt shows, a mark and a word, such as "◐ medium". */
const shown = (text: string): string | undefined => [...text.matchAll(/[^\s\w] (low|medium|high|xhigh|max)\b/g)].at(-1)?.[1];

interface Terminal { write(keys: string): void; /** What it wrote since the last call to this. */ since(done: (text: string) => boolean, ms: number): Promise<string> }
/**
 * The generation's own terminal, once it is seen at rest with an empty prompt: a key in a half-written line or an open
 * question would be somebody's answer. Its holder keeps all it wrote in terminal.log and sends the end of that to whoever
 * attaches; only one can be, so nobody types here meanwhile.
 */
async function atPrompt<T>(directory: string, settleMs: number, fn: (terminal: Terminal) => Promise<T>): Promise<T | string> {
  const socket = connect(join(directory, 'terminal.sock'));
  let bytes = Buffer.alloc(0), closed: string | undefined;
  socket.on('data', (part: Buffer) => { bytes = Buffer.concat([bytes, part]); });
  socket.on('error', (e) => { closed ??= e.message; }); socket.on('close', () => { closed ??= 'it closed at once, as it does while somebody is attached'; });
  const until = async (done: () => boolean, ms: number) => { const end = Date.now() + ms; while (!closed && !done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); };
  try {
    await until(() => false, settleMs);
    if (closed) return `its terminal cannot be used: ${closed}`;
    const log = join(directory, 'terminal.log'), earlier = existsSync(`${log}.1`), kept = Buffer.concat([...(earlier ? [readFileSync(`${log}.1`)] : []), readFileSync(log)]);
    if (!bytes.length || !kept.subarray(-bytes.length).equals(bytes)) return 'its terminal is writing, or its log is not whole';
    const blocked = promptBlocked(screenOf(kept.toString('utf8'), !earlier));
    if (blocked) return blocked;
    return await fn({
      write: (keys) => { bytes = Buffer.alloc(0); socket.write(keys); },
      since: async (done, ms) => { await until(() => done(plain(bytes.toString('utf8'))), ms); return plain(bytes.toString('utf8')); },
    });
  } finally { socket.destroy(); }
}

export function claudeAdaptor(o: { settleMs?: number; stepMs?: number } = {}): Adaptor {
  const settleMs = o.settleMs ?? 500, stepMs = o.stepMs ?? 2_000, asks = (text: string) => /Change effort level\?/i.test(text);
  return {
    waits: ({ directory }) => atPrompt<string | undefined>(directory, settleMs, async () => undefined),
    async give({ directory }, { from, to }) {
      const begin = CLAUDE_LEVELS.indexOf(from), steps = CLAUDE_LEVELS.indexOf(to) - begin;
      if (begin < 0 || !CLAUDE_LEVELS.includes(to)) return `Claude Code has no step from ${from} to ${to}`;
      return atPrompt<string | undefined>(directory, settleMs, async (terminal) => {
        for (let i = 1; i <= Math.abs(steps); i++) {
          const next = CLAUDE_LEVELS[begin + Math.sign(steps) * i];
          terminal.write(steps > 0 ? UP : DOWN);
          const text = await terminal.since((seen) => asks(seen) || shown(seen) === next, stepMs);
          if (asks(text)) {
            terminal.write('\x1b'); await terminal.since(() => false, settleMs);
            if (i === 1) return 'Claude Code asks first whether to change it, and that is not answered for it';
          }
          // Not shown as expected: no further press. The session's next command tells what it runs at.
          if (shown(text) !== next) return undefined;
        }
        return undefined;
      });
    },
  };
}

type Answer = { result?: any; error?: { message?: string } };
/** One short conversation with the app server: JSON messages in WebSocket text frames on its Unix socket. */
async function withServer<T>(directory: string, limitMs: number, fn: (ask: (method: string, params: unknown) => Promise<any>) => Promise<T>): Promise<T> {
  let socket: Socket | undefined, failed: Error | undefined, timer: NodeJS.Timeout | undefined;
  const waiting = new Map<number, (a: Answer) => void>();
  const stop = (why: string) => { failed ??= new Error(why); for (const done of waiting.values()) done({ error: { message: why } }); waiting.clear(); socket?.destroy(); };
  const write = (opcode: number, data: Buffer) => {
    const mask = randomBytes(4), size = data.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | data.length]) : Buffer.from([0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 255]);
    socket!.write(Buffer.concat([size, mask, data.map((byte, i) => byte ^ mask[i % 4])]));
  };
  try {
    const work = (async () => {
      const head = await new Promise<Buffer>((done, no) => {
        const call = request({ socketPath: join(directory, 'codex.sock'), path: '/', headers: { Host: 'localhost', Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } });
        call.once('upgrade', (_answer, opened, first) => { socket = opened; done(first); });
        call.once('response', (answer) => { answer.destroy(); no(new Error(`the app server answered ${answer.statusCode}`)); }); call.once('error', no); call.end();
      });
      let kept = Buffer.alloc(0), parts: Buffer[] = [];
      const take = (data: Buffer) => {
        kept = Buffer.concat([kept, data]);
        if (kept.length > 64_000_000) return stop('the app server sent too much');
        while (kept.length >= 2) {
          const opcode = kept[0] & 15, short = kept[1] & 127, at = short === 126 ? 4 : short === 127 ? 10 : 2;
          if (kept.length < at) return;
          const size = short === 126 ? kept.readUInt16BE(2) : short === 127 ? Number(kept.readBigUInt64BE(2)) : short;
          if (kept.length < at + size) return;
          const body = kept.subarray(at, at + size), last = kept[0] & 128; kept = kept.subarray(at + size);
          if (opcode === 8) return stop('the app server closed the connection');
          if (opcode === 9) { write(10, body); continue; }
          if (opcode > 2) continue;
          parts.push(body);
          if (!last) continue;
          let message: any; try { message = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return stop('the app server sent something else than JSON'); } finally { parts = []; }
          // Its own notifications and requests are for the session's window; this one only hears its answers.
          if (message.method === undefined && waiting.has(message.id)) { const done = waiting.get(message.id)!; waiting.delete(message.id); done(message); }
        }
      };
      socket!.on('data', take); socket!.on('error', (e) => stop(e.message)); socket!.on('close', () => stop('the app server closed the connection')); take(head);
      let id = 0;
      const ask = (method: string, params: unknown) => new Promise<any>((done, no) => {
        if (failed) return no(failed);
        const mine = ++id; waiting.set(mine, (a) => a.error ? no(new Error(`${method}: ${String(a.error.message ?? 'refused').slice(0, 300)}`)) : done(a.result));
        write(1, Buffer.from(JSON.stringify({ id: mine, method, params })));
      });
      await ask('initialize', { clientInfo: { name: 'sassato-supervisor', version: '1' }, capabilities: { experimentalApi: true } });
      write(1, Buffer.from(JSON.stringify({ method: 'initialized' })));
      return fn(ask);
    })();
    return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => { no(new Error(`the app server gave no answer in ${limitMs / 1000} seconds`)); stop('timed out'); }, limitMs); })]);
  } finally { clearTimeout(timer); socket?.destroy(); }
}

export function codexAdaptor(limitMs = 10_000): Adaptor {
  const read = async (ask: (method: string, params: unknown) => Promise<any>, thread: string): Promise<{ status?: string; effort?: string }> => {
    const found = (await ask('thread/read', { threadId: thread, includeTurns: false }))?.thread;
    if (found?.id !== thread) throw new Error('the app server answered for another conversation');
    return { status: found.status?.type, effort: RANK.includes(found.reasoningEffort) ? found.reasoningEffort : undefined };
  };
  return {
    async waits({ live, directory }) {
      if (!live.thread) return 'it has no conversation yet';
      const { status } = await withServer(directory, limitMs, (ask) => read(ask, live.thread!));
      return status === 'idle' ? undefined : `its conversation is ${status ?? 'in no known state'}`;
    },
    give: ({ live, directory }, { from, to }) => withServer(directory, limitMs, async (ask) => {
      const now = await read(ask, live.thread!);
      if (now.status !== 'idle') return `its conversation is ${now.status ?? 'in no known state'}`;
      if (now.effort !== from) return `the app server says it runs at ${now.effort ?? 'no known level'}, not ${from}`;
      await ask('thread/settings/update', { threadId: live.thread, effort: to });
      return undefined;
    }),
    read: async ({ live, directory }) => (await withServer(directory, limitMs, (ask) => read(ask, live.thread!))).effort,
  };
}
export const providerAdaptors = (): Adaptors => ({ claude: claudeAdaptor(), codex: codexAdaptor() });
