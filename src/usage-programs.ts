import { execFile } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { AppError, check } from './errors.js';
import { PROVIDERS, type Provider } from './providers.js';
import { OUT_USED, type Reading, type UsageRead } from './usage-readings.js';

const DAY = 24 * 60, LIMIT_MS = 5000, MAX_BYTES = 64 * 1024;
/** How often a program is asked, and how long one that failed is left alone. */
const EVERY_MS = 60_000, AFTER_FAILURE_MS = 10 * 60_000;
/** A reset further away than this is a mistake, such as milliseconds for seconds, and would hold a provider's starts for ever. */
const FURTHEST_RESET_MS = 400 * DAY * 60_000;
/** All a program gets of the environment: nothing of a role's session, and no credential. */
const PASSED = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'SASSATO_USAGE_DIR'];

const number = (value: unknown, from: number, to: number): value is number => typeof value === 'number' && value >= from && value <= to;

/** A program's answer as readings, or a refusal of the whole of it. */
export function readAnswer(provider: string, text: string, now: number): UsageRead {
  let given: any;
  try { given = JSON.parse(text); } catch { throw new AppError('its answer is not JSON'); }
  check(given && typeof given === 'object' && given.version === 1 && Array.isArray(given.windows) && given.windows.length <= 10, 'its answer is not {"version": 1, "windows": [...]}');
  if (!given.windows.length && given.refused === undefined) return {};
  const time = (value: unknown): number => { const at = typeof value === 'string' ? Date.parse(value) : NaN; check(Number.isFinite(at) && at <= now + 60_000, 'read_at is not a time that has been'); return at; };
  const at = time(given.read_at), source = typeof given.source === 'string' && /^[^\p{Cc}]{1,80}$/u.test(given.source) ? given.source : 'usage program';
  const windows = given.windows.map((w: any): { main: boolean; minutes?: number; reading: Reading } => {
    check(w && number(w.used_percent, 0, 1000), 'a window has no used_percent');
    check(number(w.resets_at, 1, (now + FURTHEST_RESET_MS) / 1000), 'resets_at is a time in seconds, at most 400 days ahead');
    check(w.minutes === undefined || number(w.minutes, 1, 400 * DAY), 'minutes is the length of the window');
    check(w.fresh_minutes === undefined || number(w.fresh_minutes, 1, DAY), 'fresh_minutes is at most a day');
    check(w.name === undefined || typeof w.name === 'string' && /^[\w .:-]{1,40}$/.test(w.name), 'a window has a short name');
    const used_percent = Math.min(100, w.used_percent);
    return { main: w.main === true, minutes: w.minutes, reading: { provider, window: w.name ?? (w.minutes ? `${w.minutes}m` : '?m'), used_percent, resets_at: w.resets_at, read_at: new Date(w.read_at === undefined ? at : time(w.read_at)).toISOString(), out: w.out === true || used_percent >= OUT_USED, source, ...(w.fresh_minutes ? { fresh_ms: w.fresh_minutes * 60_000 } : {}) } };
  });
  // A limit that is reached decides before one that is only fuller.
  const deciding = (list: typeof windows): Reading | undefined => list.map((w: { reading: Reading }) => w.reading).sort((a: Reading, b: Reading) => Number(b.out) - Number(a.out) || b.used_percent - a.used_percent)[0];
  const main = windows.filter((w: { main: boolean }) => w.main), timed = windows.filter((w: { minutes?: number }) => w.minutes !== undefined);
  // The advice knows percentages only.
  const of = (fits: (minutes: number) => boolean): Reading | undefined => { const found = deciding(timed.filter((w: { minutes: number }) => fits(w.minutes))); return found?.out ? { ...found, used_percent: Math.max(found.used_percent, OUT_USED) } : found; };
  const short = of(minutes => minutes <= DAY), weekly = of(minutes => minutes > DAY);
  return { legacy: deciding(main.length ? main : windows),
    // Without a window of a known length, or a word on refusal, nothing is said for the advice, and what it knew stands.
    ...(timed.length || given.refused !== undefined ? { sample: { provider, at, windows: { ...(short ? { short } : {}), ...(weekly ? { weekly } : {}) }, refused: given.refused === true } } : {}) };
}

/** The program must be one that only this user or root can change. */
function safeProgram(path: string): string {
  let real: string;
  try { real = realpathSync(path); accessSync(real, constants.X_OK); } catch { throw new AppError(`${path} is not a program that can be run`); }
  const file = statSync(real);
  check(file.isFile() && (file.uid === 0 || file.uid === process.getuid?.()) && !(file.mode & 0o022), `${path} can be changed by others: it must belong to you or root, and others may not write it`);
  return real;
}

export async function runUsage(provider: string, command: readonly string[], now = Date.now()): Promise<UsageRead> {
  const program = command === PROVIDERS[provider]?.usage ? command[0] : safeProgram(command[0]);
  const env = Object.fromEntries(PASSED.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  const out = await new Promise<string>((done, failed) => {
    let timer: NodeJS.Timeout | undefined;
    // This throws at once for a file that is being written, among others: no timer may be running by then.
    const child = execFile(program, [...command.slice(1), 'usage'], { cwd: homedir(), env, encoding: 'utf8', maxBuffer: MAX_BYTES }, (error, stdout) => {
      clearTimeout(timer);
      if (error) failed(new AppError(typeof error.code === 'number' ? `it ended with ${error.code}` : `it could not be run (${error.code ?? error.signal})`)); else done(stdout);
    });
    // A child of the program can keep its output open past the time limit, so the limit is kept here as well.
    timer = setTimeout(() => { child.kill('SIGKILL'); child.stdout?.destroy(); child.stderr?.destroy(); failed(new AppError(`it gave no answer in ${LIMIT_MS / 1000} seconds`)); }, LIMIT_MS);
    child.stdin?.end();
  });
  return readAnswer(provider, out, now);
}

/** Asks each provider's program when its turn has come. A program that fails leaves its provider's use unknown, and is said once until it answers again. */
export function usagePrograms(log: (entry: Record<string, unknown>) => void, run = runUsage) {
  const next = new Map<string, number>(), failing = new Set<string>();
  return async (providers: Record<string, Provider>, now = Date.now()): Promise<UsageRead[]> => {
    const due = Object.entries(providers).filter(([name, { usage }]) => usage && now >= (next.get(name) ?? 0));
    const reads = await Promise.all(due.map(async ([name, { usage }]) => {
      next.set(name, now + EVERY_MS);
      try {
        const read = await run(name, usage!, now);
        if (failing.delete(name)) log({ event: 'usage-program-answers', provider: name });
        return read;
      } catch (error) {
        next.set(name, now + AFTER_FAILURE_MS);
        if (!failing.has(name)) log({ event: 'usage-program-failed', provider: name, error: String((error as Error).message ?? error).slice(0, 300) });
        failing.add(name);
        return {};
      }
    }));
    return reads;
  };
}
