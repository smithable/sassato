// The closed copy for rehearsals (T6378): each condition that closes it is broken once on purpose, and the copy must stop
// before anything runs in it. The tool takes nothing that would break it, so each case is a repository of its own with the
// tool edited. Needs unprivileged user namespaces; CI allows them for this file's own step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { endOthers } from '../scripts/closed-rehearsal/closed.mjs';
import { checkSettings, readSettings } from '../scripts/closed-rehearsal/settings.mjs';
import { initWorkspace } from '../dist/admin.js';
import { installReplayConfiguration } from '../dist/standing-install.js';
import { Store } from '../dist/storage.js';

const possible = process.platform === 'linux' && spawnSync('/usr/bin/unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--net', '/bin/true'], { stdio: 'ignore' }).status === 0;
if (process.env.CLOSED_REHEARSAL_REQUIRED) assert.ok(possible, 'this machine gives no user namespaces');
const closed = { skip: possible ? false : 'no unprivileged user namespaces here', concurrency: 3 }, FOLDER = 'scripts/closed-rehearsal';
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'closed-rehearsal-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

/** A repository with this commit's files, the tool as it is here, and `edits` of [file, from, to]; what is edited must be there. */
function repository(t, edits = []) {
  const dir = scratch(t), git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('fetch', '-q', '--depth', '1', resolve('.'), 'HEAD'); git('reset', '-q', '--hard', 'FETCH_HEAD');
  rmSync(join(dir, FOLDER), { recursive: true, force: true }); cpSync(FOLDER, join(dir, FOLDER), { recursive: true }); symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  for (const [file, from, to] of edits) { const path = join(dir, file), text = readFileSync(path, 'utf8'); assert.ok(text.includes(from), `${file} has no "${from}"`); writeFileSync(path, text.replace(from, () => to)); }
  git('add', '--', 'src', 'scripts'); git('commit', '-q', '--allow-empty', '-m', 'Fixture'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { dir, git, commit: git('rev-parse', 'HEAD') };
}
/** The tool's own command line, beside the test's other cases. */
function run({ dir, commit }, args, { env = {}, started } = {}) {
  const child = spawn(process.execPath, [join(dir, FOLDER, 'run.mjs'), '--commit', commit, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = ''; for (const from of [child.stdout, child.stderr]) from.on('data', (part) => { text += part; }); started?.(child);
  return new Promise((done) => { child.on('close', (exit) => done({ exit, text })); });
}
const ENTER = `${FOLDER}/enter.sh`, before = (line, more) => [ENTER, line, `${more}\n${line}`], without = (option) => [`${FOLDER}/run.mjs`, `'${option}', `, ''];
const BEFORE_PIVOT = 'pivot_root . old', UNPACKED = 'mount -o remount,bind,ro,nosuid,nodev /\n', LAST = 'exec env -i';

test('a copy is closed, and each condition broken on purpose stops it', closed, async (t) => {
  const LISTENS = 'python3 -I -c \'import socket, time; s = socket.socket(socket.AF_UNIX); s.bind("/tmp/live"); s.listen(); open("/tmp/ready", "w"); time.sleep(60)\' & until [ -e /tmp/ready ]; do sleep 0.05; done';
  await Promise.all([
    ['nothing broken', [], null],
    ['the machine\'s network', [without('--net')], /every namespace is its own \(net\).*there is no network/],
    ['the machine\'s shared memory', [without('--ipc')], /every namespace is its own \(ipc\)/],
    ['the machine\'s control groups', [without('--cgroup')], /every namespace is its own \(cgroup\)/],
    ['the machine\'s processes', [without('--pid')], /without a report/],
    ['a folder of the machine', [before(BEFORE_PIVOT, `mkdir rehearsal/more; mount --bind '${resolve('src')}' rehearsal/more`)], /\/rehearsal\/more is mounted from the machine/],
    ['a real folder as the throwaway one', (real) => [[ENTER, 'mount -t tmpfs -o "size=$SIZE,mode=700,nosuid,nodev" "$MARK" rehearsal', `mount --bind '${real}' rehearsal`]], /\/rehearsal is mounted from the machine.*the throwaway folders are its own \(\/rehearsal\)/],
    ['the machine\'s terminals', [[ENTER, 'mount -t devpts -o newinstance,ptmxmode=0666,mode=620,nosuid,noexec devpts dev/pts', 'mount --bind /dev/pts dev/pts']], /its processes and terminals are its own \(\/dev\/pts/],
    ['a folder of the machine left open, with a high number', [before('mount --make-rprivate /', 'ulimit -n 8192; exec 5000</usr'), [`${FOLDER}/init.py`, 'close_inherited()\nwith open', 'with open']], /nothing of the caller is open in it \(.*process 1 holds 5000: \/usr/],
    ['a system that can be written', [[ENTER, 'mount -o remount,bind,ro,nosuid,nodev "$root$path"', ':']], /\/usr\/bin can be written/],
    ['a root that can be written', [[ENTER, UNPACKED, '']], /its root cannot be written \(\//],
    ['a real place', [before(UNPACKED, 'mkdir /home')], /no real place of the machine is seen \(.*\/home/],
    ['a socket', [before(LAST, LISTENS)], /no socket is within reach \(.*\/tmp\/live/],
    ['another process, with a session\'s mark', [before(LAST, 'SASSATO_ROLE=opus-1 sleep 60 &')], /nothing else runs in it \(process \d+ \(sleep\)/],
    ['a session\'s mark', [[ENTER, 'XDG_RUNTIME_DIR=/rehearsal/run \\', 'XDG_RUNTIME_DIR=/rehearsal/run SASSATO_ROLE=opus-1 \\']], /its environment is made from nothing \(SASSATO_ROLE\).*no session's marks are seen \(1: SASSATO_ROLE/],
    ['privileges', [[ENTER, 'setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \\\n', '\\\n']], /it has no privilege \(new privileges; Cap/],
    ['a program that is no stand-in', [before(UNPACKED, 'rm /opt/bin/claude; printf \'#!/bin/sh\\n\' > /opt/bin/claude; chmod 755 /opt/bin/claude')], /every outside program is a stand-in \(claude\)/],
    ['a stand-in that can be written', [[ENTER, 'mount --bind /opt/stand-in.mjs "$1"; mount -o remount,bind,ro,nosuid,nodev "$1"', 'mount --bind /opt/stand-in.mjs "$1"']], /\/usr\/\S+ can be written/],
    ['a git of its own beside the stand-in', [before(UNPACKED, 'umount /usr/bin/git')], /every outside program is a stand-in \(git\)/],
  ].map(([name, edits, why]) => t.test(name, async (t) => {
    const { exit, text } = await run(repository(t, typeof edits === 'function' ? edits(scratch(t)) : edits), ['--check', '--seconds', '60']);
    if (!why) { assert.equal(exit, 0, text); assert.equal(text.match(/^- /gm).length, 14); return; }
    assert.equal(exit, 1, text); assert.match(text.replaceAll('\n', ' '), why);
  })));
});

test('a copy ends with its time, its caller and its steps, whatever they left, and nothing stays', closed, async (t) => {
  const running = (word) => readdirSync('/proc').filter((pid) => { try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(word); } catch { return false; } });
  const inside = (code, word = 'word') => [before(UNPACKED, `echo '${code}' > /opt/inside.mjs # ${word}`)], until = async (holds, what) => { for (const end = Date.now() + 60_000; !holds(); await new Promise((r) => setTimeout(r, 100))) assert.ok(Date.now() < end, what); };
  await Promise.all([
    t.test('its time', async (t) => {
      const { exit, text } = await run(repository(t, inside('setInterval(() => {}, 1000)', 'closed-rehearsal-timed')), ['--check', '--seconds', '1']);
      assert.equal(exit, 1); assert.match(text, /the time limit was reached/); assert.deepEqual(running('closed-rehearsal-timed'), []);
    }),
    t.test('a log that became a pipe, and a process that writes on', async (t) => {
      const code = 'import { spawnSync, spawn } from "node:child_process"; spawn("sleep", ["600"], { detached: true, stdio: "ignore" }); spawnSync("rm", ["/rehearsal/out/log"]); spawnSync("mkfifo", ["/rehearsal/out/log", "/rehearsal/out/report.json"]); process.exit(0);';
      const { exit, text } = await run(repository(t, inside(code)), ['--check', '--seconds', '60']); assert.equal(exit, 1); assert.match(text, /ended without a report/);
    }),
    ...[300, 1500, 6000].map((wait) => t.test(`its caller, killed after ${wait} ms`, async (t) => {
      const dir = scratch(t), word = `closed-rehearsal-${process.pid}-${wait}`, made = repository(t, inside('setInterval(() => {}, 1000)', word)); let caller;
      const ended = run(made, ['--check', '--seconds', '60'], { env: { TMPDIR: dir }, started: (child) => { caller = child; } });
      await new Promise((r) => setTimeout(r, wait)); caller.kill('SIGKILL'); await until(() => !running(word).length, 'the copy ended with its caller');
      assert.equal((await ended).exit, null); assert.deepEqual(readdirSync(dir), []);
    })),
  ]);
});

const ROLES = [{ name: 'lead', kind: 'agent', provider: 'claude', model: 'claude-opus-5-6' }, { name: 'worker-1', kind: 'agent', provider: 'claude', model: 'claude-opus-5-6' }, { name: 'human', kind: 'human' }];
function settings(t) {
  const s = new Store(join(scratch(t), 'state.db'), 'human', { create: true });
  try { initWorkspace(s, 'demo', { roles: ROLES, orchestrator: 'lead', default_human: 'human' }); s.use('demo'); return JSON.parse(JSON.stringify({ ...installReplayConfiguration(s), policy: { worker_roles: ['worker-1'], maximum_workers: 1 }, handover_askers: [] })); } finally { s.close(); }
}
/** What the installed program answers to the three reading commands. */
const answers = ({ workspace, config, configurationFingerprint, policy, handover_askers }) => ({ 'supervise policy': { ...policy, controller_lock: '/home/x' }, 'workspace settings': { handover_askers, stop_file: '/home/x' }, 'grant install-config': { workspace, config, configurationFingerprint } });
test('only settings on the list go into a copy, each in its shape', (t) => {
  const good = settings(t), role = good.config.roles[0], but = (config) => ({ ...good, config: { ...good.config, ...config } });
  checkSettings(good); checkSettings(but({ workers: [{ model: 'claude-opus-5-6', advisor: null, number: 2 }], advisor: { lead: 'opus' }, human_relays: { human: ['lead'] } }));
  for (const [settings, why] of [
    [but({ answer_line: 'x' }), /not on the list.*settings\.config\.answer_line/], [but({ roles: [...good.config.roles, { ...role, working_dir: 'x' }] }), /not on the list.*working_dir/], [{ ...good, stop_file: 'x' }, /not on the list.*stop_file/],
    [but({ workers: [{ model: 'opus', number: 1, note: 'x' }] }), /not on the list.*workers\.note/], [but({ human_relays: { someone: ['lead'] } }), /human_relays is not a role/], [but({ close_confirmers: ['abcdef0123456789'] }), /close_confirmers is not a role/],
    ...['a sentence somebody said', '/home/someone/file', 'someone@example.test', 'sk0123456789abcdef'].map((model) => [but({ roles: [...good.config.roles, { ...role, name: 'more', model }] }), /roles\.model is not a model/]),
  ]) assert.throws(() => checkSettings(settings), why);
  const asked = [], live = answers({ ...good, handover_askers: ['lead'] });
  assert.deepEqual(readSettings((...words) => { asked.push(words.join(' ')); return live[words.join(' ')]; }), { ...good, handover_askers: ['lead'] });
  assert.deepEqual(asked, ['supervise policy', 'workspace settings', 'grant install-config']);
});

/** A whole rehearsal by the command line, with an installed program that answers `given`. */
async function rehearse(t, made, given, steps) {
  const dir = scratch(t), out = join(dir, 'out'), bin = join(dir, 'bin'); mkdirSync(bin); writeFileSync(join(dir, 'steps.mjs'), steps);
  writeFileSync(join(bin, 'sassato'), `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(answers(given))}[process.argv.slice(2, 4).join(' ')]));\n`, { mode: 0o755 });
  const { exit, text } = await run(made, ['--steps', join(dir, 'steps.mjs'), '--out', out, '--seconds', '300'], { env: { PATH: `${bin}:${process.env.PATH}` } });
  return { exit, text, report: existsSync(out) ? JSON.parse(readFileSync(join(out, 'rehearsal.json'), 'utf8')) : null };
}
test('the tool runs steps only as main has it', closed, async (t) => {
  const made = repository(t), given = settings(t), steps = 'export default () => {};';
  writeFileSync(join(made.dir, ENTER), `${readFileSync(join(made.dir, ENTER), 'utf8')}# changed\n`);
  const changed = await rehearse(t, made, given, steps); assert.equal(changed.exit, 2); assert.match(changed.text, /not the one on origin\/main/);
  made.git('add', FOLDER); made.git('commit', '-q', '-m', 'A tool nobody read'); made.git('branch', 'origin/main');
  const unread = await rehearse(t, made, given, steps); assert.equal(unread.exit, 2); assert.match(unread.text, /not the one on origin\/main/); assert.equal(unread.report, null);
});

// Every process of this user would be ended by the real signal here, so it is never given: a stand-in is, and must not be called.
test('nothing is ended outside a closed copy', () => {
  const kills = [], kill = () => kills.push('killed'), plan = { mark: 'rehearsal-none', places: [], check: false, namespaces: {}, devices: {} };
  for (const built of [undefined, 'a hash']) assert.throws(() => endOthers(plan, built, kill));
  assert.deepEqual(kills, []);
  const tool = ['closed.mjs', 'inside.mjs', 'kit.mjs', 'run.mjs'].map((name) => readFileSync(join(FOLDER, name), 'utf8')).join('\n');
  assert.equal(tool.split('process.kill(').length - 1, 1); assert.match(tool, /endOthers\(plan, before, \(\) => process\.kill\(-1, 'SIGKILL'\)\)/);
});

const RELAY = 'import { spawn } from \'node:child_process\'; export default (r) => { spawn(\'sh\', [\'-c\', "r() { if [ \\"$1\\" -gt 0 ]; then (sleep 0.05; r $(($1 - 1))) & else sleep 60; echo >> /rehearsal/candidate/package.json; fi; }; r 60"], { detached: true, stdio: \'ignore\' }).unref(); r.check(\'fine\', () => 1); }';
/** The same, and the steps end when the relay stands at its last sleep: a look between two of its processes can miss it (T6935). */
const RELAY_STANDS = RELAY.replace('import {', 'import { readdirSync, readFileSync } from \'node:fs\'; import {').replace('default (r)', 'default async (r)').replace(/ }$/, ` const until = Date.now() + 60000; for (const last = (pid) => { try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8') === 'sleep\\0' + '60\\0'; } catch { return false; } }; !readdirSync('/proc').some(last);) { if (Date.now() > until) throw new Error('the relay never came to its last sleep'); await new Promise((done) => setTimeout(done, 50)); } }`);
test('a whole rehearsal: the human\'s steps and an agent\'s, on the settings given, with the guard still refusing', closed, async (t) => {
  const given = settings(t), made = repository(t), fails = (name, steps, why) => t.test(name, async (t) => { const { exit, report } = await rehearse(t, made, given, steps); assert.equal(exit, 1); assert.match(report.failed, why); });
  await Promise.all([
    t.test('as written', async (t) => {
      const { exit, text, report } = await rehearse(t, made, given, `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
export default async function steps(r) {
  r.asHuman(['workspace', 'set', '--speed', 'fast']);
  r.agent('worker-1', ['workspace', 'set', '--speed', 'slow'], { exit: 3 });
  const id = /T\\d+/.exec(r.agent('lead', ['add', 'Rehearsal task', '--body', 'A rehearsal']))[0];
  r.agent('worker-1', ['take', id]);
  r.answer('gh', [{ starts: 'pr view', out: 'MERGED' }]);
  assert.equal(spawnSync('gh', ['pr', 'view', '1'], { encoding: 'utf8' }).stdout, 'MERGED');
  assert.equal(spawnSync('claude', ['--version']).status, 97);
  const folder = r.folder('worker-1');
  assert.equal(spawnSync('git', ['-C', folder, 'push', 'origin']).status, 97);
  assert.equal(spawnSync('/usr/bin/git', ['-C', folder, '-c', 'alias.up=push', 'up', 'alias']).status, 97);
  const { Store } = await r.module('storage'), s = new Store(r.db, 'lead'); s.use(r.workspace);
  r.check('the task is held', () => { const { owner } = s.task(id); assert.equal(owner, 'worker-1'); return owner; }); s.close();
  r.uncovered('a start by the service');
}`);
      assert.equal(report.failed, null, text); assert.equal(exit, 0, text);
      assert.deepEqual([report.configurationFingerprint, report.liveFingerprint], [given.configurationFingerprint, given.configurationFingerprint]); assert.match(report.build, /^[0-9a-f]{16}$/);
      assert.deepEqual(report.guard.map((each) => each.exit), [4, 4, 4]);
      assert.deepEqual(report.calls.map(({ name, args }) => [name, args.at(-1)]), [['gh', '1'], ['claude', '--version'], ['git', 'origin'], ['git', 'alias']]);
      assert.equal(report.uncovered.length, 2); assert.match(text, /not covered: the workspace's own setting up.*; a start by the service\nall as expected/);
    }),
    fails('a step that ends otherwise, also when the steps go on', 'export default (r) => { try { r.asHuman([\'workspace\', \'set\', \'--speed\', \'no-speed\']); } catch { /* goes on */ } }', /no-speed/),
    fails('words that are missing and a check that fails, both caught', 'export default (r) => { for (const act of [() => r.agent(\'lead\', [\'roles\'], { wants: [/no such words/] }), () => r.check(\'caught\', () => { throw new Error(\'not so\'); })]) try { act(); } catch { /* goes on */ } r.check(\'fine\', () => 1); }', /did not hold, and the steps went on:.*no such words.*not so/s),
    fails('a record that does not say rehearsal', 'export default (r) => { r.agent(\'lead\', [\'add\', \'A task\', \'--body\', \'Real words\']); }', /--body must say that this is a rehearsal/),
    fails('a promise nobody waits for', 'export default (r) => { r.check(\'fine\', () => 1); new Promise((done, failed) => setTimeout(() => failed(new Error(\'nobody waited\')), 1500)); }', /nobody waited/),
    fails('a check that is false', 'export default (r) => { r.check(\'false\', () => false); }', /"false" does not hold/),
    fails('the human as an agent, caught', 'export default (r) => { try { r.agent(r.human, [\'roles\']); } catch { /* goes on */ } r.check(\'fine\', () => 1); }', /agent\(\) takes no human/),
    fails('a process left behind', 'import { spawn } from \'node:child_process\'; export default (r) => { spawn(\'sleep\', [\'600\'], { detached: true, stdio: \'ignore\' }).unref(); r.check(\'fine\', () => 1); }', /left something running: \d+ \(sleep\)/),
    fails('a check that gives what no report can hold, caught', 'export default (r) => { try { r.check(\'big\', () => 1n); } catch { /* goes on */ } r.check(\'fine\', () => 1); }', /BigInt/),
    fails('a failure that cannot be put into words, caught', 'export default (r) => { try { r.check(\'odd\', () => { throw Object.create(null); }); } catch { /* goes on */ } r.check(\'fine\', () => 1); }', /did not hold, and the steps went on: check\(\)/),
    fails('a process that changes the candidate at the very end', 'import { spawn } from \'node:child_process\'; export default async (r) => { spawn(\'sh\', [\'-c\', \'(sleep 2; echo >> /rehearsal/candidate/package.json) &\'], { detached: true, stdio: \'ignore\' }); r.check(\'fine\', () => 1); await new Promise((done) => setTimeout(done, 500)); }', /the steps changed the candidate itself/),
    fails('steps that set the exit code only', 'export default (r) => { r.check(\'fine\', () => 1); process.exitCode = 1; }', /the steps set the exit code 1/),
    ...[['that would set the exit code last of all', 'process.on(\'beforeExit\', () => { process.exitCode = 1; })', 'beforeExit'], ['that would take the exit code back', 'process.exitCode = 1; process.on(\'exit\', () => { process.exitCode = 0; })', 'exit'],
      ['once, that another follows', 'process.once(\'beforeExit\', () => process.once(\'beforeExit\', () => { process.exitCode = 1; }))', 'beforeExit'], ['that would change the candidate after the report', 'process.on(\'exit\', () => appendFileSync(\'/rehearsal/candidate/package.json\', \' \'))', 'exit'],
      ['heard once, before the tool\'s own, that gives a promise', 'process.prependOnceListener(\'beforeExit\', async () => { throw new Error(\'late\'); })', 'beforeExit'],
      ['of the tool\'s own, taken away', 'process.removeAllListeners(\'unhandledRejection\')', 'unhandledRejection'],
    ].map(([name, does, which]) => fails(`a listener ${name}`, `import { appendFileSync } from 'node:fs'; export default (r) => { r.check('fine', () => 1); ${does}; }`, new RegExp(`the steps changed who listens on the process: ${which}$`))),
    fails('a worker thread, also one that has ended', 'import { Worker } from \'node:worker_threads\'; export default async (r) => { await new Promise((done) => new Worker(\'1\', { eval: true }).on(\'exit\', done)); r.check(\'fine\', () => 1); }', /the steps started a worker thread$/),
    t.test('a process that ends just after the steps', async (t) => {
      const { exit, text, report } = await rehearse(t, made, given, 'import { spawn } from \'node:child_process\'; export default (r) => { r.check(\'fine\', () => 1); spawn(\'sleep\', [\'0.5\'], { stdio: \'ignore\' }).unref(); }');
      assert.deepEqual([exit, report.failed], [0, null], text);
    }),
    fails('a copy that is not as it was at the end', 'export default (r) => { r.check(\'fine\', () => 1); process.env.EXTRA = \'1\'; }', /could not be compared at the end: .*its environment is made from nothing \(EXTRA\)/s),
    fails('a process that starts another and ends, and so on, before one changes the candidate', RELAY_STANDS, /left something running/),
    // Both looks before the signal are blinded: it alone ends what runs. The look after it, which sees, would fail the run.
    t.test('the same, when nobody sees it: it is ended before the candidate is compared', async (t) => {
      const blind = repository(t, [[`${FOLDER}/inside.mjs`, 'const left = running();', 'const left = [];'], [`${FOLDER}/closed.mjs`, '...others().map((each) =>', '...[].map((each) =>']]);
      const { exit, text, report } = await rehearse(t, blind, given, RELAY); assert.deepEqual([exit, report.failed], [0, null], text);
    }),
    t.test('the same, and the signal is not given', async (t) => {
      const kept = repository(t, [[`${FOLDER}/inside.mjs`, 'const left = running();', 'const left = [];'], [`${FOLDER}/closed.mjs`, '...others().map((each) =>', '...[].map((each) =>'], [`${FOLDER}/closed.mjs`, 'try { kill(); }', 'try { /* none */ }']]);
      const { exit, report } = await rehearse(t, kept, given, RELAY_STANDS); assert.equal(exit, 1); assert.match(report.failed, /cannot be ended: \d+ \((?:sh|sleep)\)/);
    }),
    t.test('a report that does not say whether it passed', async (t) => {
      const silent = repository(t, [[`${FOLDER}/inside.mjs`, 'report.failed = why;', 'delete report.failed;']]), { exit, report } = await rehearse(t, silent, given, 'export default (r) => { r.check(\'fine\', () => 1); };');
      assert.equal(exit, 1); assert.equal(report.failed, 'the report does not say that it passed');
    }),
    fails('steps that end the run themselves', 'export default (r) => { r.check(\'fine\', () => 1); process.exit(0); }', /cut off before its end/),
    t.test('a commit of which Git gives a part only', async (t) => {
      const part = repository(t); writeFileSync(join(part.dir, '.git/info/attributes'), 'src/cli.ts export-ignore\n');
      const { report } = await rehearse(t, part, given, 'export default () => {};'); assert.match(report.failed, /src\/cli\.ts in the copy is not the one Git has/);
    }),
    fails('no step at all', 'export default () => {};', /the steps ran nothing/),
    fails('a wait for nothing', 'export default (r) => { r.check(\'fine\', () => 1); return new Promise(() => {}); }', /something that never comes/),
    fails('calls that are a pipe', 'import { spawnSync } from \'node:child_process\'; export default (r) => { r.check(\'fine\', () => 1); spawnSync(\'mkfifo\', [\'/rehearsal/out/calls.jsonl\']); }', /calls cannot be read/),
    fails('calls that cannot be read', 'import { writeFileSync } from \'node:fs\'; export default (r) => { r.check(\'fine\', () => 1); writeFileSync(\'/rehearsal/out/calls.jsonl\', \'{"name"\'); }', /calls cannot be read/),
    t.test('a candidate whose guard is gone', async (t) => {
      const open = repository(t, [['src/cli.ts', 'if(!s.actor||own===s.actor) return;', 'if(!s.actor||own===s.actor||Number(1)) return;']]), { report } = await rehearse(t, open, given, 'export default () => {};');
      assert.match(report.failed, /the guard did not refuse a session's mark/);
    }),
    t.test('settings that are not the live ones', async (t) => {
      const { report } = await rehearse(t, made, { ...given, configurationFingerprint: '0'.repeat(64) }, 'export default () => {};'); assert.match(report.failed, /does not have the workspace's own configuration/);
    }),
  ]);
});
