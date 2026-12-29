import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { assertOrdinaryLaunchAllowed, grantManagedWatch, grantCredentials } from '../dist/launch-admission.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { enrollPendingWake, enrollment, closePendingWake } from '../dist/pending-wake.js';

const thread = 'f837a924-bc2e-472b-9bca-07b93cc531ae', controller = '11111111-2222-4333-8444-555555555555';
const credentials = { generation: '1', token: 'x'.repeat(40) };
function fixture(t, state = 'running') {
  const dir = mkdtempSync(join(tmpdir(), 'sas-admit-')), db = join(dir, 'db');
  const operator = new Store(db, 'human', { create: true });
  initWorkspace(operator, 'team', { roles: [{ name: 'human', kind: 'human' }, { name: 'b', provider: 'codex', working_dir: dir }] });
  operator.use('team');
  const worker = new Store(db, 'b', { managedCredentials: credentials }); worker.use('team');
  const at = new Date().toISOString();
  const sessionId = Number(operator.run('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)', operator.ws, 'b', 'codex', thread, process.pid, at, at).lastInsertRowid);
  operator.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,?,?,?)', controller, operator.ws, 'human', '/x', at);
  operator.run('INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,external_id,configuration_digest,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', 'w1', operator.ws, 'b', controller, 1, workerTokenHash(credentials.token), state, 'codex', thread, 'd', at);
  t.after(() => { worker.close(); operator.close(); rmSync(dir, { recursive: true, force: true }); });
  const log = () => operator.all("SELECT action,detail FROM events WHERE entity='watch-admission' ORDER BY id").map((r) => [r.action, JSON.parse(r.detail)]);
  return { operator, worker, log, sessionId, set: (s) => operator.run("UPDATE managed_workers SET state=?", s) };
}

test('an ordinary launch is refused for a managed role, every time, with or without a thread (T2425)', (t) => {
  const f = fixture(t);
  assert.throws(() => assertOrdinaryLaunchAllowed(f.operator, 'b'), /reserved by a managed generation/);
  assert.throws(() => assertOrdinaryLaunchAllowed(f.operator, 'b', { role: 'b', thread }), /reserved by a managed generation/, 'a forged grant is no grant');
  assert.deepEqual(f.log().map((e) => e[0]), ['refused', 'refused'], 'each refusal is a logged line');
});

test('the supervisor start path gets a grant only for the worker\'s own thread, controller and a running or ready state; each is logged (T2425)', (t) => {
  const f = fixture(t);
  assert.throws(() => grantManagedWatch(f.operator, 'b', 'other-thread', controller, credentials), /not this managed generation's own/);
  assert.throws(() => grantManagedWatch(f.operator, 'b', thread, 'someone-else', credentials), /not the worker's controller/);
  assert.throws(() => grantManagedWatch(f.operator, 'b', thread, controller, { ...credentials, token: 'y'.repeat(40) }), /credentials are not this generation's/);
  assert.throws(() => grantManagedWatch(f.operator, 'b', thread, controller, { ...credentials, generation: '2' }), /credentials are not this generation's/);
  for (const state of ['exited', 'blocked', 'stopped', 'retiring']) { f.set(state); assert.throws(() => grantManagedWatch(f.operator, 'b', thread, controller, credentials), /not running or ready/, state); }
  for (const state of ['running', 'ready']) { f.set(state); assert.equal(grantManagedWatch(f.operator, 'b', thread, controller, credentials).thread, thread); }
  assert.deepEqual(f.log().map((e) => e[0]), Array(8).fill('refused').concat(['allowed', 'allowed']));
});

test('a grant admits one enrollment, again checks the worker at each use, and a second watch for the same generation is refused (T2425)', (t) => {
  const f = fixture(t);
  assert.throws(() => enrollPendingWake(f.worker, { session: f.sessionId, thread }), /reserved by a managed generation/, 'no grant, no enrollment');
  const grant = grantManagedWatch(f.operator, 'b', thread, controller, credentials);
  const epoch = enrollPendingWake(f.worker, { session: f.sessionId, thread }, grant);
  assert.deepEqual(grantCredentials(grant), credentials, 'the watch writes as the role with the generation\'s own credentials');
  assert.equal(enrollment(f.worker, epoch).thread, thread, 'the open watch reads on without a grant');
  assert.throws(() => enrollPendingWake(f.worker, { session: f.sessionId, thread }, grant), /Close the existing waiter enrollment/, 'a second watch for the same generation');
  f.set('blocked');
  assert.throws(() => enrollment(f.worker, epoch), /not running or ready/, 'a blocked worker ends the watch\'s reads');
  f.set('running'); closePendingWake(f.worker, epoch);
  f.set('exited');
  assert.throws(() => enrollPendingWake(f.worker, { session: f.sessionId, thread }, grant), /not running or ready|no new writes are allowed/, 'a grant does not outlive the worker\'s state');
});

test('a grant is for one generation and one thread (T2425)', (t) => {
  const f = fixture(t);
  const grant = grantManagedWatch(f.operator, 'b', thread, controller, credentials);
  assert.throws(() => enrollPendingWake(f.worker, { session: f.sessionId, thread: 'another-thread' }, grant), /thread the grant does not name/);
  f.operator.run('UPDATE managed_workers SET generation=2');
  assert.throws(() => assertOrdinaryLaunchAllowed(f.operator, 'b', grant), /another generation/, 'a replacement generation on the same thread');
});

/** What went to stderr while `fn` ran. */
function printed(t, fn) {
  const lines = [], mock = t.mock.method(console, 'error', (line) => lines.push(line));
  try { fn(); } finally { mock.mock.restore(); }
  return lines;
}

test('a refusal inside a transaction is recorded after the rollback, not printed (T2480)', (t) => {
  const f = fixture(t);
  assert.deepEqual(printed(t, () => assert.throws(() => f.operator.tx(() => {
    f.operator.run('UPDATE managed_workers SET generation=7');
    assertOrdinaryLaunchAllowed(f.operator, 'b');
  }), /reserved by a managed generation/)), []);
  assert.equal(f.operator.get('SELECT generation FROM managed_workers').generation, 1, 'the refused transaction is rolled back');
  assert.deepEqual(f.log().map((e) => e[0]), ['refused']);
});

test('a refused enrollment of the managed worker itself is recorded with its own credentials (T2480)', (t) => {
  const f = fixture(t);
  assert.deepEqual(printed(t, () => assert.throws(() => enrollPendingWake(f.worker, { session: f.sessionId, thread }), /reserved by a managed generation/)), []);
  assert.deepEqual(f.log().map((e) => e[0]), ['refused']);
});

test('a refusal caught inside a transaction that commits is recorded once, after the commit (T2480)', (t) => {
  const f = fixture(t);
  assert.deepEqual(printed(t, () => f.operator.tx(() => {
    f.operator.tx(() => assert.throws(() => assertOrdinaryLaunchAllowed(f.operator, 'b'), /reserved/));
    assert.deepEqual(f.log(), [], 'not yet written');
  })), []);
  assert.deepEqual(f.log().map((e) => e[0]), ['refused']);
  f.operator.tx(() => {});
  assert.equal(f.log().length, 1, 'nothing is written twice');
});

test('a frozen worker\'s refusal still goes to stderr and keeps its error (T2480)', (t) => {
  const f = fixture(t, 'blocked');
  const lines = printed(t, () => assert.throws(() => f.worker.snapshot(() => assertOrdinaryLaunchAllowed(f.worker, 'b')), /reserved by a managed generation/));
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).action, 'refused');
  assert.deepEqual(f.log(), []);
});

test('a deferred refusal is recorded in the workspace it was made in, not one chosen before the transaction ends (T2480)', (t) => {
  const f = fixture(t);
  const team = f.operator.ws;
  initWorkspace(f.operator, 'other', { roles: [{ name: 'human', kind: 'human' }] });
  f.operator.use('team');
  f.operator.tx(() => {
    assert.throws(() => assertOrdinaryLaunchAllowed(f.operator, 'b'), /reserved/);
    f.operator.use('other');
  });
  assert.deepEqual(f.operator.all("SELECT workspace_id FROM events WHERE entity='watch-admission'").map((r) => r.workspace_id), [team]);
});
