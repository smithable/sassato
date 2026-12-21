import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initWorkspace } from '../dist/admin.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerCheckout, previewGeminiWorker,
  readGeminiWorkerProfile } from '../dist/gemini-worker-profile.js';
import { acquireLaunchLock } from '../dist/launch.js';
import { Store } from '../dist/storage.js';
import { addTask, noteTask, submitTask } from '../dist/tasks.js';

const linux = { skip: process.platform !== 'linux' };
const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sassato-gemini-worker-')));
  const root = join(dir, 'source');
  const worktree = join(dir, 'worker');
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', root);
  writeFileSync(join(root, 'sample.txt'), 'fixture\n');
  git('-C', root, 'add', 'sample.txt');
  git('-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  git('-C', root, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');
  const head = git('-C', root, 'rev-parse', 'HEAD');
  const s = new Store(join(dir, 'state.db'), 'human', { create: true });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'fixture', { defaultHuman: 'human' });
  s.run(`INSERT INTO roles(workspace_id,name,kind,provider,model,working_dir) VALUES
    (?,'gemini-worker','agent','gemini','gemini-helium',?),
    (?,'author','agent','codex','gpt-5.3-codex',?),
    (?,'author-other','agent','claude','claude-opus-4-7',?)`, s.ws, worktree, s.ws, root, s.ws, root);
  const { checkout_id: checkout } = registerCheckout(s, worktree);

  function leased(to) {
    const task = addTask(s, { title: 'Synthetic worker assignment', forRole: to });
    // Fixture starts with an existing assignment independently of the placement flow.
    s.run("UPDATE tasks SET owner=?,status='doing',lease_until=? WHERE workspace_id=? AND id=?",
      to, new Date(Date.now() + 60_000).toISOString(), s.ws, s.task(task.id).id);
    return task.id;
  }
  function review(reviewers = ['gemini-worker']) {
    const task = leased('author');
    s.actor = 'author';
    try { submitTask(s, task, 'Submit fixture for review', reviewers); }
    finally { s.actor = 'human'; }
    return task;
  }
  function write(task, overrides = {}) {
    const profile = { version: 1, purpose: 'builder', workspace: 'fixture', role: 'gemini-worker', task,
      taskVersion: s.task(task).version, worktree, checkout, head, model: 'gemini-helium',
      expiresAt: Date.now() + 60_000, runtimeMode: 'sandbox', ...overrides };
    const body = JSON.stringify(profile);
    const file = join(dir, 'worker-profile.json');
    writeFileSync(file, body);
    return { file, digest: createHash('sha256').update(body).digest('hex') };
  }
  function preview(task, overrides) {
    const { file, digest } = write(task, overrides);
    return previewGeminiWorker(s, 'gemini-worker', file, digest);
  }
  function launch(task, overrides, args = ['--dry-run']) {
    const { file, digest } = write(task, overrides);
    return spawnSync(process.execPath, [cli, 'launch', 'gemini-worker', '--gemini-worker-profile', file,
      '--profile-digest', digest, '--db', s.path, '--as', 'human', '--workspace', 'fixture', '--json', ...args], { encoding: 'utf8' });
  }
  return { s, head, worktree, leased, review, write, preview, launch };
}

test('previews leased builders and submitted reviewers without starting or reserving a worker', linux, t => {
  const f = fixture(t);
  const builder = f.leased('gemini-worker');
  const reviewer = f.review();
  const before = f.s.get('SELECT count(*) n FROM events').n;
  for (const [task, purpose, requiredAccess, runtimeMode] of [
    [builder, 'builder', 'worktree-write', 'sandbox'], [reviewer, 'reviewer', 'read-only', 'plain'],
  ]) {
    const output = f.launch(task, { purpose, runtimeMode });
    assert.equal(output.status, 0, output.stderr);
    assert.deepEqual(JSON.parse(output.stdout), {
      status: 'profile-checked', provider: 'gemini', role: 'gemini-worker', task,
      taskVersion: f.s.task(task).version, purpose, head: f.head, runtimeMode, requiredAccess,
    });
  }
  assert.equal(f.s.get('SELECT count(*) n FROM events').n, before);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
  assert.equal(existsSync(f.s.path + '.launch'), false);
  const refused = f.launch(builder, {}, []);
  assert.equal(refused.status, 4, refused.stderr);
  assert.match(refused.stderr, /--dry-run only/);
});

test('refuses stale, altered, expired or dirty worker profiles', linux, t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const { file } = f.write(task);
  assert.throws(() => previewGeminiWorker(f.s, 'gemini-worker', file, '0'.repeat(64)), /profile digest differs/);
  assert.throws(() => f.preview(task, { workspace: 'other' }), /different role or workspace/);
  assert.throws(() => f.preview(task, { taskVersion: f.s.task(task).version + 1 }), /current, unblocked task/);
  assert.throws(() => f.preview(task, { expiresAt: Date.now() - 1 }), /expired/);
  assert.throws(() => f.preview(task, { head: '0'.repeat(40) }), /profiled commit/);
  writeFileSync(join(f.worktree, 'scratch.txt'), 'unexpected');
  assert.throws(() => f.preview(task), /clean linked worktree/);
});

test('refuses incompatible task purposes, unassigned reviewers and own work', linux, t => {
  const f = fixture(t);
  const builder = f.leased('gemini-worker');
  const reviewer = f.review(['author-other']);
  const ownWork = f.review();
  f.s.event('task', ownWork, 'submitted', { reviewers: ['gemini-worker'], actor_model: { family: 'gemini' } });
  assert.throws(() => f.preview(builder, { purpose: 'reviewer' }), /submitted task owned by another role/);
  assert.throws(() => f.preview(reviewer), /leased build assignment/);
  assert.throws(() => f.preview(reviewer, { purpose: 'reviewer' }), /outside the submitted review assignment/);
  assert.throws(() => f.preview(ownWork, { purpose: 'reviewer' }), /cannot review their own work/);
});

test('refuses a stopped worker or a builder with an expired lease', linux, t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  f.s.run('UPDATE tasks SET lease_until=? WHERE workspace_id=? AND id=?', new Date(0).toISOString(), f.s.ws, f.s.task(task).id);
  assert.throws(() => f.preview(task), /leased build assignment/);
  requestStop(f.s, ['gemini-worker']);
  assert.throws(() => f.preview(task), /STOP or an install hold/);
});

test('refuses an occupied launch lock or checkout reservation', linux, t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const lockDirectory = join(f.s.path + '.launch', 'fixture');
  mkdirSync(lockDirectory, { recursive: true });
  const lock = join(lockDirectory, 'gemini-worker.lock');
  writeFileSync(lock, '{}');
  assert.throws(() => f.preview(task), /launch lock already exists/);
  rmSync(lock);
  f.s.event('supervisor-start', 'gemini-worker', 'requested', { task });
  assert.throws(() => f.preview(task), /existing session, start or checkout binding/);
});

test('checks builder and reviewer state again under the role lock', linux, t => {
  const f = fixture(t);
  const role = 'gemini-worker';
  const operator = new Store(f.s.path, 'human');
  t.after(() => operator.close());
  operator.use('fixture');

  for (const [task, purpose] of [[f.leased(role), 'builder'], [f.review(), 'reviewer']]) {
    const { file, digest } = f.write(task, { purpose });
    const profile = readGeminiWorkerProfile(f.s, file, digest);
    const release = acquireLaunchLock(f.s, role);
    try {
      assert.equal(Object.isFrozen(profile), true);
      checkGeminiWorkerCheckout(f.s, profile);
      f.s.tx(() => checkGeminiWorkerAssignment(f.s, role, profile));
      noteTask(operator, task, 'Change after profile approval');
      assert.throws(() => f.s.tx(() => checkGeminiWorkerAssignment(f.s, role, profile)), /current, unblocked task/);
    } finally { release(); }
  }

  const { file, digest } = f.write(f.leased(role));
  const profile = readGeminiWorkerProfile(f.s, file, digest);
  const release = acquireLaunchLock(f.s, role);
  try {
    checkGeminiWorkerCheckout(f.s, profile);
    requestStop(operator, [role]);
    assert.throws(() => f.s.tx(() => checkGeminiWorkerAssignment(f.s, role, profile)), /STOP or an install hold/);
  } finally { release(); }
});
