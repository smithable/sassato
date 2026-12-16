import assert from 'node:assert/strict';
import test from 'node:test';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { Store } from '../dist/storage.js';
import { processIdentity, send, setRole } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { providerConfigurationNow } from '../dist/provider-configuration.js';
import { configurationChangeNow, supervisorDigest } from '../dist/supervisor-snapshot.js';
import { idleAlreadyAsked, requestIdleShutdown } from '../dist/supervisor-idle.js';
import { startable } from '../dist/supervisor-start.js';
import { readySupervised } from '../dist/supervised.js';
import { saveCheckpoint } from '../dist/recovery-write.js';

// The test process stands in for the released generation. No bootstrap, waiter or signal.
async function running(t, provider, idle) {
  const f = fixture(t), { s, root, checkout, task } = f;
  const path = process.env.PATH, bin = join(f.dir, provider);
  process.env.PATH = f.dir + ':' + path;
  t.after(() => { process.env.PATH = path; });
  function replace(version, comment = '') {
    writeFileSync(bin + '.new', '#!/bin/sh\n[ "$1" = --version ] || exit 9\necho ' + version + '\n# ' + comment + '\n', { mode: 0o755 });
    renameSync(bin + '.new', bin);
  }
  replace('1.0');
  s.actor = 'human';
  setRole(s, 'builder', { kind: 'agent', provider, working_dir: root });
  const roles = ['builder'];
  setWorkspaceSettings(s, { supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles, finish_roles: roles });
  const configuration = { ...providerConfigurationNow(s, 'builder', { evidence_kind: 'supervised', argv_template: [] }), role_settings: s.role('builder') };
  assert.equal(configuration.executable, bin);
  s.actor = 'reviewer';
  const launch = await f.controller.beginLaunch({ role: 'builder', task: task.id, checkout: checkout.checkout_id,
    directory: root, configuration, idempotency_key: 'drift' }, f.maintenance, true);
  // Seed the already reconciled rows in this disposable database only.
  const at = new Date().toISOString(), start = processIdentity(process.pid);
  const context = JSON.parse(s.get('SELECT context FROM managed_workers').context);
  const session = s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)',
    s.ws, 'builder', provider, 'fixture', process.pid, start, at, at).lastInsertRowid;
  s.run('INSERT INTO checkout_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', 'binding', s.ws, s.task(task.id).id, 'builder',
    checkout.checkout_id, root, context.cwd_device, context.cwd_inode, session, provider, 'fixture', 'coding', at, null);
  s.run("UPDATE managed_workers SET state='running',pid=?,process_start=?,binding_id='binding',external_id='fixture'", process.pid, start);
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
  } else {
    send(s, ['builder'], 'Hand over the active task.', { handover: true });
  }
  s.run("UPDATE receipts SET state='done'");
  saveCheckpoint(own, { current: 'Fixture saved', next: 'Review', notes: 'Disposable', expected_version: 0 });
  const report = { version: 1, objective: 'Fixture', acceptance: ['Preserve state'], decisions: [], open_issues: [],
    validation: [], artifacts: [], next_action: 'Review', configuration: { digest: supervisorDigest(configuration), provenance: ['Assignment'] }, jobs: [] };
  const ready = () => readySupervised(own, report, s.task(task.id).version);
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
  return { s, ready, refused, replace, configuration, worker };
}

for (const provider of ['claude', 'codex']) for (const idle of [true, false]) {
  test(provider + (idle ? ' idle' : ' active handover') + ' refuses version drift without writing', async t => {
    const f = await running(t, provider, idle);
    f.replace('2.0');
    f.refused(/version 1\.0 -> 2\.0.*save your checkpoint.*HA.*do not retry.*retire builder.*starts nothing/i);
    if (idle) {
      const before = f.s.get('SELECT total_changes() AS n').n;
      requestIdleShutdown(f.s, f.worker());
      assert.equal(f.s.get('SELECT total_changes() AS n').n, before);
    }
  });
}

test('the snapshot compares reported settings, not executable bytes', async t => {
  const f = await running(t, 'codex', true);
  f.replace('1.0', 'different bytes');
  assert.equal(configurationChangeNow(f.s, 'builder', f.configuration), undefined);
  f.s.actor = 'human';
  setRole(f.s, 'builder', { model: 'private-model' });
  f.refused(/changed for builder \(model; role_settings.model\)/);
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
