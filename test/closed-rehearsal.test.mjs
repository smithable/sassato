// The closed copy for rehearsals (T6378): each condition that closes it is broken once on purpose, and the copy must stop
// before anything runs in it. Needs unprivileged user namespaces; CI allows them for this file's own step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkSettings, closedCopy, ENTER, readSettings, UNSHARE } from '../scripts/closed-rehearsal/run.mjs';
import { initWorkspace } from '../dist/admin.js';
import { installReplayConfiguration } from '../dist/standing-install.js';
import { Store } from '../dist/storage.js';

const possible = process.platform === 'linux' && spawnSync('/usr/bin/unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--net', '/bin/true'], { stdio: 'ignore' }).status === 0;
if (process.env.CLOSED_REHEARSAL_REQUIRED) assert.ok(possible, 'this machine gives no user namespaces');
const closed = { skip: possible ? false : 'no unprivileged user namespaces here', concurrency: 3 };
/** enter.sh with one place of it changed; a place that is gone fails the test instead of testing nothing. */
const changed = (from, to) => { assert.ok(ENTER.includes(from), `enter.sh has no "${from}"`); return ENTER.replace(from, () => to); };
const before = (line, more) => changed(line, `${more}\n${line}`);
const UNPACKED = 'exec 3<&- 4<&- 5<&-', LAST = 'mount -o remount,bind,ro,nosuid,nodev /\n';
const without = (option) => UNSHARE.filter((each) => each !== option);
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'closed-rehearsal-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('a copy is closed, and each condition broken on purpose stops it', closed, async (t) => {
  const LISTENS = 'python3 -I -c \'import socket, time; s = socket.socket(socket.AF_UNIX); s.bind("/tmp/live"); s.listen(); open("/tmp/ready", "w"); time.sleep(60)\' & until [ -e /tmp/ready ]; do sleep 0.05; done';
  await Promise.all([
    ['nothing broken', {}, null],
    ['the machine\'s network', { unshare: without('--net') }, /every namespace is its own \(net\).*there is no network/],
    ['the machine\'s shared memory', { unshare: without('--ipc') }, /every namespace is its own \(ipc\)/],
    ['the machine\'s control groups', { unshare: without('--cgroup') }, /every namespace is its own \(cgroup\)/],
    ['the machine\'s processes', { unshare: without('--pid') }, /without a report/],
    ['a folder of the machine', { enter: before(UNPACKED, 'mkdir rehearsal/more; mount --bind "$REAL" rehearsal/more'), env: { REAL: scratch(t) } }, /\/rehearsal\/more is mounted from the machine/],
    ['a real folder as the throwaway one', { enter: changed('mount -t tmpfs -o "size=$SIZE,mode=700,nosuid,nodev" "$MARK" rehearsal', 'mount --bind "$REAL" rehearsal'), env: { REAL: scratch(t) } },
      /\/rehearsal is mounted from the machine.*the throwaway folders are its own \(\/rehearsal\)/],
    ['a system that can be written', { enter: changed('mount -o remount,bind,ro,nosuid,nodev "$root$path"', ':') }, /\/usr\/bin can be written/],
    ['a root that can be written', { enter: changed(LAST, '') }, /its root cannot be written \(\//],
    ['a real place', { enter: before(UNPACKED, 'mkdir home') }, /no real place of the machine is seen \(\/home\)/],
    ['a socket', { enter: before('exec env -i', LISTENS) }, /no socket is within reach \(.*\/tmp\/live/],
    ['another process, with a session\'s mark', { enter: before('exec env -i', 'SASSATO_ROLE=opus-1 sleep 60 &') }, /nothing else runs in it \(process \d+ \(sleep\)/],
    ['a session\'s mark', { enter: changed('XDG_RUNTIME_DIR=/rehearsal/run \\', 'XDG_RUNTIME_DIR=/rehearsal/run SASSATO_ROLE=opus-1 \\') }, /its environment is made from nothing \(SASSATO_ROLE\).*no session's marks are seen \(1: SASSATO_ROLE/],
    ['privileges', { enter: changed('setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \\\n', '\\\n') }, /it has no privilege \(new privileges; Cap/],
    ['a program that is no stand-in', { enter: before('mount -t proc', 'rm opt/bin/claude; printf \'#!/bin/sh\\n\' > opt/bin/claude; chmod 755 opt/bin/claude') }, /every outside program is a stand-in \(claude\)/],
  ].map(([name, broken, why]) => t.test(name, async () => {
    const { exit, report, log } = await closedCopy({ check: true, seconds: 60, ...broken });
    if (!why) { assert.equal(report.failed, null, log); assert.equal(exit, 0, log); assert.equal(report.closed.length, 12); return; }
    assert.match(report.failed ?? 'nothing stopped it', why, log); assert.notEqual(exit, 0); assert.deepEqual(report.closed, []);
  })));
});

test('a copy ends with its time and with its caller, and leaves nothing', closed, async (t) => {
  const HANGS = before(UNPACKED, 'echo "setInterval(() => {}, 1000)" > opt/inside.mjs');
  const running = (word) => readdirSync('/proc').filter((pid) => { try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, 'utf8').includes(word); } catch { return false; } });
  await Promise.all([
    t.test('its time', async () => {
      const { exit, report, log } = await closedCopy({ check: true, seconds: 1, enter: HANGS, env: { WORD: 'closed-rehearsal-timed' } });
      assert.equal(exit, 124); assert.match(log, /the time limit was reached/); assert.match(report.failed, /without a report/); assert.deepEqual(running('WORD=closed-rehearsal-timed'), []);
    }),
    t.test('its caller, killed', async (t) => {
      const dir = scratch(t), word = `closed-rehearsal-${process.pid}`;
      const code = `import { closedCopy } from ${JSON.stringify(resolve('scripts/closed-rehearsal/run.mjs'))}; closedCopy({ check: true, seconds: 60, enter: process.env.ENTER, env: { WORD: process.env.WORD } });`;
      const caller = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: dir, ENTER: HANGS, WORD: word }, stdio: 'ignore' });
      // The caller has the word too; what is looked for is unshare, which holds the copy.
      const copy = () => running(`WORD=${word}`).filter((pid) => Number(pid) !== caller.pid);
      const until = async (holds, what) => { for (const end = Date.now() + 40_000; !holds(); await new Promise((r) => setTimeout(r, 100))) assert.ok(Date.now() < end, what); };
      await until(() => copy().length, 'the copy started'); await new Promise((r) => setTimeout(r, 1500)); assert.ok(copy().length); caller.kill('SIGKILL');
      await until(() => !copy().length, 'the copy ended with its caller'); assert.deepEqual(readdirSync(dir), []);
    }),
  ]);
});

const ROLES = [{ name: 'lead', kind: 'agent', provider: 'claude', model: 'claude-opus-5-6' }, { name: 'worker-1', kind: 'agent', provider: 'claude', model: 'claude-opus-5-6' }, { name: 'human', kind: 'human' }];
function settings(t) {
  const s = new Store(join(scratch(t), 'state.db'), 'human', { create: true });
  try { initWorkspace(s, 'demo', { roles: ROLES, orchestrator: 'lead' }); s.use('demo'); return JSON.parse(JSON.stringify({ ...installReplayConfiguration(s), policy: { worker_roles: ['worker-1'], maximum_workers: 1 }, handover_askers: [] })); } finally { s.close(); }
}
test('only settings on the list go into a copy, and only names', (t) => {
  const good = settings(t), role = good.config.roles[0], but = (config) => ({ ...good, config: { ...good.config, ...config } });
  checkSettings(good);
  assert.throws(() => checkSettings(but({ answer_line: 'x' })), /not on the list.*answer_line/);
  assert.throws(() => checkSettings(but({ roles: [{ ...role, working_dir: 'x' }] })), /not on the list.*working_dir/);
  assert.throws(() => checkSettings({ ...good, stop_file: 'x' }), /not on the list.*stop_file/);
  for (const model of ['a sentence somebody said', '/home/someone/file', 'someone@example.test', 'k'.repeat(65)]) assert.throws(() => checkSettings(but({ roles: [{ ...role, model }] })), /settings\.config\.roles\.model holds more than a name/);
  const { workspace, config, configurationFingerprint, policy } = good, asked = [];
  const live = { 'supervise policy': { ...policy, controller_lock: '/home/x' }, 'workspace settings': { handover_askers: ['lead'], stop_file: '/home/x' }, 'grant install-config': { workspace, config, configurationFingerprint } };
  assert.deepEqual(readSettings((...words) => { asked.push(words.join(' ')); return live[words.join(' ')]; }), { ...good, handover_askers: ['lead'] });
  assert.deepEqual(asked, ['supervise policy', 'workspace settings', 'grant install-config']);
});

test('a whole rehearsal: the human\'s steps and an agent\'s, on the settings given, with the guard still refusing', closed, async (t) => {
  const given = settings(t), run = (steps, more) => closedCopy({ settings: given, steps: Buffer.from(steps), seconds: 300, ...more });
  await Promise.all([
    t.test('as written', async () => {
      const { exit, report, log } = await run(`import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
export default async function steps(r) {
  r.asHuman(['workspace', 'set', '--speed', 'fast']);
  r.agent('worker-1', ['workspace', 'set', '--speed', 'slow'], { exit: 3 });
  const id = /T\\d+/.exec(r.agent('lead', ['add', 'Rehearsal task', '--body', 'A rehearsal']))[0];
  r.agent('worker-1', ['take', id]);
  r.answer('gh', [{ starts: 'pr view', out: 'MERGED' }]);
  assert.equal(spawnSync('gh', ['pr', 'view', '1'], { encoding: 'utf8' }).stdout, 'MERGED');
  assert.equal(spawnSync('claude', ['--version']).status, 97);
  assert.equal(spawnSync('git', ['-C', r.folder('worker-1'), 'push', 'origin']).status, 97);
  const { Store } = await r.module('storage'), s = new Store(r.db, 'lead'); s.use(r.workspace);
  r.check('the task is held', () => { const { owner } = s.task(id); assert.equal(owner, 'worker-1'); return owner; }); s.close();
  r.uncovered('a start by the service');
}`);
      assert.equal(report.failed, null, log); assert.equal(exit, 0);
      assert.equal(report.configurationFingerprint, given.configurationFingerprint); assert.match(report.build, /^[0-9a-f]{16}$/);
      assert.deepEqual(report.guard.map((each) => each.exit), [4, 4, 4]);
      assert.deepEqual(report.calls.map(({ name, args }) => [name, args.at(-1)]), [['gh', '1'], ['claude', '--version'], ['git', 'origin']]);
      assert.deepEqual(report.uncovered, ['a start by the service']);
    }),
    t.test('a step that ends otherwise, and a record that does not say rehearsal', async () => {
      const [other, silent] = await Promise.all([
        run('export default (r) => { r.asHuman([\'workspace\', \'set\', \'--speed\', \'no-speed\']); }'),
        run('export default (r) => { r.agent(\'lead\', [\'add\', \'A task\', \'--body\', \'Real words\']); }')]);
      assert.match(other.report.failed, /no-speed/); assert.equal(other.exit, 1);
      assert.match(silent.report.failed, /--body must say that this is a rehearsal/); assert.equal(silent.exit, 1);
    }),
    t.test('a candidate whose guard is gone, and settings that are not the live ones', async () => {
      const [open, wrong] = await Promise.all([
        run('export default () => {};', { enter: before(UNPACKED, 'grep -qF "own===s.actor) return;" rehearsal/candidate/src/cli.ts; sed -i "s/if(!s.actor||own===s.actor) return;/if(s.actor) return;/" rehearsal/candidate/src/cli.ts') }),
        run('export default () => {};', { settings: { ...given, configurationFingerprint: '0'.repeat(64) } })]);
      assert.match(open.report.failed, /the guard did not refuse a session's mark/); assert.match(wrong.report.failed, /does not have the workspace's own configuration/);
    }),
  ]);
});
