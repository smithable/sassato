import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { bookJob, dispatchBooking, reapJobBookings, startBookedJob, writeClaim } from '../dist/job-bookings.js';
import { enqueue, listJobs, namespaces } from '../dist/jobs.js';
import { processIdentity } from '../dist/coordination.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { Store } from '../dist/storage.js';
import { fixtureConfig } from './fixtures/team.mjs';

const runner = resolve('dist/job-booking-runner.js');
const gateFixture = `
import { runGate } from ${JSON.stringify(pathToFileURL(runner).href)};
try { process.exitCode = await runGate(...process.argv.slice(1)); }
catch (error) { console.error(error.message); process.exitCode = error.code ?? 2; }
`;
const workerToken = 'fixture-managed-worker-identity'.repeat(2);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-booking-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db');
  const admin = new Store(db, 'human', { create: true });
  initWorkspace(admin, 'team', fixtureConfig);
  const at = new Date().toISOString();
  admin.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)',
    'test-controller', admin.ws, 'human', join(dir, 'controller.lock'), null, null, at);
  admin.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at)
    VALUES(?,?,?,?,?,?,'running','codex',?,?)`, 'test-worker', admin.ws, 'a', 'test-controller',
    1, workerTokenHash(workerToken), '0'.repeat(64), at);
  const worker = new Store(db, 'a', { managedCredentials: { generation: '1', token: workerToken } });
  worker.use('team');
  t.after(() => { worker.close(); admin.close(); });

  const ran = join(dir, 'ran');
  const gate = join(dir, 'gate');
  const memory = join(dir, 'meminfo');
  writeFileSync(memory, 'MemTotal: 20480000 kB\nMemAvailable: 16384000 kB\n');
  const gateEnvironment = `export SASSATO_JOB_SCOPE=0 SASSATO_JOB_MEMINFO="${memory}"\n`;
  const executable = (file, source) => writeFileSync(file, source, { mode: 0o700 });
  executable(gate, `#!/bin/sh\n${gateEnvironment}exec "$@"\n`);
  const command = [process.execPath, '-e', "require('node:fs').writeFileSync(process.argv[1], 'ran')", ran];
  const request = { db, role: 'a', workspace: 'team', kind: 'other', command, estimate: {}, cwd: dir, payloadPath: process.env.PATH };
  const env = { ...process.env, SASSATO_JOB_SCOPE: '0', SASSATO_JOB_MEMINFO: memory };
  const book = testTime => {
    const claim = bookJob(worker, request, testTime);
    const file = writeClaim(claim);
    t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
    return { claim, file };
  };
  const run = (file, role='a') => spawnSync(process.execPath,
    ['--input-type=module', '-e', gateFixture, file, role, gate], { env, encoding:'utf8', timeout:20_000 });
  const start = file => spawnSync(process.execPath, [runner, 'start', file, 'a'], { env, encoding:'utf8', timeout:20_000 });
  const status = () => admin.get('SELECT status,reason,job_id FROM job_bookings ORDER BY created_at DESC LIMIT 1');
  return { admin, worker, dir, gate, gateEnvironment, executable, ran, request, book, run, start, status };
}

test('a booking cannot start after its managed worker is replaced', t => {
  const f = fixture(t), { file } = f.book();
  f.admin.run("UPDATE managed_workers SET generation=2 WHERE id='test-worker'");
  const result = f.run(file);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /generation is stale/);
  assert.equal(f.status().status, 'refused');
  assert.equal(f.status().job_id, null);
  assert.equal(existsSync(f.ran), false);
});

test('a STOP raised after booking is checked before job admission', t => {
  const f = fixture(t), { file } = f.book();
  requestStop(f.admin, ['a']);
  const result = f.run(file);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /STOP requested/);
  assert.equal(f.status().status, 'refused');
  assert.equal(existsSync(f.ran), false);
});

test('another role cannot dispatch a booking or consume its claim', t => {
  const f = fixture(t), { file } = f.book();
  const result = f.run(file, 'b');
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /booking and worker/);
  assert.equal(f.status().status, 'waiting');
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(f.ran), false);
  assert.equal(f.run(file).status, 0);
});

test('the same claim cannot start two jobs even when the file is replayed', t => {
  const f = fixture(t), { file } = f.book();
  f.executable(f.gate, `#!/bin/sh
set -eu
${f.gateEnvironment}copy="$4.replay"
cp -p "$4" "$copy"
"$@"
status=0
"$1" "$2" start "$copy" "$5" || status=$?
rm "$copy"
test "$status" = 4
`);
  const result = f.run(file);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /already used or ended/);
  assert.equal(f.admin.get('SELECT count(*) AS n FROM jobs').n, 1);
  assert.equal(f.admin.get('SELECT status FROM jobs').status, 'done');
  assert.equal(existsSync(file), false);
});

test('an expired or unused claim is refused and holds no resources', t => {
  const f = fixture(t), { file } = f.book(Date.now() - 10 * 60_000);
  assert.equal(listJobs(f.admin).bookings[0].status, 'refused');
  const result = f.run(file);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /booking expired/);
  assert.equal(f.status().status, 'refused');
  assert.deepEqual(listJobs(f.admin).jobs, []);
  assert.equal(existsSync(file), false);
});

test('service launch failure releases the booking and erases its file', t => {
  const f = fixture(t);
  let path;
  assert.throws(() => startBookedJob(f.worker, { ...f.request, log: join(f.dir, 'job.log') }, args => {
    path = args.at(-2);
    assert.equal(existsSync(path), true);
    return false;
  }), /service did not start/);
  assert.equal(existsSync(path), false);
  assert.equal(f.status().status, 'refused');
  assert.deepEqual(listJobs(f.admin).jobs, []);
});

test('a caller cannot select a different gate through the CLI', t => {
  const f = fixture(t);
  const bin = resolve('bin/sassato.js');
  const result = spawnSync(process.execPath, [bin, 'job', 'detach', '--as', 'a', '--workspace', 'team', '--db', f.request.db,
    '--kind', 'other', '--gate', f.gate, '--log', join(f.dir, 'log'), '--json', '--', ...f.request.command], {
    encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, SASSATO_ROLE: 'a', SASSATO_WORKER_GENERATION: '1', SASSATO_WORKER_TOKEN: workerToken },
  });
  assert.notEqual(result.status, 0);
  assert.equal(f.status(), undefined);
});

test('the gated launch exposes no claim or worker credential and admission follows the gate', t => {
  const f = fixture(t);
  const entered = join(f.dir, 'gate-entered');
  f.executable(f.gate, `#!/bin/sh
set -eu
${f.gateEnvironment}
"$1" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); if (db.prepare("SELECT count(*) n FROM jobs").get().n) process.exit(1); db.close()' "${f.request.db}"
touch "${entered}"
exec "$@"
`);
  const booking = startBookedJob(f.worker, { ...f.request, log: join(f.dir, 'job.log') }, args => {
    const file = args.at(-2);
    const {secret} = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(f.admin.get('SELECT claim_hash FROM job_bookings WHERE status=?', 'waiting').claim_hash, workerTokenHash(secret));
    assert.equal(args.some(arg => arg.includes(secret) || arg.includes(workerToken)), false);
    const result = f.run(file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout + result.stderr).includes(secret), false);
    assert.equal((result.stdout + result.stderr).includes(workerToken), false);
    return true;
  });
  assert.equal(existsSync(entered), true);
  assert.equal(readFileSync(f.ran, 'utf8'), 'ran');
  assert.equal(listJobs(f.admin).bookings.find(row => row.id === booking).status, 'done');
});


test('T6541 reread a claimed walk stops its leftover process and preserves the failed exit status', t => {
  let payloadChild;
  t.after(() => {
    if (payloadChild && processIdentity(payloadChild)) {
      try { process.kill(payloadChild, 'SIGKILL'); } catch { /* The fixture already ended. */ }
    }
  });
  const f = fixture(t);
  const marker = join(f.dir, 'walk-child.pid');
  f.request.kind = 'walk';
  f.request.command = [process.execPath, '-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], {stdio:'ignore'});
    child.once('spawn', () => {
      writeFileSync(process.argv[1], String(child.pid));
      process.exit(42);
    });
  `, marker];
  const { file } = f.book();
  const result = f.run(file);
  assert.equal(result.status, 42, result.stderr);
  payloadChild = Number(readFileSync(marker, 'utf8'));
  const row = f.admin.get("SELECT kind,exit_code,status,orphans FROM jobs WHERE kind='walk'");
  assert.equal(row.status, 'done');
  assert.equal(row.exit_code, 42);
  assert.equal(row.orphans, null);
  assert.equal(processIdentity(payloadChild), null, 'the claimed job child stopped');
});

test('T6541 reread queued claims reconcile a runner lost after booking, before using capacity', t => {
  const f = fixture(t);
  const scope = join(f.dir, 'old-scope');
  mkdirSync(scope);
  const events = join(scope, 'cgroup.events');
  writeFileSync(events, 'populated 1\n');
  writeFileSync(join(scope, 'cgroup.procs'), '');
  const old = enqueue(f.admin, 'other', ['true'], { availableMb: 16000, totalMb: 20000, cores: 8, reserveMb: 3072 });
  f.admin.run("UPDATE jobs SET status='running',cgroup=?,runner_ns=?,started_at=? WHERE id=?", scope, namespaces(), new Date().toISOString(), old);
  const whilePopulated = f.book();
  const afterDrain = f.book();
  assert.equal(f.admin.get('SELECT status FROM jobs WHERE id=?', old).status, 'running');
  f.admin.run('UPDATE jobs SET pid=? WHERE id=?', 2 ** 30, old);

  const first = f.run(whilePopulated.file);
  assert.equal(first.status, 75, first.stderr);
  assert.match(first.stderr, new RegExp(`J${old} has leftover processes`));
  assert.equal(existsSync(f.ran), false);
  assert.equal(f.admin.get('SELECT status FROM job_bookings WHERE id=?', whilePopulated.claim.id).status, 'refused');
  assert.match(f.admin.get('SELECT orphans FROM jobs WHERE id=?', old).orphans, /unlisted/);

  writeFileSync(events, 'populated 0\n');
  const second = f.run(afterDrain.file);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(existsSync(f.ran), true);
  assert.equal(f.admin.get('SELECT orphans FROM jobs WHERE id=?', old).orphans, '[]');
  assert.equal(f.admin.get("SELECT actor FROM events WHERE entity='job' AND entity_id=? AND action='orphans-settled'", `J${old}`).actor, 'human');
});

for (const [condition, set, refusal] of [
  ['no new restriction', () => {}, undefined],
  ['STOP', f => requestStop(f.admin, ['a']), /STOP requested/],
  ['an install hold', f => f.admin.event('hold', 'install', 'set', { reason: 'fixture install' }), /install hold/],
  ['a replacement worker', f => f.admin.run("UPDATE managed_workers SET generation=2 WHERE id='test-worker'"), /generation is stale/],
]) {
  test(`a registered job past the dispatch deadline checks ${condition} when the gate admits it`, t => {
    const f = fixture(t), { claim, file } = f.book(Date.now() - 10 * 60_000);
    t.mock.timers.enable({ apis: ['Date'], now: claim.expires - 1000 });
    try { assert.equal(dispatchBooking(f.admin, claim, 'a'), true); }
    finally { t.mock.timers.reset(); }
    reapJobBookings(f.admin);
    assert.equal(listJobs(f.admin).bookings[0].status, 'waiting');
    assert.equal(existsSync(file), true);
    set(f);
    const result = f.start(file);
    if (refusal) {
      assert.equal(result.status, 4, result.stderr);
      assert.match(result.stderr, refusal);
      assert.equal(f.status().job_id, null);
      assert.equal(existsSync(f.ran), false);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(listJobs(f.admin).bookings[0].status, 'done');
      assert.equal(existsSync(f.ran), true);
    }
  });
}

test('the sweep refuses a registered booking once its service is gone', t => {
  const f = fixture(t), { claim, file } = f.book();
  const code = `
    import { bookingStore, dispatchBooking, readClaim } from './dist/job-bookings.js';
    const claim = readClaim(process.argv[1]), store = bookingStore(claim);
    try { if (!dispatchBooking(store, claim, 'a')) process.exitCode = 4; }
    finally { store.close(); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, file], { encoding:'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() < claim.expires);
  assert.equal(f.status().status, 'waiting');
  reapJobBookings(f.admin);
  assert.equal(f.status().status, 'refused');
  assert.match(f.status().reason, /service is gone/);
  assert.equal(existsSync(file), false);
});

test('the supervisor sweep persists abandonment and removes a file left before dispatch', t => {
  const f = fixture(t), { claim, file } = f.book();
  reapJobBookings(f.admin, claim.expires + 1);
  assert.equal(f.status().status, 'refused');
  assert.equal(existsSync(file), false);
  assert.deepEqual(listJobs(f.admin).jobs, []);
});

test('bad claim directories are deferred without starving later files in or beyond the batch', t => {
  const f = fixture(t), start = Date.now() - 10 * 60_000;
  const expired = Array.from({ length: 34 }, (_, index) => f.book(start + index));
  for (const [index, { file }] of expired.entries()) if (index !== 1 && index !== 33) chmodSync(dirname(file), 0o750);
  const time = Date.now();
  assert.equal(reapJobBookings(f.admin, time), 31);
  assert.equal(existsSync(expired[1].file), false);
  assert.equal(existsSync(expired[33].file), true);
  assert.equal(reapJobBookings(f.admin, time + 1), 1);
  assert.equal(existsSync(expired[33].file), false);
  const first = expired[0];
  assert.equal(existsSync(first.file), true);
  assert.equal(f.admin.get('SELECT claim_removed_at FROM job_bookings WHERE id=?', first.claim.id).claim_removed_at, null);
  chmodSync(dirname(first.file), 0o700);
  reapJobBookings(f.admin, time + 60_001);
  assert.equal(existsSync(first.file), false);
});

test('failing to remove the admitted claim cannot leave a running job without a payload', t => {
  const f = fixture(t), { claim, file } = f.book();
  dispatchBooking(f.admin, claim, 'a');
  const code = `
    import { bookingStore, claimJob, readClaim } from './dist/job-bookings.js';
    const claim = readClaim(process.argv[1]), store = bookingStore(claim);
    try { console.log(JSON.stringify(claimJob(store, claim, 'a', () => {}, () => {
      throw new Error('fixture: removal failed');
    }))); } finally { store.close(); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, file], { encoding:'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const job = JSON.parse(result.stdout);
  assert.match(job.reason, /claim file could not be removed/);
  assert.equal(f.admin.get('SELECT status FROM jobs WHERE id=?', job.id).status, 'refused');
  assert.equal(f.status().status, 'refused');
  assert.equal(existsSync(f.ran), false);
});
