// A rehearsal of an exact commit in a closed copy, where a session may also take the human's steps (docs/closed-rehearsal.md).
//   node scripts/closed-rehearsal/run.mjs --commit SHA --steps FILE --out NEW_FOLDER [--seconds N]
//   node scripts/closed-rehearsal/run.mjs --commit SHA --check          makes the copy, says whether it is closed, runs nothing
// It is a tool for rehearsals and no part of the installed program. It changes nothing on the machine but NEW_FOLDER.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url)), repository = resolve(here, '../..');
const NAMESPACES = ['cgroup', 'ipc', 'mnt', 'net', 'pid', 'user', 'uts'], TOOLS = ['typescript', '@types/node', 'undici-types'];
export const UNSHARE = ['--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts', '--cgroup', '--fork', '--kill-child=SIGKILL'];
export const ENTER = readFileSync(join(here, 'enter.sh'), 'utf8');
/** The settings a copy may know. A name that is not here stops the run until it has been read and added. */
const SETTINGS = ['default_human', 'orchestrator', 'human_relays', 'open_work_roles', 'named_roles', 'placement_roles', 'placement_start_roles',
  'supervised_roles', 'replace_roles', 'actuate_roles', 'real_roles', 'finish_roles', 'restart_roles', 'guard_relays', 'said_relays', 'advisor', 'checks',
  'close_confirmers', 'workers', 'workers_names', 'roles'];
const ROLE = ['name', 'kind', 'provider', 'model', 'reasoning_effort', 'sandbox_mode', 'approval_policy', 'permission_mode', 'viewer'], POLICY = ['worker_roles', 'maximum_workers'];
const stop = (message) => { throw new Error(message); }, sha = (data) => createHash('sha256').update(data).digest('hex');

/** Names, models, numbers and switches only: a sentence, a path, an address or a key is no setting a copy takes. */
export function checkSettings({ workspace, config, configurationFingerprint, policy, handover_askers, ...more }) {
  const extra = [...Object.keys(more), ...Object.keys(config).filter((key) => !SETTINGS.includes(key)), ...Object.keys(policy).filter((key) => !POLICY.includes(key)),
    ...config.roles.flatMap((role) => Object.keys(role).filter((key) => !ROLE.includes(key)))];
  if (extra.length) stop(`not on the list of settings a copy may know: ${[...new Set(extra)].join(', ')}`);
  (function walk(value, at) {
    if (Array.isArray(value)) value.forEach((each) => walk(each, at));
    else if (value && typeof value === 'object') for (const [key, each] of Object.entries(value)) { walk(key, at); walk(each, `${at}.${key}`); }
    else if (typeof value === 'string' && !/^[A-Za-z0-9][\w.*:-]{0,63}$/.test(value)) stop(`${at} holds more than a name`);
  })({ workspace, config, policy, handover_askers }, 'settings');
  if (!/^[0-9a-f]{64}$/.test(configurationFingerprint)) stop('the settings have no fingerprint');
}
/** The workspace's settings by the installed program's own commands, which only read. */
export function readSettings(sassato = (...args) => JSON.parse(execFileSync('sassato', [...args, '--json'], { encoding: 'utf8', timeout: 60_000 }))) {
  const { worker_roles, maximum_workers } = sassato('supervise', 'policy'), { handover_askers = [] } = sassato('workspace', 'settings');
  const settings = { ...sassato('grant', 'install-config'), policy: { worker_roles, maximum_workers }, handover_askers };
  checkSettings(settings);
  return settings;
}
/** What the copy is made of: three tar archives, open for reading, whose folder is gone before the copy starts. A look alone needs no source. */
function archives(commit, plan, steps) {
  const folder = mkdtempSync(join(tmpdir(), 'closed-rehearsal-')), at = (name) => join(folder, name), tar = (name, ...args) => execFileSync('tar', ['-cf', at(name), ...args]);
  try {
    execFileSync('git', ['-C', repository, 'archive', '--format=tar', '-o', at('source'), commit, ...(plan.check ? ['package.json'] : [])]);
    const modules = join(repository, 'node_modules'), mine = join(modules, '.package-lock.json');
    const lock = JSON.parse(execFileSync('git', ['-C', repository, 'show', `${commit}:package-lock.json`], { encoding: 'utf8' })).packages, installed = existsSync(mine) ? JSON.parse(readFileSync(mine, 'utf8')).packages : {};
    for (const name of TOOLS) {
      const key = `node_modules/${name}`;
      if (!lock[key]?.integrity || lock[key].integrity !== installed[key]?.integrity) stop(`${name} in ${modules} is not the one the commit locks: run npm ci --ignore-scripts there at that commit`);
    }
    tar('tools', '-C', modules, ...(plan.check ? TOOLS.slice(-1) : TOOLS));
    writeFileSync(at('plan.json'), JSON.stringify(plan));
    if (steps) writeFileSync(at('steps.mjs'), steps);
    tar('kit', '-C', here, ...readdirSync(here).filter((name) => /\.(?:mjs|py|txt)$/.test(name) && name !== 'run.mjs'), '-C', folder, 'plan.json', ...(steps ? ['steps.mjs'] : []));
    return ['source', 'tools', 'kit'].map((name) => openSync(at(name), 'r'));
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
/** Places of the machine a copy must not see: the home, this checkout, the live database, the runtime folder, the known sockets. */
const realPlaces = () => [homedir(), repository, process.env.SASSATO_DB, join(homedir(), '.local/share/sassato/sassato.db'), `/run/user/${process.getuid()}`, '/run/docker.sock', '/var/run/docker.sock',
  '/home', '/root', '/mnt', '/old', '/sys', '/var', '/run', '/etc/ssl', '/etc/ssh'].filter(Boolean);

/** Makes one closed copy and gives what it wrote down. A test gives its own `enter`, `unshare` or `env`, to break one condition. */
export async function closedCopy({ commit = 'HEAD', settings, steps, seconds = 600, check = false, enter = ENTER, unshare = UNSHARE, env = {}, started }) {
  const git = (ref) => execFileSync('git', ['-C', repository, 'rev-parse', '--verify', ref], { encoding: 'utf8' }).trim(), mark = `rehearsal-${randomUUID()}`;
  const plan = { commit: git(`${commit}^{commit}`), tree: git(`${commit}^{tree}`), mark, seconds, check, settings, places: realPlaces(),
    namespaces: Object.fromEntries(NAMESPACES.map((name) => [name, readlinkSync(`/proc/self/ns/${name}`)])) };
  const inputs = archives(plan.commit, plan, steps);
  const child = spawn('/usr/bin/unshare', [...unshare, '/usr/bin/bash', '--noprofile', '--norc', '-c', enter], { detached: true, cwd: '/', stdio: ['pipe', 'pipe', 'pipe', ...inputs],
    env: { NODE: realpathSync(process.execPath), MARK: mark, SIZE: '1500m', ...env } });
  inputs.forEach((input) => closeSync(input));
  child.stdin.on('error', () => {});
  const out = [], log = []; child.stdout.on('data', (part) => out.push(part)); child.stderr.on('data', (part) => log.push(part)); started?.(child);
  const late = setTimeout(() => child.kill('SIGKILL'), (seconds + 60) * 1000);
  const exit = await new Promise((done, failed) => { child.on('error', failed); child.on('close', (code, signal) => done(code ?? signal)); });
  clearTimeout(late); child.stdin.destroy();
  let report;
  try { report = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { report = { rehearsal: true, commit: plan.commit, tree: plan.tree, closed: [], steps: [], failed: 'the copy ended without a report' }; }
  return { exit, report, log: Buffer.concat(log).toString('utf8') };
}

async function main() {
  const { values } = parseArgs({ options: { commit: { type: 'string' }, steps: { type: 'string' }, out: { type: 'string' }, seconds: { type: 'string', default: '600' }, check: { type: 'boolean', default: false } } });
  const seconds = Number(values.seconds), { commit, check } = values;
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) stop('--commit takes the whole commit hash');
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) stop('--seconds takes 1 to 3600');
  if (check) {
    const { exit, report, log } = await closedCopy({ commit, seconds, check });
    console.log(report.failed ? `FAILED: ${report.failed}\n${log}` : `closed:\n- ${report.closed.join('\n- ')}`); process.exitCode = exit === 0 && !report.failed ? 0 : 1; return;
  }
  if (!values.steps || !values.out) stop('--steps FILE and --out NEW_FOLDER, or --check');
  const out = resolve(values.out), steps = readFileSync(values.steps);
  if (existsSync(out)) stop(`${out} is there already: a rehearsal never writes over an earlier one`);
  if (steps.length > 256 * 1024 || steps.includes(0)) stop('the steps are one text file of at most 256 kB');
  const settings = readSettings(), live = settings.configurationFingerprint, facility = readdirSync(here).sort().map((name) => `${name} ${sha(readFileSync(join(here, name)))}`).join('\n');
  const { exit, report, log } = await closedCopy({ commit, settings, steps, seconds });
  Object.assign(report, { liveFingerprint: live, stepsSha256: sha(steps), facilitySha256: sha(facility), exit });
  if (readSettings().configurationFingerprint !== live) report.failed ??= 'the workspace\'s settings changed during the rehearsal: run it again';
  mkdirSync(out, { recursive: true });
  for (const [name, data] of [['rehearsal.json', `${JSON.stringify(report, null, 1)}\n`], ['rehearsal.log', log], ['steps.mjs', steps]]) writeFileSync(join(out, name), data, { flag: 'wx' });
  console.log([`commit ${report.commit} tree ${report.tree} build ${report.build}`, `settings ${live}, in the copy ${report.configurationFingerprint}`,
    ...report.steps.map((step) => step.check ? `check: ${step.check}` : `${step.command} (exit ${step.exit})`),
    `not covered: ${report.uncovered?.length ? report.uncovered.join('; ') : 'nothing named by the steps'}`, report.failed ? `FAILED: ${report.failed}` : 'all as expected', `kept in ${out}`].join('\n'));
  process.exitCode = exit === 0 && !report.failed ? 0 : 1;
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(`closed rehearsal: ${error.message}`); process.exitCode = 2; });
