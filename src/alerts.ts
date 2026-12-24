import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { check } from './errors.js';

/** While something stays wrong, it is said again this often. */
const AGAIN_MS = 24 * 3_600_000;

function address(value: string | undefined, name: string): URL | undefined {
  if (!value) return undefined;
  const url = URL.parse(value);
  check(url && (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)), `${name} must be an https address`);
  return url;
}
function call(url: URL, method: 'GET' | 'POST', body = '', type = 'text/plain; charset=utf-8'): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http)(url, { method, agent: false, headers: { 'User-Agent': 'sassato', 'Content-Length': Buffer.byteLength(body), ...(body ? { 'Content-Type': type } : {}) } }, (res) => {
      res.resume();
      res.statusCode! < 400 ? resolve() : reject(new Error(`it answered ${res.statusCode}`));
    });
    req.setTimeout(20_000, () => req.destroy(new Error('it did not answer')));
    req.on('error', reject);
    req.end(body);
  });
}

/** Tells a person outside sassato. The addresses come from the environment, since who knows them can use them. */
export class Alerts {
  private readonly url: URL | undefined;
  private readonly beatUrl: URL | undefined;
  private readonly open = new Map<string, number>();
  private readonly timer: NodeJS.Timeout | undefined;
  constructor(private readonly log: (line: string) => void, env: NodeJS.ProcessEnv = process.env, everyMs = 60_000) {
    this.url = address(env.SASSATO_ALERT_URL, 'SASSATO_ALERT_URL');
    this.beatUrl = address(env.SASSATO_HEARTBEAT_URL, 'SASSATO_HEARTBEAT_URL');
    if (this.beatUrl) { const beat = (): void => { call(this.beatUrl!, 'GET').catch((error) => log(`no heartbeat sent: ${error.message}`)); }; beat(); this.timer = setInterval(beat, everyMs); }
  }
  get on(): boolean { return this.url !== undefined; }
  /** `wrong` undefined: that matter is in order. Said once when it changes. Details stay in the log and on the Access page. */
  about(matter: string, wrong: string | undefined, words: string): void {
    const since = this.open.get(matter);
    if (wrong === undefined) { if (since !== undefined) { this.open.delete(matter); void this.tell(`Sassato: ${words} works again.`, matter, undefined); } return; }
    if (since !== undefined && Date.now() - since < AGAIN_MS) return;
    this.open.set(matter, Date.now());
    void this.tell(`Sassato: ${words} FAILED. See the Access page or the server's log.`, matter, since);
  }
  private async tell(text: string, matter: string, before: number | undefined): Promise<void> {
    if (!this.url) return;
    const slack = this.url.hostname === 'hooks.slack.com';
    try { await call(this.url, 'POST', slack ? JSON.stringify({ text }) : text, slack ? 'application/json' : undefined); }
    catch (error) {
      this.log(`ALERT NOT SENT (${text}): ${(error as Error).message}`);
      // Tried again with the next failure.
      if (this.open.has(matter)) { if (before === undefined) this.open.set(matter, 0); else this.open.set(matter, before); }
    }
  }
  close(): void { clearInterval(this.timer); }
}
