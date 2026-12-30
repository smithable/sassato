import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Alerts } from './alerts.js';
import { CommandPool, type Running } from './command-pool.js';
import { AppError, check, integer } from './errors.js';
import { questionQueueFor, questionsFor } from './pending-questions.js';
import { MAX_FILE, planCommand, READS, type RemoteRequest } from './server-commands.js';
import { keyRole, SignedWrites } from './signed-writes.js';
import { bucketFrom } from './s3.js';
import { OUTCOME_DAYS, serverStatePath, ServerState, type ApiKey, type Outcome } from './server-state.js';
import type { Offline } from './offline-signature.js';
import { remap, unresolved, type IdMap } from './temporary-ids.js';
import { stopStatus } from './control.js';
import { send } from './coordination.js';
import { databasePath, Store, type Row } from './storage.js';
import { PIECE, type Built } from './workspace-copy.js';
import { ALGORITHMS, relyingParty, verifyAssertion, verifyRegistration, type RelyingParty } from './webauthn.js';

export interface ServeOptions {
  database: string; workspace: string; origin: string; host?: string; port?: number;
  /** A folder for incremental snapshots, and how often one is taken when something changed. */
  backups?: string; backupMinutes?: number;
  /** s3://BUCKET/FOLDER to send them to, encrypted with the key in this file. */
  s3?: string; backupKey?: string;
  /** Refuse passkeys that a password manager or phone account copies between devices. */
  deviceBound?: boolean;
  /** For tests; BEAT_MS and COPY_MS otherwise. */
  beatMs?: number; copyMs?: number;
}

const SESSION_MS = 12 * 3_600_000, CHALLENGE_MS = 5 * 60_000;
/** Shorter than the idle limits of common proxies, and how soon a revoked key ends a running wait. */
const BEAT_MS = 15_000;
/** A busy workspace changes all the time; its copy for the machines is brought up to date at most this often. */
const COPY_MS = 10_000;
/** The newest backup is restored as a test this often. */
const CHECK_MS = 24 * 3_600_000;
/** Commands of one key at a time; a role runs one waiter and little else. */
const PER_KEY = 12;
const WEB = new URL('../web/', import.meta.url);
const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin' };
const HTML = { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const log = (line: string): void => { console.log(`${new Date().toISOString()} ${line}`); };

class UnknownKey extends AppError {}
interface Remote extends Running { name: string; role: string; replace: () => void }
interface Session { id: string; human: string; passkey: string; expires: number }

/** Challenges for people who are not signed in are not stored, so strangers cannot fill the server's memory. */
class Challenges {
  private readonly secret = randomBytes(32);
  private readonly used = new Map<string, number>();
  private sign(purpose: string, head: Buffer): Buffer { return createHmac('sha256', this.secret).update(purpose).update('\0').update(head).digest(); }
  issue(purpose: string): string {
    const head = Buffer.alloc(24);
    head.writeBigUInt64BE(BigInt(Date.now() + CHALLENGE_MS));
    randomBytes(16).copy(head, 8);
    return Buffer.concat([head, this.sign(purpose, head)]).toString('base64url');
  }
  verify(purpose: string, challenge: unknown): string {
    const raw = typeof challenge === 'string' && challenge.length < 100 ? Buffer.from(challenge, 'base64url') : Buffer.alloc(0), at = Date.now();
    check(raw.length === 56 && raw.toString('base64url') === challenge && timingSafeEqual(raw.subarray(24), this.sign(purpose, raw.subarray(0, 24)))
      && Number(raw.readBigUInt64BE()) > at && !this.used.has(challenge), 'This request expired; reload the page and try again', 4);
    return challenge;
  }
  /** Only after a valid signature. */
  spend(challenge: string): void {
    const at = Date.now();
    for (const [key, expires] of this.used) if (expires <= at) this.used.delete(key);
    this.used.set(challenge, at + CHALLENGE_MS);
  }
}

async function body(req: IncomingMessage, limit: number): Promise<any> {
  check(/^application\/json\b/.test(req.headers['content-type'] ?? ''), 'Send JSON');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) { size += part.length; check(size <= limit, 'The request is too large'); parts.push(part); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* refused below */ }
  check(value && typeof value === 'object' && !Array.isArray(value), 'Send a JSON object');
  return value;
}
function json(res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json', ...extra });
  res.end(JSON.stringify(value));
}
function refuse(res: ServerResponse, error: unknown): void {
  if (!(error instanceof AppError)) log(`error: ${error instanceof Error ? error.message : 'unexpected'}`);
  if (res.headersSent) { res.destroy(); return; }
  const known = error instanceof AppError, code = known ? error.code : 1;
  json(res, !known ? 500 : code === 3 ? 403 : code === 4 ? 409 : 400, { error: known ? error.message : 'The server could not do this', code, ...(error instanceof UnknownKey ? { key: false } : {}) });
}

export async function startServer(options: ServeOptions): Promise<{ server: Server; close: () => Promise<void> }> {
  const rp: RelyingParty = relyingParty(options.origin), host = options.host ?? '127.0.0.1', port = options.port ?? 8400;
  const database = databasePath(options.database), minutes = integer(options.backupMinutes ?? 5, 'backup minutes', 1, 1440);
  check(!options.s3 || options.backups && options.backupKey, '--s3 needs --backups DIR and --backup-key FILE');
  if (options.s3) bucketFrom(options.s3);
  const s = new Store(database);
  s.use(options.workspace);
  const { workspace } = s;
  const state = new ServerState(database), pool = new CommandPool(database, workspace), signed = new SignedWrites(rp, state), challenges = new Challenges();
  const sessions = new Map<string, Session>(), running = new Map<string, Set<Remote>>();
  const [view, pages] = await Promise.all([import(new URL('server.mjs', WEB).href), import(new URL('server-pages.mjs', WEB).href)]);
  const scripts = new Map(['app.js', 'review-card.mjs'].map((name) => [`/${name}`, readFileSync(new URL(name, WEB), 'utf8')]));
  const cookie = rp.origin.startsWith('https:') ? '__Host-sassato' : 'sassato', secure = rp.origin.startsWith('https:') ? '; Secure' : '';
  let closing = false;
  const snapshot: Row = { on: !!options.backups, minutes, at: null, error: null, offsite_at: null, offsite_error: null, check_at: null, check_error: null };

  const asHuman = <T>(human: string, act: (store: Store) => T): T => {
    const store = new Store(database, human);
    try { store.use(workspace); store.requireHuman(); return act(store); } finally { store.close(); }
  };
  const accept = (synced: boolean): void => check(!options.deviceBound || !synced, 'This server takes only passkeys that stay on one device, such as Windows Hello or a security key', 3);

  /** The key and its role are looked at for every command. */
  function apiKey(req: IncomingMessage): ApiKey {
    const key = state.findKey(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!key || key.workspace !== workspace) throw new UnknownKey('The API key is not valid here: unknown, expired or revoked', 3);
    keyRole(s, key.role);
    return key;
  }

  /** The offline command in a request, and the key that signed it. */
  function signedWork(caller: ApiKey, given: RemoteRequest): { key: ApiKey; work: Offline } {
    const { role, at, made, signature } = given.replay!, files = given.files ?? {}, words = (value: unknown): boolean => typeof value === 'string';
    check(words(role) && words(at) && words(signature) && Array.isArray(given.argv) && given.argv.every(words) && files && typeof files === 'object' && Object.values(files).every(words)
      && made && typeof made === 'object' && Object.entries(made).every(([ref, from]) => /^[TMHBFK][1-9]\d*$/.test(ref) && Array.isArray(from) && words(from[0]) && words(from[1]) && Number.isSafeInteger(from[2]) && from[2] >= 0), 'Invalid request');
    const work = { id: given.id!, role, at, argv: given.argv, files, made }, key = state.signedBy(caller, work, signature);
    check(key, `This was not signed with a key that ${role} has on ${caller.machine} now`, 3);
    return { key, work };
  }
  /** Work done on a machine's copy while the server was away, with the numbers it got there replaced by the real ones. */
  function replayed(key: ApiKey, { argv: words, files, at, made }: Offline): RemoteRequest {
    check(Date.now() - Date.parse(at) < (OUTCOME_DAYS - 1) * 86_400_000, 'This was done too long ago to be carried out now', 4);
    keyRole(s, key.role);
    // Which command made each thing is signed; what its number is here, only this server says.
    const map: IdMap = Object.fromEntries(Object.entries(made).flatMap(([ref, [role, request, place]]) => {
      const real = state.madeIn(workspace, key.machine, role, request).filter((each) => each[0] === ref[0])[place];
      return real ? [[ref, real]] : [];
    }));
    const argv = words.map((arg) => remap(arg, map)), missing = argv.map((arg) => unresolved(arg.replace(/^--[a-z-]+=/, ''))).find(Boolean);
    check(!missing, `It needs ${missing}, which was made on ${key.machine} and not accepted here`, 4);
    return { argv, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, remap(content, map)])) };
  }
  /** The role that did it is told, wherever it is by now. */
  function tellRefused(key: ApiKey, given: RemoteRequest, why: string): void {
    const command = given.argv.join(' ').replace(/\s+/g, ' ').slice(0, 160), store = new Store(database, key.role);
    try {
      store.use(workspace);
      const at = given.replay!.at.slice(0, 16).replace('T', ' ');
      for (const words of [`"${command}": ${why.replace(/^sassato: /, '').trim().slice(0, 600)}`, 'one of its commands']) {
        try { send(store, [key.role], `Not carried out: what you did on ${key.machine} at ${at} UTC while the server was away. ${words}\nThe full command is in refused.jsonl on ${key.machine}. Look at the current state before doing it again.`, { urgent: true }); return; }
        catch { /* the command's own words may be refused as a secret */ }
      }
      log(`could not tell ${key.role} of a refused offline command`);
    } finally { store.close(); }
  }

  const carrying = new Map<string, Promise<void>>();
  async function exec(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = apiKey(req), given = await body(req, 3 * MAX_FILE) as RemoteRequest;
    check(given.id === undefined || typeof given.id === 'string' && /^[0-9a-f-]{36}$/.test(given.id), 'Invalid request');
    check(!given.replay || given.id, 'Invalid request');
    const headers = { ...HEADERS, 'Content-Type': 'application/x-ndjson', 'X-Accel-Buffering': 'no', 'X-Sassato-Offline': String(state.machine(workspace, caller.machine)?.offline_hours ?? 0) };
    const frame = (value: unknown): void => { if (!closing && !res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(value)}\n`); };
    const answer = ({ exit, out, err, created }: Outcome): void => { if (out) frame({ out }); if (err) frame({ err }); frame({ exit, created }); res.end(); };
    let key = caller, request = given;
    if (given.replay) {
      let known: ApiKey | undefined;
      try { const signed = signedWork(caller, given); known = key = signed.key; request = replayed(key, signed.work); }
      catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (known && !state.beginRequest(known.id, given.id!)) { state.endRequest(known.id, given.id!, { exit: error.code, out: '', err: `sassato: ${error.message}\n`, created: [] }); tellRefused(known, given, error.message); }
        res.writeHead(200, headers);
        return answer({ exit: error.code, out: '', err: `sassato: ${error.message}\n`, created: [] });
      }
    }
    const plan = planCommand(request, key), wait = plan.command === 'wake' || plan.command === 'wait', kept = given.id !== undefined && !READS.has(plan.command);
    const mine = running.get(key.id) ?? new Set<Remote>();
    if (mine.size >= PER_KEY) { plan.cleanup(); check(false, `${key.role} already runs ${PER_KEY} commands through the server`, 4); }
    running.set(key.id, mine);
    // A machine that slept or changed network leaves a waiter behind that would refuse its next one.
    if (plan.command === 'wake') for (const old of [...mine]) if (old.name === 'wake') { old.replace(); await old.done; }
    res.writeHead(200, headers);
    res.flushHeaders();
    let command: Remote | undefined;
    const beat = setInterval(() => {
      if (state.keyActive(key.id)) return frame({});
      frame({ err: 'sassato: the API key was revoked or has expired\n' });
      command?.stop();
    }, options.beatMs ?? BEAT_MS);
    try {
      if (kept) {
        const known = state.beginRequest(key.id, given.id!), name = `${key.id} ${given.id}`;
        if (known) await carrying.get(name);
        const outcome = known && (known.outcome ?? state.outcome(key.id, given.id!));
        // A wake that a crash cut off has told nobody anything: it simply starts again.
        if (known && (outcome || plan.command !== 'wake')) {
          plan.cleanup();
          return answer(outcome ?? { exit: 1, out: '', created: [], err: 'sassato: the server stopped while it carried this out. It may be done: look (show, context, inbox) before running it again.\n' });
        }
      }
      let out = '', err = '', stopped = false;
      const started = pool.run(plan.argv, key.role, (stream, text) => { frame({ [stream]: text }); if (kept) { if (stream === 'out') out += text; else err += text; } }, wait);
      const stop = (): void => { stopped = true; started.stop(); };
      const own: Remote = command = { ...started, stop, name: plan.command, role: key.role, replace: () => { frame({ err: `sassato: a newer wake for ${key.role} took over; do not re-arm this one\n` }); stop(); } };
      mine.add(own);
      // An agent that is gone must not leave a waiter that looks alive. Anything else is finished, for when it asks again.
      if (wait) res.on('close', () => { if (!res.writableFinished) stop(); });
      const finished = started.done.then((exit) => {
        mine.delete(own);
        // A stopped waiter told nobody anything, so the next one with this number starts afresh.
        if (kept) state.endRequest(key.id, given.id!, stopped && exit !== 0 ? undefined : { exit, out, err, created: started.created });
        if (given.replay && exit !== 0) tellRefused(key, given, err || `it ended with code ${exit}`);
        return exit;
      });
      if (kept) { const name = `${key.id} ${given.id}`; carrying.set(name, finished.then(() => { carrying.delete(name); }, () => { carrying.delete(name); })); }
      frame({ exit: await finished, created: started.created, wrote: kept });
      res.end();
    } finally { clearInterval(beat); plan.cleanup(); }
  }

  // One copy for all machines: every agent may read the same.
  const copies = `${database.replace(/\.db$/, '')}-copy`, worker = promisify(execFile), pack = promisify(gzip);
  let built = 0, version: unknown, building: Promise<void> | undefined;
  async function ready(): Promise<Built> {
    if (building) await building;
    const seen = s.get('PRAGMA data_version')!.data_version;
    if ((seen !== version || !existsSync(join(copies, 'ready.json'))) && Date.now() - built >= (options.copyMs ?? COPY_MS)) {
      building ??= worker(process.execPath, [fileURLToPath(new URL('./copy-worker.js', import.meta.url)), database, workspace, copies], { timeout: 10 * 60_000 })
        .then(() => { built = Date.now(); version = seen; }).finally(() => { building = undefined; });
      await building;
    }
    return JSON.parse(readFileSync(join(copies, 'ready.json'), 'utf8')) as Built;
  }
  async function copy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const key = apiKey(req), hours = state.machine(workspace, key.machine)?.offline_hours ?? 0, { have } = await body(req, 8 * MAX_FILE);
    check(hours > 0, `${key.machine} may not work without the server`, 3);
    check(Array.isArray(have), 'Invalid request');
    const { file, ...info } = await ready(), had = new Set(have), handle = await open(join(copies, file), 'r');
    try {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream' });
      const block = async (content: Buffer): Promise<void> => {
        const size = Buffer.alloc(4);
        size.writeUInt32BE(content.length);
        res.write(size);
        // Of a connection that is closed already neither would be heard, and the file would stay open.
        if (!res.write(content) && !res.destroyed) await Promise.race([once(res, 'drain'), once(res, 'close')]);
      };
      await block(Buffer.from(JSON.stringify({ ...info, workspace, hours, keys: state.fingerprints(workspace, key.machine) })));
      const sent = new Set<string>(), buffer = Buffer.alloc(PIECE);
      for (const [i, hash] of info.pieces.entries()) {
        if (res.destroyed) return;
        if (had.has(hash) || sent.has(hash)) continue;
        sent.add(hash);
        const { bytesRead } = await handle.read(buffer, 0, PIECE, i * PIECE);
        await block(await pack(buffer.subarray(0, bytesRead)));
      }
      res.end();
      state.copied(workspace, key.machine);
    } finally { await handle.close(); }
  }

  function session(req: IncomingMessage): Session | undefined {
    const value = (req.headers.cookie ?? '').split(/;\s*/).find((each) => each.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
    const found = value ? sessions.get(digest(value)) : undefined;
    if (!found) return undefined;
    const human = s.get("SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND kind='human'", s.ws, found.human);
    if (found.expires > Date.now() && human && state.passkeyActive(found.passkey)) return found;
    sessions.delete(found.id);
    return undefined;
  }
  function signIn(res: ServerResponse, human: string, passkey: string): void {
    for (const [id, each] of sessions) if (each.expires <= Date.now()) sessions.delete(id);
    const value = randomBytes(32).toString('base64url'), id = digest(value);
    sessions.set(id, { id, human, passkey, expires: Date.now() + SESSION_MS });
    log(`${human} signed in with ${passkey}`);
    json(res, 200, { ok: true }, { 'Set-Cookie': `${cookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure}` });
  }

  /** Requests by the page's own script. `null`: no such address. */
  async function post(path: string, req: IncomingMessage, res: ServerResponse): Promise<void | null> {
    check(req.headers.origin === rp.origin, 'Only this app may send this', 3);
    const given = await body(req, 256 * 1024), purpose = `enrol ${typeof given.code === 'string' ? digest(given.code) : ''}`;
    switch (path) {
      case '/login/begin': return json(res, 200, { publicKey: { challenge: challenges.issue('login'), rpId: rp.id, userVerification: 'required', timeout: CHALLENGE_MS } });
      case '/login/finish': {
        const challenge = challenges.verify('login', given.challenge), key = state.passkey(workspace, given.assertion?.credentialId);
        check(key, 'This passkey is not registered here', 3);
        const used = verifyAssertion(rp, given.assertion, challenge, key);
        challenges.spend(challenge);
        accept(used.synced);
        state.usedPasskey(key.id, used.signCount);
        asHuman(key.human, () => undefined);
        return signIn(res, key.human, key.id);
      }
      case '/enrol/begin': {
        const human = state.invited(workspace, given.code);
        check(human, 'This link was used or has expired; ask for a new one', 3);
        return json(res, 200, { human, publicKey: {
          challenge: challenges.issue(purpose), rp: { id: rp.id, name: 'Sassato' }, user: { id: Buffer.from(digest(`${workspace}/${human}`), 'hex').toString('base64url'), name: `${human} (${workspace})`, displayName: human },
          pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })), timeout: CHALLENGE_MS, attestation: 'none',
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          excludeCredentials: state.credentials(workspace, human).map((id) => ({ type: 'public-key', id })),
        } });
      }
      case '/enrol/finish': {
        const key = verifyRegistration(rp, given.registration, challenges.verify(purpose, given.challenge));
        accept(key.synced);
        const human = state.invited(workspace, given.code);
        check(human, 'This link was used or has expired; ask for a new one', 3);
        const added = asHuman(human, (store) => state.recorded(store, () => {
          const row = state.enrol(workspace, given.code, key, given.label || undefined);
          store.event('passkey', human, 'enrolled', { passkey: row.id, synced: row.synced });
          return row;
        }));
        challenges.spend(given.challenge);
        log(`${added.human} registered ${added.id}`);
        return json(res, 200, { ok: true });
      }
    }
    if (!['/logout', '/write/begin', '/write/finish', '/write/settle'].includes(path)) return null;
    const who = session(req);
    check(who, 'Sign in again', 3);
    if (path === '/logout') { sessions.delete(who.id); return json(res, 200, { ok: true }, { 'Set-Cookie': `${cookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}` }); }
    if (path === '/write/begin') {
      const { challenge, payload } = asHuman(who.human, (store) => signed.begin(store, who.id, who.human, given.action));
      return json(res, 200, { payload, publicKey: { challenge, rpId: rp.id, userVerification: 'required', timeout: CHALLENGE_MS, allowCredentials: state.credentials(workspace, who.human).map((id) => ({ type: 'public-key', id })) } });
    }
    if (path === '/write/settle') return json(res, 200, asHuman(who.human, (store) => signed.settle(store, who.human, given.question, given.challenge)));
    const made = asHuman(who.human, (store) => signed.finish(store, who.id, who.human, given.challenge, given.assertion, accept));
    log(`${who.human} signed ${made.id} (${made.proof})`);
    return json(res, 200, { id: made.id, proof: made.proof, ...(made.secret ? { secret: made.secret, role: made.role } : {}), ...(made.code ? { link: `${rp.origin}/enrol#${made.code}` } : {}) });
  }

  // The pages of the local web view. A viewer role a human set up shows all of them; otherwise the person's own role reads.
  const viewer = 'web-viewer';
  const reader = (human: string): string => s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND viewer=1', s.ws, viewer) ? viewer : human;
  function machines(store: Store): Row[] {
    const active = [...running.values()].flatMap((set) => [...set]), keys = state.keys(workspace), stops = stopStatus(store);
    return state.machines(workspace).map((machine) => {
      const roles = machine.roles.map((role: string) => {
        const own = active.filter((command) => command.role === role);
        return { role, waits: own.some((command) => command.name === 'wake' || command.name === 'wait'), running: own.length,
          seen_at: keys.filter((key) => key.role === role && key.machine === machine.name).map((key) => key.last_used_at).filter(Boolean).sort().at(-1) ?? null,
          tasks: store.all("SELECT id,title FROM tasks WHERE workspace_id=? AND owner=? AND status='doing' ORDER BY id", store.ws, role).map((task) => ({ id: `T${task.id}`, title: task.title })),
          stop: stops.find((stop) => stop.role === role) ?? null };
      });
      return { ...machine, roles, connected: roles.some((role: Row) => role.running) };
    });
  }
  const views = new Map<string, any>();
  function viewFor(human: string): any {
    // Their own questions, as on the Questions page: a viewer role would need a human's word for them.
    const read = async (...argv: string[]): Promise<unknown> => argv[0] === 'pending-questions'
      ? { for: human, questions: asHuman(human, (store) => questionsFor(store, human)) } : pool.json(argv, reader(human));
    if (!views.has(human)) views.set(human, view.pages(read, human, process.env.SASSATO_WEB_PRICES, workspace, pages.answerLine));
    return views.get(human);
  }
  async function page(url: URL, human: string): Promise<{ status: number; body: string; location?: string } | null> {
    if (url.pathname === '/questions') return { status: 200, body: asHuman(human, (store) => pages.questions(questionQueueFor(store, human, true))) };
    if (url.pathname === '/write') return { status: 200, body: pages.write(s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws).map((row) => row.name)) };
    if (url.pathname === '/machines') return { status: 200, body: pages.machines(asHuman(human, machines)) };
    if (url.pathname === '/access') return { status: 200, body: pages.access({ human, server: rp.origin, workspace, keys: state.keys(workspace), passkeys: state.passkeys(workspace, human), snapshot,
      roles: s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws).map((row) => row.name) }) };
    return viewFor(human).render(url);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url?.startsWith('/') && !req.url.startsWith('//') ? URL.parse(req.url, rp.origin) : null;
    if (!url) return json(res, 400, { error: 'Invalid request', code: 2 });
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (url.pathname === '/api/v1/exec') return req.method === 'POST' ? exec(req, res) : json(res, 405, { error: 'Use POST', code: 2 }, { Allow: 'POST' });
    if (url.pathname === '/api/v1/copy' && req.method === 'POST') return copy(req, res);
    // Another site's name pointed at this address must not reach a signed-in person's pages.
    if (req.headers.host !== new URL(rp.origin).host) return json(res, 400, { error: `Open ${rp.origin}; a proxy in front must pass the Host header on`, code: 2 });
    if (req.method === 'POST') { if (await post(url.pathname, req, res) === null) json(res, 404, { error: 'Not found', code: 3 }); return; }
    const html = (status: number, content: string, extra: Record<string, string> = {}): void => { res.writeHead(status, { ...HTML, ...extra }); res.end(content); };
    if (req.method !== 'GET') return html(405, 'Only GET is allowed', { Allow: 'GET, POST' });
    const script = scripts.get(url.pathname);
    if (script !== undefined) { res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/javascript; charset=utf-8' }); res.end(script); return; }
    const who = session(req);
    if (url.pathname === '/enrol') return html(200, pages.enrol());
    if (url.pathname === '/login') return who ? html(302, '', { Location: '/' }) : html(200, pages.login());
    if (!who) return html(302, '', { Location: '/login' });
    const shown = await page(url, who.human);
    if (shown?.location) return html(shown.status, '', { Location: shown.location });
    return shown ? html(shown.status, pages.signedIn(shown.body, who.human)) : html(404, 'Page not found');
  }

  const server = createServer({ keepAlive: true, keepAliveInitialDelay: 30_000 }, (req, res) => { handle(req, res).catch((error) => refuse(res, error)); });
  server.requestTimeout = 60_000;
  const alerts = new Alerts(log), checkedFile = options.backups && join(options.backups, 'checked.json');
  let working = false;
  const work = { folder: options.backups, databases: [database, serverStatePath(database)], workspace, s3: options.s3, key: options.backupKey };
  const run = async (act: 'take' | 'try'): Promise<Row> => {
    try { return JSON.parse((await worker(process.execPath, [fileURLToPath(new URL('./snapshot-worker.js', import.meta.url)), act, JSON.stringify(work)], { timeout: 2 * 3_600_000 })).stdout); }
    catch (error) { throw new Error((error as { stderr?: string }).stderr?.trim() || (error as Error).message); }
  };
  const report = (field: 'error' | 'offsite_error' | 'check_error', wrong: string | undefined, words: string): void => {
    snapshot[field] = wrong ?? null;
    if (wrong !== undefined) log(`${words.toUpperCase()} FAILED: ${wrong}`);
    alerts.about(field, wrong, words);
  };
  const backUp = async (): Promise<void> => {
    if (working || closing) return;
    working = true;
    try {
      const { taken, sent, offsite_error: offsite } = await run('take'), at = new Date().toISOString();
      snapshot.at = at;
      report('error', undefined, 'the backup');
      if (taken.changed) log(`snapshot ${taken.name}: ${Math.ceil(taken.written / 1024)} KiB new`);
      if (options.s3) { if (!offsite) snapshot.offsite_at = at; if (sent?.pieces) log(`sent to S3: ${Math.ceil(sent.bytes / 1024)} KiB`); report('offsite_error', offsite, 'the copy to S3'); }
      const last = existsSync(checkedFile!) ? JSON.parse(readFileSync(checkedFile!, 'utf8')).at : undefined;
      if (last) snapshot.check_at = last;
      if (!closing && !offsite && (!last || Date.now() - Date.parse(last) > CHECK_MS)) try {
        const tried = await run('try');
        snapshot.check_at = new Date().toISOString();
        writeFileSync(checkedFile!, JSON.stringify({ at: snapshot.check_at, id: tried.id }), { mode: 0o600 });
        log(`restored snapshot ${tried.id} as a test: ${tried.tasks} tasks`);
        report('check_error', undefined, 'restoring the backup');
      } catch (error) { if (!closing) report('check_error', (error as Error).message, 'restoring the backup'); }
    } catch (error) { if (!closing) report('error', (error as Error).message, 'the backup'); } finally { working = false; }
  };
  state.forgetRequests();
  const forgetting = setInterval(() => state.forgetRequests(), 3_600_000);
  const timer = options.backups ? setInterval(() => { void backUp(); }, minutes * 60_000) : undefined;
  const close = async (): Promise<void> => {
    clearInterval(timer); clearInterval(forgetting); alerts.close();
    // Connections first: a caller must see the server go, not its command fail. Then it asks again.
    closing = true;
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    server.closeAllConnections();
    const under = [...running.values()].flatMap((set) => [...set]);
    for (const command of under) if (command.name === 'wake' || command.name === 'wait') command.stop();
    await Promise.race([Promise.allSettled(under.map((command) => command.done)), new Promise((resolve) => { setTimeout(resolve, 10_000).unref(); })]);
    await closed;
    pool.close(); state.close(); s.close();
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (error) { await close().catch(() => undefined); throw new AppError(`Could not listen on ${host}:${port}: ${(error as Error).message}`, 1); }
  state.setOrigin(workspace, rp.origin);
  if (options.backups) void backUp();
  return { server, close };
}

export async function serve(options: ServeOptions): Promise<void> {
  const { server, close } = await startServer(options), address = server.address() as { address: string; port: number };
  log(`sassato serves ${options.workspace} at ${options.origin}, listening on ${address.address}:${address.port}`);
  if (!options.backups) log('No --backups folder is set: nothing is backed up automatically');
  if (!process.env.SASSATO_ALERT_URL) log('SASSATO_ALERT_URL is not set: a failed backup shows only here and on the Access page');
  if (!process.env.SASSATO_HEARTBEAT_URL) log('SASSATO_HEARTBEAT_URL is not set: nobody is told when this server is down');
  await new Promise<void>((resolve) => { for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => resolve()); });
  await close();
}
