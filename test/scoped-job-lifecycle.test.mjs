import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { registerCheckout } from '../dist/checkouts.js';
import { processIdentity, setRole } from '../dist/coordination.js';
import { FixtureController } from '../dist/fixture-controller.js';
import { bookJob, writeClaim } from '../dist/job-bookings.js';
import { enqueue, firstBusyJob, releaseStale } from '../dist/jobs.js';
import { Store } from '../dist/storage.js';
import { finishSupervisorInstall } from '../dist/supervisor-install.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { previewCheckoutRebind, rebindCheckout } from '../dist/supervisor-rebind.js';
import { readRelease, supervisorUnit } from '../dist/supervisor-release.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { captureFixtureConfiguration, supervisorDigest } from '../dist/supervisor-snapshot.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixture, until } from './fixtures/controller.mjs';
import { stripJobScopeSql } from './fixtures/team.mjs';

const gateSource = `
import { runGate } from ${JSON.stringify(pathToFileURL(resolve('dist/job-booking-runner.js')).href)};
try { process.exitCode = await runGate(...process.argv.slice(1)); }
catch (error) { console.error(error.message); process.exitCode = error.code ?? 2; }
`;
const payloadSource = `
const fs = require('node:fs');
fs.writeFileSync(process.argv[1], String(process.pid));
const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(0); }, 20);
setTimeout(() => { clearInterval(timer); process.exit(1); }, 30000).unref();
`;
const linux = { skip: process.platform !== 'linux' };
const scopeEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}` };

function prepareBooking(f, secret, name, { cwd = f.root, scoped = true } = {}) {
  const marker = join(f.dir, `${name}.pid`), release = join(f.dir, `${name}.exit`);
  const meminfo = join(f.dir, `${name}.meminfo`), gate = join(f.dir, `${name}.gate`);
  writeFileSync(meminfo, 'MemTotal: 20480000 kB\nMemAvailable: 16384000 kB\n');
  writeFileSync(gate, `#!/bin/sh\nexport SASSATO_JOB_SCOPE=${scoped ? '1' : '0'} SASSATO_JOB_MEMINFO=${JSON.stringify(meminfo)}\nexec "$@"\n`, { mode: 0o700 });
  const worker = new Store(f.db, 'builder', { managedCredentials: { generation: '1', token: secret.worker_token } });
  worker.use('demo');
  let claim;
  try {
    claim = bookJob(worker, { db: f.db, workspace: 'demo', role: 'builder', kind: 'other',
      command: [process.execPath, '-e', payloadSource, marker, release], estimate: {}, cwd, payloadPath: process.env.PATH });
  } finally { worker.close(); }
  const args = ['--input-type=module', '-e', gateSource, writeClaim(claim), 'builder', gate];
  const start = () => spawn(process.execPath, args, { env: scopeEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  const job = () => f.s.get('SELECT j.* FROM jobs j JOIN job_bookings b ON b.job_id=j.id WHERE b.id=?', claim.id);
  return { args, marker, release, start, job };
}

async function startFixture(f, secret, maintenance, other) {
  const child = other ? f.start(secret, { SASSATO_FIXTURE_ROLE: 'other-worker' }, other) : f.start(secret);
  await until(() => f.s.get('SELECT bootstrap_pid FROM managed_transitions WHERE id=?', secret.transition_id)?.bootstrap_pid);
  await f.controller.releaseBootstrap(secret.transition_id, maintenance);
  const message = await until(() => child.messages.find(row => row.acting || row.fatal));
  assert.equal(message.fatal, undefined);
  return child;
}

function otherCheckout(f) {
  const directory = join(f.dir, 'other-checkout');
  const git = (...args) => execFileSync('git', ['-C', f.root, ...args], { stdio: 'pipe' });
  git('worktree', 'add', '--detach', directory);
  f.s.actor = 'human';
  setRole(f.s, 'other-worker', { working_dir: directory });
  f.s.actor = 'other-worker';
  const checkout = registerCheckout(f.s, directory).checkout_id;
  f.s.actor = 'reviewer';
  return { directory, checkout, git };
}

function installProbe(f) {
  const root = join(f.dir, 'release'), commit = 'a'.repeat(40), pid = 123;
  mkdirSync(join(root, 'dist'), { recursive: true });
  for (const name of ['build-info.json', 'supervised-bootstrap.js', 'supervisor-unit-bootstrap.js']) {
    copyFileSync(join('dist', name), join(root, 'dist', name));
  }
  writeFileSync(join(root, 'INSTALLED_COMMIT'), commit);
  const group = `/fixture/${supervisorUnit}`, identity = `fixture:${pid}`;
  const lock = join(f.dir, 'idle.lock');
  writeFileSync(lock, '');
  const host = {
    preflight() {},
    restart() { assert.fail('an install must not restart beside a job'); },
    identity: () => identity,
    service: () => ({ pid, identity, role: 'reviewer', workspace: 'demo', locks: [lock],
      executable: join(root, 'bin/sassato.js'), unit: { cgroup: group } }),
    units: { members: () => [pid], cgroupOf: () => group },
  };
  return () => finishSupervisorInstall(f.s, { root, commit, build: readRelease(root).build }, 'restart', host);
}

test('a detached scoped booking protects its owner while another checkout starts and replaces a worker', linux, async t => {
  if (spawnSync('systemd-run', ['--user', '--scope', '-q', 'true'], { env: scopeEnv, timeout: 10000 }).status !== 0) {
    return t.skip('systemd user scopes are unavailable');
  }
  const f = fixture(t, true), secret = await f.launch();
  await startFixture(f, secret, f.maintenance);
  const { directory: second, checkout, git } = otherCheckout(f);
  f.s.actor = 'human';
  setWorkspaceSettings(f.s, { stop_file: join(f.dir, 'STOP') });
  f.s.actor = 'reviewer';
  const configuration = captureFixtureConfiguration(f.s, 'other-worker', f.program);
  const input = { role: 'other-worker', task: f.extraTask.id, checkout, directory: second, configuration, idempotency_key: 'other-first' };
  const target = { role: 'other-worker', checkout };
  f.maintenance.close();

  const booking = prepareBooking(f, secret, 'scoped'), service = booking.start();
  let stderr = '';
  service.stderr.on('data', chunk => { stderr += chunk; });
  const ended = once(service, 'exit');
  let maintenance;
  try {
    await until(() => existsSync(booking.marker) || service.exitCode !== null, 'the scoped booking starts');
    assert.equal(service.exitCode, null, stderr);
    const job = booking.job(), jobId = `J${job.id}`, payload = Number(readFileSync(booking.marker, 'utf8'));
    const payloadStart = processIdentity(payload);
    assert.ok(payloadStart);
    assert.deepEqual([job.scoped_worker_id, job.scoped_generation, job.scoped_checkout_id], [secret.worker_id, 1, f.checkout.checkout_id]);
    assert.match(job.cgroup, /sassato-job-.*\.scope$/);
    assert.equal(firstBusyJob(f.s, target), undefined);
    assert.equal(firstBusyJob(f.s, { ...target, checkout: f.checkout.checkout_id }), jobId);
    assert.equal(firstBusyJob(f.s, { ...target, role: 'builder' }), jobId);
    assert.equal(firstBusyJob(f.s, { ...target, worker: secret.worker_id }), jobId);

    f.lock.close();
    await assert.rejects(installProbe(f), /Job inventory is busy/);
    const controllerLock = acquireSupervisorLock(f.controllerPath, 'exclusive');
    t.after(() => controllerLock.close());
    f.controller = new FixtureController(f.s, controllerLock);
    maintenance = acquireSupervisorLock(f.maintenancePath, 'exclusive');
    await assert.rejects(() => f.controller.beginLaunch({ ...input, checkout: f.checkout.checkout_id, directory: f.root }, maintenance),
      /job inventory blocks lifecycle work/i);
    const racing = prepareBooking(f, secret, 'racing');
    let raced;
    // The callback runs between the idle read and the lifecycle transaction.
    const first = await f.controller.beginLaunch(input, maintenance, false, () => {
      raced = spawnSync(process.execPath, racing.args, { env: scopeEnv, encoding: 'utf8', timeout: 10000 });
      return () => {};
    });
    assert.equal(raced.status, 4, raced.stderr);
    assert.match(raced.stderr, /maintenance\/controller lock is busy/);
    assert.equal(racing.job(), undefined);
    assert.equal(existsSync(racing.marker), false);
    const worker = await startFixture(f, first, maintenance, second);
    const drain = f.controller.requestDrain(first.worker_id, 1, 'other-replacement');
    const report = { version: 1, objective: 'Replace the unrelated fixture', acceptance: ['Its replacement starts'], decisions: [],
      open_issues: [], validation: [{ command: 'Fixture startup', result: 'Reconciled' }], artifacts: [], next_action: 'Continue the fixture task',
      configuration: { digest: supervisorDigest(configuration), provenance: ['Inert fixture configuration'] }, jobs: [] };
    const ready = await worker.request({ type: 'drain', transition: drain.id, nonce: JSON.parse(drain.payload).drain_nonce, report });
    assert.equal(ready.error, undefined, JSON.stringify(ready));
    await f.controller.prepareFixtureRetirement(drain.id, maintenance);
    const old = f.s.get('SELECT * FROM managed_workers WHERE id=?', first.worker_id), exited = once(worker, 'exit');
    worker.send({ type: 'exit' });
    await exited;
    await f.controller.recordFixtureExit(drain.id, { kind: 'fixture-only', worker_id: old.id, generation: old.generation,
      pid: old.pid, process_start: old.process_start, descendants: 'empty' }, maintenance);
    const replacement = await f.controller.startReplacement(drain.id, maintenance);
    assert.equal(replacement.generation, 2);
    const successor = await startFixture(f, replacement, maintenance, second);
    assert.equal(processIdentity(payload), payloadStart);
    assert.equal(booking.job().status, 'running');

    const exit = once(successor, 'exit');
    successor.send({ type: 'exit' });
    await exit;
    maintenance.close();
    controllerLock.close();
    f.s.actor = 'human';
    const units = { members: () => [], cgroup: () => null, show: () => ({ active: 'inactive' }) };
    retireGeneration(f.s, 'other-worker', 'The unrelated fixture has exited', { log: () => {}, units,
      read: path => path.endsWith('/environ') ? '' : readFileSync(path, 'utf8') });
    git('worktree', 'move', second, join(f.dir, 'old-checkout'));
    git('worktree', 'add', '--detach', second);
    assert.throws(() => rebindCheckout(f.s, 'other-worker', { ...previewCheckoutRebind(f.s, 'other-worker'), reason: 'Inert rebind fixture' }), /job inventory blocks checkout rebind/i);

    // The target's own checkout back in its place: from here on only the runner's end can make the job count.
    git('worktree', 'remove', '--force', second);
    git('worktree', 'move', join(f.dir, 'old-checkout'), second);
    assert.equal(firstBusyJob(f.s, target), undefined);

    process.kill(job.pid, 'SIGKILL');
    await ended;
    assert.equal(processIdentity(payload), payloadStart, 'the payload is still alive after its runner died');
    assert.equal(firstBusyJob(f.s, target), jobId);
    releaseStale(f.s);
    assert.equal(firstBusyJob(f.s, target), jobId, 'the orphan keeps the global fence');
    writeFileSync(booking.release, 'exit');
    await until(() => {
      releaseStale(f.s);
      return !firstBusyJob(f.s, target);
    }, 'the orphan is settled after its payload exits');
  } finally {
    writeFileSync(booking.release, 'exit');
    await ended;
    maintenance?.close();
  }
});

test('a detached job outside its registered checkout or without a systemd scope still blocks globally', linux, async t => {
  const f = fixture(t, true), secret = await f.launch();
  await startFixture(f, secret, f.maintenance);
  f.maintenance.close();
  const { checkout } = otherCheckout(f);
  for (const options of [{ cwd: f.dir }, { scoped: false }]) {
    const name = options.cwd ? 'outside' : 'no-scope';
    const booking = prepareBooking(f, secret, name, options), service = booking.start();
    service.stderr.resume();
    const ended = once(service, 'exit');
    try {
      await until(() => existsSync(booking.marker) || service.exitCode !== null, `${name} job starts`);
      assert.equal(service.exitCode, null);
      const job = booking.job();
      if (options.cwd) assert.equal(job.scoped_checkout_id, null);
      else assert.equal(job.cgroup, null);
      assert.equal(firstBusyJob(f.s, { role: 'other-worker', checkout }), `J${job.id}`);
    } finally {
      writeFileSync(booking.release, 'exit');
      await ended;
    }
  }
});

test('a waiting job or a pre-migration job row continues to block every checkout', linux, t => {
  const f = fixture(t, true), { s } = f, target = { role: 'other-worker', checkout: f.checkout.checkout_id };
  s.actor = 'reviewer';
  const waiting = enqueue(s, 'other', [process.execPath, '--version'], { totalMb: 20000, availableMb: 18000, cores: 4, reserveMb: 3000 }, process.pid);
  assert.equal(firstBusyJob(s, target), `J${waiting}`);
  s.run("UPDATE jobs SET status='running' WHERE id=?", waiting);
  s.db.exec(`${stripJobScopeSql} PRAGMA user_version=58`);
  const upgraded = new Store(f.db, 'reviewer');
  try {
    upgraded.use('demo');
    const row = upgraded.get('SELECT * FROM jobs WHERE id=?', waiting);
    assert.deepEqual([row.scoped_worker_id, row.scoped_generation, row.scoped_checkout_id], [null, null, null]);
    assert.equal(firstBusyJob(upgraded, target), `J${waiting}`);
  } finally { upgraded.close(); }
});
