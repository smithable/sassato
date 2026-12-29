// T2228 step 2b-iii, containment: each successor generation runs in its own transient systemd --user service, so that
// "its whole tree has exited" is read from the unit's control group, which a child cannot leave with setsid or a
// scrubbed environment. Nothing is stored: the unit's name follows from the worker and the generation. A read that
// fails is unknown and the caller stands down; there is no plain spawn to fall back to. This is not a jail: a process
// can still have systemd or docker start something outside the group.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { check } from './errors.js';
import { processIdentity } from './coordination.js';

/** The name goes into a unit name and a control group path, so only a plain worker id makes one. */
export function unitName(workerId: string, generation: number): string {
  check(/^[A-Za-z0-9_-]+$/.test(workerId), 'The worker id cannot name a unit', 4);
  return `sassato-gen-${workerId}-${generation}.service`;
}

export interface UnitState { active: string; mainPid: number; cgroup: string }
export interface UnitHost {
  /** The control group the unit has, or would have. Throws when the user manager cannot be asked. */
  cgroup(unit: string): string;
  /** Every process in a control group and those below it; none when the group does not exist. */
  members(cgroup: string): number[];
  start(unit: string, cwd: string, command: string[]): Promise<void>;
  show(unit: string): UnitState;
  cgroupOf(pid: number): string;
}

const gone = (error: unknown): boolean => ['ENOENT', 'ENODEV'].includes((error as NodeJS.ErrnoException).code ?? '');

const removed = (dir: string): boolean => { try { statSync(dir); return false; } catch (error) { if (gone(error)) return true; throw error; } };

/** A group that holds a process cannot be removed, so an absent one holds none. */
export function cgroupMembers(cgroup: string, root = '/sys/fs/cgroup'): number[] {
  readFileSync(join(root, 'cgroup.controllers')); // not a unified hierarchy: nothing below can be believed
  check(cgroup.startsWith('/') && !cgroup.split('/').includes('..'), 'Not a control group path', 4);
  const walk = (dir: string): number[] => {
    try {
      const own = readFileSync(join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number);
      return [...own, ...readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => walk(join(dir, e.name)))];
    } catch (error) { if (gone(error) && removed(dir)) return []; throw error; }
  };
  return walk(join(root, cgroup));
}

/**
 * KillMode=process: when the generation's main process ends, systemd signals nothing else. What it left behind stays in
 * the group, where it is seen, and nobody has decided to kill it. Output is dropped, as the plain spawn dropped it.
 */
export const unitArguments = (unit: string, cwd: string, command: string[]): string[] => [
  '--user', '--quiet', '--collect', `--unit=${unit}`, '--slice=app.slice', `--working-directory=${cwd}`,
  '--property=Type=exec', '--property=KillMode=process', '--property=StandardOutput=null', '--property=StandardError=null', '--', ...command,
];

const ask = (args: string[]): string => execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });

export const systemdUnits: UnitHost = {
  cgroup(unit) {
    const manager = ask(['show', '--property=ControlGroup', '--value']).trim();
    check(manager.startsWith('/'), 'The user manager names no control group', 4);
    return `${manager}/app.slice/${unit}`;
  },
  members: (cgroup) => cgroupMembers(cgroup),
  start: (unit, cwd, command) => new Promise((resolve, reject) => {
    execFile('systemd-run', unitArguments(unit, cwd, command), { timeout: 30_000 }, (error, _out, stderr) => error ? reject(new Error(`systemd-run did not start ${unit}: ${(stderr || error.message).trim().slice(0, 300)}`)) : resolve());
  }),
  show(unit) {
    const found = new Map(ask(['show', unit, '--property=ActiveState,MainPID,ControlGroup']).split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    return { active: found.get('ActiveState') ?? '', mainPid: Number(found.get('MainPID') ?? 0), cgroup: found.get('ControlGroup') ?? '' };
  },
  cgroupOf: (pid) => readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find((line) => line.startsWith('0::'))?.slice(3) ?? '',
};

/**
 * Whether the user manager itself started this process: it is the main process of a running service, in that service's own
 * control group. Such a one (gpg-agent, whose environment nobody may read) descends from no generation (T3513). Only the main
 * process: a child of the service, a scope (what `systemd-run --scope` moves a descendant into), a generation's unit of ours,
 * and whatever cannot be read or asked are not shown to be anything.
 */
export function mainOfService(units: Pick<UnitHost, 'cgroupOf' | 'show'>, pid: number, ticks: string, identity = processIdentity): boolean {
  try {
    const cgroup = units.cgroupOf(pid), unit = cgroup.split('/').at(-1)!;
    if (!/^[A-Za-z0-9][\w.@:\\-]*\.service$/.test(unit) || unit.startsWith('sassato-gen-')) return false;
    const state = units.show(unit);
    return state.active === 'active' && state.mainPid === pid && state.cgroup === cgroup && !!identity(pid)?.endsWith(`:${ticks}`);
  } catch { return false; }
}

/**
 * Whether Docker put this process in a container: it is in a `docker-<id>.scope` right under the system's own slice. Only root
 * can move a process into such a group, so nothing a generation starts itself gets there, also when it has a PID or user
 * namespace of its own (a provider's sandbox); a container's process descends from Docker's daemon and never from a generation,
 * whoever asked for the container (T6759). A rootless Docker's groups are under the user's slice and are not shown to be anything.
 */
export function inContainer(units: Pick<UnitHost, 'cgroupOf'>, pid: number, ticks: string, identity = processIdentity): boolean {
  try {
    return /^\/system\.slice\/docker-[0-9a-f]{64}\.scope(\/|$)/.test(units.cgroupOf(pid)) && !!identity(pid)?.endsWith(`:${ticks}`);
  } catch { return false; }
}

/** Whether something else than a generation is shown to have started this process: what a scan may leave out though it cannot read it. */
export const startedElsewhere = (units: Pick<UnitHost, 'cgroupOf' | 'show'>, pid: number, ticks: string): boolean => inContainer(units, pid, ticks) || mainOfService(units, pid, ticks);

export interface Launch { executable: string; argv: string[]; env: Record<string, string> }
/**
 * A unit inherits no environment from us, and what is set on a unit can be read from it. So the environment, tokens
 * and all, goes in a file only we can read, which the unit's first process reads once and removes.
 */
export function handOver(launch: { executable: string; argv: string[]; env: NodeJS.ProcessEnv }, runtime = process.env.XDG_RUNTIME_DIR): { command: string[]; discard: () => void } {
  check(runtime, 'XDG_RUNTIME_DIR is not set: there is no private place to hand the environment over', 4);
  const dir = join(runtime, 'sassato-units');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, randomUUID());
  try { writeFileSync(file, JSON.stringify(launch), { mode: 0o600, flag: 'wx' }); } catch (error) { rmSync(file, { force: true }); throw error; }
  return { command: [process.execPath, fileURLToPath(new URL('./supervisor-unit-bootstrap.js', import.meta.url)), file], discard: () => rmSync(file, { force: true }) };
}
