import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { Store } from '../dist/storage.js';
import { processIdentity, send, setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { providerConfigurationNow } from '../dist/provider-configuration.js';
import { configurationChangeNow, supervisorDigest, supervisedUpdate, captureSupervisorSnapshot } from '../dist/supervisor-snapshot.js';
import { idleAlreadyAsked, requestIdleShutdown } from '../dist/supervisor-idle.js';
import { startable } from '../dist/supervisor-start.js';
import { readySupervised, reconcileSupervised, supervisedAssignment } from '../dist/supervised.js';
import { saveCheckpoint } from '../dist/recovery-write.js';

// The test process stands in for the released generation. No bootstrap, waiter or signal.
async function running(t, provider, idle, versioned = false, separate = false) {
  const f = fixture(t), { s, root, checkout, task } = f;
  const path = process.env.PATH, bin = join(f.dir, provider);
  process.env.PATH = f.dir + ':' + path;
  t.after(() => { process.env.PATH = path; });
  function replace(version, comment = '', root = f.dir) {
    const target = !versioned ? bin : provider === 'claude'
      ? join(root, '.local/share/claude/versions', version)
      : join(root, '.codex/packages/standalone/releases', version + '-x86_64-unknown-linux-musl/bin/codex');
    mkdirSync(dirname(target), { recursive: true });
    const output = provider === 'claude' ? version + ' (Claude Code)' : 'codex-cli ' + version;
    writeFileSync(target + '.new', '#!/bin/sh\n[ "$1" = --version ] || exit 9\necho "' + output + '"\n# ' + comment + '\n', { mode: 0o755 });
    renameSync(target + '.new', target);
    if (versioned) {
      symlinkSync(target, bin + '.link');
      renameSync(bin + '.link', bin);
    }
    return target;
  }
  const original = replace('1.0.0');
  s.actor = 'human';
  setRole(s, 'builder', { kind: 'agent', provider, working_dir: root });
  const roles = ['builder'];
  setWorkspaceSettings(s, { supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles, finish_roles: roles });
  const configuration = { ...providerConfigurationNow(s, 'builder', { evidence_kind: 'supervised', argv_template: [] }), role_settings: s.role('builder') };
  assert.equal(configuration.executable, original);
  s.actor = 'reviewer';
  const launch = await f.controller.beginLaunch({ role: 'builder', task: task.id, checkout: checkout.checkout_id,
    directory: root, configuration, idempotency_key: 'drift' }, f.maintenance, true);
  // Seed the already reconciled rows in this disposable database only.
  const child = separate && fork(new URL('./fixtures/ready-worker.mjs', import.meta.url), [], {
    env: { PATH: process.env.PATH }, execArgv: [],
  });
  const exited = child && once(child, 'exit');
  async function finish() {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exited, [0, null]);
  }
  if (child) t.after(finish);
  const pid = child ? child.pid : process.pid;
  const at = new Date().toISOString(), start = processIdentity(pid);
  const context = JSON.parse(s.get('SELECT context FROM managed_workers').context);
  const session = s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)',
    s.ws, 'builder', provider, 'fixture', pid, start, at, at).lastInsertRowid;
  s.run('INSERT INTO checkout_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', 'binding', s.ws, s.task(task.id).id, 'builder',
    checkout.checkout_id, root, context.cwd_device, context.cwd_inode, session, provider, 'fixture', 'coding', at, null);
  s.run("UPDATE managed_workers SET state='running',pid=?,process_start=?,binding_id='binding',external_id='fixture'", pid, start);
  s.run("UPDATE managed_transitions SET state='complete',bootstrap_released_at=?", at);
  const managedCredentials = { generation: '1', token: launch.worker_token };
  const own = new Store(f.db, 'builder', { managedCredentials });
  own.use('demo');
  t.after(() => own.close());
  const worker = () => s.get('SELECT * FROM managed_workers');
  if (provider === 'claude') {
    own.event('waiter', 'builder', 'armed', {});
    own.event('waiter', 'builder', 'ended', {});
  }
  if (idle) {
    s.run("UPDATE tasks SET status='done'");
    requestIdleShutdown(s, worker());
    assert.ok(idleAlreadyAsked(s, worker()));
  } else if (idle === false) {
    send(s, ['builder'], 'Hand over the active task.', { handover: true });
  }
  s.run("UPDATE receipts SET state='done'");
  saveCheckpoint(own, { current: 'Fixture saved', next: 'Review', notes: 'Disposable', expected_version: 0 });
  const report = { version: 1, objective: 'Fixture', acceptance: ['Preserve state'], decisions: [], open_issues: [],
    validation: [], artifacts: [], next_action: 'Review', configuration: { digest: supervisorDigest(configuration), provenance: ['Assignment'] }, jobs: [] };
  const ready = () => {
    const version = s.task(task.id).version;
    if (!child) return readySupervised(own, report, version);
    const reply = once(child, 'message');
    child.send({ db: f.db, managedCredentials, report, version });
    return reply.then(([result]) => result);
  };
  // All writes on both connections, including updates restored to their original values.
  const changes = () => [s, own].map(db => db.get('SELECT total_changes() AS n').n);
  function refused(message) {
    const before = changes();
    assert.throws(ready, error => {
      assert.equal(error.code, 4);
      assert.match(error.message, message);
      assert.ok(!error.message.includes(f.dir) && !error.message.includes('private-model'));
      return true;
    });
    assert.deepEqual(changes(), before, 'worker, transitions, briefs, checkpoint, events and assignments untouched');
    assert.equal(worker().state, 'running');
    assert.equal(worker().configuration_digest, report.configuration.digest);
    assert.throws(() => startable(s, 'builder', task.id, checkout.checkout_id, true), /managed generation already/);
  }
  return { ...f, ready, finish, refused, replace, configuration, worker, own, changes };
}

// No idle or handover request. A job may outlive the command that started it.
for (const [status, orphans] of [['running', null], ['waiting', null], ['done', '[123]']]) {
  test('assignment remains read-only during a ' + status + ' job' + (orphans ? ' with unknown descendants' : ''), async t => {
    const { s, own, changes, refused, task } = await running(t, 'codex');
    const expected = supervisedAssignment(own);
    assert.equal(expected.task, task.id);
    assert.equal(expected.state, 'running');
    s.run(`INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at,orphans)
      VALUES(?,'builder','test','[]',?,1,1,1,?,datetime('now'),?)`, s.ws, status, process.pid, orphans);
    const before = changes();
    assert.deepEqual(supervisedAssignment(own), expected);
    assert.deepEqual(changes(), before);
    refused(/Running or unknown jobs block handover/);

    s.run("UPDATE managed_workers SET state='reconciling'");
    assert.deepEqual(supervisedAssignment(own), { ...expected, state: 'reconciling' });
    assert.throws(() => reconcileSupervised(own, 'other'), /Running or unknown jobs block handover/);
  });
}

test('a live waiter permits assignment reads but still blocks handover', async t => {
  const { s, own, changes, refused } = await running(t, 'claude');
  const expected = supervisedAssignment(own);
  s.run("INSERT INTO supervisor_waiters VALUES('live',?,'builder',?,?,1,0,datetime('now'),NULL)",
    s.ws, process.pid, processIdentity(process.pid));
  const before = changes();
  assert.deepEqual(supervisedAssignment(own), expected);
  assert.deepEqual(changes(), before);
  refused(/live or unknown waiter blocks handover/);
});

test('assignment still checks the lifecycle, caller identity, generation and STOP', async t => {
  const { s, own, worker } = await running(t, 'codex');
  const read = () => supervisedAssignment(own);
  const original = worker();
  s.run("UPDATE managed_workers SET state='ready'");
  assert.throws(read, /assignment is frozen/);
  s.run("UPDATE managed_workers SET state='running', process_start='wrong'");
  assert.throws(read, /proven live ancestry/);
  s.run("UPDATE managed_workers SET process_start=?, token_hash=?", original.process_start, '0'.repeat(64));
  assert.throws(read, /authentication/);
  s.run("UPDATE managed_workers SET token_hash=?, generation=2", original.token_hash);
  s.run('UPDATE managed_transitions SET generation=2');
  assert.throws(read, /generation is missing or stale/);
  s.run('UPDATE managed_workers SET generation=1');
  s.run('UPDATE managed_transitions SET generation=1');
  for (const role of ['builder', 'reviewer']) {
    s.run("INSERT INTO stop_requests(workspace_id,role,requested_at,requested_by) VALUES(?,?,datetime('now'),'human')", s.ws, role);
    assert.throws(read, /STOP prevents supervised lifecycle work/);
    s.run('DELETE FROM stop_requests');
  }
});

for (const provider of ['claude', 'codex']) for (const idle of [true, false]) {
  test(provider + (idle ? ' idle' : ' active handover') + ' records a version update without rewriting the launch', async t => {
    const f = await running(t, provider, idle, true, true);
    const before = f.worker();
    f.replace('2.0.0');
    assert.throws(() => captureSupervisorSnapshot(f.s, 'builder', f.checkout.checkout_id, f.root, f.configuration), /configuration changed/);
    const result = await f.ready();
    assert.equal(result.state, 'ready', result.error);
    assert.deepEqual(result.provider_update, { from: '1.0.0', to: '2.0.0' });
    const after = f.worker();
    for (const key of ['generation', 'context', 'configuration_digest', 'binding_id', 'pid', 'process_start'])
      assert.equal(after[key], before[key], key);
    const drain = f.s.get("SELECT * FROM managed_transitions WHERE state='ready'");
    assert.deepEqual(JSON.parse(drain.payload).provider_updates.ready, result.provider_update);
    await assert.rejects(f.controller.startReplacement(drain.id, f.maintenance), /Verified fixture exit/);
    f.replace('2.1.0');
    const retiring = await f.controller.prepareFixtureRetirement(drain.id, f.maintenance);
    assert.deepEqual(JSON.parse(retiring.payload).provider_updates.retirement, { from: '1.0.0', to: '2.1.0' });
    assert.equal(f.worker().configuration_digest, before.configuration_digest);
    const scope = { kind: 'supervised', worker_id: before.id, generation: before.generation,
      pid: before.pid, process_start: before.process_start, descendants: 'empty' };
    await assert.rejects(f.controller.recordFixtureExit(drain.id, scope, f.maintenance), /not conclusively exited/);
    await f.finish();
    f.replace('2.2.0');
    const exit = await f.controller.recordFixtureExit(drain.id, scope, f.maintenance);
    assert.deepEqual(JSON.parse(exit.payload).provider_updates.exit, { from: '1.0.0', to: '2.2.0' });
    assert.equal(f.worker().configuration_digest, before.configuration_digest);
    const updates = () => f.s.all("SELECT detail FROM events WHERE entity='managed-transition' AND entity_id=? ORDER BY id", drain.id)
      .map(row => JSON.parse(row.detail).provider_update);
    assert.deepEqual(updates(), Object.values(JSON.parse(exit.payload).provider_updates));
    if (idle) return;
    const target = f.replace('2.3.0');
    const next = await f.controller.startReplacement(drain.id, f.maintenance);
    assert.equal(next.generation, 2);
    const successor = JSON.parse(f.worker().context).configuration;
    assert.equal(successor.executable, target);
    assert.equal(f.worker().configuration_digest, supervisorDigest(successor));
    const payload = JSON.parse(f.s.get('SELECT payload FROM managed_transitions WHERE id=?', drain.id).payload);
    assert.deepEqual(updates(), Object.values(payload.provider_updates));
    assert.equal(payload.previous_handoff.ready_context.configuration_digest, before.configuration_digest);
    assert.deepEqual(payload.provider_updates.replacement, { from: '1.0.0', to: '2.3.0' });
  });
}

test('work arriving after the idle request still prevents ready across a version change', async t => {
  const f = await running(t, 'codex', true, true);
  f.replace('2.0.0');
  f.s.run("UPDATE tasks SET status='doing'");
  f.refused(/prevent idle shutdown/);
});

test('a same-path version change is recorded', async t => {
  const f = await running(t, 'codex', false);
  f.replace('2.0.0');
  assert.deepEqual(f.ready().provider_update, { from: '1.0.0', to: '2.0.0' });
});

test('moving an idle worker to another installation still refuses, without a second request', async t => {
  const f = await running(t, 'claude', true, true);
  f.replace('2.0.0', '', join(f.dir, 'other'));
  f.refused(/executable.*save your checkpoint.*tell the assistant.*do not retry.*retire builder.*starts nothing/i);
  const before = f.s.get('SELECT total_changes() AS n').n;
  requestIdleShutdown(f.s, f.worker());
  assert.equal(f.s.get('SELECT total_changes() AS n').n, before);
});

test('the snapshot compares reported settings, not executable bytes', async t => {
  const f = await running(t, 'codex', true);
  f.replace('1.0.0', 'different bytes');
  assert.equal(configurationChangeNow(f.s, 'builder', f.configuration), undefined);
  f.replace('2.0.0');
  f.s.actor = 'human';
  setRole(f.s, 'builder', { model: 'private-model' });
  f.refused(/changed for builder \(model; role_settings.model; version 1\.0\.0 -> 2\.0\.0\)/);
});

test('a different executable path with the same version still blocks ready', async t => {
  const f = await running(t, 'claude', false);
  const bin = f.configuration.executable;
  renameSync(bin, bin + '.moved');
  symlinkSync(bin + '.moved', bin);
  f.refused(/changed for builder \(executable\)/);
});

test('unchanged idle generation can still declare ready', async t => {
  const f = await running(t, 'claude', true);
  assert.equal(f.ready().state, 'ready');
});

test('only version slots can differ, with the same provider, tree, platform and other settings', () => {
  const root = '/opt/.codex/packages/standalone/releases/';
  const bin = '-x86_64-unknown-linux-musl/bin/codex';
  const launch = { evidence_kind: 'supervised', provider: 'codex', version: 'codex-cli 1.0.0', executable: root + '1.0.0' + bin,
    role_settings: { model: 'original' }, argv_template: ['--a'] };
  const current = { ...launch, version: 'codex-cli 2.0.0', executable: root + '2.0.0' + bin };
  assert.deepEqual(supervisedUpdate(launch, current), { from: '1.0.0', to: '2.0.0' });
  for (const key of ['provider','model','effort','sandbox','approval','permission_mode','cwd','argv_template','role_settings','evidence_kind']) {
    assert.equal(supervisedUpdate(launch, { ...current, [key]: 'other' }), undefined, key);
  }
  for (const executable of [root + '3.0.0' + bin, root + '2.0.0-arm/bin/codex', current.executable + '-other',
    '/other' + current.executable, root + '../releases/2.0.0' + bin, '/opt/claude/versions/2.0.0']) {
    assert.equal(supervisedUpdate(launch, { ...current, executable }), undefined, executable);
  }
  for (const version of ['codex-cli 1.0.0', 'codex-cli 2.0.0 extra', '', '2'.repeat(1000)]) {
    assert.equal(supervisedUpdate(launch, { ...current, version }), undefined);
  }
  const fixture = { ...launch, evidence_kind: 'fixture-only' };
  assert.equal(supervisedUpdate(fixture, { ...fixture, version: '2.0.0' }), undefined);
});
