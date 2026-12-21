import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initWorkspace } from '../dist/admin.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop } from '../dist/control.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerCheckout, previewGeminiWorker,
  readGeminiWorkerProfile } from '../dist/gemini-worker-profile.js';
import { stageGeminiWorkerTools } from '../dist/gemini-worker-tools.js';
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
  function toolPolicy(script) {
    const directory = join(dir, 'tool-policy');
    const path = join(dir, 'file-guard.mjs');
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(path, script);
    return { directory, guards: [{ path, digest: createHash('sha256').update(script).digest('hex') }] };
  }
  return { s, head, worktree, leased, review, write, preview, launch, toolPolicy };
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

test('binds immutable guard digests and the policy directory to the operator-approved profile', linux, t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(task, { toolPolicy });
  const approved = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  assert.deepEqual(approved.toolPolicy, toolPolicy);
  assert(Object.isFrozen(approved.toolPolicy));
  assert(Object.isFrozen(approved.toolPolicy.guards));
  assert(Object.isFrozen(approved.toolPolicy.guards[0]));
  assert.throws(() => stageGeminiWorkerTools({ ...approved }, '/usr/bin/python3'), /not loaded from operator-approved bytes/);
  const preview = f.launch(task, { toolPolicy });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).toolPolicy, 'verified');
  assert.deepEqual(readdirSync(toolPolicy.directory), []);

  const changed = f.write(task, { toolPolicy: { ...toolPolicy, directory: f.worktree } });
  assert.throws(() => readGeminiWorkerProfile(f.s, changed.file, reference.digest), /profile digest differs/);
  assert.throws(() => f.preview(task, { toolPolicy: { ...toolPolicy, directory: f.worktree } }), /private launcher directory/);
  writeFileSync(toolPolicy.guards[0].path, 'process.exit(2)');
  assert.throws(() => f.preview(task, { toolPolicy }), /guard changed/);
  assert.throws(() => stageGeminiWorkerTools(approved, '/usr/bin/python3'), /guard changed/);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('file tools use the profile guards and close their disposable state', linux, t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy(`
import { readFileSync } from 'node:fs';
const event = JSON.parse(readFileSync(0, 'utf8'));
if (event.tool_input.file_path.endsWith('/denied.txt')) process.exit(2);
`);
  const builder = f.leased('gemini-worker');
  const review = f.review();
  const previewOnly = f.write(builder);
  const unguarded = readGeminiWorkerProfile(f.s, previewOnly.file, previewOnly.digest);
  assert.throws(() => stageGeminiWorkerTools(unguarded, '/usr/bin/python3'), /approved tool policy/);

  for (const [task, purpose] of [[review, 'reviewer'], [builder, 'builder']]) {
    const reference = f.write(task, { purpose, toolPolicy });
    const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
    const session = stageGeminiWorkerTools(profile, '/usr/bin/python3');
    try {
      assert.equal(session.run({ operation: 'read', path: 'sample.txt', root: 'worktree' }).text, 'fixture\n');
      assert.deepEqual(session.run({ operation: 'create', path: 'notes.txt', root: 'scratch', text: 'fixture' }), { status: 'ok' });
      assert.deepEqual(session.run({ operation: 'create', path: 'denied.txt', root: 'scratch', text: 'fixture' }), { status: 'denied' });
      const expected = purpose === 'builder' ? 'ok' : 'denied';
      assert.deepEqual(session.run({ operation: 'create', path: 'change.txt', root: 'worktree', text: 'fixture' }), { status: expected });
    } finally { session.close(); }
    assert.deepEqual(session.run({ operation: 'read', path: 'sample.txt', root: 'worktree' }), { status: 'unavailable' });
    assert.deepEqual(readdirSync(toolPolicy.directory), []);
  }
  assert.equal(readFileSync(join(f.worktree, 'change.txt'), 'utf8'), 'fixture');
});

test('a staged session refuses a worktree moved after descriptors were opened', linux, t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const session = stageGeminiWorkerTools(profile, '/usr/bin/python3');
  try {
    renameSync(f.worktree, f.worktree + '-moved');
    mkdirSync(f.worktree);
    assert.deepEqual(session.run({ operation: 'create', path: 'change.txt', root: 'worktree', text: 'fixture' }), { status: 'denied' });
    assert.deepEqual(readdirSync(f.worktree), []);
    assert(!existsSync(join(f.worktree + '-moved', 'change.txt')));
  } finally { session.close(); }
});
