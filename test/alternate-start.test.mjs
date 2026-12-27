import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { bindCheckout } from '../dist/checkouts.js';
import { processIdentity, registerSession, setRole } from '../dist/coordination.js';
import { assertNoOrdinaryLauncher, launchLockPath } from '../dist/launch-admission.js';
import { acquireLaunchLock } from '../dist/launch.js';
import { getSupervisorPolicy } from '../dist/supervisor-policy.js';
import { assertRawSessionsGone } from '../dist/supervisor-sessions.js';
import { supervisorDigest } from '../dist/supervisor-snapshot.js';
import { askStart } from '../dist/supervisor-start.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixture } from './fixtures/controller.mjs';

const cli = resolve('bin/sassato.js');

function setup(t) {
  const f = fixture(t);
  f.s.actor = 'human';
  setRole(f.s, f.role, { working_dir: f.root });
  const stop = join(f.dir, 'STOP');
  const roles = [f.role];
  setWorkspaceSettings(f.s, { stop_file: stop, supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles });
  const profile = { version: 1, workspace: 'demo', role: f.role, task: f.task.id,
    taskVersion: f.s.task(f.task.id).version, checkout: f.checkout.checkout_id,
    model: 'gpt-fixture', effort: 'low', sandbox: 'workspace-write', approval: 'never' };
  const file = join(f.dir, 'alternate.json'), provider = join(f.dir, 'codex'), called = join(f.dir, 'provider-called');
  writeFileSync(provider, `#!/bin/sh\ntouch '${called}'\nexit 99\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${f.dir}${delimiter}${process.env.PATH}` };
  const run = (actor, args) => spawnSync(process.execPath, [cli, 'supervise', ...args, '--as', actor, '--workspace', 'demo', '--db', f.db, '--json'],
    { env, encoding: 'utf8', timeout: 8000 });
  const preview = (digest, actor = 'human') => run(actor, ['alternate-check', '--file', file, ...(digest ? ['--profile-digest', digest] : [])]);
  function write(value) { writeFileSync(file, JSON.stringify(value)); }
  write(profile);
  t.after(() => assert.equal(existsSync(called), false, 'An offline check ran the provider'));
  return { ...f, stop, profile, provider, run, preview, write };
}

function passed(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function refused(result, reason) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr + result.stdout, reason);
}

test('the offline profile is human-only, pins settings, and leaves no reservation or role change', t => {
  const f = setup(t), before = f.s.role(f.role);
  refused(f.preview(undefined, 'reviewer'), /requires a human/);
  const first = passed(f.preview());
  assert.equal(first.state, 'offline-only');
  assert.equal(first.provider, 'codex');
  assert.equal(first.role, f.role);
  assert.deepEqual(passed(f.preview(first.configuration_digest)), first);
  assert.deepEqual(f.s.role(f.role), before);
  f.write({ ...f.profile, effort: 'medium' });
  refused(f.preview(first.configuration_digest), /configuration changed/);
  f.write({ ...f.profile, activate: true });
  refused(f.preview(), /Invalid alternate profile/);
  f.write(f.profile);
  setRole(f.s, f.role, { model: 'claude-sonnet-5-6' });
  refused(f.preview(first.configuration_digest), /configuration changed/);
  assert.equal(f.s.role(f.role).provider, before.provider);
  assert.equal(f.s.get('SELECT count(*) n FROM managed_workers').n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-start'").n, 0);
  assert.equal(existsSync(launchLockPath(f.s, f.role)), false);
});

test('native and terminal dispatch reservations refuse a competing alternate launcher', t => {
  const f = setup(t);
  for (const options of [{}, { dispatch: { token: randomUUID() } }]) {
    const release = acquireLaunchLock(f.s, f.role, options);
    try { refused(f.preview(), /pending ordinary launcher/); } finally { release(); }
  }
  assert.equal(passed(f.preview()).state, 'offline-only');
});

test('a concurrent alternate reservation is visible to the trusted managed and ordinary paths', t => {
  const f = setup(t);
  // The staged check holds this existing role lock for its whole observation.
  const release = f.s.tx(() => {
    assertNoOrdinaryLauncher(f.s, f.role);
    return acquireLaunchLock(f.s, f.role);
  });
  try {
    assert.throws(() => assertNoOrdinaryLauncher(f.s, f.role), /pending ordinary launcher/);
    assert.throws(() => acquireLaunchLock(f.s, f.role), /Launch lock exists/);
    refused(f.preview(), /pending ordinary launcher/);
  } finally { release(); }
});

test('STOP and a recorded session with unknown liveness refuse an alternate check', t => {
  const f = setup(t);
  writeFileSync(f.stop, '');
  refused(f.preview(), /STOP/);
  unlinkSync(f.stop);
  const at = new Date().toISOString();
  f.s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)', f.s.ws, f.role, 'claude', at, at);
  refused(f.preview(), /live or uncertain registered session/);
});

test('a pending managed start prevents an alternate check and the ordinary lease is released', t => {
  const f = setup(t);
  askStart(f.s, f.role, { task: f.task.id, checkout: f.checkout.checkout_id });
  refused(f.preview(), /managed generation or start request/);
  assert.equal(existsSync(launchLockPath(f.s, f.role)), false);
});

async function providerProcess(t, f, provider) {
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
    { argv0: provider, cwd: f.root, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, 'exit');
    child.kill();
    await ended;
  });
  await once(child.stdout, 'data');
  return child;
}

test('a live unregistered Claude process in the checkout refuses alternate staging', async t => {
  const f = setup(t);
  await providerProcess(t, f, 'claude');
  assert.throws(() => assertRawSessionsGone(f.root), /live provider process/);
  refused(f.preview(), /live provider process|liveness is uncertain/);
  assert.equal(existsSync(launchLockPath(f.s, f.role)), false);
});

test('a provider-like raw process whose executable cannot be verified also refuses staging', async t => {
  const f = setup(t);
  await providerProcess(t, f, 'claude-unclassified');
  refused(f.preview(), /liveness is uncertain/);
});

test('the current-session interface verifies the reconciled process, session and checkout binding', async t => {
  const f = setup(t), pid = (await providerProcess(t, f, 'codex')).pid;
  const externalId = randomUUID(), at = new Date().toISOString();
  setRole(f.s, f.role, { provider: 'codex' });
  f.s.actor = f.role;
  const session = registerSession(f.s, { provider: 'codex', external_id: externalId, pid });
  const binding = bindCheckout(f.s, { checkout: f.checkout.checkout_id, directory: f.root, task: f.task.id,
    provider: 'codex', session: externalId });
  f.s.actor = 'human';
  setRole(f.s, f.role, { provider: 'claude' });
  const policy = getSupervisorPolicy(f.s), worker = randomUUID(), start = processIdentity(pid);
  const configuration = { evidence_kind: 'supervised' };
  const digest = supervisorDigest(configuration);
  f.s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,binding_id,generation,token_hash,
      state,provider,external_id,pid,process_start,configuration_digest,updated_at,context,checkout_id)
    VALUES(?,?,?,?,?,1,?,'running','codex',?,?,?,?,?,?,?)`,
    worker, f.s.ws, f.role, policy.controller_id, binding.id, digest, externalId, pid, start, digest, at,
    JSON.stringify({ evidence_kind: 'supervised', configuration, configuration_digest: digest, task_id: f.task.id }),
    f.checkout.checkout_id);
  f.s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,
      expected_task_versions,created_at,updated_at)
    VALUES(?,?,1,'first','complete','[]',?,?)`, randomUUID(), worker, at, at);
  const inspect = (actor = 'human') => f.run(actor, ['session-identity', f.role]);
  refused(inspect('reviewer'), /requires a human/);
  assert.deepEqual(passed(inspect()), { role: f.role, worker_id: worker, generation: 1, provider: 'codex',
    session: session.id, provider_session_id: externalId, pid, process_start: start, configuration_digest: digest });
  refused(f.preview(), /managed generation/);
  f.s.run('UPDATE checkout_bindings SET provider_session_id=? WHERE id=?', randomUUID(), binding.id);
  refused(inspect(), /checkout binding differs/);
});
