// What closed means, looked at from inside the copy. Every line must hold before anything of the candidate runs, and again
// before the steps; the first look that finds one broken ends the run. It takes nothing enter.sh did on trust: it reads what
// the kernel says.
import { accessSync, constants, existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const text = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const lines = (path) => text(path).split('\n').filter(Boolean);
/** Where the copy has a file system of its own, and the parts of the system it may see, read-only. */
const OWN = ['/', '/rehearsal', '/tmp', '/dev', '/dev/shm'], DEVICES = ['null', 'zero', 'full', 'random', 'urandom', 'tty'].map((name) => `/dev/${name}`);
const SYSTEM = /^(?:\/usr\/(?:bin|lib64|lib\/[a-z0-9_]+-linux-gnu|lib\/python3[.\d]*|lib\/git-core|lib\/cargo|share\/git-core|share\/terminfo)|\/etc\/alternatives)$/;
export const ENVIRONMENT = { PATH: '/opt/bin:/usr/bin', HOME: '/rehearsal/home', LANG: 'C.UTF-8', TERM: 'dumb', XDG_RUNTIME_DIR: '/rehearsal/run' };

/** The mounts, as the kernel lists them. */
const mounts = () => lines('/proc/self/mountinfo').map((line) => {
  const [before, after] = line.split(' - '), [, , , root, at, options] = before.split(' '), [type, source] = after.split(' ');
  return { root, at, type, source, readonly: options.split(',').includes('ro') };
});
/** Why a mount does not belong in the copy, or nothing. */
export function strange({ root, at, type, source, readonly }, mark) {
  if (type === 'tmpfs' && source === mark) {
    if (OWN.includes(at) && root === '/') return ['/', '/dev'].includes(at) && !readonly ? `${at} can be written` : undefined;
    if (root !== '/opt/stand-in.mjs' || !at.startsWith('/usr/')) return `${at} is an unknown part of the copy`;
    return readonly ? undefined : `${at} can be written`;
  }
  if ((at === '/proc' && type === 'proc') || (at === '/dev/pts' && type === 'devpts')) return undefined;
  if (DEVICES.includes(at) && [at, at.slice(4)].includes(root)) return undefined;
  if (!SYSTEM.test(at) || ![at, at.replace(/^\/usr/, '')].includes(root)) return `${at} is mounted from the machine (${root})`;
  return readonly ? undefined : `${at} can be written`;
}
const processes = () => readdirSync('/proc').filter((name) => /^\d+$/.test(name));
/** It has ended, to its last thread, and only waits for its parent to clear it away: it does nothing any more. */
const dead = (pid) => { try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); return fields[0] === 'Z' && fields[17] === '1'; } catch (error) { return ['ENOENT', 'ESRCH'].includes(error?.code); } };
/** What runs beside the first process and this one, each with its name. */
export const others = () => processes().filter((pid) => !['1', String(process.pid)].includes(pid) && !dead(pid)).map((pid) => `${pid} (${text(`/proc/${pid}/comm`).trim()})`);
/** A session's marks in the environment of any process that can be read, whoever started it. */
const marks = () => processes().flatMap((pid) => text(`/proc/${pid}/environ`).split('\0')
  .filter((entry) => /^(?:SASSATO_|CLAUDE|CODEX_|ANTHROPIC_|OPENAI_|GEMINI_)/.test(entry)).map((entry) => `${pid}: ${entry.split('=')[0]}`));
const writable = (path) => { try { accessSync(path, constants.W_OK); return true; } catch { return false; } };

/** What a process holds open that is no pipe, nothing the kernel made for it and none of the files it may have: a folder of the machine, above all. */
const held = (pid, may) => readdirSync(`/proc/${pid}/fd`).flatMap((fd) => { try { return [[fd, readlinkSync(`/proc/${pid}/fd/${fd}`)]]; } catch { return []; } })
  .filter(([fd, to]) => pid === '1' ? !['0', '1', '2'].includes(fd) || !/^(?:pipe|socket):/.test(to) : !/^(?:pipe|anon_inode):/.test(to) && !may.includes(to)).map(([fd, to]) => `process ${pid} holds ${fd}: ${to}`);

/** Each condition by name, with what breaks it. `plan` holds the caller's namespaces, file systems and real places. */
export function conditions(plan) {
  const status = Object.fromEntries(lines('/proc/self/status').map((line) => line.split(/:\s*/))), own = mounts(), init = text('/proc/1/cmdline');
  const which = (name, path) => path.split(':').map((folder) => `${folder}/${name}`).find(existsSync), standIn = readFileSync('/opt/stand-in.mjs');
  const connect = ['-I', '-c', 'import socket\nsocket.create_connection(("192.0.2.1", 443), 2)'];
  return [
    ['every namespace is its own', Object.entries(plan.namespaces).filter(([name, id]) => readlinkSync(`/proc/self/ns/${name}`) === id).map(([name]) => name)],
    ['there is no network', [
      ...lines('/proc/net/dev').slice(2).map((line) => line.trim().split(':')[0]).filter((name) => name !== 'lo'),
      ...lines('/proc/net/route').slice(1).map((line) => `route ${line}`),
      ...(spawnSync('/usr/bin/python3', connect, { env: {} }).status === 1 ? [] : ['a connection was not refused'])]],
    ['no socket is within reach', lines('/proc/net/unix').slice(1)],
    ['nothing of the caller is open in it', [...held('1'), ...held('self', ['/dev/null', '/rehearsal/out/log', `/proc/${process.pid}/fd`])]],
    ['its processes and terminals are its own', ['/proc', '/dev/pts'].filter((at) => statSync(at).dev === plan.devices[at] || own.filter((mount) => mount.at === at).length !== 1)
      .concat(readdirSync('/dev/pts').filter((name) => name !== 'ptmx').map((name) => `/dev/pts/${name}`))],
    ['nothing else runs in it', [
      ...(init === 'python3\0-I\0/opt/init.py\0' ? [] : [`process 1 is ${init.replaceAll('\0', ' ')}`]),
      ...others().map((each) => `process ${each}`)]],
    ['only the system\'s programs are mounted, read-only', own.map((mount) => strange(mount, plan.mark)).filter(Boolean)],
    ['the throwaway folders are its own', ['/rehearsal', '/tmp'].filter((at) => own.filter((mount) => mount.at === at).map((mount) => mount.type + mount.source).join() !== `tmpfs${plan.mark}`)],
    ['no real place of the machine is seen', plan.places.filter(existsSync)],
    ['its root cannot be written', ['/', '/usr/bin', '/opt', '/opt/bin', '/etc'].filter(writable)],
    ['it has no privilege', [
      ...(process.getuid() === 1000 ? [] : [`user ${process.getuid()}`]), ...(status.NoNewPrivs === '1' ? [] : ['new privileges']),
      ...['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].filter((key) => !/^0+$/.test(status[key]))]],
    ['its environment is made from nothing', [
      ...new Set([...Object.keys(process.env), ...Object.keys(ENVIRONMENT)].filter((key) => process.env[key] !== ENVIRONMENT[key])),
      ...readdirSync(ENVIRONMENT.HOME).map((name) => `${ENVIRONMENT.HOME}/${name}`)]],
    ['no session\'s marks are seen', marks()],
    ['every outside program is a stand-in', lines('/opt/stand-ins.txt').filter((name) => {
      const found = [which(name, ENVIRONMENT.PATH), which(name, '/usr/bin'), which(name, '/usr/lib/git-core')];
      return !found[0] || found.some((path) => path && !standIn.equals(readFileSync(path)));
    })],
  ].map(([name, broken]) => ({ name, broken }));
}
/** Ends the run when a condition does not hold. */
export function mustBeClosed(plan) {
  const found = conditions(plan), open = found.filter((each) => each.broken.length);
  if (open.length) throw new Error(`the copy is not closed, and nothing is run in it: ${open.map(({ name, broken }) => `${name} (${broken.slice(0, 5).join('; ')})`).join(', ')}`);
  return found.map((each) => each.name);
}
/**
 * Ends every other process of the copy, so that nothing can change what is compared next; the kernel leaves out only the first
 * process and the caller. OUTSIDE a closed copy the same signal would end every program of this user. So it is given only for
 * a copy that has built its candidate, and only when the copy is closed once more right here; otherwise this throws and gives none.
 */
export function endOthers(plan, built, kill) {
  if (!built) throw new Error('nothing is ended: the copy has built no candidate');
  mustBeClosed(plan);
  try { kill(); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
}
