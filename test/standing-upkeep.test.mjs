import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { beginUpkeep, upkeepFailed } from '../dist/standing-grants.js';
import { Store } from '../dist/storage.js';
import { FIXTURE } from '../dist/supervisor-kind.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { previewCheckoutRebind } from '../dist/supervisor-rebind.js';
import { retireGeneration } from '../dist/supervisor-retire.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const cli = resolve('bin/sassato.js'), linux = { skip: process.platform !== 'linux' };
const goneAt = '2000-01-01T00:00:00.000Z';
const STEPS = ['supervise start', 'supervise retire', 'supervise unblock', 'supervise rebind-checkout', 'brief cancel-handoff'];
const gone = { log: () => {}, units: { members: () => [], cgroup: () => null, show: () => ({ active: 'inactive' }) },
  read: path => path.endsWith('/environ') ? '' : readFileSync(path, 'utf8') };
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
const refused = (result, message) => { assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, message); };

function fixture(t, { retire = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-upkeep-'));
  const repo = join(dir, 'repo'), root = join(dir, 'start'), db = join(dir, 'state.db');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  mkdirSync(repo);
  git('init', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Initial');
  git('worktree', 'add', '--detach', root);
  const s = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'fixture', { roles: [
    { name: 'human', kind: 'human' }, { name: 'relay' }, { name: 'other-relay' }, { name: 'controller' }, { name: 'receiver' },
    { name: 'worker', provider: 'codex', working_dir: root },
  ] });
  setWorkspaceSettings(s, { human_relays: { human: ['relay', 'other-relay'] }, said_relays: ['relay'], stop_file: join(dir, 'stop') });
  const checkout = registerCheckout(s, root);
  const policy = setSupervisorPolicy(s, { version: 1, controller_id: randomUUID(), controller_role: 'controller',
    worker_roles: ['worker'], repository_ids: [checkout.repository_id], controller_lock: join(dir, 'controller.lock'),
    maintenance_lock: join(dir, 'maintenance.lock'), maximum_workers: 1 });
  for (const [id, title] of [[1, 'Worker task'], [2, 'Upkeep task']])
    s.run("INSERT INTO tasks(workspace_id,id,title,status,created_at,updated_at,creator) VALUES(?,?,?,'open',?,?,'human')", s.ws, id, title, goneAt, goneAt);
  const session = s.run(`INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at,ended_at)
    VALUES(?,'worker','codex','old-thread',1073741824,'fixture:1',?,?,?)`, s.ws, goneAt, goneAt, goneAt).lastInsertRowid;
  s.run(`INSERT INTO checkout_bindings(id,workspace_id,task_id,role,checkout_id,working_dir,cwd_device,cwd_inode,session_row_id,provider,provider_session_id,mode,created_at)
    VALUES('fixture-binding',?,1,'worker',?,?,?,?,?,'codex','old-thread','coding',?)`,
    s.ws, checkout.checkout_id, root, checkout.identity.root_device, checkout.identity.root_inode, session, goneAt);
  s.run("INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,'controller',?,?)", policy.controller_id, s.ws, policy.controller_lock, goneAt);
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,binding_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,checkout_id)
    VALUES('fixture-worker',?,'worker',?,'fixture-binding',1,'fixture-token-hash','exited','codex','fixture-config',?,?,?)`,
    s.ws, policy.controller_id, goneAt, JSON.stringify({ evidence_kind: FIXTURE }), checkout.checkout_id);
  s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at)
    VALUES('fixture-transition','fixture-worker',1,'fixture-intent','complete','[]',?,?)`, goneAt, goneAt);
  if (retire) retireGeneration(s, 'worker', 'Verified fixture retirement', gone);
  const argv = (args, as) => [cli, '--db', db, '--workspace', 'fixture', '--as', as, '--json', ...args];
  const env = caller => ({ ...process.env, SASSATO_ROLE: caller, SASSATO_WORKER_TOKEN: '', SASSATO_WORKER_GENERATION: '' });
  const run = (args, as = 'human', caller = as) => spawnSync(process.execPath, argv(args, as), { env: env(caller), encoding: 'utf8', timeout: 20_000 });
  /** The relay, as the human, on an approval. */
  const relay = (args, approval) => run([...args, ...(approval ? ['--approved-by-human', approval] : [])], 'human', 'relay');
  const spec = join(dir, 'grant.json');
  const preview = (steps = STEPS, more = {}) => {
    writeFileSync(spec, JSON.stringify({ human: 'human', relay: 'relay', expiresAt: null, actions: steps.map(step => ({ kind: 'upkeep', step })), exclusions: [], ...more }));
    return run(['grant', 'preview', spec], 'relay');
  };
  const issue = (steps, more) => { const { grant } = ok(preview(steps, more)); ok(run(['grant', 'issue', grant])); return grant; };
  const as = (actor, write) => { const before = s.actor; s.actor = actor; try { return write(); } finally { s.actor = before; } };
  const block = () => as('controller', () => s.event('supervisor-replace', 'worker', 'blocked', { phase: 'exited', reason: 'Fixture' }));
  const handoff = () => { s.run("UPDATE tasks SET owner='worker',status='doing' WHERE id=1");
    return `E${as('worker', () => s.event('task-handoff', 'T1', 'pending', { to: 'receiver', task_version: 1, binding_id: 'fixture-binding' }))}`; };
  const recreate = () => { git('worktree', 'move', root, join(dir, 'previous')); git('worktree', 'add', '--detach', root); };
  const rebind = () => { const p = previewCheckoutRebind(s, 'worker');
    return ['supervise', 'rebind-checkout', 'worker', '--checkout', p.checkout, '--retirement', p.retirement, '--fingerprint', p.fingerprint, '--reason', 'Recreated']; };
  const said = words => String(s.run(`INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook)
    VALUES(?,?,'human','relay',?,?,?,1)`, s.ws, randomUUID(), new Date().toISOString(), new Date().toISOString(), words).lastInsertRowid);
  const count = (entity, action) => s.get('SELECT count(*) n FROM events WHERE entity=? AND action=?', entity, action).n;
  const uses = grant => ok(run(['grant', 'show', grant])).uses;
  const onTask = task => s.all("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='upkeep' ORDER BY id", task).map(row => JSON.parse(row.detail));
  return { s, dir, root, policy, run, relay, argv, env, preview, issue, block, handoff, recreate, rebind, said, count, uses, onTask };
}
const unblock = ['supervise', 'unblock', 'worker', '--reason', 'Fixture', '--task', 'T2'];
const cancel = event => ['brief', 'cancel-handoff', 'T1', event, '--reason', 'Fixture'];

test('one recorded yes issues a grant on which different steps run, again and again, each written on its task', linux, t => {
  const f = fixture(t), draft = ok(f.preview());
  assert.deepEqual(draft.actions.map(action => [action.target, action.end, action.ended]), STEPS.map(step => [step, 'revoked', false]));
  const task = ok(f.run(['add', 'Standing approval'], 'relay'));
  const asked = ok(f.run(['ask-human', task.id, 'Approve these upkeep steps?', '--for', 'human', '--command', draft.issue], 'relay'));
  const entry = f.said('Yes.');
  ok(f.run(['answer', asked.id, 'Yes.', '--said', entry, '--approves', draft.issue], 'human', 'relay'));
  ok(f.relay(['grant', 'issue', draft.grant], asked.id));
  const first = f.handoff(), second = f.handoff();
  f.block();
  ok(f.relay(cancel(second), draft.grant));
  ok(f.relay(cancel(first), draft.grant));
  ok(f.relay(unblock, draft.grant));
  f.recreate();
  ok(f.relay([...f.rebind(), '--task', 'T2'], draft.grant));
  assert.deepEqual(f.uses(draft.grant).map(use => [use.id, use.target, use.outcome]), [
    ['GU4', 'supervise rebind-checkout', 'succeeded'], ['GU3', 'supervise unblock', 'succeeded'],
    ['GU2', 'brief cancel-handoff', 'succeeded'], ['GU1', 'brief cancel-handoff', 'succeeded']]);
  assert.deepEqual(f.onTask('T1').map(use => [use.use, use.step, use.relayed_by]), [['GU1', 'brief cancel-handoff', 'relay'], ['GU2', 'brief cancel-handoff', 'relay']]);
  const [use] = f.onTask('T2');
  assert.deepEqual([use.grant, use.use, use.outcome], [draft.grant, 'GU3', 'succeeded']);
  assert.deepEqual(use.command.slice(0, 1).concat(use.command.slice(-9)), ['sassato', ...unblock, '--approved-by-human', draft.grant]);
  assert.equal(f.s.get('SELECT count(*) n FROM questions').n, 1);
  // The task's version stays: a pending hand-over names the one it was asked at.
  assert.equal(f.s.task('T1').version, 1);
  const listed = ok(f.run(['grant', 'list'], 'relay'));
  assert.deepEqual([listed.length, listed[0].state, listed[0].uses.length], [1, 'issued', 4]);
  ok(f.run(['said', 'remove', entry]));
  f.block();
  refused(f.relay(unblock, draft.grant), /not active/);
});

test('a grant names steps of the fixed list only, and lets in no other step, option, relay or command', linux, t => {
  const f = fixture(t);
  for (const step of ['supervise add-roles', 'resume-work', 'workspace set', 'supervise retire --log', 'constructor']) refused(f.preview([step]), /names one of these steps/);
  refused(f.preview(['supervise retire', 'supervise retire']), /each action target once/);
  f.block();
  const grant = f.issue(['supervise unblock', 'supervise retire']), event = f.handoff();
  refused(f.relay(cancel(event), grant), /outside the standing grant/);
  refused(f.relay(['supervise', 'retire', 'worker', '--reason', 'Fixture', '--task', 'T2', '--log', join(f.dir, 'log')], grant), /--log is not part/);
  refused(f.relay(unblock.slice(0, -2), grant), /--task T1/);
  refused(f.relay([...unblock.slice(0, -1), 'T99'], grant), /not found/);
  refused(f.run([...unblock, '--approved-by-human', grant], 'human', 'other-relay'), /named relay/);
  for (const other of [['resume-work', '--all'], ['workspace', 'set', '--speed', 'fast'], ['role', 'set', 'worker', '--model', 'other'], ['supervise', 'withdraw', 'worker', '--reason', 'Fixture']])
    refused(f.relay(other, grant), /applies only to/);
  refused(f.relay(unblock), /--task here names the task a standing grant/);
  assert.equal(f.count('supervisor-replace', 'cleared'), 0);
  assert.deepEqual(f.uses(grant), []);
  assert.equal(ok(f.run(['grant', 'show', grant])).history.filter(row => row.action === 'refused').length, 9);
});

test('a revoked or expired grant and a STOP of anyone concerned refuse the step', linux, t => {
  const f = fixture(t), grant = f.issue();
  f.block();
  writeFileSync(join(f.dir, 'stop'), '');
  refused(f.relay(unblock, grant), /STOP is active/);
  rmSync(join(f.dir, 'stop'));
  for (const role of ['relay', 'worker', 'controller']) {
    requestStop(f.s, [role]);
    refused(f.relay(unblock, grant), /STOP is active/);
    f.s.run('UPDATE stop_requests SET cleared_at=? WHERE cleared_at IS NULL', new Date().toISOString());
  }
  const short = f.issue(STEPS, { expiresAt: new Date(Date.now() + 1500).toISOString() });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600);
  refused(f.relay(unblock, short), /not active/);
  ok(f.run(['grant', 'revoke', grant]));
  refused(f.relay(unblock, grant), /not active/);
  assert.equal(f.count('supervisor-replace', 'cleared'), 0);
  assert.equal(f.onTask('T2').length, 0);
});

test('a revocation while the step waits for a lock takes the change back and leaves a failed use', linux, async t => {
  const f = fixture(t), grant = f.issue();
  f.recreate();
  const lock = acquireSupervisorLock(f.policy.controller_lock, 'exclusive', 0);
  const child = spawn(process.execPath, f.argv([...f.rebind(), '--task', 'T2', '--approved-by-human', grant], 'human'), { env: f.env('relay'), stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', data => { error += data; });
  const closed = once(child, 'close');
  // Its open of the lock file says that it was let in and waits.
  for (const end = Date.now() + 8000; ; await new Promise(done => setTimeout(done, 25))) {
    assert.ok(Date.now() < end && child.exitCode === null, error || 'the step never waited for the lock');
    try { if (execFileSync('ls', ['-l', `/proc/${child.pid}/fd`], { encoding: 'utf8', stdio: 'pipe' }).includes(f.policy.controller_lock)) break; } catch { /* gone or not there yet */ }
  }
  ok(f.run(['grant', 'revoke', grant]));
  lock.close();
  assert.notEqual((await closed)[0], 0);
  assert.match(error, /not active/);
  assert.equal(f.count('supervisor-checkout-rebind', 'rebound'), 0);
  assert.deepEqual(f.uses(grant).map(use => use.outcome), ['failed']);
  assert.deepEqual(f.onTask('T2').map(use => use.outcome), ['failed']);
});

test('a step that is let in and refused by its own checks is a failed use, and the grant goes on', linux, t => {
  const f = fixture(t), grant = f.issue();
  refused(f.relay(unblock, grant), /no replacement block/);
  refused(f.relay(['supervise', 'start', 'worker', '--task', 'T1', '--checkout', 'unknown'], grant), /./);
  f.block();
  ok(f.relay(unblock, grant));
  assert.deepEqual(f.uses(grant).map(use => [use.target, use.outcome]), [['supervise unblock', 'succeeded'], ['supervise start', 'failed'], ['supervise unblock', 'failed']]);
  assert.deepEqual(f.onTask('T2').map(use => use.outcome), ['failed', 'succeeded']);
});

test('a retirement on the grant is recorded with its change, and one approval does one step', linux, t => {
  const f = fixture(t, { retire: false }), grant = f.issue();
  const command = { name: 'supervise retire', args: ['worker'], options: { reason: 'Fixture', task: 'T2' }, argv: ['supervise', 'retire', 'worker', '--reason', 'Fixture', '--task', 'T2'] };
  const role = process.env.SASSATO_ROLE;
  process.env.SASSATO_ROLE = f.s.relay = 'relay';
  try {
    beginUpkeep(f.s, grant, command);
    retireGeneration(f.s, 'worker', 'Fixture', gone);
    // A fault after the change, such as an answer that cannot be printed, makes no failed use of it.
    upkeepFailed(f.s);
  } finally {
    f.s.relay = f.s.relayApproval = null;
    if (role === undefined) delete process.env.SASSATO_ROLE; else process.env.SASSATO_ROLE = role;
  }
  assert.equal(f.count('supervisor-replace', 'retired'), 1);
  assert.deepEqual(f.uses(grant).map(use => [use.target, use.outcome]), [['supervise retire', 'succeeded']]);
  assert.deepEqual(f.onTask('T2').map(use => use.outcome), ['succeeded']);
});

test('a standing grant cancels only a hand-over that is stuck', linux, t => {
  const f = fixture(t), grant = f.issue(), event = f.handoff();
  refused(f.relay(cancel(event), grant), /only a stuck hand-over/);
  f.block();
  const live = f.s.run(`INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at) VALUES(?,'worker','codex','new-thread',?,?)`,
    f.s.ws, new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
  refused(f.relay(cancel(event), grant), /only a stuck hand-over/);
  f.s.run('UPDATE sessions SET ended_at=? WHERE id=?', goneAt, live);
  ok(f.relay(cancel(event), grant));
  assert.equal(f.count('task-handoff', 'cancelled'), 1);
});

test('a refusal for want of approval names the grant that covers the step, or how to get one', linux, t => {
  const f = fixture(t), event = f.handoff();
  f.recreate();
  refused(f.relay(f.rebind()), /without recorded approval\. A standing grant with \{"kind":"upkeep","step":"supervise rebind-checkout"\} would cover it/);
  const grant = f.issue(['supervise rebind-checkout', 'brief cancel-handoff']);
  refused(f.relay(f.rebind()), new RegExp(`Standing grant ${grant} covers this step: use --approved-by-human ${grant} --task T1`));
  refused(f.relay(cancel(event)), new RegExp(`use --approved-by-human ${grant}(?! --task)`));
  refused(f.relay(f.rebind(), f.said('You have standing approval.')), new RegExp(`exact command approved.*Standing grant ${grant}`));
  refused(f.run(['supervise', 'unblock', 'worker', '--reason', 'Fixture', '--approved-by-human', '999'], 'human', 'relay'), /"supervise unblock"\} would cover it/);
  assert.equal(f.count('supervisor-checkout-rebind', 'rebound') + f.count('task-handoff', 'cancelled'), 0);
});

test('standing words say when they are recorded that they are spent by one action', linux, t => {
  const f = fixture(t), words = 'You have standing approval to do things like this.', entry = f.said(words), plain = f.said('Yes, do it.');
  const warned = /approves one action, once/;
  assert.match(f.run(['fact', 'set', 'decisions.upkeep', words, '--source', 'chat', '--said', entry], 'relay').stderr, warned);
  assert.match(f.run(['said', 'link', entry, 'T1'], 'relay').stderr, warned);
  const asked = ok(f.run(['ask-human', 'T2', 'Is this fine?', '--for', 'human'], 'relay')), answer = f.said(words);
  assert.match(f.run(['answer', asked.id, words, '--said', answer], 'human', 'relay').stderr, warned);
  const quiet = f.run(['said', 'link', plain, 'T1'], 'relay');
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, warned);
});
