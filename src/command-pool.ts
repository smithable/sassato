import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Loading the CLI takes about 100 ms, a command itself a few: this many processes wait with it loaded. */
const WARM = 4;
/** The rest of the server's environment is not the command's business. */
const PASSED = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'NODE_COMPILE_CACHE'];

export interface Running { child: ChildProcess; done: Promise<number>; stop: () => void; /** Filled once done. */ created: string[] }

export class CommandPool {
  private readonly warm: ChildProcess[] = [];
  private readonly folder = mkdtempSync(join(tmpdir(), 'sassato-commands-'));
  private closed = false;
  constructor(private readonly database: string, private readonly workspace: string, private readonly size = WARM) { this.fill(); }

  private start(): ChildProcess {
    const env = Object.fromEntries(PASSED.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    const child = fork(fileURLToPath(new URL('./command-child.js', import.meta.url)), [], {
      cwd: this.folder, env: { ...env, SASSATO_DB: this.database, SASSATO_WORKSPACE: this.workspace, SASSATO_THROUGH_SERVER: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [],
    });
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.on('error', () => { /* 'close' follows, and the command's own handler reports it */ });
    return child;
  }
  private fill(): void {
    while (!this.closed && this.warm.length < this.size) {
      const child = this.start();
      child.once('exit', () => { const at = this.warm.indexOf(child); if (at >= 0) this.warm.splice(at, 1); });
      this.warm.push(child);
    }
  }
  run(argv: string[], role: string, output: (stream: 'out' | 'err', text: string) => void, wait = false): Running {
    const child = this.warm.shift() ?? this.start();
    // After this command's own work, not before it.
    setImmediate(() => this.fill());
    child.stdout!.on('data', (text: string) => output('out', text));
    child.stderr!.on('data', (text: string) => output('err', text));
    const created: string[] = [];
    child.on('message', (message: { created?: string[] }) => { if (message.created) created.push(...message.created); });
    const done = new Promise<number>((resolve) => child.once('close', (code) => resolve(code ?? 1)));
    // A message sent while the process still loads waits in its channel.
    child.send({ argv, role, wait }, () => { /* a process that is gone shows in 'close' */ });
    return { child, done, created, stop: () => { child.kill('SIGTERM'); } };
  }
  /** Runs a read and returns its JSON; a refusal keeps the command's exit code. */
  async json(argv: string[], role: string): Promise<unknown> {
    let out = '', err = '';
    const running = this.run([...argv, '--json', `--as=${role}`, `--workspace=${this.workspace}`], role, (stream, text) => { if (stream === 'out') out += text; else err += text; });
    const timer = setTimeout(running.stop, 15_000), code = await running.done;
    clearTimeout(timer);
    if (code) throw Object.assign(new Error(err.trim() || 'The command failed'), { code });
    return JSON.parse(out);
  }
  close(): void {
    this.closed = true;
    for (const child of this.warm.splice(0)) child.kill();
    rmSync(this.folder, { recursive: true, force: true });
  }
}
