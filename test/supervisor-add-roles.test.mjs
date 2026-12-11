import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixtures/controller.mjs';
import { setRole } from '../dist/coordination.js';
import { addTask, takeTask } from '../dist/tasks.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { captureFixtureConfiguration } from '../dist/supervisor-snapshot.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { FixtureController } from '../dist/fixture-controller.js';
import { getSupervisorPolicy } from '../dist/supervisor-policy.js';

const state = mkdtempSync(join(tmpdir(), 'sassato-state-'));
const run = (f, args, as = 'human') => {
  const r = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'supervise', 'add-roles', ...args, '--as', as, '--workspace', 'demo', '--json'], { env: { ...process.env, SASSATO_DB: f.db, XDG_STATE_HOME: state }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('a human adds worker roles after a first generation exists, an agent cannot, and the supervisor then permits the role (T3016)', async (t) => {
  const f = fixture(t), secret = await f.launch();
  assert.ok(f.s.get('SELECT id FROM managed_workers WHERE id=?', secret.worker_id), 'a generation exists');
  const controllerActor = f.s.actor; f.s.actor = 'human'; setRole(f.s, 'extra', { kind: 'agent', provider: 'claude' });
  f.s.actor = 'extra'; const task = addTask(f.s, { title: 'Work for the added role' }); takeTask(f.s, task.id);
  saveNotificationProgress(f.s, { cursor: f.s.get('SELECT max(id) n FROM events').n, expected_version: 0 }); f.s.actor = controllerActor;
  const before = getSupervisorPolicy(f.s);
  const launch = (controller) => controller.beginLaunch({ role: 'extra', task: task.id, checkout: f.checkout.checkout_id, directory: f.root, configuration: captureFixtureConfiguration(f.s, 'extra', f.program), idempotency_key: 'extra-start' }, f.maintenance);
  f.lock.close(); const lockBefore = acquireSupervisorLock(f.controllerPath, 'exclusive');
  await assert.rejects(() => launch(new FixtureController(f.s, lockBefore)), /outside human policy/);
  lockBefore.close();

  const agent = run(f, ['--roles', 'extra'], 'builder'); assert.notEqual(agent.code, 0); assert.match(agent.err + agent.out, /human/i);
  assert.deepEqual(getSupervisorPolicy(f.s), before, 'a refused call changes nothing');
  assert.notEqual(run(f, ['--roles', 'nobody']).code, 0, 'a role that does not exist');
  assert.notEqual(run(f, ['--roles', before.worker_roles[0]]).code, 0, 'a role already in the list');
  assert.notEqual(run(f, ['--roles', before.controller_role]).code, 0, 'the controller is no worker');
  assert.notEqual(run(f, ['--roles', 'extra', '--maximum', '0']).code, 0, 'the limit never falls');

  const added = run(f, ['--roles', 'extra']); assert.equal(added.code, 0, added.err + added.out);
  const after = getSupervisorPolicy(f.s);
  assert.deepEqual(after.worker_roles, [...before.worker_roles, 'extra']);
  assert.equal(after.maximum_workers, before.maximum_workers + 1);
  assert.deepEqual({ ...after, worker_roles: before.worker_roles, maximum_workers: before.maximum_workers }, before, 'nothing else changes');
  const event = JSON.parse(f.s.get("SELECT actor, detail FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1").detail);
  assert.deepEqual(event.added, ['extra']);
  const logged = readFileSync(join(state, 'sassato', 'supervisor.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual([logged.event, logged.by, logged.roles, logged.maximum_workers, typeof logged.ts], ['roles-added', 'human', ['extra'], 2, 'string'], 'the supervisor log says who and when');
  assert.equal(f.s.get("SELECT actor FROM events WHERE entity='supervisor-policy' ORDER BY id DESC LIMIT 1").actor, 'human');

  const names = Array.from({ length: 31 }, (_, i) => 'slot-' + i);
  f.s.actor = 'human'; for (const name of names) setRole(f.s, name, { kind: 'agent', provider: 'claude' }); f.s.actor = controllerActor;
  assert.notEqual(run(f, ['--roles', names.join(',')]).code, 0, 'a list of 33 roles is refused');
  assert.deepEqual(getSupervisorPolicy(f.s).worker_roles.length, 2, 'the refused call changes nothing');
  assert.equal(run(f, ['--roles', names.slice(0, 30).join(',')]).code, 0, 'a list of exactly 32 roles is accepted');
  assert.equal(getSupervisorPolicy(f.s).worker_roles.length, 32);
  assert.notEqual(run(f, ['--roles', names[30]]).code, 0, 'the 33rd role is refused');
  const lockAfter = acquireSupervisorLock(f.controllerPath, 'exclusive'); t.after(() => lockAfter.close());
  await assert.rejects(() => launch(new FixtureController(f.s, lockAfter)), /already reserved by a durable managed launch/, 'the policy now permits the role; only the live generation holds the checkout');
});
