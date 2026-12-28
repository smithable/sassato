import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { inspectCheckout, listCheckouts, registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { launchLockPath } from '../dist/launch-admission.js';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { FIXTURE } from '../dist/supervisor-kind.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { freshCheckout } from '../dist/supervisor-placement.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { previewCheckoutRebind, rebindCheckout } from '../dist/supervisor-rebind.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { stripCheckoutRebindSql } from './fixtures/team.mjs';

const cli = resolve('bin/sassato.js');
const linux = { skip: process.platform !== 'linux' };
const goneAt = '2000-01-01T00:00:00.000Z';

function fixture(t, { retire = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-rebind-'));
  const repo = join(dir, 'repo'), root = join(dir, 'start'), db = join(dir, 'state.db');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  mkdirSync(repo);
  git('init', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Initial');
  git('worktree', 'add', '--detach', root);
  const ctx = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { ctx.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(ctx, 'fixture', { roles: [
    { name: 'human', kind: 'human' }, { name: 'relay' }, { name: 'controller' },
    { name: 'worker', provider: 'codex', working_dir: root },
  ] });
  setWorkspaceSettings(ctx, { human_relays: { human: ['relay'] }, said_relays: ['relay'], stop_file: join(dir, 'stop') });
  const checkout = registerCheckout(ctx, root);
  const policy = setSupervisorPolicy(ctx, { version: 1, controller_id: randomUUID(), controller_role: 'controller',
    worker_roles: ['worker'], repository_ids: [checkout.repository_id], controller_lock: join(dir, 'controller.lock'),
    maintenance_lock: join(dir, 'maintenance.lock'), maximum_workers: 1 });
  const task = ctx.run("INSERT INTO tasks(workspace_id,id,title,status,created_at,updated_at,creator) VALUES(?,1,'Fixture task','open',?,?,'human')", ctx.ws, goneAt, goneAt);
  assert.equal(task.changes, 1);
  const session = ctx.run(`INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at,ended_at)
    VALUES(?,'worker','codex','old-thread',1073741824,'fixture:1',?,?,?)`, ctx.ws, goneAt, goneAt, goneAt).lastInsertRowid;
  const bind = 'fixture-binding';
  ctx.run(`INSERT INTO checkout_bindings(id,workspace_id,task_id,role,checkout_id,working_dir,cwd_device,cwd_inode,session_row_id,provider,provider_session_id,mode,created_at)
    VALUES(?,?,1,'worker',?,?,?,?,?,'codex','old-thread','coding',?)`,
    bind, ctx.ws, checkout.checkout_id, root, checkout.identity.root_device, checkout.identity.root_inode, session, goneAt);
  ctx.run("INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,'controller',?,?)",
    policy.controller_id, ctx.ws, policy.controller_lock, goneAt);
  ctx.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,binding_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,checkout_id)
    VALUES('fixture-worker',?,'worker',?,?,1,'fixture-token-hash','exited','codex','fixture-config',?,?,?)`,
    ctx.ws, policy.controller_id, bind, goneAt, JSON.stringify({ evidence_kind: FIXTURE }), checkout.checkout_id);
  ctx.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at)
    VALUES('fixture-transition','fixture-worker',1,'fixture-intent','complete','[]',?,?)`, goneAt, goneAt);
  if (retire) retireGeneration(ctx, 'worker', 'Verified fixture retirement', {
    log: () => {}, units: { members: () => [], cgroup: () => null, show: () => ({ active: 'inactive' }) },
    read: path => path.endsWith('/environ') ? '' : readFileSync(path, 'utf8'),
  });
  let replacement = 0;
  const recreate = () => {
    // Keep the old directory and Git administration entry alive so the filesystem cannot reuse their inodes.
    git('worktree', 'move', root, join(dir, 'previous-' + ++replacement));
    git('worktree', 'add', '--detach', root);
  };
  const preview = () => previewCheckoutRebind(ctx, 'worker');
  const args = ({ retirement, fingerprint, checkout }, reason = 'Recreated start folder') =>
    ['supervise', 'rebind-checkout', 'worker', '--checkout', checkout, '--retirement', retirement, '--fingerprint', fingerprint, '--reason', reason];
  const argv = (args, as) => [cli, '--db', db, '--workspace', 'fixture', '--as', as, '--json', ...args];
  const env = actor => ({ ...process.env, SASSATO_ROLE: actor });
  const run = (args, as = 'human', actor = as) => spawnSync(process.execPath, argv(args, as),
    { env: env(actor), encoding: 'utf8', timeout: 15000 });
  const events = () => ctx.all("SELECT * FROM events WHERE entity='supervisor-checkout-rebind'");
  return { ctx, dir, repo, root, db, checkout, bind, policy, git, recreate, preview, args, argv, env, run, events };
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a human rebinds the recreated start folder after retirement, with a fresh ID and intact history', linux, t => {
  const f = fixture(t), old = f.checkout.checkout_id;
  assert.throws(f.preview, /not both been replaced/);
  f.recreate();
  assert.throws(() => registerCheckout(f.ctx, f.root), /explicit rebind/);
  const role = f.ctx.role('worker'), history = f.ctx.get('SELECT * FROM checkout_bindings WHERE id=?', f.bind);
  const observed = ok(f.run(['supervise', 'rebind-checkout', 'worker', '--dry-run'], 'relay'));
  assert.deepEqual(observed, f.preview());
  assert.equal(observed.checkout, old);
  assert.equal(observed.directory, f.root);
  assert.equal(f.events().length, 0);
  const command = f.args(observed);
  assert.match(f.run(command, 'relay').stderr, /requires a human role/);
  assert.match(f.run(command, 'human', 'relay').stderr, /without recorded approval/);
  assert.equal(f.events().length, 0);
  const after = ok(f.run(command));
  assert.notEqual(after.checkout, old);
  assert.equal(after.fingerprint, observed.fingerprint);
  assert.equal(after.retirement, observed.retirement);
  assert.throws(() => inspectCheckout(f.ctx, old), /superseded/);
  assert.equal(inspectCheckout(f.ctx, after.checkout).checkout_root, f.root);
  assert.equal(registerCheckout(f.ctx, f.root).checkout_id, after.checkout);
  assert.deepEqual(listCheckouts(f.ctx).map(row => row.checkout_id), [after.checkout]);
  assert.deepEqual(f.ctx.get('SELECT * FROM checkout_bindings WHERE id=?', f.bind), history);
  assert.ok(history.released_at);
  assert.deepEqual(f.ctx.role('worker'), role);
  assert.equal(freshCheckout(f.ctx, 'worker'), after.checkout);
  assert.equal(f.ctx.get('SELECT count(*) n FROM managed_workers').n, 0);
  assert.equal(f.ctx.get("SELECT count(*) n FROM events WHERE entity='supervisor-start'").n, 0);
  const [event] = f.events();
  assert.equal(event.actor, 'human');
  assert.equal(event.entity_id, 'worker');
  assert.equal(JSON.parse(event.detail).previous_checkout, old);
  assert.match(f.run(command).stderr, /superseded/);
  assert.equal(f.events().length, 1);
});

test('the relay needs the exact fingerprint and retirement explicitly approved on the question', linux, t => {
  const f = fixture(t);
  f.recreate();
  const approved = f.preview(), command = f.args(approved, 'Recreated');
  const line = ['sassato', ...command].join(' ');
  const q = ok(f.run(['ask-human', '--new', 'Rebind fixture', 'Apply the preview?', '--for', 'human', '--command', line], 'relay'));
  const entry = String(f.ctx.run(`INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook)
    VALUES(?,'fixture-approval','human','relay',?,?,'Yes',1)`, f.ctx.ws, new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
  ok(f.run(['answer', q.id, 'Yes', '--said', entry, '--approves', line], 'human', 'relay'));
  const run = (args, approval) => f.run([...args, '--approved-by-human', approval], 'human', 'relay');
  assert.match(run(command, entry).stderr, /requires the exact command approved/);
  assert.match(run(f.args({ ...approved, fingerprint: '0'.repeat(64) }, 'Recreated'), q.id).stderr, /requires the exact command approved/);
  assert.match(run(f.args({ ...approved, retirement: 'E1' }, 'Recreated'), q.id).stderr, /requires the exact command approved/);
  assert.equal(f.events().length, 0);
  ok(run(command, q.id));
  const [event] = f.events();
  assert.equal(event.actor, 'human');
  assert.equal(JSON.parse(event.detail).relayed_by, 'relay');
  assert.equal(JSON.parse(event.detail).approval_question, q.id);
  assert.match(run(command, q.id).stderr, /already been run/);
});

test('rebinding refuses a held generation, changed worktree and a newer lifecycle step', linux, t => {
  const active = fixture(t, { retire: false });
  assert.throws(active.preview, /managed generation/);
  const f = fixture(t);
  f.recreate();
  const observed = { ...f.preview(), reason: 'Fixture replacement' };
  f.recreate();
  assert.throws(() => rebindCheckout(f.ctx, 'worker', observed, 0), /identity changed since the preview/);
  assert.throws(() => rebindCheckout(f.ctx, 'worker', { ...observed, retirement: 'E1' }, 0), /checkout or retirement changed/);
  f.ctx.event('supervisor-replace', 'worker', 'blocked', { reason: 'fixture' });
  assert.throws(f.preview, /current verified retirement/);
  assert.equal(f.events().length, 0);
});

for (const [label, change, reason] of [
  ['STOP request', f => requestStop(f.ctx, ['worker']), /STOP is active/],
  ['STOP file', f => writeFileSync(join(f.dir, 'stop'), ''), /STOP is active/],
  ['open start', f => f.ctx.event('supervisor-start', 'controller', 'requested', { checkout: f.checkout.checkout_id }), /pending supervised start/],
  ['open waiter enrollment', f => f.ctx.event('wake-enrollment', 'worker', 'opened', {}), /open waiter/],
  ['unknown session', f => f.ctx.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,'worker','codex',?,?)", f.ctx.ws, goneAt, goneAt), /live or unknown session/],
  ['ordinary launcher', f => { const path = launchLockPath(f.ctx, 'worker'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'fixture'); }, /pending ordinary launcher/],
  ['active checkout binding', f => f.ctx.run('UPDATE checkout_bindings SET released_at=NULL WHERE id=?', f.bind), /checkout binding/],
  ['orphaned job', f => f.ctx.run(`INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,process_start,orphans,created_at)
    VALUES(?,'worker','fixture','fixture','done',0,0,0,1,'fixture:1','[123]',?)`, f.ctx.ws, goneAt), /reported orphan/],
]) test('rebind refuses ' + label + ' after the preview', linux, t => {
  const f = fixture(t);
  f.recreate();
  const observed = { ...f.preview(), reason: 'Fixture replacement' };
  change(f);
  assert.throws(() => rebindCheckout(f.ctx, 'worker', observed, 0), reason);
  assert.equal(f.events().length, 0);
});

test('rebind rejects an alias, a different repository, a shared checkout and a wrong Git link', linux, t => {
  const f = fixture(t);
  f.git('worktree', 'move', f.root, join(f.dir, 'separate'));
  symlinkSync(join(f.dir, 'separate'), f.root);
  assert.throws(f.preview, /canonical start folder/);
  rmSync(f.root);
  execFileSync('git', ['clone', '-q', f.repo, f.root], { stdio: 'pipe' });
  assert.throws(f.preview, /same registered repository/);
  rmSync(f.root, { recursive: true });
  f.git('worktree', 'add', '--detach', f.root);
  const link = readFileSync(join(f.root, '.git'), 'utf8').trimEnd().slice('gitdir: '.length);
  writeFileSync(join(link, 'gitdir'), join(f.dir, 'wrong', '.git') + '\n');
  assert.throws(f.preview, /must name each other/);
  writeFileSync(join(link, 'gitdir'), join(f.root, '.git') + '\n');
  initWorkspace(f.ctx, 'another', { roles: [{ name: 'human', kind: 'human' }] });
  const project = randomUUID();
  f.ctx.run('INSERT INTO registry_projects VALUES(?,?)', project, f.ctx.ws);
  f.ctx.run('INSERT INTO project_checkouts VALUES(?,?)', project, f.checkout.checkout_id);
  f.ctx.use('fixture');
  assert.throws(f.preview, /Another project shares/);
});

test('a provider-shaped process in the recreated folder makes rebind refuse', linux, async t => {
  const f = fixture(t);
  f.recreate();
  const observed = { ...f.preview(), reason: 'Fixture replacement' };
  const program = join(f.dir, 'codex-inert.mjs');
  writeFileSync(program, 'console.log("ready"); setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [program], { cwd: f.root, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    assert.throws(() => rebindCheckout(f.ctx, 'worker', observed, 0), /live provider process|liveness is uncertain/);
    assert.equal(f.events().length, 0);
  } finally { child.kill(); await exited; }
});

test('rebind serializes through the supervisor locks and makes only one replacement', linux, async t => {
  const f = fixture(t);
  f.recreate();
  const observed = { ...f.preview(), reason: 'Fixture replacement' };
  const lock = acquireSupervisorLock(f.policy.maintenance_lock, 'exclusive');
  try { assert.throws(() => rebindCheckout(f.ctx, 'worker', observed, 0), /lock is busy/); }
  finally { lock.close(); }
  const run = () => new Promise((resolve, reject) => {
    const processChild = spawn(process.execPath, f.argv(f.args(observed), 'human'), { env: f.env('human'), stdio: 'ignore' });
    processChild.once('error', reject);
    processChild.once('exit', resolve);
  });
  assert.deepEqual((await Promise.all([run(), run()])).sort(), [0, 4]);
  assert.equal(f.events().length, 1);
});

test('migration preserves historical bindings and retains foreign key enforcement', linux, t => {
  const f = fixture(t), before = f.ctx.get('SELECT * FROM checkout_bindings WHERE id=?', f.bind);
  // Restore the predecessor's registry shape around a database with real dependent rows.
  f.ctx.db.exec(stripCheckoutRebindSql + 'PRAGMA user_version=55;');
  assert.equal(ok(f.run(['migrate'])).schema, SCHEMA_VERSION);
  assert.deepEqual(f.ctx.get('SELECT * FROM checkout_bindings WHERE id=?', f.bind), before);
  assert.deepEqual(f.ctx.all('PRAGMA foreign_key_check'), []);
  assert.throws(() => f.ctx.run('INSERT INTO project_checkouts VALUES(?,?)', 'unknown-project', f.checkout.checkout_id), /FOREIGN KEY/);
});
