// A rehearsal of an exact commit in a closed copy, where a session may also take the human's steps (docs/closed-rehearsal.md).
//   node scripts/closed-rehearsal/run.mjs --commit SHA --steps FILE --out NEW_FOLDER [--seconds N]
//   node scripts/closed-rehearsal/run.mjs --commit SHA --check          makes the copy, says whether it is closed, runs nothing
// It is a tool for rehearsals and no part of the installed program. It changes nothing on the machine but NEW_FOLDER, and
// gives no other program a way in: what the copy is made of is this folder as it is committed, and for steps as it is on main.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readSettings } from './settings.mjs';

const here = dirname(fileURLToPath(import.meta.url)), repository = resolve(here, '../..'), TOOLS = ['typescript', '@types/node', 'undici-types'], LOG_LIMIT = 32 * 1024 * 1024;
const NAMESPACES = ['cgroup', 'ipc', 'mnt', 'net', 'pid', 'user', 'uts'];
const UNSHARE = ['--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts', '--cgroup', '--fork', '--kill-child=SIGKILL'];
/** Places of the machine a copy must not see: the home, this checkout, the live database, the runtime folder, the known sockets. */
const PLACES = [homedir(), repository, process.env.SASSATO_DB, join(homedir(), '.local/share/sassato/sassato.db'), `/run/user/${process.getuid?.()}`, '/run/docker.sock', '/var/run/docker.sock',
  '/home', '/root', '/mnt', '/old', '/sys', '/var', '/run', '/etc/ssl', '/etc/ssh'].filter(Boolean);
const stop = (message) => { throw new Error(message); }, sha = (data) => createHash('sha256').update(data).digest('hex');
/** Git on this checkout and on what a hash really names: no other repository from the environment, no replaced object. */
const GIT = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_NO_REPLACE_OBJECTS: '1' };
const git = (...args) => execFileSync('git', ['-C', repository, ...args], { env: GIT, maxBuffer: 256 * 1024 * 1024 }), line = (...args) => git(...args).toString().trim();
const tar = (...args) => execFileSync('tar', ['-cf', '-', ...args], { maxBuffer: 256 * 1024 * 1024 });

/** Each file of a tree with its hash: the copy compares them, since what git archive gives also follows rules of this checkout. */
const filesOf = (tree) => git('ls-tree', '-r', '-z', '--full-tree', tree).toString().split('\0').filter(Boolean).map((entry) => { const [about, path] = entry.split('\t'), [mode, type, hash] = about.split(' '); return { path, mode, type, hash }; });
/** What the copy is made of, in memory: nothing of it is ever a file of the machine. `tool` is the hash of this folder's tree, so what was looked at is what runs. A look alone needs no source. */
function parts(tool, plan, steps) {
  const modules = join(repository, 'node_modules'), mine = join(modules, '.package-lock.json');
  if (line('ls-tree', plan.commit, 'node_modules')) stop('the commit holds a node_modules of its own');
  const lock = JSON.parse(git('cat-file', 'blob', `${plan.commit}:package-lock.json`)).packages, installed = existsSync(mine) ? JSON.parse(readFileSync(mine, 'utf8')).packages : {};
  for (const name of TOOLS) {
    const key = `node_modules/${name}`;
    if (!lock[key]?.integrity || lock[key].integrity !== installed[key]?.integrity) stop(`${name} in ${modules} is not the one the commit locks: run npm ci --ignore-scripts there at that commit`);
  }
  return [git('archive', '--format=tar', plan.commit, ...(plan.check ? ['package.json'] : [])), tar('-C', modules, ...(plan.check ? TOOLS.slice(-1) : TOOLS)),
    git('archive', '--format=tar', tool), JSON.stringify(plan), steps];
}
/** Makes one closed copy and gives what it wrote down. */
async function closedCopy({ tool, commit, settings, steps = '', seconds, check = false }) {
  const mark = `rehearsal-${randomUUID()}`, plan = { commit, tree: line('rev-parse', `${commit}^{tree}`), mark, seconds, check, settings, places: PLACES, toolFiles: filesOf(tool), files: check ? [] : filesOf(commit),
    namespaces: Object.fromEntries(NAMESPACES.map((name) => [name, readlinkSync(`/proc/self/ns/${name}`)])), devices: Object.fromEntries(['/proc', '/dev/pts'].map((path) => [path, statSync(path).dev])) };
  const inputs = parts(tool, plan, steps), node = openSync(realpathSync(process.execPath), 'r');
  const child = spawn('/usr/bin/unshare', [...UNSHARE, '/usr/bin/bash', '--noprofile', '--norc', '-c', git('cat-file', 'blob', `${tool}:enter.sh`).toString()],
    { detached: true, cwd: '/', env: { MARK: mark, SIZE: '1500m' }, stdio: ['pipe', 'pipe', 'pipe', ...inputs.map(() => 'pipe'), node] });
  closeSync(node);
  // A copy that ends early closes its inputs; why it ended is in its log.
  for (const [at, input] of inputs.entries()) { child.stdio[at + 3].on('error', () => {}); child.stdio[at + 3].end(input); }
  child.stdin.on('error', () => {});
  const out = [], log = []; child.stdout.on('data', (part) => out.push(part)); child.stderr.on('data', (part) => log.push(part));
  const late = setTimeout(() => child.kill('SIGKILL'), (seconds + 60) * 1000);
  const exit = await new Promise((done, failed) => { child.on('error', failed); child.on('close', (code, signal) => done(code ?? signal)); });
  clearTimeout(late); child.stdin.destroy();
  let report;
  try { report = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { report = { rehearsal: true, commit, tree: plan.tree, closed: [], steps: [], failed: 'the copy ended without a report' }; }
  if (report.failed !== null && typeof report.failed !== 'string') report.failed = 'the report does not say that it passed';
  if (exit !== 0) report.failed ??= `the copy ended with ${exit}`;
  if (Buffer.concat(log).length >= LOG_LIMIT) report.failed ??= 'the log is longer than what is kept of it';
  return { exit, report, log: Buffer.concat(log).toString('utf8') };
}

async function main() {
  const { values } = parseArgs({ options: { commit: { type: 'string' }, steps: { type: 'string' }, out: { type: 'string' }, seconds: { type: 'string', default: '600' }, check: { type: 'boolean', default: false } } });
  const seconds = Number(values.seconds), { commit, check } = values;
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') || line('cat-file', '-t', commit) !== 'commit') stop('--commit takes the whole hash of a commit');
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) stop('--seconds takes 1 to 3600');
  const folder = 'scripts/closed-rehearsal', tool = line('rev-parse', '--verify', `HEAD:${folder}`);
  if (check) {
    const { report, log } = await closedCopy({ tool, commit, seconds, check });
    console.log(report.failed !== null ? `FAILED: ${report.failed}\n${log}` : `closed:\n- ${report.closed.join('\n- ')}`); process.exitCode = report.failed === null ? 0 : 1; return;
  }
  if (!values.steps || !values.out) stop('--steps FILE and --out NEW_FOLDER, or --check');
  const out = resolve(values.out), steps = readFileSync(values.steps);
  if (existsSync(out)) stop(`${out} is there already: a rehearsal never writes over an earlier one`);
  if (steps.length > 256 * 1024 || steps.includes(0)) stop('the steps are one text file of at most 256 kB');
  // The human's steps run only in the copy that was read: this folder as main has it, with no change of its own.
  if (line('status', '--porcelain', '--ignored', '--', folder) || tool !== line('rev-parse', '--verify', `refs/remotes/origin/main:${folder}`)) stop(`${folder} here is not the one on origin/main: a rehearsal runs only with the tool that was read and merged`);
  const settings = readSettings(), live = settings.configurationFingerprint, { exit, report, log } = await closedCopy({ tool, commit, settings, steps, seconds });
  Object.assign(report, { liveFingerprint: live, stepsSha256: sha(steps), tool, exit });
  try { if (JSON.stringify(readSettings()) !== JSON.stringify(settings)) report.failed ??= 'the workspace\'s settings changed during the rehearsal: run it again'; } catch (error) { report.failed ??= `the workspace's settings could not be read again: ${error.message}`; }
  mkdirSync(out, { recursive: true });
  for (const [name, data] of [['rehearsal.json', `${JSON.stringify(report, null, 1)}\n`], ['rehearsal.log', log], ['steps.mjs', steps]]) writeFileSync(join(out, name), data, { flag: 'wx' });
  console.log([`commit ${report.commit} tree ${report.tree} build ${report.build}`, `settings ${live}, in the copy ${report.configurationFingerprint}`,
    ...report.steps.map((step) => step.check ? `check: ${step.check}` : `${step.command} (exit ${step.exit})`),
    `not covered: ${report.uncovered?.length ? report.uncovered.join('; ') : 'nothing named by the steps'}`, report.failed !== null ? `FAILED: ${report.failed}` : 'all as expected', `kept in ${out}`].join('\n'));
  process.exitCode = report.failed === null ? 0 : 1;
}
main().catch((error) => { console.error(`closed rehearsal: ${error.message}`); process.exitCode = 2; });
