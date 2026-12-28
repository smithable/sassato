// A service started through a symlink keeps the old JS after an atomic install.
// Resolving argv again is necessary, but it cannot say what that process loaded.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processIdentity } from './coordination.js';
import { check } from './errors.js';
import { coordinationIdentity, INSTALL_BUILD, INSTALL_COMMIT } from './standing-install-identity.js';
import type { Store } from './storage.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'bin/sassato.js');
export const supervisorUnit = 'sassato-supervisor.service';
export const installFence = (s: Store): string => realpathSync(s.path) + '.supervisor-install';
export const fenced = (s: Store): boolean => !!lstatSync(installFence(s), { throwIfNoEntry: false });
const receipt = (s: Store, pid: number): string => realpathSync(s.path) + '.supervisor-' + pid;
const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

export function readRelease(dir: string) {
  const dist = join(dir, 'dist');
  const info = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
  const marker = join(dir, 'INSTALLED_COMMIT');
  const commit = lstatSync(marker, { throwIfNoEntry: false }) ? readFileSync(marker, 'utf8').trim() : null;
  check((commit === null || INSTALL_COMMIT.test(commit)) && typeof info.build === 'string' && INSTALL_BUILD.test(info.build),
    'Supervisor release metadata is invalid', 4);
  for (const file of ['supervised-bootstrap.js', 'supervisor-unit-bootstrap.js']) {
    const path = join(dist, file);
    check(realpathSync(path) === path && sha(path) === info.bootstrap?.[file], 'Supervisor bootstrap differs from the built release', 4);
  }
  return { root: dir, commit, build: info.build as string, bootstrap: info.bootstrap };
}

type Release = ReturnType<typeof readRelease>;
const matches = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
export const installedRelease = (): boolean => !!lstatSync(join(root, 'INSTALLED_COMMIT'), { throwIfNoEntry: false });
const entry = (path: string): boolean => realpathSync(path) === cli && realpathSync(cli) === cli &&
  (!installedRelease() || realpathSync(join(dirname(process.execPath), 'sassato')) === cli);
const mismatch = 'Restart the supervisor on the installed build and verify both bootstraps before starting workers';
const proof = (s: Store, pid: number, start: string, role: string, release: Release) =>
  ({ pid, start, role, workspace: s.workspace, db: coordinationIdentity(s.path), release });
const running = new WeakMap<Store, { release: Release; path: string }>();

export function publishRecord(file: string, value: unknown, exclusive = false): void {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp,'wx',0o600);
  try {
    try { writeFileSync(fd,JSON.stringify(value)); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (exclusive) linkSync(tmp,file);
    else renameSync(tmp,file);
  } finally { if (lstatSync(tmp,{throwIfNoEntry:false})) unlinkSync(tmp); }
}

// Unlike the process receipt this persists across ordinary reboots, only for the
// verified installation and database. A new service cannot certify itself.
const verified = (s: Store) => realpathSync(s.path) + '.supervisor-verified';
const stamp = (s: Store, role: string, release: Release) =>
  ({ role, workspace:s.workspace, db:coordinationIdentity(s.path), release });

export function recordVerification(s: Store, role: string, release: Release): void {
  check(fenced(s) && release.commit, 'Verification requires a pending installed build', 4);
  publishRecord(verified(s), stamp(s,role,release));
}

export function awaitingVerification(s: Store, role: string, release = readRelease(root)): boolean {
  if (fenced(s)) return true;
  if (!release.commit) return false;
  try {
    const file = verified(s), stat = lstatSync(file);
    return !stat.isFile() || stat.uid !== process.getuid?.() || !!(stat.mode & 0o077) || stat.size > 8192 ||
      !matches(JSON.parse(readFileSync(file,'utf8')), stamp(s,role,release));
  } catch { return true; }
}

/** One receipt per process, never an authorization. A PID reused after a crash must match boot and start ticks too. */
export function publishRelease(s: Store, path: string, loadedBuild: string | undefined): () => void {
  const release = readRelease(root), start = processIdentity(process.pid);
  check(start && loadedBuild === release.build && entry(path), mismatch, 4);
  const file = receipt(s, process.pid);
  publishRecord(file, proof(s, process.pid, start, s.requireActor(), release));
  running.set(s, { release, path });
  return () => { running.delete(s); unlinkSync(file); };
}

/** The process itself checks at every admission, even after a manual hold clear or an expired hold. */
export function releaseWait(s: Store): string | undefined {
  const current = running.get(s);
  try {
    if (current ? awaitingVerification(s,s.requireActor(),current.release) : fenced(s))
      return 'Supervisor post-install verification is pending';
    if (current && (!entry(current.path) || !matches(current.release, readRelease(root)))) return mismatch;
  } catch { return mismatch; }
}

/** Called by a separate reader after checking the unit, command line and process identity. */
export function verifyRelease(s: Store, pid: number, start: string, role: string, executable: string): Release {
  const file = receipt(s, pid), stat = lstatSync(file, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.size < 8192 && stat.uid === process.getuid?.() && !(stat.mode & 0o077), mismatch, 4);
  const release = readRelease(root);
  check(entry(executable) && matches(JSON.parse(readFileSync(file, 'utf8')), proof(s, pid, start, role, release))
    && processIdentity(pid) === start, mismatch, 4);
  return release;
}
