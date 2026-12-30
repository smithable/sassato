// The CLI against a server. It loads nothing else of sassato: starting the whole CLI costs more than the request.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Outage } from './offline-client.js';
import type { Made } from './offline-signature.js';

const MAX_FILE = 1024 * 1024;
/** The server speaks at least every 15 seconds while a command runs. */
const SILENCE_MS = 45_000;
/** It accepts a command at once, however long that then runs. */
const ACCEPT_MS = 10_000;
/** These two run in hooks at every turn, which must not hang on a lost connection. */
const HOOK_MS = 5_000;
/** Longer than a restart of the server takes. */
const RETRY_MS = 6_000;
/** A machine's copy is renewed after its own changes, and this often while it only waits or reads. */
const COPY_EVERY_MS = 5 * 60_000;
const GLOBAL_VALUES = ['--db', '--workspace', '--as'];

export class ClientError extends Error { constructor(message: string, readonly code: number) { super(message); } }
/** The server could not be reached or its answer got lost. `sent`: it may have received the command. */
export class Down extends Error { constructor(readonly sent: boolean, readonly silent: boolean) { super('The server does not answer'); } }

export interface Request { id: string; argv: string[]; role?: string; workspace?: string; files: Record<string, string>; replay?: { role: string; at: string; made: Made; signature: string } }
export interface Call { url: URL; key: string; request: Request; words: string[]; env: NodeJS.ProcessEnv; /** Where this machine keeps its copy; undefined when it keeps none. */ folder?: string }
export interface Result { exit: number; out: string; err: string; created: string[]; wrote?: boolean }

export function commandWords(argv: string[]): string[] {
  const words: string[] = [];
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    if (GLOBAL_VALUES.includes(argv[i])) i++;
    else if (!argv[i].startsWith('-')) words.push(argv[i]);
  }
  return words;
}
const gives = (argv: string[], option: string): boolean => argv.some((arg) => arg === `--${option}` || arg.startsWith(`--${option}=`));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** What needs no workspace, or names a database of its own, runs here. */
export function runsHere(argv: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.SASSATO_SERVER) return true;
  const [first] = commandWords(argv);
  return first === undefined || ['index', 'machine', 'snapshot', 'setup', 'version'].includes(first) || gives(argv, 'db') || argv.includes('--help') || argv.includes('-h') || argv.includes('--version');
}

export function serverAddress(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.username || !['', '/'].includes(url.pathname)) throw new ClientError('SASSATO_SERVER must be an address such as https://sassato.example.com', 2);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new ClientError('SASSATO_SERVER must use https: the API key would travel unprotected', 2);
  return url;
}
export function apiKey(env: NodeJS.ProcessEnv): string {
  const file = env.SASSATO_API_KEY_FILE;
  if (!file) throw new ClientError('Set SASSATO_API_KEY_FILE to a file with this role\'s API key', 3);
  if (statSync(file).mode & 0o077) throw new ClientError('Other users can read the API key file; run chmod 600 on it', 3);
  return readFileSync(file, 'utf8').trim();
}
export function copyFolder(url: URL, env: NodeJS.ProcessEnv): string | undefined {
  if (env.SASSATO_OFFLINE === 'off') return undefined;
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'sassato', 'servers', url.host.replace(/[^a-zA-Z0-9.-]/g, '_'));
}
/** The server has no access to this machine's files, so the content goes along. */
function filesOf(argv: string[], words: string[]): Record<string, string> {
  const options = ['file', 'brief-file', ...(words[0] === 'checkpoint' && words[1] === 'save' ? ['evidence'] : [])], files: Record<string, string> = {};
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) for (const option of options) {
    const path = argv[i] === `--${option}` ? argv[i + 1] : argv[i].startsWith(`--${option}=`) ? argv[i].slice(option.length + 3) : undefined;
    if (path === undefined) continue;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_FILE) throw new ClientError(`--${option} needs a readable file of at most 1 MiB`, 2);
    files[option] = readFileSync(path, 'utf8');
  }
  return files;
}

export async function runOnServer(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const words = commandWords(argv);
  // Hooks that record this machine's chat print nothing and never fail; the chat stays here.
  if (words[0] === 'report' || words[0] === 'said' && (words[1] === undefined || gives(argv, 'from-hook'))) return;
  try {
    const url = serverAddress(env.SASSATO_SERVER!), key = apiKey(env), folder = copyFolder(url, env);
    const call: Call = { url, key, words, env, folder, request: { id: crypto.randomUUID(), argv, role: env.SASSATO_ROLE || undefined, workspace: env.SASSATO_WORKSPACE || undefined, files: filesOf(argv, words) } };
    process.exitCode = words[0] === 'wake' || words[0] === 'wait' ? await wait(call) : await once(call);
  } catch (error) {
    const known = error instanceof ClientError, message = known || error instanceof Error && 'code' in error ? (error as Error).message : 'The request failed';
    const code = known ? error.code : 1;
    console.error(argv.includes('--json') ? JSON.stringify({ error: message, code }) : `sassato: ${message}`);
    process.exitCode = code;
  }
}

const hook = (call: Call): boolean => call.words[0] === 'busy' || call.words[0] === 'free';
const outage = async (call: Call): Promise<Outage | undefined> => call.folder ? (await import('./offline-client.js')).outageOf(call.folder) : undefined;

/** An agent may still remember numbers this machine gave out while the server was away. */
async function realNumbers(call: Call): Promise<void> {
  if (call.folder && existsSync(join(call.folder, 'ids.json'))) call.request.argv = (await import('./offline-client.js')).realNumbers(call.folder, call.request.argv, call.words);
}

async function once(call: Call): Promise<number> {
  if (call.folder && existsSync(join(call.folder, 'offline.json'))) {
    if (hook(call)) return 0;
    const offline = await import('./offline-client.js');
    if (!await offline.reconnect(call)) return offline.runOnCopy(call, false);
  }
  await realNumbers(call);
  const until = Date.now() + RETRY_MS;
  let sent = false;
  for (let pause = 250; ; pause *= 2) {
    try {
      const done = await exchange(call, hook(call) ? HOOK_MS : ACCEPT_MS);
      if (done.out) process.stdout.write(done.out);
      if (done.err) process.stderr.write(done.err);
      await renewCopy(call, done.wrote ? 0 : COPY_EVERY_MS);
      return done.exit;
    } catch (error) {
      if (!(error instanceof Down)) throw error;
      // A hook must not fail a turn over a lost network.
      if (hook(call)) return 0;
      sent ||= error.sent;
      if (!error.silent && Date.now() + pause < until) { await sleep(pause); continue; }
      if (call.folder) { const offline = await import('./offline-client.js'); if (offline.hasCopy(call.folder)) return offline.runOnCopy(call, sent); }
      throw new ClientError(sent ? 'The connection to the server was lost. The command may have been carried out: look (show, context, inbox) before running it again.'
        : `The server at ${call.url.host} did not answer.`, 1);
    }
  }
}

/** A wait outlives lost connections and restarts of the server; while it is away the machine's copy is watched instead. */
async function wait(call: Call): Promise<number> {
  const place = (): number => call.request.argv.findIndex((arg) => /^--timeout(?:=|$)/.test(arg)), at = place();
  const given = at < 0 ? undefined : Number(call.request.argv[at].slice(10) || call.request.argv[at + 1]), end = given && Number.isFinite(given) ? Date.now() + given * 1000 : undefined;
  const left = (): void => {
    if (end === undefined) return;
    const i = place(), seconds = String(Math.max(1, Math.round((end - Date.now()) / 1000))), joined = call.request.argv[i].includes('=');
    call.request.argv = call.request.argv.with(joined ? i : i + 1, joined ? `--timeout=${seconds}` : seconds);
  };
  let told = false;
  for (let pause = 500; ; pause = Math.min(pause * 2, 30_000)) {
    left();
    const began = Date.now();
    try {
      if (await outage(call)) {
        const offline = await import('./offline-client.js');
        if (!await offline.reconnect(call)) throw new Down(false, false);
      }
      await realNumbers(call);
      const copies = setInterval(() => { void renewCopy(call, COPY_EVERY_MS); }, COPY_EVERY_MS);
      try {
        const done = await exchange(call, ACCEPT_MS, (text) => process.stderr.write(text));
        process.stdout.write(done.out);
        await renewCopy(call, COPY_EVERY_MS);
        return done.exit;
      } finally { clearInterval(copies); }
    } catch (error) {
      if (!(error instanceof Down)) throw error;
      if (Date.now() - began > 60_000) pause = 500;
      if (end !== undefined && Date.now() >= end) throw new ClientError(`The server at ${call.url.host} did not answer.`, 1);
      if (Date.now() - began < 5_000 && pause < 4_000) { await sleep(pause); continue; }
      if (!told) { told = true; process.stderr.write('sassato: the server does not answer; this wait goes on and reconnects by itself\n'); }
      if (call.folder) {
        const offline = await import('./offline-client.js');
        if (offline.hasCopy(call.folder)) { const ended = await offline.waitOnCopy(call); if (ended !== undefined) return ended; pause = 250; continue; }
      }
      await sleep(pause * (0.75 + Math.random() / 2));
    }
  }
}

/** Fetched by a process of its own, so that no command waits for it. */
export async function renewCopy(call: Call, age: number): Promise<void> {
  if (!call.folder || hook(call)) return;
  const at = statSync(join(call.folder, 'copy.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0, wanted = statSync(join(call.folder, 'renewing'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  // One is on its way already, and will see this change.
  if (Date.now() - wanted < 60_000 || age === COPY_EVERY_MS && Date.now() - at < age) return;
  const { spawn } = await import('node:child_process');
  try {
    mkdirSync(call.folder, { recursive: true, mode: 0o700 });
    spawn(process.execPath, [fileURLToPath(new URL('./offline-renew.js', import.meta.url))], { detached: true, stdio: 'ignore', env: call.env, cwd: call.folder }).on('error', () => {}).unref();
  } catch { /* no copy, then */ }
}

/** One request and its answer. Text for stderr of a wait is passed on as it comes; the rest when the command has ended, so that it is never shown twice. */
export function exchange(call: Call, accept: number, live?: (text: string) => void): Promise<Result> {
  const { url, key, request } = call, body = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    let silent = false;
    const lost = (): Down => new Down(req.writableFinished, silent), quiet = (): void => { silent = true; req.destroy(); };
    const req = (url.protocol === 'https:' ? https : http)(new URL('/api/v1/exec', url), {
      method: 'POST', agent: false, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      clearTimeout(answer);
      let rest = '', out = '', err = '', ended: Result | undefined;
      res.setEncoding('utf8');
      res.on('error', () => reject(lost()));
      // A proxy that finds nobody behind it.
      if ([502, 503, 504].includes(res.statusCode!)) { res.resume(); reject(new Down(true, false)); return; }
      if (res.statusCode !== 200) {
        res.on('data', (part) => { rest = (rest + part).slice(0, 10_000); });
        res.on('end', () => {
          let said: { error?: unknown; code?: unknown; key?: unknown } = {};
          try { said = JSON.parse(rest); } catch { /* a proxy's own page */ }
          if (said.key === false) dropCopy(call);
          reject(new ClientError(typeof said.error === 'string' ? said.error : `The server answered ${res.statusCode}`, typeof said.code === 'number' ? said.code : 1));
        });
        return;
      }
      if (res.headers['x-sassato-offline'] === '0') { dropCopy(call); call.folder = undefined; }
      res.on('data', (part) => {
        const lines = (rest + part).split('\n');
        rest = lines.pop()!;
        for (const line of lines) if (line) {
          const frame = JSON.parse(line) as { out?: string; err?: string; exit?: number; created?: string[]; wrote?: boolean };
          if (frame.out !== undefined) out += frame.out;
          if (frame.err !== undefined) { if (live) live(frame.err); else err += frame.err; }
          if (frame.exit !== undefined) ended = { exit: frame.exit, out, err, created: frame.created ?? [], wrote: frame.wrote };
        }
      });
      res.on('close', () => ended ? resolve(ended) : reject(lost()));
    });
    const answer = setTimeout(quiet, accept);
    req.setTimeout(accept < SILENCE_MS ? SILENCE_MS : accept, quiet);
    req.on('close', () => clearTimeout(answer));
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code && /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/.test(error.code)) reject(new ClientError(`The server's certificate was not accepted (${error.code})`, 1));
      else reject(lost());
    });
    req.end(body);
  });
}
/** This machine may no longer keep one. Work that is not on the server yet stays. */
function dropCopy(call: Call): void {
  const { folder } = call;
  if (folder && existsSync(join(folder, 'copy.json'))) void import('./offline-client.js').then((offline) => offline.dropCopy(folder)).catch(() => { /* the next answer asks for it again */ });
}
