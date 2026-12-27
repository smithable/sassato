import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { bookJob, startBookedJob, writeClaim } from '../dist/job-bookings.js';
import { listJobs } from '../dist/jobs.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { Store } from '../dist/storage.js';
import { fixtureConfig } from './fixtures/team.mjs';

const runner = resolve('dist/job-booking-runner.js');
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
  const request = { db, role: 'a', workspace: 'team', kind: 'other', command, estimate: {}, gate, cwd: dir, path: process.env.PATH };
  const env = { ...process.env, SASSATO_JOB_SCOPE: '0' };
  const book = testTime => {
    const claim = bookJob(worker, request, testTime);
    const file = writeClaim(claim);
    t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
    return { claim, file };
  };
  const run = (file, role='a') => spawnSync(process.execPath, [runner, 'gate', file, role], { env, encoding:'utf8', timeout:20_000 });
  const status = () => admin.get('SELECT status,reason,job_id FROM job_bookings ORDER BY created_at DESC LIMIT 1');
  return { admin, worker, dir, gate, gateEnvironment, executable, ran, request, book, run, status };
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
  const captured = join(f.dir, 'captured');
  f.executable(join(f.dir, 'systemd-run'), '#!/bin/sh\nfor arg; do path="$previous"; previous="$arg"; done\nprintf "%s" "$path" > "$FIXTURE_CAPTURE"\nexit 1\n');
  const old = process.env.PATH;
  process.env.PATH = `${f.dir}:${old}`;
  process.env.FIXTURE_CAPTURE = captured;
  try { assert.throws(() => startBookedJob(f.worker, { ...f.request, log: join(f.dir, 'job.log') }), /service did not start/); }
  finally { process.env.PATH = old; delete process.env.FIXTURE_CAPTURE; }
  const path = readFileSync(captured, 'utf8');
  assert.equal(existsSync(path), false);
  assert.equal(f.status().status, 'refused');
  assert.deepEqual(listJobs(f.admin).jobs, []);
});

test('the CLI books and runs the gated payload without exposing either claim or worker credential', t => {
  const f = fixture(t), log = join(f.dir, 'job.log'), observed = join(f.dir, 'observed.json');
  f.executable(join(f.dir, 'systemd-run'), `#!${process.execPath}
const { closeSync, openSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { dirname } = require('node:path');
const args = process.argv.slice(2);
const [exe, ...command] = args.slice(args.indexOf('--') + 1);
const file = command[2];
const { secret } = JSON.parse(readFileSync(file, 'utf8'));
const modes = [statSync(file).mode & 0o777, statSync(dirname(file)).mode & 0o777];
const log = args.find(arg => arg.startsWith('StandardOutput=append:')).slice('StandardOutput=append:'.length);
const fd = openSync(log, 'w');
const child = spawnSync(exe, command, { stdio: ['ignore', fd, fd], timeout: 12_000 });
closeSync(fd);
const output = readFileSync(log, 'utf8');
const evidence = {
  modes, claimHash: createHash('sha256').update(secret).digest('hex'),
  claimExposed: args.some(arg => arg.includes(secret)) || output.includes(secret),
  workerExposed: Boolean(process.env.SASSATO_WORKER_TOKEN) ||
    args.some(arg => arg.includes(${JSON.stringify(workerToken)})) || output.includes(${JSON.stringify(workerToken)}),
};
writeFileSync(${JSON.stringify(observed)}, JSON.stringify(evidence));
process.exitCode = child.status ?? 1;
`);
  const bin = resolve('bin/sassato.js');
  const result = spawnSync(process.execPath, [bin, 'job', 'detach', '--as', 'a', '--workspace', 'team', '--db', f.request.db,
    '--kind', 'other', '--gate', f.gate, '--log', log, '--json', '--', ...f.request.command], {
    encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}`, SASSATO_ROLE: 'a', SASSATO_WORKER_GENERATION: '1', SASSATO_WORKER_TOKEN: workerToken },
  });
  assert.equal(result.status, 0, result.stderr);
  const evidence = JSON.parse(readFileSync(observed, 'utf8'));
  assert.deepEqual(evidence.modes, [0o600, 0o700]);
  assert.equal(evidence.claimExposed, false);
  assert.equal(evidence.workerExposed, false);
  const booking = JSON.parse(result.stdout).booking;
  assert.equal(f.admin.get('SELECT claim_hash FROM job_bookings WHERE id=?', booking).claim_hash, evidence.claimHash);
  assert.equal(readFileSync(f.ran, 'utf8'), 'ran');
  assert.equal(listJobs(f.admin).bookings[0].status, 'done');
});
