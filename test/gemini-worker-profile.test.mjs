import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { initWorkspace } from '../dist/admin.js';
import { bindCheckout, registerCheckout } from '../dist/checkouts.js';
import { processIdentity } from '../dist/coordination.js';
import { requestStop } from '../dist/control.js';
import { readGeminiAdcSource } from '../dist/gemini-review-runtime.js';
import { checkGeminiWorkerAssignment, checkGeminiWorkerAuthority, checkGeminiWorkerCheckout, previewGeminiWorker,
  readGeminiWorkerProfile } from '../dist/gemini-worker-profile.js';
import { stageGeminiWorkerTools } from '../dist/gemini-worker-tools.js';
import { serveGeminiWorkerMcp } from '../dist/gemini-worker-mcp.js';
import { openGeminiWorkerMcpChannel } from '../dist/gemini-worker-mcp-channel.js';
import { geminiWorkerVertexTicketHeader, openGeminiWorkerVertexChannel } from '../dist/gemini-worker-vertex-channel.js';
import { createGeminiWorkerVertexAuthorization } from '../dist/gemini-worker-vertex-auth.js';
import { stageGeminiWorkerRuntime } from '../dist/gemini-worker-runtime.js';
import { preflightGeminiWorker, rehearseGeminiWorkerCompletion } from '../dist/gemini-worker-preflight.js';
import { reconcileGeminiWorkerCompletion } from '../dist/gemini-worker-completion.js';
import { launchLockPath } from '../dist/launch-admission.js';
import { acquireLaunchLock, unlockLaunch } from '../dist/launch.js';
import { Store } from '../dist/storage.js';
import { openReads } from '../dist/supervisor-reads.js';
import { addTask, blockTask, claimGeminiWorker, noteTask, releaseTask, renewTask, submitTask, updateTask } from '../dist/tasks.js';
import { issueStandingGrant, previewStandingGrant, reconcileStandingUse, renderStandingGrants, revokeStandingGrant, showStandingGrant } from '../dist/standing-grants.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const linux = { skip: process.platform !== 'linux' };
const python = '/usr/bin/python3';
const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));

function fixture(t, model = 'gemini-helium') {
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
    (?,'gemini-worker','agent','gemini',?,?),
    (?,'author','agent','codex','gpt-5.3-codex',?),
    (?,'author-other','agent','claude','claude-opus-4-7',?)`, s.ws, model, worktree, s.ws, root, s.ws, root);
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
      taskVersion: s.task(task).version, worktree, checkout, head, model,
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
  function launch(task, overrides, args = ['--dry-run'], preload, first = []) {
    const { file, digest } = write(task, overrides);
    return spawnSync(process.execPath, [...first, ...(preload ? ['--import', preload] : []), cli, 'launch', 'gemini-worker', '--gemini-worker-profile', file,
      '--profile-digest', digest, '--db', s.path, '--as', 'human', '--workspace', 'fixture', '--json', ...args], { encoding: 'utf8' });
  }
  function toolPolicy(...scripts) {
    const directory = join(dir, 'tool-policy');
    mkdirSync(directory, { mode: 0o700 });
    const guards = scripts.map((script, index) => {
      const path = join(dir, index ? `file-guard-${index}.mjs` : 'file-guard.mjs');
      writeFileSync(path, script);
      return { path, digest: createHash('sha256').update(script).digest('hex') };
    });
    return { directory, guards };
  }
  return { s, dir, head, worktree, leased, review, write, preview, launch, toolPolicy };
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
  assert.match(refused.stderr, /requires an approved Vertex scope, assignment and pinned CLI/);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
});

test('worker preview accepts approved models and refuses Carbon and unknown models', linux, async t => {
  for (const [model, eligible] of [
    ['gemini-4-argon', true], ['gemini-4-neon', true], ['gemini-helium', true],
    ['gemini-4-carbon', false], ['gemini-unknown', false],
  ]) {
    await t.test(model, t => {
      const f = fixture(t, model);
      const task = f.leased('gemini-worker');
      if (eligible) assert.equal(f.preview(task).status, 'profile-checked');
      else assert.throws(() => f.preview(task), /Gemini model .* is not eligible/);
      assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
    });
  }
});

test('worker authority requires a pinned Vertex scope when inference transport is used', linux, t => {
  const f = fixture(t, 'gemini-4-argon');
  const role = 'gemini-worker', task = f.leased(role);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const inert = f.write(task, { toolPolicy });
  const unscoped = readGeminiWorkerProfile(f.s, inert.file, inert.digest);
  assert.doesNotThrow(() => checkGeminiWorkerAuthority(f.s, role, unscoped));
  assert.throws(() => checkGeminiWorkerAuthority(f.s, role, unscoped, true), /approved Vertex scope/);
  const scoped = f.write(task, { toolPolicy, vertex: vertexCredentialFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, scoped.file, scoped.digest);
  assert.doesNotThrow(() => checkGeminiWorkerAuthority(f.s, role, profile, true));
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

test('refuses a reviewer when the submission does not say whom it asks (T6719)', linux, t => {
  const f = fixture(t), review = () => f.preview(task, { purpose: 'reviewer' });
  const submitted = detail => f.s.run("INSERT INTO events(workspace_id,entity,entity_id,action,actor,detail,created_at) VALUES(?,'task',?,'submitted','author',?,?)",
    f.s.ws, task, detail, new Date().toISOString());
  let task = f.review();
  review();
  // Submitting it again mends it.
  submitted('{"reviewers":"gemini-worker"}');
  assert.throws(review, /does not say who is asked/);
  f.s.actor = 'author';
  try { submitTask(f.s, task, 'Submitted again', ['gemini-worker']); } finally { f.s.actor = 'human'; }
  review();
  for (const detail of ['{"reviewers":', 'null', '[]', '"x"', '{"reviewers":[["gemini-worker"]]}', '{"reviewers":["gemini-worker"],"reviewer_kinds":{}}']) {
    submitted(detail);
    assert.deepEqual(openReads(f.s).filter(read => read.task === task).flatMap(read => [...read.named, ...read.kinds]), []);
    assert.throws(review, /does not say who is asked/, detail);
  }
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
  assert.throws(() => stageGeminiWorkerTools({ ...approved }, python, () => true), /not loaded from operator-approved bytes/);
  const preview = f.launch(task, { toolPolicy });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).toolPolicy, 'verified');
  assert.deepEqual(readdirSync(toolPolicy.directory), []);

  const changed = f.write(task, { toolPolicy: { ...toolPolicy, directory: f.worktree } });
  assert.throws(() => readGeminiWorkerProfile(f.s, changed.file, reference.digest), /profile digest differs/);
  assert.throws(() => f.preview(task, { toolPolicy: { ...toolPolicy, directory: f.worktree } }), /private launcher directory/);
  writeFileSync(toolPolicy.guards[0].path, 'process.exit(2)');
  assert.throws(() => f.preview(task, { toolPolicy }), /guard changed/);
  assert.throws(() => stageGeminiWorkerTools(approved, python, () => true), /guard changed/);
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
  assert.throws(() => stageGeminiWorkerTools(unguarded, python, () => true), /approved tool policy/);

  for (const [task, purpose] of [[review, 'reviewer'], [builder, 'builder']]) {
    const reference = f.write(task, { purpose, toolPolicy });
    const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
    const session = stageGeminiWorkerTools(profile, python, () => true);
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

test('slow guards share the file request deadline and fail closed on expiry', linux, t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy(
    `import { setTimeout as delay } from 'node:timers/promises'; await delay(700);`,
    `import { readFileSync } from 'node:fs';
     import { setTimeout as delay } from 'node:timers/promises';
     const event = JSON.parse(readFileSync(0, 'utf8'));
     if (event.tool_input.file_path.endsWith('/late.txt')) await delay(1600);`,
  );
  const ref = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
  const session = stageGeminiWorkerTools(profile, python, () => true);
  try {
    assert.deepEqual(session.run({ operation: 'create', path: 'allowed.txt', root: 'worktree', text: 'fixture' }), { status: 'ok' });
    assert.deepEqual(session.run({ operation: 'create', path: 'late.txt', root: 'worktree', text: 'fixture' }), { status: 'denied' });
    assert.equal(readFileSync(join(f.worktree, 'allowed.txt'), 'utf8'), 'fixture');
    assert.equal(existsSync(join(f.worktree, 'late.txt')), false);
  } finally { session.close(); }
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('a staged session refuses a worktree moved after descriptors were opened', linux, t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const session = stageGeminiWorkerTools(profile, python, () => true);
  try {
    renameSync(f.worktree, f.worktree + '-moved');
    mkdirSync(f.worktree);
    assert.deepEqual(session.run({ operation: 'create', path: 'change.txt', root: 'worktree', text: 'fixture' }), { status: 'denied' });
    assert.deepEqual(readdirSync(f.worktree), []);
    assert(!existsSync(join(f.worktree + '-moved', 'change.txt')));
  } finally { session.close(); }
});

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = rpc(2, 'initialize', { protocolVersion: '2025-11-25', capabilities: {},
  clientInfo: { name: 'inert-gemini', version: '0.74.1' } });
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });

test('an inert Gemini MCP client reaches only the approved file tools', linux, async t => {
  const f = fixture(t);
  mkdirSync(join(f.worktree, 'nested'));
  writeFileSync(join(f.worktree, 'nested', 'sample.txt'), 'fixture\n');
  const stopped = join(f.dir, 'fixture-authority-ended');
  const toolPolicy = f.toolPolicy(`
import { readFileSync, writeFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
if (request.tool_input.file_path.endsWith('/policy-denied.txt')) process.exit(2);
if (request.tool_input.file_path.endsWith('/after-stop.txt')) writeFileSync(${JSON.stringify(stopped)}, '');
`);
  for (const [task, purpose] of [[f.review(), 'reviewer'], [f.leased('gemini-worker'), 'builder']]) {
    const ref = f.write(task, { purpose, toolPolicy });
    const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
    const requests = [
      initialized, call(1, 'create_file', { root: 'worktree', path: 'too-early.txt', text: 'fixture' }),
      initialize, rpc(3, 'tools/list'), initialized, rpc(4, 'tools/list'),
      call(5, 'read_file', { root: 'worktree', path: 'nested/sample.txt' }),
      call(6, 'create_file', { root: 'worktree', path: 'change.txt', text: 'fixture café' }),
      call(7, 'create_file', { root: 'scratch', path: 'notes.txt', text: 'fixture' }),
      call(8, 'create_file', { root: 'scratch', path: 'policy-denied.txt', text: 'fixture' }),
      call(9, 'run_shell_command', { command: 'fixture' }),
      call(10, 'read_file', { root: 'worktree', path: 'sample.txt', operation: 'create' }),
      call(11, 'create_file', { root: 'scratch', path: 'after-stop.txt', text: 'fixture' }),
      call(12, 'read_file', { root: 'worktree', path: 'nested/sample.txt' }),
    ];
    const bytes = Buffer.from(requests.map(request => JSON.stringify(request)).join('\n') + '\n{\n');
    const split = bytes.indexOf(Buffer.from('é')) + 1;
    const output = [];
    let activity;
    await serveGeminiWorkerMcp(profile, python, {
      input: Readable.from([bytes.subarray(0, split), bytes.subarray(split)]),
      output: new Writable({ write(chunk, _encoding, done) { output.push(chunk); done(); } }),
      signal: new AbortController().signal, canRun: () => !existsSync(stopped),
      reportActivity: report => { activity = report; },
    });
    const replies = new Map(Buffer.concat(output).toString('utf8').trim().split('\n').map(line => {
      const envelope = JSON.parse(line);
      return [envelope.id, envelope];
    }));
    assert.equal(replies.size, 13);
    assert.equal(replies.get(null).error.code, -32700);
    assert.equal(replies.get(1).error.code, -32002);
    assert.equal(replies.get(2).result.protocolVersion, '2025-11-25');
    assert.equal(replies.get(3).error.code, -32002);
    const listed = replies.get(4).result.tools;
    assert.deepEqual(listed.map(tool => tool.name), ['read_file', 'create_file', 'replace_file']);
    assert.deepEqual(listed[1].inputSchema.properties.root.enum, purpose === 'builder' ? ['worktree', 'scratch'] : ['scratch']);
    assert.equal(JSON.parse(replies.get(5).result.content[0].text).text, 'fixture\n');
    assert.equal(replies.get(6).result.isError, purpose === 'reviewer');
    assert.equal(replies.get(7).result.isError, false);
    assert.equal(replies.get(8).result.isError, true);
    assert.equal(replies.get(9).error.code, -32602);
    assert.equal(replies.get(10).error.code, -32602);
    assert.equal(existsSync(stopped), true);
    assert.equal(JSON.parse(replies.get(11).result.content[0].text).status, 'denied');
    assert.equal(JSON.parse(replies.get(12).result.content[0].text).status, 'denied');
    rmSync(stopped);
    const empty = { files: [], directories: [] };
    assert.deepEqual(activity, {
      worktree: {
        read: { files: ['nested/sample.txt'], directories: ['nested'] },
        changed: purpose === 'builder' ? { files: ['change.txt'], directories: ['.'] } : empty,
      },
      scratch: { read: empty, changed: { files: ['notes.txt'], directories: ['.'] } },
      truncated: false,
    });
    assert(!existsSync(join(f.worktree, 'too-early.txt')));
    assert.deepEqual(readdirSync(toolPolicy.directory), []);
  }
  assert.equal(readFileSync(join(f.worktree, 'change.txt'), 'utf8'), 'fixture café');
});

test('the MCP channel bounds frames and disposes tools on abort', linux, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  await assert.rejects(serveGeminiWorkerMcp(profile, '/usr/bin/python3', {
    input: Readable.from([Buffer.alloc(512 * 1024 + 1, 120)]), output,
    signal: new AbortController().signal, canRun: () => true,
  }), /message is too large/);
  assert(output.destroyed);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);

  const controller = new AbortController();
  const input = new PassThrough();
  const stopped = assert.rejects(serveGeminiWorkerMcp(profile, '/usr/bin/python3', {
    input, output: new PassThrough(), signal: controller.signal, canRun: () => true,
  }), { name: 'AbortError' });
  assert.equal(readdirSync(toolPolicy.directory).length, 1);
  controller.abort();
  await stopped;
  assert(input.destroyed);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('a configured MCP relay consumes one private launcher ticket', linux, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const channel = await openGeminiWorkerMcpChannel(profile, '/usr/bin/python3', () => true);
  try {
    const { command, args } = channel.config;
    const [address, ticket] = args.slice(-2);
    assert.equal(statSync(address).mode & 0o777, 0o600);
    assert.equal(statSync(ticket).mode & 0o777, 0o400);
    assert.equal(statSync(ticket).size, 32);
    assert.equal(args[0], '-i');

    const wrong = readFileSync(ticket);
    wrong[0] ^= 1;
    const rejected = createConnection(address);
    const rejectedClose = once(rejected, 'close');
    const rejectedOutput = [];
    rejected.on('data', chunk => rejectedOutput.push(chunk));
    await once(rejected, 'connect');
    rejected.end(wrong);
    await rejectedClose;
    assert.deepEqual(rejectedOutput, []);
    assert(existsSync(ticket));

    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { GEMINI_API_KEY: 'synthetic-fixture' },
      timeout: 12_000, killSignal: 'SIGKILL' });
    const output = [], diagnostics = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => diagnostics.push(chunk));
    child.stdin.end([initialize, initialized, rpc(4, 'tools/list'),
      call(5, 'read_file', { root: 'worktree', path: 'sample.txt' })].map(value => JSON.stringify(value)).join('\n') + '\n');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, Buffer.concat(diagnostics).toString('utf8'));
    const replies = Buffer.concat(output).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(replies.map(value => value.id), [2, 4, 5]);
    assert.equal(JSON.parse(replies[2].result.content[0].text).text, 'fixture\n');
    assert.equal(existsSync(ticket), false);

    const replay = spawn(command, args, { stdio: ['ignore', 'ignore', 'ignore'], timeout: 12_000, killSignal: 'SIGKILL' });
    const [replayCode] = await once(replay, 'close');
    assert.equal(replayCode, 1);
  } finally { await channel.close(); }
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('closing a worker MCP channel disposes an unused ticket and listener', linux, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const channel = await openGeminiWorkerMcpChannel(profile, '/usr/bin/python3', () => true);
  const [address, ticket] = channel.config.args.slice(-2);
  await channel.close();
  await channel.close();
  assert.equal(existsSync(address), false);
  assert.equal(existsSync(ticket), false);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

const inferencePath = '/v1/projects/fixture-project/locations/global/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse';
const inferenceBody = JSON.stringify({ contents: [{ parts: [{ text: 'Read the fixture.' }] }] });

function vertexFixture(dir) {
  return { project: 'fixture-project', location: 'global', serviceAccount: 'fixture-account@fixture-project.iam.gserviceaccount.com',
    adc: join(dir, 'launcher-credential.json'), adcDigest: 'a'.repeat(64) };
}

const adcSource = {
  clientId: 'fixture-client', clientSecret: 'synthetic_client_secret_fixture', refreshToken: 'synthetic_refresh_token_fixture',
};
const userAccessToken = 'synthetic_oauth_user_fixture';
const vertexAccessToken = 'synthetic_launcher_fixture';
const refreshedFixture = { token_type: 'Bearer', access_token: userAccessToken };

function issuedFixture() {
  return { accessToken: vertexAccessToken, expireTime: new Date(Date.now() + 300_000).toISOString() };
}

function vertexCredentialFixture(dir) {
  const vertex = vertexFixture(dir);
  const adc = JSON.stringify({
    type: 'impersonated_service_account',
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + vertex.serviceAccount + ':generateAccessToken',
    quota_project_id: vertex.project,
    source_credentials: { type: 'authorized_user', client_id: adcSource.clientId,
      client_secret: adcSource.clientSecret, refresh_token: adcSource.refreshToken },
  });
  writeFileSync(vertex.adc, adc, { mode: 0o600, flag: 'wx' });
  return { ...vertex, adcDigest: createHash('sha256').update(adc).digest('hex') };
}

test('launcher reads only the pinned private Vertex ADC source', linux, t => {
  const f = fixture(t);
  const vertex = vertexCredentialFixture(f.dir);
  assert.deepEqual(readGeminiAdcSource(vertex), adcSource);
  for (const change of [{ adcDigest: 'b'.repeat(64) }, { serviceAccount: 'other-account@fixture-project.iam.gserviceaccount.com' },
    { project: 'other-project' }]) {
    assert.throws(() => readGeminiAdcSource({ ...vertex, ...change }), /Could not verify the private impersonated Google ADC/);
  }
  chmodSync(vertex.adc, 0o644);
  assert.throws(() => readGeminiAdcSource(vertex), /Could not verify the private impersonated Google ADC/);
});

test('Vertex token exchange refuses revoked, invalid and interrupted authorization', linux, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const vertex = vertexCredentialFixture(f.dir);
  const { file, digest } = f.write(f.leased('gemini-worker'), { toolPolicy, vertex });
  const profile = readGeminiWorkerProfile(f.s, file, digest);
  const refused = /^Gemini worker Vertex authorization was refused or unavailable$/;
  for (const response of [
    () => new Response(null, { status: 302, headers: { location: 'https://outside.invalid' } }),
    () => Response.json({ error: adcSource.refreshToken }, { status: 400 }),
    () => Response.json({ ...refreshedFixture, padding: 'x'.repeat(16 * 1024) }),
    () => Response.json({ ...refreshedFixture, access_token: adcSource.refreshToken }),
  ]) {
    let sent = 0;
    const authorize = createGeminiWorkerVertexAuthorization(profile, () => true, async (_target, init) => {
      sent++;
      assert.equal(init.redirect, 'error');
      return response();
    });
    await assert.rejects(authorize(new AbortController().signal), { message: refused });
    assert.equal(sent, 1);
  }
  let allowed = true, sent = 0;
  const revoked = createGeminiWorkerVertexAuthorization(profile, () => allowed, async () => {
    sent++;
    allowed = false;
    return Response.json(refreshedFixture);
  });
  await assert.rejects(revoked(new AbortController().signal), { message: refused });
  await assert.rejects(revoked(new AbortController().signal), { message: refused });
  assert.equal(sent, 1);
  const abort = new AbortController();
  const canceled = createGeminiWorkerVertexAuthorization(profile, () => true, async (_target, init) => {
    assert.equal(init.signal, abort.signal);
    abort.abort();
    return Response.json(refreshedFixture);
  });
  await assert.rejects(canceled(abort.signal), { message: refused });
  let issued = 0;
  const expired = createGeminiWorkerVertexAuthorization(profile, () => true, async () =>
    Response.json(issued++ === 0 ? refreshedFixture : { ...issuedFixture(), expireTime: new Date(0).toISOString() }));
  await assert.rejects(expired(new AbortController().signal), { message: refused });
  assert.equal(issued, 2);
});

test('Vertex inference requires a scope and credential descriptor pinned in the worker profile', linux, async t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const vertex = vertexFixture(f.dir);
  assert.throws(() => f.preview(task, { vertex }), /Invalid private Vertex AI worker profile/);
  for (const change of [{ project: '../project' }, { location: 'evil.example' },
    { serviceAccount: 'other@example.invalid' }, { adc: 'relative.json' },
    { adc: join(f.dir, 'invalid\0name') }, { adcDigest: 'bad' }, { extra: true }]) {
    assert.throws(() => f.preview(task, { toolPolicy, vertex: { ...vertex, ...change } }), /Invalid private Vertex AI worker profile/);
  }
  const missingScope = f.write(task, { toolPolicy });
  const offline = readGeminiWorkerProfile(f.s, missingScope.file, missingScope.digest);
  const unexpected = () => assert.fail('an unapproved channel must not consult the transport');
  await assert.rejects(openGeminiWorkerVertexChannel(offline, {
    canRun: unexpected, accessToken: unexpected, send: unexpected,
  }), /needs an approved Vertex scope/);
  const expiresAt = Date.now() + 60_000;
  const { file, digest } = f.write(task, { toolPolicy, vertex, expiresAt });
  const profile = readGeminiWorkerProfile(f.s, file, digest);
  assert.deepEqual(profile.vertex, vertex);
  assert(Object.isFrozen(profile.vertex));
  assert.equal(f.preview(task, { toolPolicy, vertex }).status, 'profile-checked');
  f.write(task, { toolPolicy, vertex: { ...vertex, adcDigest: 'b'.repeat(64) }, expiresAt });
  assert.throws(() => readGeminiWorkerProfile(f.s, file, digest), /profile digest differs/);
  assert.equal(existsSync(vertex.adc), false);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

function requestInference(channel, proof, path = inferencePath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const request = requestHttp({
      socketPath: channel.socketPath, path, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(inferenceBody),
        ...(proof ? { [geminiWorkerVertexTicketHeader]: proof } : {}), ...extraHeaders },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject);
    request.end(inferenceBody);
  });
}

test('private Vertex inference channel authenticates each scoped request and hides upstream credentials', linux, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy, vertex: vertexFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const syntheticCredential = 'synthetic_launcher_fixture';
  const outgoing = [];
  let tokenReads = 0, allowed = true;
  const channel = await openGeminiWorkerVertexChannel(profile, {
    canRun: () => allowed,
    accessToken: async () => { tokenReads++; return syntheticCredential; },
    send: async (target, init) => {
      outgoing.push({ target, init });
      return new Response('data: {"fixture":true}\n\n', {
        headers: { 'content-type': 'text/event-stream', 'x-private-fixture': syntheticCredential },
      });
    },
  });
  t.after(() => channel.close());
  const proof = readFileSync(channel.ticketFile).toString('hex');
  assert.equal(statSync(channel.socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(channel.ticketFile).mode & 0o777, 0o400);
  assert.equal((await requestInference(channel)).status, 403);
  const wrong = (proof[0] === '0' ? '1' : '0') + proof.slice(1);
  assert.equal((await requestInference(channel, wrong)).status, 403);
  assert.equal((await requestInference(channel, proof, inferencePath + '&wrong=true')).status, 502);
  assert.equal((await requestInference(channel, proof, inferencePath.replace('/fixture-project/', '/other-project/'))).status, 502);
  assert.equal((await requestInference(channel, proof, inferencePath, { 'content-length': 512 * 1024 + 1 })).status, 413);
  assert.equal(tokenReads, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await requestInference(channel, proof, inferencePath, { authorization: 'worker supplied' });
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/event-stream');
    assert.equal(response.headers['x-private-fixture'], undefined);
    assert.equal(response.body, 'data: {"fixture":true}\n\n');
  }
  assert.equal(tokenReads, 2);
  assert.equal(outgoing.length, 2);
  assert.equal(outgoing[0].target.href, 'https://aiplatform.googleapis.com' + inferencePath);
  assert.equal(outgoing[0].init.headers.authorization, 'Bearer ' + syntheticCredential);
  assert.equal(outgoing[0].init.headers[geminiWorkerVertexTicketHeader], undefined);
  allowed = false;
  assert.equal((await requestInference(channel, proof)).status, 403);
  assert.equal(tokenReads, 2);
  await channel.close();
  await channel.close();
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('closing a private Vertex inference channel aborts the active request', { ...linux, timeout: 15_000 }, async t => {
  const f = fixture(t);
  const toolPolicy = f.toolPolicy('process.exit(0)');
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy, vertex: vertexFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  let accepted, aborted = false;
  const started = new Promise(resolve => { accepted = resolve; });
  const channel = await openGeminiWorkerVertexChannel(profile, {
    canRun: () => true,
    accessToken: async () => 'synthetic_launcher_fixture',
    send: (_target, { signal }) => new Promise((_resolve, reject) => {
      const stop = () => { aborted = true; reject(new Error('Synthetic upstream aborted')); };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      accepted();
    }),
  });
  t.after(() => channel.close());
  const request = requestInference(channel, readFileSync(channel.ticketFile).toString('hex'))
    .then(result => result.status >= 400, () => true);
  await started;
  await channel.close();
  assert.equal(await request, true);
  assert.equal(aborted, true);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

function cliPin(runtime) {
  const hash = createHash('sha256');
  const bundle = join(runtime, 'bundle');
  function walk(prefix) {
    for (const name of readdirSync(join(bundle, prefix)).sort()) {
      const file = join(prefix, name);
      const absolute = join(bundle, file);
      const info = statSync(absolute);
      if (info.isDirectory()) walk(file);
      else hash.update(JSON.stringify([file, createHash('sha256').update(readFileSync(absolute)).digest('hex')]) + '\n');
    }
  }
  walk('');
  return { runtime, bundleDigest: hash.digest('hex') };
}

function fixtureRuntime(dir, source = 'process.exit(0)') {
  const runtime = join(dir, 'fixture-runtime');
  mkdirSync(join(runtime, 'bundle'), { recursive: true });
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@google/gemini-cli', version: '0.74.1' }));
  writeFileSync(join(runtime, 'bundle', 'gemini.js'), source);
  return runtime;
}

test('stages the pinned CLI bundle and rechecks worker authority on each tool call', { ...linux, timeout: 15_000 }, async t => {
  const f = fixture(t);
  const runtime = fixtureRuntime(f.dir);
  const task = f.leased('gemini-worker');
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(runtime) };
  const reference = f.write(task, { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  let processIsCurrent = true;
  const cli = await stageGeminiWorkerRuntime(f.s, profile, python, () => processIsCurrent);
  try {
    assert.match(cli.completionInstructions, /"none" for an empty list/);
    await assert.rejects(cli.reconcileCompletion('{}'), /Close the Gemini worker relay/);
    const settings = JSON.parse(readFileSync(join(cli.env.HOME, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.tools, { core: [], allowed: ['read_file', 'create_file', 'replace_file']
      .map(name => `mcp_sassato-worker-files_${name}`) });
    assert.deepEqual(settings.mcp, { allowed: ['sassato-worker-files'] });
    assert.deepEqual(settings.mcpServers['sassato-worker-files'].includeTools, ['read_file', 'create_file', 'replace_file']);
    assert.deepEqual(Object.keys(settings.mcpServers), ['sassato-worker-files']);
    for (const name of ['GOOGLE_APPLICATION_CREDENTIALS', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) assert(!Object.hasOwn(cli.env, name));
    assert.deepEqual(JSON.parse(readFileSync(cli.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, 'utf8')), { [cli.cwd]: 'TRUST_FOLDER' });
    assert.equal(cli.authenticated(), false);

    const [address, ticket] = settings.mcpServers['sassato-worker-files'].args.slice(-2);
    const client = createConnection(address);
    await once(client, 'connect');
    const lines = createInterface({ input: client })[Symbol.asyncIterator]();
    const send = request => client.write(JSON.stringify(request) + '\n');
    const receive = async () => JSON.parse((await lines.next()).value);
    client.write(readFileSync(ticket));
    send(initialize);
    assert.equal((await receive()).id, initialize.id);
    send(initialized);
    const read = call(3, 'read_file', { root: 'worktree', path: 'sample.txt' });
    const create = call(4, 'create_file', { root: 'worktree', path: 'denied.txt', text: 'fixture' });
    const status = async request => {
      send(request);
      return JSON.parse((await receive()).result.content[0].text).status;
    };
    assert.equal(await status(read), 'ok');
    processIsCurrent = false;
    assert.equal(await status(create), 'denied');
    processIsCurrent = true;
    const { id, lease_until } = f.s.task(task);
    f.s.run('UPDATE tasks SET lease_until=? WHERE workspace_id=? AND id=?', new Date(0).toISOString(), f.s.ws, id);
    assert.equal(await status(create), 'denied');
    f.s.run('UPDATE tasks SET lease_until=? WHERE workspace_id=? AND id=?', lease_until, f.s.ws, id);
    assert.equal(await status(read), 'ok');
    requestStop(f.s, ['gemini-worker']);
    assert.equal(await status(read), 'denied');
    assert.equal(existsSync(join(f.worktree, 'denied.txt')), false);
    client.end();
  } finally { await cli.close(); }
  const empty = { files: [], directories: [] };
  assert.deepEqual(cli.activity(), {
    worktree: { read: { files: ['sample.txt'], directories: ['.'] }, changed: empty },
    scratch: { read: empty, changed: empty },
    truncated: false,
  });
  const none = { files: 'none', directories: 'none' };
  const declared = {
    outcome: 'completed', validation: 'passed',
    worktree: { read: { files: ['sample.txt'], directories: ['.'] }, changed: none },
    scratch: { read: none, changed: none },
  };
  const matched = await cli.reconcileCompletion(JSON.stringify(declared));
  assert.equal(matched.status, 'matched');
  assert.deepEqual(matched.paths.worktree.read, { files: ['sample.txt'], directories: ['.'] });
  writeFileSync(join(f.worktree, 'outside-relay.txt'), 'fixture');
  declared.worktree.changed = { files: ['unverified.txt'], directories: ['.'] };
  const mismatched = await cli.reconcileCompletion(JSON.stringify(declared));
  assert.equal(mismatched.status, 'discrepant');
  assert.deepEqual(mismatched.checkoutChangesWithoutToolEvidence, ['outside-relay.txt']);
  assert.deepEqual(mismatched.differences, [{
    root: 'worktree', action: 'changed', kind: 'files', omitted: ['outside-relay.txt'], unverifiedCount: 1,
  }]);
  assert.doesNotMatch(JSON.stringify(mismatched), /unverified\.txt/);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('worker completion distinguishes explicit none, incomplete evidence and unsafe declarations', () => {
  const none = { files: 'none', directories: 'none' };
  const empty = { files: [], directories: [] };
  const report = { outcome: 'blocked', validation: 'not-run', worktree: { read: none, changed: none }, scratch: { read: none, changed: none } };
  const observed = { worktree: { read: empty, changed: empty }, scratch: { read: empty, changed: empty }, truncated: false };
  const text = JSON.stringify(report);
  assert.equal(reconcileGeminiWorkerCompletion('T1', text, observed, []).status, 'matched');
  assert.deepEqual(reconcileGeminiWorkerCompletion('T1', text).evidence, { relay: 'unavailable', checkout: 'unavailable' });
  assert.equal(reconcileGeminiWorkerCompletion('T1', text, { ...observed, truncated: true }, []).status, 'incomplete');
  const sensitiveCheckout = reconcileGeminiWorkerCompletion('T1', text, observed, ['.env']);
  assert.equal(sensitiveCheckout.status, 'incomplete');
  assert.doesNotMatch(JSON.stringify(sensitiveCheckout), /\.env/);
  report.worktree.read = { files: ['.git/config'], directories: ['.git'] };
  assert.throws(() => reconcileGeminiWorkerCompletion('T1', JSON.stringify(report)), /Invalid Gemini worker completion report/);
});

test('rejects a changed worker CLI bundle before opening the relay', linux, async t => {
  const f = fixture(t);
  const runtime = fixtureRuntime(f.dir);
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(runtime) };
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  writeFileSync(join(runtime, 'bundle', 'gemini.js'), 'process.exit(1)');
  await assert.rejects(stageGeminiWorkerRuntime(f.s, profile, python, () => false), /approved 0.74.1 runtime bundle/);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

const namespaces = !linux.skip && spawnSync('/usr/bin/unshare', [
  '--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL', '--', '/usr/bin/true',
]).status === 0;
const fixtureAssignment = 'Read the fixture file and report the paths touched.\n';

function assignmentFixture(dir) {
  const path = join(dir, 'assignment.txt');
  writeFileSync(path, fixtureAssignment);
  return { path, digest: createHash('sha256').update(fixtureAssignment).digest('hex') };
}

const lowFinding = { severity: 'low', path: 'sample.txt', line: 1, summary: 'Improve wording in this fixture.' };
const highFinding = { ...lowFinding, severity: 'high', summary: 'Fixture input is handled incorrectly.' };
function completingWorker(purpose, review = { verdict: 'approve', findings: [] }, effort = null) {
  const none = { files: 'none', directories: 'none' };
  const requests = [initialize, initialized, call(3, 'read_file', { root: 'worktree', path: 'sample.txt' })];
  if (purpose === 'builder') requests.push(call(4, 'create_file', { root: 'worktree', path: 'result.txt', text: 'fixture result' }));
  const response = {
    outcome: 'completed', validation: 'passed',
    worktree: {
      read: { files: ['sample.txt'], directories: ['.'] },
      changed: purpose === 'builder' ? { files: ['result.txt'], directories: ['.'] } : none,
    },
    scratch: { read: none, changed: none },
    ...(purpose === 'reviewer' && review !== null ? { review } : {}),
  };
  return `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const assignment = readFileSync(0, 'utf8');
if (assignment !== ${JSON.stringify(fixtureAssignment)} || argv.some(arg => arg.includes(assignment.trim()))) process.exit(1);
if (argv[argv.indexOf('--output-format') + 1] !== 'json' || argv[argv.indexOf('--approval-mode') + 1] !== 'default' ||
    !argv[argv.indexOf('--prompt') + 1]?.includes('"none" for an empty list')) process.exit(1);
const effort = ${JSON.stringify(effort)};
if (effort && !argv[argv.indexOf('--prompt') + 1]?.includes('Task effort ' + effort + '.')) process.exit(1);
const settings = JSON.parse(readFileSync(join(process.env.HOME, '.gemini', 'settings.json')));
const { command, args } = settings.mcpServers['sassato-worker-files'];
const relay = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
const closed = once(relay, 'close');
const requests = ${JSON.stringify(requests)};
relay.stdin.end(requests.map(request => JSON.stringify(request)).join('\\n') + '\\n');
const confirmed = [];
for await (const line of createInterface({ input: relay.stdout })) {
  const reply = JSON.parse(line);
  if (reply.id >= 3 && JSON.parse(reply.result.content[0].text).status === 'ok') confirmed.push(reply.id);
}
const [exit] = await closed;
if (exit !== 0 || confirmed.length !== requests.length - 2) process.exit(1);
console.log(JSON.stringify({ session_id: 'fixture', response: ${JSON.stringify(JSON.stringify(response))}, stats: {} }));
`;
}

/** `filesFirst`: the worker's part runs before the model is asked, as the CLI does it. */
function syntheticVertex(f, worker, { signIn = 200, model = 200, filesFirst = false } = {}) {
  const vertex = vertexCredentialFixture(f.dir);
  const preload = join(f.dir, 'launcher-transport.mjs');
  const event = { candidates: [{ content: { role: 'model', parts: [{ text: 'synthetic inference' }] } }] };
  writeFileSync(preload, `
globalThis.fetch = async (target, init) => {
  if (init.method !== 'POST' || init.redirect !== 'error') throw new Error('Unexpected fixture request options');
  if (target.href === 'https://oauth2.googleapis.com/token') return Response.json(${JSON.stringify(refreshedFixture)}, { status: ${signIn} });
  if (target.href === ${JSON.stringify('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + vertex.serviceAccount + ':generateAccessToken')} &&
      init.headers.authorization === ${JSON.stringify('Bearer ' + userAccessToken)}) return Response.json(${JSON.stringify(issuedFixture())});
  if (target.href === ${JSON.stringify('https://aiplatform.googleapis.com' + inferencePath.replace('/v1/', '/v1beta1/'))} &&
      init.headers.authorization === ${JSON.stringify('Bearer ' + vertexAccessToken)}) {
    return new Response(${JSON.stringify('data: ' + JSON.stringify(event) + '\n\n')}, {
      status: ${model}, headers: { 'content-type': 'text/event-stream' },
    });
  }
  throw new Error('Unexpected fixture target');
};
`);
  const inference = `
const response = await fetch('https://gemini-worker.invalid/v1beta1/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse',
  { method: 'POST', body: ${JSON.stringify(inferenceBody)} });
if (!(await response.text()).includes('synthetic inference')) process.exit(1);
`;
  const script = filesFirst ? worker + inference : inference + worker;
  return { vertex, preload, script };
}

const runtimeCases = ['sandbox', 'plain'].flatMap(runtimeMode =>
  ['builder', 'reviewer'].map(purpose => ({ runtimeMode, purpose })));

for (const [purpose, verdict, review, invalid] of [
  ['builder', null, null, false],
  ['reviewer', 'approve', { verdict: 'approve', findings: [lowFinding] }, false],
  ['reviewer', 'reject', { verdict: 'reject', findings: [highFinding] }, false],
  ['reviewer', 'incomplete', { verdict: 'incomplete', findings: [] }, false],
  ['reviewer', 'missing', null, true],
  ['reviewer', 'invalid', { verdict: 'approve', findings: [highFinding] }, true],
  ['reviewer', 'private', { verdict: 'reject', findings: [{ ...highFinding, summary: 'Contains private@example.invalid.' }] }, true],
]) {
  test(`operator CLI handles the ${purpose} ${verdict ?? 'completion'} result with synthetic Vertex`, linux, t => {
    const f = fixture(t);
    const role = 'gemini-worker';
    const task = purpose === 'builder' ? f.leased(role) : f.review();
    f.s.run("UPDATE tasks SET effort='high' WHERE workspace_id=? AND id=?", f.s.ws, f.s.task(task).id);
    const taskVersion = f.s.task(task).version;
    const { vertex, preload, script } = syntheticVertex(f, completingWorker(purpose, review, 'high'));
    const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, script)) };
    const assignment = assignmentFixture(f.dir);
    const profile = { purpose, taskVersion, runtimeMode: 'plain', toolPolicy, assignment, vertex, expiresAt: Date.now() + 60_000 };
    const output = f.launch(task, profile, [], preload);
    if (invalid) {
      assert.equal(output.status, 4, output.stderr);
      assert.match(output.stderr, /Invalid Gemini worker completion report/);
      assert.doesNotMatch(output.stderr, /private@example\.invalid/);
      assert.equal(f.s.task(task).version, taskVersion);
      assert.equal(f.s.task(task).reviewed_by, null);
      assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='task' AND action IN ('gemini-worker-completed','review-approved','review-rejected')").n, 0);
      assert.equal(f.s.get('SELECT count(*) n FROM sessions WHERE ended_at IS NULL').n, 0);
      assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n, 0);
      assert.deepEqual(readdirSync(toolPolicy.directory), []);
      return;
    }
    assert.equal(output.status, 0, output.stderr);
    const report = JSON.parse(output.stdout);
    assert.equal(report.status, 'matched');
    assert.equal(report.outcome, 'completed');
    assert.deepEqual(report.paths.worktree.changed.files, purpose === 'builder' ? ['result.txt'] : []);
    const consumed = f.s.get(`SELECT entity_id FROM events WHERE entity='gemini-worker' AND action='consumed'`);
    const result = f.s.get(`SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='gemini-worker-completed'`, task);
    const evidence = JSON.parse(result.detail);
    assert.equal(evidence.profile_digest, consumed.entity_id);
    assert.equal(evidence.task_effort, 'high');
    assert.deepEqual(evidence.report, report);
    const retired = f.s.get(`SELECT s.ended_at,b.released_at FROM sessions s JOIN checkout_bindings b ON b.session_row_id=s.id WHERE s.role=?`, role);
    assert.ok(retired?.ended_at && retired?.released_at);
    if (purpose === 'reviewer') {
      assert.deepEqual(report.review, { ...review, head: f.head, taskVersion });
      assert.deepEqual(readdirSync(f.worktree), ['.git', 'sample.txt']);
      const current = f.s.task(task);
      assert.equal(current.reviewed_by, verdict === 'approve' ? role : null);
      assert.equal(current.status, verdict === 'reject' ? 'doing' : 'review');
      if (verdict === 'incomplete') assert.equal(current.version, taskVersion);
      else {
        assert.equal(current.version, taskVersion + 1);
        assert.ok(current.review_note.includes(f.head));
        assert.ok(current.review_note.includes(review.findings[0].summary));
      }
      const repeated = f.launch(task, profile, [], preload);
      assert.equal(repeated.status, 4, repeated.stderr);
      assert.match(repeated.stderr, /profile was already consumed/);
      assert.equal(f.s.get(`SELECT count(*) n FROM events WHERE entity='gemini-worker' AND action='consumed'`).n, 1);
    }
    assert.deepEqual(readdirSync(toolPolicy.directory), []);
  });
}

function openLaunch(f, forRole, worker, first, upstream, changes = {}) {
  const { id: task, version: taskVersion } = addTask(f.s, { title: 'Synthetic open build', forRole });
  const { vertex, preload, script } = syntheticVertex(f, worker, upstream);
  const profile = { claimOpen: true, taskVersion, runtimeMode: 'plain', vertex, assignment: assignmentFixture(f.dir),
    toolPolicy: { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, script)) }, expiresAt: Date.now() + 60_000, ...changes };
  const events = action => f.s.all('SELECT actor,detail FROM events WHERE action=? ORDER BY id', action)
    .map(event => ({ actor: event.actor, ...JSON.parse(event.detail) }));
  return { task, taskVersion, profile, events, start: () => f.launch(task, profile, [], preload, first) };
}

for (const forRole of ['gemini-worker', undefined]) {
  test(`operator launch claims an open build task for ${forRole ? 'its worker' : 'no role'} and runs the builder`, linux, t => {
    const f = fixture(t), role = 'gemini-worker';
    const { task, taskVersion, profile, events, start } = openLaunch(f, forRole, completingWorker('builder'));
    const preview = f.launch(task, profile);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(f.s.task(task).version, taskVersion);
    assert.equal(f.s.task(task).status, 'open');

    const output = start();
    assert.equal(output.status, 0, output.stderr);
    assert.equal(JSON.parse(output.stdout).outcome, 'completed');
    const claimed = f.s.task(task);
    assert.equal(claimed.status, 'doing');
    assert.equal(claimed.owner, role);
    assert.equal(claimed.for_role, role);
    assert.ok(Date.parse(claimed.lease_until) > Date.now());
    const [claim] = events('gemini-worker-claimed');
    assert.equal(claim.actor, 'human');
    assert.equal(claim.role, role);
    assert.equal(claim.before.version, taskVersion);
    assert.equal(claim.after.version, claimed.version);
    assert.deepEqual(claim.placement.map(item => item.act), forRole ? ['take'] : ['route', 'take']);
    assert.equal(events('consumed')[0].claim_version, claimed.version);
    const [completed] = events('gemini-worker-completed');
    assert.equal(completed.task_version, taskVersion);
    assert.equal(completed.claim_version, claimed.version);
    assert.deepEqual(events('gemini-worker-claim-released'), []);
  });

  test(`a failed operator launch gives back the open build task for ${forRole ? 'its worker' : 'no role'}`, linux, t => {
    const f = fixture(t);
    const { task, taskVersion, profile, events, start } = openLaunch(f, forRole, 'process.exit(1);');
    const output = start();
    assert.equal(output.status, 4, output.stderr);
    assert.match(output.stderr, /CLI exited with code 1 and its file relay never signed in/);
    const returned = f.s.task(task);
    assert.equal(returned.status, 'open');
    assert.equal(returned.owner, null);
    assert.equal(returned.for_role, forRole ?? null);
    assert.equal(returned.lease_until, null);
    const [released] = events('gemini-worker-claim-released');
    assert.equal(released.actor, 'human');
    assert.equal(released.claimed_version, taskVersion + 1);
    assert.equal(events('gemini-worker-claimed').length, 1);
    assert.equal(f.s.get('SELECT count(*) n FROM sessions WHERE ended_at IS NULL').n, 0);
    assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n, 0);
    assert.deepEqual(readdirSync(profile.toolPolicy.directory), []);
    const repeated = start();
    assert.equal(repeated.status, 4, repeated.stderr);
    assert.match(repeated.stderr, /profile was already consumed/);
  });
}

const relayMissing = /file relay never signed in to the launcher\.\n(?:It ended before[^\n]*\n)?Nobody signs that relay in by hand[^\n]*operator who prepared the profile can mend it/;
const vertexRefused = /sign-in to Vertex was refused or out of reach\. The human whose Google sign-in[^\n]*can mend it/;
/** A made-up key, put together here so that no scanner takes the file for a leak. */
const madeUpKey = ['AI', 'za', 'Sy0'.repeat(12)].join('');
/** The refusal's text as an operator reads it. */
const said = ({ status, stderr }) => { assert.equal(status, 4, stderr); return `${JSON.parse(stderr).error}\n`; };
/** Written before the exit, whatever the pipe does. */
const failing = (words, code) => `import { writeSync } from 'node:fs'; writeSync(2, ${JSON.stringify(words)}); process.exit(${code});`;

for (const [what, worker, expected, absent = []] of [
  ['its exit code and last words', failing('Starting\n\u001b[31mError: settings.json is not valid\u001b[0m\n', 7),
    [/CLI exited with code 7 /, relayMissing, /\nThe last lines the CLI wrote on stderr:\n  \| Starting\n  \| Error: settings\.json is not valid\n/], [vertexRefused, /\[31m/, /wrote nothing/]],
  ['that it wrote nothing', failing('', 9), [/CLI exited with code 9 /, relayMissing, /\nThe CLI wrote nothing on stderr\.\n/], [/last lines/]],
  ['the end of a very long text', failing(Array.from({ length: 80 }, (_, n) => `line ${n} ${'word '.repeat(200)}`).join('\n'), 5),
    [/CLI exited with code 5 /, /  \| line 72 word/, /  \| line 79 word[^\n]*…\n/], [/line 71 /]],
  ['no key, token or address to sign in at', failing(`key ${madeUpKey} refused\nplain words\nrefresh_token: tulip\nlast words\n`
    + 'Open https://accounts.example.com/o/oauth2/auth?code=tulip or accounts.example.com/device as someone@example.com\n', 6),
    [/CLI exited with code 6 /, /\[a line left out: it may hold a key or a password\]/, /  \| Open \[address\] or \[address\] as \[address\]\n/],
    [new RegExp(madeUpKey.slice(0, 12)), /tulip/, /example\.com/]],
  ['a relay that never signed in, by itself', 'process.exit(0);', [/CLI exited with code 0 and /, relayMissing], [vertexRefused]],
  ['a signal', "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);", [/CLI was ended by SIGTERM /, relayMissing]],
]) {
  test(`a failed operator launch says ${what} (T7161)`, linux, t => {
    const f = fixture(t), { task, events, start } = openLaunch(f, undefined, worker), text = said(start());
    for (const words of expected) assert.match(text, words);
    for (const words of absent) assert.doesNotMatch(text, words);
    assert.ok(text.length < 3500, `${text.length} characters`);
    assert.equal(f.s.task(task).status, 'open'); assert.equal(events('gemini-worker-claim-released').length, 1);
  });
}

for (const [what, upstream, expected, absent] of [
  ['the refused sign-in to Vertex', { signIn: 400 }, vertexRefused, /with status/],
  ['the status Vertex answered with', { model: 404 }, /Vertex answered the last request to the model with status 404\./, vertexRefused],
]) {
  test(`a failed operator launch names ${what} beside a relay that had signed in (T7161)`, linux, t => {
    const f = fixture(t), text = said(openLaunch(f, undefined, completingWorker('builder'), undefined, { ...upstream, filesFirst: true }).start());
    assert.match(text, /CLI exited with code 1 after its file relay had signed in\./);
    assert.match(text, expected); assert.doesNotMatch(text, absent); assert.doesNotMatch(text, relayMissing);
    assert.match(text, /\n  \| .*inference was refused or unavailable/);
  });
}

test('a CLI that dies with the relay open is named, not the connection it broke (T7161)', linux, t => {
  // An answer nobody read is left in the socket, so its end is a reset for the launcher.
  const dying = `
import { readFileSync, writeSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
const settings = JSON.parse(readFileSync(join(process.env.HOME, '.gemini', 'settings.json')));
const [address, ticket] = settings.mcpServers['sassato-worker-files'].args.slice(-2);
const socket = createConnection(address).pause();
socket.write(readFileSync(ticket)); socket.write(${JSON.stringify(JSON.stringify(initialize) + '\n')});
setTimeout(() => { writeSync(2, 'Bad settings\\n'); process.exit(7); }, 500);
`;
  const text = said(openLaunch(fixture(t), undefined, dying).start());
  assert.match(text, /CLI exited with code 7 after its file relay had signed in\.\n/); assert.match(text, /  \| Bad settings\n/);
});

/** T7055: the relay starts building jobs on a standing grant made from the first job's profile. */
function standingBuild(t, worker = completingWorker('builder'), grantChanges = {}) {
  const f = fixture(t), role = 'gemini-worker';
  f.s.run(`INSERT INTO roles(workspace_id,name,kind,provider,model) VALUES(?,'hassist','agent','claude','claude-opus-5-6'),(?,'lead','agent','claude','claude-opus-5-6'),(?,'other-relay','agent','claude','claude-opus-5-6')`, f.s.ws, f.s.ws, f.s.ws);
  setWorkspaceSettings(f.s, { human_relays: { human: ['hassist', 'other-relay'] }, said_relays: ['hassist', 'other-relay'], orchestrator: 'lead' });
  const git = (...args) => execFileSync('git', ['-C', f.worktree, ...args], { encoding: 'utf8' });
  git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
  const ordinary = { category: 'engine', must: 'tier-3/medium' };
  const job = (options = {}) => addTask(f.s, { title: 'Synthetic ordinary build', forRole: role, ...ordinary, ...options }).id;
  // A crash fixture must survive the relay's death even in the middle of registration.
  const { vertex, preload, script } = syntheticVertex(f, worker ?? '');
  const source = worker === null ? 'setInterval(() => {}, 1000);' : script;
  const base = { claimOpen: true, runtimeMode: 'plain', vertex, assignment: assignmentFixture(f.dir),
    toolPolicy: { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, source)) } };
  const write = (task, changes = {}) => f.write(task, { ...base, taskVersion: f.s.task(task).version, expiresAt: Date.now() + 60_000, ...changes });
  const spec = (changes = {}, inProfile = {}) => {
    const path = join(f.dir, 'grant.json');
    writeFileSync(path, JSON.stringify({ human: 'human', relay: 'hassist', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), exclusions: [],
      actions: [{ kind: 'gemini-build', profile: write(job(), inProfile).file, models: ['gemini-helium'], maxProfileMinutes: 5 }], ...changes }));
    return path;
  };
  const grant = previewStandingGrant(f.s, spec(grantChanges)).grant;
  issueStandingGrant(f.s, grant);
  const start = (task, changes, { caller = 'hassist', by = grant, run = spawnSync, first = [] } = {}) => {
    const { file, digest } = write(task, changes);
    return run(process.execPath, [...first, '--import', preload, cli, 'launch', role, '--gemini-worker-profile', file, '--profile-digest', digest,
      '--approved-by-human', by, '--db', f.s.path, '--as', 'human', '--workspace', 'fixture', '--json'],
    { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: caller, SASSATO_WORKER_TOKEN: '', SASSATO_WORKER_GENERATION: '' } });
  };
  const uses = () => showStandingGrant(f.s, grant).uses.map(use => use.outcome).reverse();
  const onTask = task => f.s.all("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='gemini-build' ORDER BY id", task).map(event => JSON.parse(event.detail));
  const started = async task => { for (let n = 0; !f.s.get("SELECT 1 FROM checkout_bindings WHERE task_id=? AND released_at IS NULL", Number(task.slice(1))); n++) { assert.ok(n < 200, 'the job never started'); await delay(50); } };
  return { ...f, role, job, base, spec, grant, start, uses, onTask, started, git };
}

test('one standing grant starts several ordinary building jobs, each written on its task (T7055)', linux, t => {
  const f = standingBuild(t), first = f.job(), second = f.job();
  const output = f.start(first); assert.equal(output.status, 0, output.stderr);
  assert.deepEqual(f.onTask(first).map(use => [use.grant, use.use, use.outcome, use.relayed_by]), [[f.grant, 'GU1', 'started', 'hassist'], [f.grant, 'GU1', 'succeeded', 'hassist']]);
  // The builder left its file in the folder: the next job is given a clean one, as today.
  assert.match(f.start(second).stderr, /clean linked worktree/);
  rmSync(join(f.worktree, 'result.txt'));
  const again = f.start(second); assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(f.uses(), ['succeeded', 'succeeded']); assert.equal(f.s.task(second).owner, f.role);
  assert.equal(showStandingGrant(f.s, f.grant).state, 'issued', 'it does not end with a job');
  // Without a standing grant a folder stays with the task it had.
  rmSync(join(f.worktree, 'result.txt')); const third = f.job();
  assert.throws(() => f.preview(third, { ...f.base, taskVersion: f.s.task(third).version }), /bound to a different assignment/);
  // Nor does a grant open a folder that another role has worked in.
  f.s.run("UPDATE checkout_bindings SET role='author' WHERE task_id=?", Number(first.slice(1)));
  assert.match(f.start(third).stderr, /bound to a different assignment/);
});

const privateWords = 'words of the assignment';
for (const [name, runtimeMode, worker, exit, signal, reason, relay] of [
  ['the CLI gives its own exit code', 'plain', 'process.exit(41);', 41, null, 'sign-in refused', false],
  ['the CLI gives its own exit code in the sandbox', 'sandbox', 'process.exit(52);', 52, null, 'settings refused', false],
  ['the relay worked and the CLI failed', 'plain', completingWorker('builder') + 'process.exit(1);', 1, null, 'no known reason', true],
  ['the CLI ended well and never used the relay', 'plain', '', 0, null, 'it ended as if all went well', false],
  ['the CLI was killed', 'plain', "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);", null, 'SIGTERM', 'no known reason', false],
]) {
  test(`a failed launch is kept in the task's history in words of our own: ${name} (T7114)`, { skip: linux.skip || (runtimeMode === 'sandbox' && !namespaces) }, t => {
    const f = fixture(t);
    const { task, events, start } = openLaunch(f, 'gemini-worker', `console.error(${JSON.stringify(privateWords)});\n${worker}`, [], undefined, { runtimeMode });
    const output = start();
    assert.equal(output.status, 4, output.stderr);
    assert.match(JSON.parse(output.stderr).error, new RegExp(`\\nThe CLI ran for \\d+\\.\\d s: ${reason}\\.\\n`));
    const [{ actor, role, profile_digest: digest, ms, ...record }, ...more] = events('gemini-worker-stopped');
    assert.deepEqual([actor, role, more.length], ['human', 'gemini-worker', 0]);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.ok(Number.isInteger(ms) && ms >= 0);
    assert.deepEqual(record, { exit, signal, reason, relay });
    assert.equal(f.s.get('SELECT count(*) AS n FROM events WHERE detail LIKE ?', `%${privateWords}%`).n, 0);
    assert.equal(f.s.task(task).status, 'open');
  });
}

test('a failed building job gives its task back and the next try needs no new word (T7055)', linux, t => {
  const f = standingBuild(t, 'process.exit(1);'), task = f.job();
  for (const n of [1, 2]) {
    assert.match(f.start(task).stderr, /CLI exited with code 1 and its file relay never signed in/);
    assert.equal(f.s.task(task).status, 'open'); assert.deepEqual(f.uses(), Array(n).fill('failed'));
  }
  assert.deepEqual(f.onTask(task).map(use => use.outcome), ['started', 'failed', 'started', 'failed']);
});

async function waitGone(pid) {
  for (let n = 0; processIdentity(pid); n++) {
    assert.ok(n < 200, 'fixture process did not stop');
    await delay(50);
  }
}

async function interruptBuild(t) {
  const f = standingBuild(t, null), task = f.job();
  const child = f.start(task, {}, { run: spawn }), closed = once(child, 'close');
  let pid, start;
  t.after(() => {
    child.kill('SIGKILL');
    if (pid && processIdentity(pid) === start) process.kill(pid, 'SIGKILL');
  });
  await f.started(task);
  ({ pid, process_start: start } = f.s.get('SELECT * FROM sessions WHERE role=?', f.role));
  assert.match(f.start(f.job()).stderr, /in-flight or unreconciled use/);
  child.kill('SIGKILL');
  await closed;
  await waitGone(child.pid);
  assert.equal(processIdentity(pid), start);
  const kill = async () => { process.kill(pid, 'SIGKILL'); await waitGone(pid); };
  return { f, task, kill };
}

test('a live worker holds the use, then a replacement grant recovers the renewed claim and original binding (T7067)', linux, async t => {
  const { f, task, kill } = await interruptBuild(t);
  revokeStandingGrant(f.s, f.grant);
  const by = previewStandingGrant(f.s, f.spec()).grant;
  issueStandingGrant(f.s, by);
  const next = f.job();
  assert.match(f.start(next, {}, { by }).stderr, /in-flight or unreconciled use/);
  assert.throws(() => unlockLaunch(f.s, [f.role]), /still running/);
  assert.deepEqual(f.uses(), ['unknown']);
  await kill();
  renewTask(f.s, task); renewTask(f.s, task);
  assert.match(f.start(next).stderr, /not active/);
  assert.deepEqual(f.uses(), ['unknown']);
  assert.match(f.start(next, {}, { by }).stderr, /a human clears it with launch-unlock/);
  assert.deepEqual(f.uses(), ['failed']);
  assert.deepEqual(f.onTask(task).map(use => [use.outcome, use.interrupted]), [['started', undefined], ['failed', true]]);
  assert.equal(f.s.task(task).status, 'open');
  assert.equal(f.s.task(task).owner, null);
  assert.equal(f.s.task(task).lease_until, null);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n, 0);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions WHERE ended_at IS NULL').n, 0);
  assert.deepEqual(unlockLaunch(f.s, [f.role]).unlocked, [f.role]);
});

test('a task edited during its interrupted job keeps its lease (T7067)', linux, async t => {
  const { f, task, kill } = await interruptBuild(t);
  updateTask(f.s, task, { version: f.s.task(task).version, body: 'More work' });
  const edited = renewTask(f.s, task);
  await kill();
  assert.match(f.start(f.job()).stderr, /launch-unlock/);
  assert.deepEqual(f.uses(), ['failed']);
  assert.equal(f.s.task(task).version, edited.version);
  assert.equal(f.s.task(task).lease_until, edited.lease_until);
});

test('a later job of the same role and task keeps its own claim and binding (T7067)', linux, async t => {
  const { f, task, kill } = await interruptBuild(t);
  await kill();
  const first = f.s.get('SELECT * FROM checkout_bindings WHERE released_at IS NULL');
  f.s.run('UPDATE checkout_bindings SET released_at=? WHERE id=?', new Date().toISOString(), first.id);
  releaseTask(f.s, task, 'Returned by hand');
  const later = claimGeminiWorker(f.s, task, f.role, f.s.task(task).version);
  f.s.run('INSERT INTO checkout_bindings SELECT ?,workspace_id,task_id,role,checkout_id,working_dir,cwd_device,cwd_inode,session_row_id,provider,provider_session_id,mode,created_at,NULL FROM checkout_bindings WHERE id=?', 'later', first.id);
  assert.notEqual(f.start(f.job()).status, 0);
  assert.deepEqual(f.uses(), ['failed']);
  assert.equal(f.s.task(task).version, later.version);
  assert.equal(f.s.task(task).status, 'doing');
  assert.equal(f.s.get("SELECT released_at FROM checkout_bindings WHERE id='later'").released_at, null);
});

/** A launcher that meets `act` in the place of the worker's start: every other program it runs, it runs. */
function atStart(f, act) {
  const path = join(f.dir, 'at-start.mjs');
  writeFileSync(path, `import child from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const real = child.execFile;
child.execFile = (program, args, ...rest) => { if (args?.includes?.('--approval-mode')) { ${act} } return real(program, args, ...rest); };
syncBuiltinESMExports();`);
  return ['--import', path];
}
const consumed = f => f.s.get("SELECT count(*) n FROM events WHERE entity='gemini-worker' AND action='consumed'").n;

test('a launcher killed just before the worker starts has written the use, the profile and the claim (T7082)', linux, t => {
  const f = standingBuild(t), task = f.job(), output = f.start(task, {}, { first: atStart(f, "process.kill(process.pid, 'SIGKILL');") });
  assert.equal(output.signal, 'SIGKILL', output.stderr);
  assert.deepEqual(f.uses(), ['unknown']); assert.equal(consumed(f), 1);
  assert.deepEqual([f.s.task(task).status, f.s.task(task).owner], ['doing', f.role]);
  // The machine restarted. The lock is from another boot and one new launch both settles and runs.
  const path = launchLockPath(f.s, f.role), lock = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...lock, identity: '00000000-0000-0000-0000-000000000000:12' }));
  const again = f.start(f.job());
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(f.uses(), ['failed', 'succeeded']);
  assert.equal(f.s.task(task).status, 'open');
});

test('SIGKILL after spawning but before recording the pid never starts the provider (T7067)', linux, async t => {
  const f = standingBuild(t, null), task = f.job(), path = join(f.dir, 'pid');
  const first = atStart(f, `
    const reader = real(program, args, ...rest);
    process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(path)}, String(reader.pid));
    process.kill(process.pid, 'SIGKILL');`);
  const result = f.start(task, {}, { first });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const pid = Number(readFileSync(path));
  assert.ok(pid > 0);
  const start = processIdentity(pid);
  t.after(() => { if (start && processIdentity(pid) === start) process.kill(pid, 'SIGKILL'); });
  await waitGone(pid);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE action='spawned'").n, 0);
  assert.match(f.start(f.job()).stderr, /launch-unlock/);
  assert.deepEqual(f.uses(), ['failed']);
  assert.equal(f.s.task(task).status, 'open');
});

test('a real worker survives a launcher killed during registration and holds the use without a session (T7067)', linux, async t => {
  const f = standingBuild(t, null), task = f.job(), path = join(f.dir, 'kill.mjs');
  writeFileSync(path, `import { Store } from '${new URL('../dist/storage.js', import.meta.url).href}';
const event = Store.prototype.event;
Store.prototype.event = function (...args) {
  const result = event.apply(this, args);
  if (args[0] === 'gemini-worker' && args[2] === 'bound') process.kill(process.pid, 'SIGKILL');
  return result;
};`);
  const result = f.start(task, {}, { first: ['--import', path] });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const { pid, start } = JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='gemini-launch' AND action='spawned'").detail);
  t.after(() => { if (processIdentity(pid) === start) process.kill(pid, 'SIGKILL'); });
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
  assert.equal(processIdentity(pid), start);
  assert.match(f.start(f.job()).stderr, /in-flight or unreconciled use/);
  assert.throws(() => unlockLaunch(f.s, [f.role]), /still running/);
  assert.deepEqual(f.uses(), ['unknown']);
  process.kill(pid, 'SIGKILL');
  await waitGone(pid);
  assert.match(f.start(f.job()).stderr, /launch-unlock/);
  assert.deepEqual(f.uses(), ['failed']);
  assert.equal(f.s.task(task).status, 'open');
});

test('legacy uses without a start barrier still need manual reconciliation (T7067)', linux, t => {
  const f = standingBuild(t), task = f.job(), path = join(f.dir, 'legacy.mjs');
  // Write the old shape at consumption time. History is append-only.
  writeFileSync(path, `import { Store } from '${new URL('../dist/storage.js', import.meta.url).href}';
const event = Store.prototype.event;
Store.prototype.event = function (...args) {
  if (args[0] === 'gemini-worker' && args[2] === 'consumed') delete args[3].gated;
  return event.apply(this, args);
};`);
  const first = ['--import', path, ...atStart(f, "process.kill(process.pid, 'SIGKILL');")];
  assert.equal(f.start(task, {}, { first }).signal, 'SIGKILL');
  assert.match(f.start(f.job()).stderr, /in-flight or unreconciled use/);
  reconcileStandingUse(f.s, f.grant, 'GU1', 'failed');
  assert.deepEqual(f.uses(), ['failed']);
});

test('a launch approved by itself has its profile and claim written before its worker starts, too (T7082)', linux, t => {
  const f = fixture(t), { task, events, start } = openLaunch(f, 'gemini-worker', completingWorker('builder'), atStart(f, "process.kill(process.pid, 'SIGKILL');"));
  const output = start(); assert.equal(output.signal, 'SIGKILL', output.stderr);
  assert.equal(events('consumed').length, 1); assert.equal(f.s.task(task).status, 'doing');
});

test('a worker that cannot be started ends the use as failed and gives the task back (T7082)', linux, t => {
  const f = standingBuild(t), task = f.job(), output = f.start(task, {}, { first: atStart(f, "throw new Error('no such program');") });
  assert.notEqual(output.status, 0);
  assert.deepEqual(f.uses(), ['failed']); assert.equal(f.s.task(task).status, 'open'); assert.equal(consumed(f), 1);
  assert.deepEqual(f.onTask(task).map(use => use.outcome), ['started', 'failed']);
  const again = f.start(task); assert.equal(again.status, 0, again.stderr);
});

test('a standing grant holds one checkout and its folder, named where a human says yes (T7082)', linux, t => {
  const f = standingBuild(t), task = f.job(), other = join(f.dir, 'other-folder');
  const [action] = showStandingGrant(f.s, f.grant).actions;
  assert.deepEqual([action.worktree, action.checkout], [f.worktree, registerCheckout(f.s, f.worktree).checkout_id]);
  assert.ok(renderStandingGrants(showStandingGrant(f.s, f.grant)).includes(`folder ${f.worktree} (checkout ${action.checkout})`));
  f.git('worktree', 'add', '-q', '--detach', other, 'HEAD');
  const { checkout_id: checkout } = registerCheckout(f.s, other);
  assert.throws(() => previewStandingGrant(f.s, f.spec({}, { worktree: other })), /folder of the registered checkout/);
  f.s.run("UPDATE roles SET working_dir=? WHERE name=?", other, f.role);
  const output = f.start(task, { worktree: other, checkout });
  assert.equal(output.status, 4, output.stderr); assert.match(output.stderr, /outside the standing grant/);
  assert.deepEqual(f.uses(), []);
});

test('a building job runs at the effort its category asks for, and at its own when that is higher (T7082)', linux, async t => {
  for (const [label, level, preferred, effort] of [
    ['the category asks for more than the MUST', 'tier-3/high', undefined, 'high'],
    ['the task prefers more than the category asks for', 'tier-3/high', 'xhigh', 'xhigh'],
    ['no level for the category', undefined, undefined, 'medium'],
  ]) await t.test(label, t => {
    const f = standingBuild(t, completingWorker('builder', null, effort));
    if (level) setWorkspaceSettings(f.s, { category_levels: { levels: { engine: level }, except: [] } });
    const task = f.job(); if (preferred) f.s.run('UPDATE tasks SET effort=? WHERE id=?', preferred, Number(task.slice(1)));
    const output = f.start(task); assert.equal(output.status, 0, output.stderr);
    const { detail } = f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='gemini-worker-completed'", task);
    assert.equal(JSON.parse(detail).task_effort, effort);
  });
  await t.test('a task that prefers less than its category asks for is refused before anything starts', t => {
    const f = standingBuild(t), task = f.job(); f.s.run("UPDATE tasks SET effort='medium' WHERE id=?", Number(task.slice(1)));
    setWorkspaceSettings(f.s, { category_levels: { levels: { engine: 'tier-3/high' }, except: [] } });
    const output = f.start(task); assert.equal(output.status, 4); assert.match(output.stderr, /placement refused: .*MUST tier-3\/high/);
    assert.deepEqual(f.uses(), []); assert.equal(f.s.task(task).status, 'open');
  });
});

test('a category level raised while the launch is made ready stops it before anything is written (T7082)', linux, t => {
  const f = standingBuild(t, completingWorker('builder', null, 'high')), task = f.job();
  setWorkspaceSettings(f.s, { category_levels: { levels: { engine: 'tier-3/high' }, except: [] } });
  const raise = join(f.dir, 'raise.mjs'), path = join(f.dir, 'at-staging.mjs'), dist = name => new URL(`../dist/${name}.js`, import.meta.url).href;
  writeFileSync(raise, `import { Store } from ${JSON.stringify(dist('storage'))}; import { setWorkspaceSettings } from ${JSON.stringify(dist('workspace-settings'))};
const s = new Store(${JSON.stringify(f.s.path)}, 'human'); s.use('fixture');
setWorkspaceSettings(s, { category_levels: { levels: { engine: 'tier-3/xhigh' }, except: [] } }); s.close();`);
  // The launcher opens its channel after it has made the command's effort out and before it records the launch.
  writeFileSync(path, `import net from 'node:net'; import { execFileSync } from 'node:child_process';
const listen = net.Server.prototype.listen; let raised = false;
net.Server.prototype.listen = function (...args) {
  if (!raised) { raised = true; const { SASSATO_ROLE: _, ...env } = process.env; execFileSync(process.execPath, [${JSON.stringify(raise)}], { env }); }
  return listen.apply(this, args);
};`);
  const output = f.start(task, {}, { first: ['--import', path] });
  assert.equal(output.status, 4, output.stderr); assert.match(output.stderr, /effort asked of this task changed/);
  assert.deepEqual(f.uses(), []); assert.equal(consumed(f), 0); assert.equal(f.s.task(task).status, 'open');
  const again = f.start(task); assert.doesNotMatch(again.stderr, /effort asked of this task changed/);
});

test('a use stays open when its claim cannot be given back (T7055)', linux, t => {
  const f = standingBuild(t, 'process.exit(1);'), task = f.job();
  f.s.run("CREATE TRIGGER keep_claim BEFORE UPDATE OF status ON tasks WHEN OLD.status='doing' AND NEW.status='open' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.match(f.start(task).stderr, /its claim could not be released/);
  assert.deepEqual(f.uses(), ['unknown']); assert.equal(f.s.task(task).status, 'doing');
  assert.notEqual(f.start(f.job()).status, 0);
  assert.deepEqual(f.uses(), ['unknown']);
  f.s.run('DROP TRIGGER keep_claim');
  assert.match(f.start(f.job()).stderr, /CLI exited with code 1 and its file relay never signed in/);
  assert.deepEqual(f.uses(), ['failed', 'failed']);
  assert.equal(f.s.task(task).status, 'open');
});

test('a standing grant covers no other setup, guard, lifetime or caller (T7055)', linux, async t => {
  const f = standingBuild(t), task = f.job(), { toolPolicy, vertex } = f.base, extra = join(f.dir, 'extra-guard.mjs');
  writeFileSync(extra, 'process.exit(0);');
  const other = { path: extra, digest: createHash('sha256').update('process.exit(0);').digest('hex') };
  const outside = /outside the standing grant/;
  for (const [label, changes, message, options] of [
    ['another guard', { toolPolicy: { ...toolPolicy, guards: [other] } }, outside],
    ['one guard more', { toolPolicy: { ...toolPolicy, guards: [...toolPolicy.guards, other] } }, outside],
    ['another model', { model: 'gemini-4-neon' }, outside],
    ['a longer lifetime', { expiresAt: Date.now() + 6 * 60_000 }, outside],
    ['another way to run', { runtimeMode: 'sandbox' }, outside],
    ['another project', { vertex: { ...vertex, project: 'other-project' } }, outside],
    ['another CLI', { toolPolicy: { ...toolPolicy, cli: { ...toolPolicy.cli, bundleDigest: '0'.repeat(64) } } }, outside],
    ['a reviewer', { purpose: 'reviewer', claimOpen: undefined }, /needs a builder profile/],
    ['a task that is claimed already', { claimOpen: undefined }, /needs a builder profile/],
    ['another relay', {}, /Only the named relay/, { caller: 'other-relay' }],
    ['a grant that does not exist', {}, /not found/, { by: 'G99' }],
  ]) await t.test(label, () => {
    const output = f.start(task, changes, options);
    assert.equal(output.status === 0, false); assert.match(output.stderr, message);
    assert.equal(f.s.task(task).status, 'open'); assert.deepEqual(f.uses(), []);
  });
});

test('a guard named twice in the grant leaves no room for another (T7055)', linux, t => {
  const f = standingBuild(t), task = f.job(), { toolPolicy } = f.base, [guard] = toolPolicy.guards;
  const beside = (name, body) => { const path = join(f.dir, name); writeFileSync(path, body); return { path, digest: createHash('sha256').update(body).digest('hex') }; };
  const twin = beside('twin-guard.mjs', 'process.exit(0)'), other = beside('extra-guard.mjs', 'process.exit(0);'); assert.equal(twin.digest, guard.digest);
  toolPolicy.guards = [guard, twin];
  const by = previewStandingGrant(f.s, f.spec()).grant; issueStandingGrant(f.s, by);
  assert.match(f.start(task, { toolPolicy: { ...toolPolicy, guards: [guard, other] } }, { by }).stderr, /outside the standing grant/);
  const output = f.start(task, { toolPolicy: { ...toolPolicy, guards: [twin, guard] } }, { by }); assert.equal(output.status, 0, output.stderr);
});

test('no standing grant covers building sassato or a repository without a name on GitHub (T7055)', linux, t => {
  const f = standingBuild(t), task = f.job();
  const show = previewStandingGrant(f.s, f.spec()); assert.equal(show.actions[0].origin, 'example/fixture');
  for (const [url, message] of [['git@github.com:smithable/sassato.git', /No standing grant covers building Sassato/], ['https://github.com/Smithable/Sassato', /No standing grant covers building Sassato/], [f.dir, /origin is on GitHub/]]) {
    f.git('remote', 'set-url', 'origin', url);
    assert.throws(() => previewStandingGrant(f.s, f.spec()), message); assert.match(f.start(task).stderr, message);
  }
  f.git('remote', 'set-url', 'origin', 'https://github.com/example/another.git');
  assert.match(f.start(task).stderr, /origin is no longer example\/fixture/);
  f.git('remote', 'set-url', 'origin', 'https://github.com/example/fixture.git');
  writeFileSync(join(f.worktree, 'package.json'), '{"name":"sassato"}'); f.git('add', 'package.json');
  f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Named');
  assert.match(f.start(task, { head: f.git('rev-parse', 'HEAD').trim() }).stderr, /No standing grant covers building Sassato/);
  assert.deepEqual(f.uses(), []);
});

test('a standing grant covers only a task somebody has made ordinary (T7055)', linux, async t => {
  const f = standingBuild(t);
  const as = (role, act) => { f.s.actor = role; try { return act(); } finally { f.s.actor = 'human'; } };
  const update = (task, changes) => updateTask(f.s, task, { version: f.s.task(task).version, ...changes });
  for (const [label, make, message] of [
    ['no category', () => f.job({ category: undefined }), /has no category/],
    ['no level', () => f.job({ must: undefined }), /has no MUST/],
    ['critical', () => f.job({ critical: true }), /critical, or work on sassato/],
    ['work on sassato', () => f.job({ category: 'sassato' }), /critical, or work on sassato/],
    ['tier-2 without a word', () => f.job({ must: 'tier-2/medium' }), /tier-2 and the orchestrator has not noted/],
    ['tier-2 with the word of another', () => { const task = f.job({ must: 'tier-2/medium' }); as('author', () => noteTask(f.s, task, 'Gemini may build this')); return task; }, /tier-2 and the orchestrator has not noted/],
    ['tier-2 whose text changed after the word', () => { const task = f.job({ must: 'tier-2/medium' }); as('lead', () => noteTask(f.s, task, 'Gemini may build this')); update(task, { body: 'And the sign-in too' }); return task; }, /has not noted .* as it stands/],
    ...[['a word inside a sentence', ['Do not write "Gemini may build this" here']], ['a word taken back', ['Gemini may build this', 'On reflection Gemini should leave this alone']]].map(([label, notes]) =>
      [label, () => { const task = f.job({ must: 'tier-2/medium' }); as('lead', () => notes.forEach(note => noteTask(f.s, task, note))); return task; }, /tier-2 and the orchestrator has not noted/]),
    ['tier-2 whose category changed after the word', () => { const task = f.job({ must: 'tier-2/medium' }); as('lead', () => noteTask(f.s, task, 'Gemini may build this')); update(task, { category: 'studio' }); return task; }, /has not noted .* as it stands/],
    ['tier-2 whose category asks for another level since the word', () => { const task = f.job({ must: 'tier-2/medium', category: 'scripts' }); as('lead', () => noteTask(f.s, task, 'Gemini may build this')); setWorkspaceSettings(f.s, { category_levels: { levels: { scripts: 'tier-2/high' } } }); return task; }, /has not noted .* as it stands/],
    ['a category filled in from its words', () => { setWorkspaceSettings(f.s, { category_signs: [{ category: 'docs', title: ['handbook'] }] }); return f.job({ category: undefined, title: 'Mend the handbook' }); }, /filled in from its words/],
    ['tier-2 with a word its writer gave before it was the orchestrator', () => { const task = f.job({ must: 'tier-2/medium' }); as('author', () => noteTask(f.s, task, 'Gemini may build this')); setWorkspaceSettings(f.s, { orchestrator: 'author' }); return task; }, /tier-2 and the orchestrator has not noted/],
    ['a category whose level is higher', () => { setWorkspaceSettings(f.s, { category_levels: { levels: { studio: 'tier-1/high' } } }); return f.job({ category: 'studio' }); }, /asks for tier-1/],
  ]) await t.test(label, () => {
    const task = make(), output = f.start(task);
    assert.equal(output.status, 4, output.stderr); assert.match(output.stderr, message);
    assert.equal(f.s.task(task).status, 'open'); assert.deepEqual(f.uses(), []);
  });
  await t.test('the same category set by hand opens the way', () => {
    const task = f.job({ category: undefined, title: 'Mend the handbook too' }); assert.equal(f.s.task(task).category, 'docs');
    update(task, { category: 'docs' }); const output = f.start(task); assert.equal(output.status, 0, output.stderr);
  });
});

test('a tier-2 building job starts on the orchestrator\'s word on the task as it stands (T7055)', linux, t => {
  const f = standingBuild(t, undefined, {}), task = f.job({ must: 'tier-2/medium' });
  f.s.actor = 'lead'; noteTask(f.s, task, 'Small and plain.\nGemini may build this.'); f.s.actor = 'human';
  // The fixture's worker is a tier-3 model, so what refuses now is its placement and no longer the grant.
  const output = f.start(task); assert.doesNotMatch(output.stderr, /standing grant does not cover/);
});

test('a revoked or stopped building grant starts nothing, and one without an end is not made (T7055)', linux, t => {
  const f = standingBuild(t), task = f.job();
  assert.throws(() => previewStandingGrant(f.s, f.spec({ expiresAt: null })), /needs an end date/);
  for (const [role, message] of [[f.role, /Stop requested for gemini-worker/], ['hassist', /A STOP is active|Stop requested/]]) {
    requestStop(f.s, [role]); assert.match(f.start(task).stderr, message);
    f.s.run('UPDATE stop_requests SET cleared_at=? WHERE role=?', new Date().toISOString(), role);
  }
  revokeStandingGrant(f.s, f.grant); assert.match(f.start(task).stderr, /not active/);
  assert.equal(f.s.task(task).status, 'open'); assert.deepEqual(f.uses(), []);
  assert.ok(showStandingGrant(f.s, f.grant).history.some(event => event.action === 'refused'));
});

test('a running building job ends when its grant, its relay or its task no longer allows it (T7055)', linux, async t => {
  for (const [label, stop] of [
    ['revoked', f => revokeStandingGrant(f.s, f.grant)],
    ['STOP of the relay', f => requestStop(f.s, ['hassist'])],
    ['made critical', (f, task) => updateTask(f.s, task, { version: f.s.task(task).version, critical: true })],
  ]) await t.test(label, async t => {
    const f = standingBuild(t, 'setInterval(() => {}, 1000);'), task = f.job(), child = f.start(task, {}, { run: spawn });
    t.after(() => child.kill('SIGKILL'));
    const closed = once(child, 'close');
    for (let n = 0; !f.onTask(task).length; n++) { assert.ok(n < 200, 'the job never started'); await delay(50); }
    stop(f, task);
    const [exit] = await closed; assert.equal(exit, 4);
    assert.deepEqual(f.uses(), ['failed']); assert.deepEqual(f.onTask(task).map(use => use.outcome), ['started', 'failed']);
    assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n, 0);
  });
});

test('a launch refused before its start leaves the open build task at its version', linux, t => {
  const f = fixture(t);
  const { task, taskVersion, profile, events, start } = openLaunch(f, 'gemini-worker', completingWorker('builder'));
  const { bundleDigest } = profile.toolPolicy.cli;
  profile.toolPolicy.cli.bundleDigest = '0'.repeat(64);
  assert.equal(start().status, 4);
  profile.toolPolicy.cli.bundleDigest = bundleDigest;
  requestStop(f.s, ['gemini-worker']);
  assert.match(start().stderr, /Stop requested for gemini-worker/);
  assert.equal(f.s.task(task).version, taskVersion);
  assert.equal(f.s.task(task).status, 'open');
  assert.deepEqual([...events('gemini-worker-claimed'), ...events('consumed')], []);
});

test('a builder profile claims only a current open build task its worker may take', linux, async t => {
  const f = fixture(t), claimOpen = true;
  const add = input => addTask(f.s, { title: 'Synthetic open build', ...input }).id;
  const task = add({ forRole: 'gemini-worker' });
  assert.equal(f.preview(task, { claimOpen }).taskVersion, f.s.task(task).version);
  assert.throws(() => f.preview(task), /current leased build assignment/);
  assert.throws(() => f.preview(task, { claimOpen, taskVersion: 9 }), /current, unblocked task assignment/);
  for (const invalid of [{ claimOpen: false }, { claimOpen, purpose: 'reviewer' }])
    assert.throws(() => f.preview(task, invalid), /Invalid Gemini worker profile/);
  assert.throws(() => f.preview(f.leased('gemini-worker'), { claimOpen }), /current open build assignment/);
  assert.throws(() => f.preview(add({ forRole: 'author' }), { claimOpen }), /Task is for author/);
  assert.throws(() => f.preview(add({ forRole: 'gemini-worker', type: 'review' }), { claimOpen }), /current open build assignment/);
  assert.throws(() => f.preview(add({ humanOnly: true }), { claimOpen }), /current, unblocked task assignment/);
  assert.throws(() => f.preview(add({ needs: 'tier-1' }), { claimOpen }), /builder placement refused/);
  const later = new Date(Date.now() + 86_400_000).toISOString();
  assert.throws(() => f.preview(add({ notBefore: later }), { claimOpen }), error => error.message.includes(later.slice(0, 10)));
  const blocked = add({});
  blockTask(f.s, blocked, { body: 'Fixture blocker', kind: 'other', waitingOn: 'author' });
  assert.throws(() => f.preview(blocked, { claimOpen }), /current, unblocked task assignment/);

  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir)) };
  const ref = f.write(task, { claimOpen, toolPolicy, assignment: assignmentFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
  await assert.rejects(rehearseGeminiWorkerCompletion(f.s, profile, python), /Only the operator launch claims/);
  assert.equal(f.s.task(task).status, 'open');
});

test('a builder claim is given back only while nothing else has written the task', linux, t => {
  const f = fixture(t);
  const { id: task, version } = addTask(f.s, { title: 'Synthetic open build', forRole: 'gemini-worker' });
  const claim = claimGeminiWorker(f.s, task, 'gemini-worker', version);
  assert.throws(() => claimGeminiWorker(f.s, task, 'gemini-worker', version), /current open build assignment/);
  noteTask(f.s, task, 'Written while the worker ran');
  const changed = f.s.task(task);
  claim.release();
  assert.deepEqual(f.s.task(task), changed);
});

for (const { runtimeMode, purpose } of runtimeCases) {
  test(`offline ${purpose} completion uses approved stdin and reconciles the CLI response (${runtimeMode})`, { skip: linux.skip || (runtimeMode === 'sandbox' && !namespaces), timeout: 15_000 }, async t => {
    const f = fixture(t);
    const role = 'gemini-worker';
    const task = purpose === 'builder' ? f.leased(role) : f.review();
    const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, completingWorker(purpose))) };
    const assignment = assignmentFixture(f.dir);
    const ref = f.write(task, { purpose, runtimeMode, toolPolicy, assignment });
    const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
    const result = await rehearseGeminiWorkerCompletion(f.s, profile, python);
    assert.equal(result.task, task);
    assert.equal(result.status, 'matched');
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.paths.worktree.read.files, ['sample.txt']);
    assert.deepEqual(result.paths.worktree.changed.files, purpose === 'builder' ? ['result.txt'] : []);
    assert.deepEqual(result.checkoutChangesWithoutToolEvidence, []);
    const retired = f.s.get('SELECT s.ended_at,b.released_at FROM sessions s JOIN checkout_bindings b ON b.session_row_id=s.id WHERE s.role=?', role);
    assert.ok(retired?.ended_at && retired?.released_at);
    const audit = f.s.get(`SELECT detail FROM events WHERE workspace_id=? AND entity='task'
      AND entity_id=? AND action='gemini-worker-completion-rehearsed'`, f.s.ws, task);
    assert.deepEqual(JSON.parse(audit.detail), {
      role, purpose, task_version: profile.taskVersion, checkout: profile.checkout, head: f.head,
      runtime_mode: runtimeMode, report: result,
    });
    assert.deepEqual(readdirSync(toolPolicy.directory), []);
  });
}

test('worker completion refuses assignment bytes changed after profile approval', linux, async t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir)) };
  const assignment = assignmentFixture(f.dir);
  const ref = f.write(task, { toolPolicy, assignment });
  const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
  assert(Object.isFrozen(profile.assignment));
  writeFileSync(assignment.path, 'Different fixture assignment');
  await assert.rejects(rehearseGeminiWorkerCompletion(f.s, profile, python), /assignment input differs from its profile/);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings').n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='task' AND action='gemini-worker-completion-rehearsed'").n, 0);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('worker completion discards a report when assignment changes during checkout release', linux, async t => {
  const f = fixture(t);
  const task = f.leased('gemini-worker');
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, completingWorker('builder'))) };
  const ref = f.write(task, { runtimeMode: 'plain', toolPolicy, assignment: assignmentFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, ref.file, ref.digest);
  f.s.run(`CREATE TRIGGER change_task_on_release AFTER UPDATE OF released_at ON checkout_bindings
    WHEN NEW.released_at IS NOT NULL BEGIN
      UPDATE tasks SET version=version+1 WHERE workspace_id=NEW.workspace_id AND id=NEW.task_id;
    END`);
  await assert.rejects(rehearseGeminiWorkerCompletion(f.s, profile, python), /current, unblocked task assignment/);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions WHERE ended_at IS NULL').n, 0);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings WHERE released_at IS NULL').n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='task' AND action='gemini-worker-completion-rehearsed'").n, 0);
});

test('Vertex CLI adapter refuses requests outside its local SDK route', { skip: !namespaces, timeout: 15_000 }, async t => {
  const f = fixture(t);
  const script = `
if (Object.hasOwn(process.env, 'GOOGLE_APPLICATION_CREDENTIALS')) process.exit(1);
for (const [url, method] of [
  ['https://outside.invalid/resource', 'POST'],
  ['https://gemini-worker.invalid/v1beta1/publishers/google/models/other:streamGenerateContent?alt=sse', 'POST'],
  ['https://gemini-worker.invalid/v1beta1/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse', 'GET'],
]) {
  let refusal;
  try { await fetch(url, { method, body: '{}' }); } catch (error) { refusal = error.message; }
  if (refusal !== 'Gemini worker inference was refused or unavailable') process.exit(1);
}
` + completingWorker('reviewer');
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, script)) };
  const assignment = assignmentFixture(f.dir);
  const reference = f.write(f.review(), { purpose: 'reviewer', toolPolicy, assignment, vertex: vertexCredentialFixture(f.dir) });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  let upstreamCalls = 0;
  const unexpected = async () => { upstreamCalls++; throw new Error('Unexpected upstream call'); };
  const result = await rehearseGeminiWorkerCompletion(f.s, profile, python, {
    canRun: () => true,
    send: unexpected,
  });
  assert.equal(result.status, 'matched');
  assert.equal(upstreamCalls, 0);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

function stayingWorker(purpose = 'builder') {
  const requests = [initialize, initialized, call(3, 'read_file', { root: 'worktree', path: 'sample.txt' })];
  if (purpose === 'reviewer') requests.push(call(4, 'create_file', { root: 'worktree', path: 'forbidden.txt', text: 'fixture' }));
  return `
import { spawn } from 'node:child_process';
import { readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const settings = JSON.parse(readFileSync(join(process.env.HOME, '.gemini', 'settings.json')));
const { command, args } = settings.mcpServers['sassato-worker-files'];
const relay = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
const requests = ${JSON.stringify(requests)};
relay.stdin.write(requests.map(request => JSON.stringify(request)).join('\\n') + '\\n');
for await (const line of createInterface({ input: relay.stdout })) {
  const reply = JSON.parse(line);
  if (reply.id !== 3 && reply.id !== 4) continue;
  const result = JSON.parse(reply.result.content[0].text);
  if (reply.id === 3 && (result.status !== 'ok' || result.text !== 'fixture\\n')) process.exit(1);
  if (reply.id === 4 && result.status !== 'denied') process.exit(1);
  if (reply.id === requests.at(-1).id) writeFileSync(join(process.env.HOME, 'ready'), readlinkSync('/proc/self'));
}
`;
}

for (const { runtimeMode, purpose } of runtimeCases) {
  test(`offline worker preflight reaps the ${purpose} on ${purpose === 'builder' ? 'lease expiry' : 'STOP'} (${runtimeMode})`,
    { skip: linux.skip || (runtimeMode === 'sandbox' && !namespaces), timeout: 15_000 }, async t => {
      const f = fixture(t);
      const role = 'gemini-worker';
      const task = purpose === 'builder' ? f.leased(role) : f.review();
      const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, stayingWorker(purpose))) };
      const reference = f.write(task, { purpose, runtimeMode, toolPolicy });
      const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
      const run = preflightGeminiWorker(f.s, profile, python);
      void run.catch(() => {});
      let cliPid;
      try {
        const deadline = Date.now() + 8_000;
        while (!cliPid) {
          const stage = readdirSync(toolPolicy.directory).find(name => name.startsWith('runtime-'));
          const marker = stage && join(toolPolicy.directory, stage, 'home', 'ready');
          if (marker && existsSync(marker)) cliPid = Number(readFileSync(marker, 'utf8'));
          assert.ok(Date.now() < deadline, 'waiting for an authorized file read from the isolated child');
          if (!cliPid) await delay(20);
        }
        assert.ok(processIdentity(cliPid));
        assert.throws(() => acquireLaunchLock(f.s, role), /Launch lock exists/);
        const bound = f.s.get(`SELECT s.pid,s.process_start,s.ended_at,b.mode,b.checkout_id,b.task_id,b.released_at
          FROM sessions s JOIN checkout_bindings b ON b.session_row_id=s.id WHERE s.role=?`, role);
        assert.deepEqual({ ...bound }, {
          pid: cliPid, process_start: processIdentity(cliPid), ended_at: null,
          mode: purpose === 'builder' ? 'coding' : 'review',
          checkout_id: profile.checkout, task_id: f.s.task(task).id, released_at: null,
        });
        if (purpose === 'reviewer') {
          assert.equal(f.s.task(task).owner, 'author');
          assert.equal(existsSync(join(f.worktree, 'forbidden.txt')), false);
          const session = f.s.get('SELECT external_id FROM sessions WHERE workspace_id=? AND role=?', f.s.ws, role).external_id;
          f.s.actor = role;
          try {
            assert.throws(() => bindCheckout(f.s, { checkout: profile.checkout, directory: f.worktree,
              task, provider: 'gemini', session, mode: 'review' }), /Only the current active task owner/);
          } finally { f.s.actor = 'human'; }
        }
      } finally {
        if (purpose === 'builder') f.s.run('UPDATE tasks SET lease_until=? WHERE workspace_id=? AND id=?',
          new Date(0).toISOString(), f.s.ws, f.s.task(task).id);
        else requestStop(f.s, [role]);
        await assert.rejects(run, /preflight stopped because admission changed/);
      }
      assert.equal(processIdentity(cliPid), null);
      assert.equal(existsSync(join(f.s.path + '.launch', 'fixture', role + '.lock')), false);
      assert.deepEqual(readdirSync(toolPolicy.directory), []);
      assert.equal(f.s.actor, 'human');
      const ended = f.s.get(`SELECT s.ended_at,b.released_at FROM sessions s
        JOIN checkout_bindings b ON b.session_row_id=s.id WHERE s.role=?`, role);
      assert.ok(ended?.ended_at && ended?.released_at);
    });
}

test('a checkout reservation failure rolls back builder session registration', { skip: !namespaces, timeout: 15_000 }, async t => {
  const f = fixture(t);
  const role = 'gemini-worker';
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, stayingWorker())) };
  const reference = f.write(f.leased(role), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  f.s.run(`CREATE TRIGGER refuse_worker_checkout BEFORE INSERT ON checkout_bindings
    BEGIN SELECT RAISE(ABORT, 'fixture checkout reservation failed'); END`);
  await assert.rejects(preflightGeminiWorker(f.s, profile, python), /fixture checkout reservation failed/);
  assert.equal(f.s.actor, 'human');
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings').n, 0);
  assert.equal(existsSync(join(f.s.path + '.launch', 'fixture', role + '.lock')), false);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

for (const runtimeMode of ['sandbox', 'plain']) {
  test(`offline worker preflight says the CLI's exit code and last words (${runtimeMode}, T7161)`,
    { skip: linux.skip || (runtimeMode === 'sandbox' && !namespaces) }, async t => {
      const f = fixture(t);
      const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, failing('Bad settings\n', 7))) };
      const reference = f.write(f.leased('gemini-worker'), { runtimeMode, toolPolicy });
      const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
      await assert.rejects(preflightGeminiWorker(f.s, profile, python), error => error.code === 4 &&
        /CLI exited with code 7 /.test(error.message) && /  \| Bad settings$/.test(error.message));
    });
}

test('a CLI that dies while it is being registered is told by how it ended (T7161)', linux, async t => {
  const f = fixture(t);
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(fixtureRuntime(f.dir, stayingWorker())) };
  const reference = f.write(f.leased('gemini-worker'), { runtimeMode: 'plain', toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const event = f.s.event;
  f.s.event = function (entity, ...rest) {
    const written = event.call(this, entity, ...rest);
    if (entity === 'session') {
      const { pid, process_start: start } = this.get('SELECT pid,process_start FROM sessions');
      process.kill(pid, 'SIGKILL');
      while (processIdentity(pid) === start);
    }
    return written;
  };
  // The launcher's own look or the relay's first request registers it, whichever comes first: the relay may have signed in by then.
  await assert.rejects(preflightGeminiWorker(f.s, profile, python),
    /^AppError: Gemini worker CLI was ended by SIGKILL (after its file relay had signed in|and its file relay never signed in)/);
  assert.equal(f.s.get('SELECT count(*) n FROM sessions').n, 0);
  assert.equal(f.s.get('SELECT count(*) n FROM checkout_bindings').n, 0);
});

const installedRuntime = process.env.SASSATO_TEST_GEMINI_RUNTIME;
test('pinned Gemini CLI connects to the private worker relay offline', { skip: !namespaces || !installedRuntime }, async t => {
  const f = fixture(t);
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(installedRuntime) };
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const provider = await preflightGeminiWorker(f.s, profile, python);
  assert.notEqual(provider.pid, process.pid);
  assert.match(provider.start, /^[a-f0-9-]+:\d+$/);
  assert.equal(processIdentity(provider.pid), null);
  const record = f.s.get(`SELECT s.pid,s.process_start,s.ended_at,b.released_at FROM sessions s
    JOIN checkout_bindings b ON b.session_row_id=s.id WHERE s.role='gemini-worker'`);
  assert.equal(record?.pid, provider.pid);
  assert.equal(record?.process_start, provider.start);
  assert.ok(record?.ended_at && record?.released_at);
  assert.deepEqual(readdirSync(f.worktree), ['.git', 'sample.txt']);
  assert.equal(existsSync(join(f.s.path + '.launch', 'fixture', 'gemini-worker.lock')), false);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});

test('pinned Gemini CLI uses the private Vertex channel with a synthetic upstream', {
  skip: !namespaces || !installedRuntime, timeout: 35_000,
}, async t => {
  const f = fixture(t);
  const toolPolicy = { ...f.toolPolicy('process.exit(0)'), cli: cliPin(installedRuntime) };
  const assignment = assignmentFixture(f.dir);
  const vertex = vertexCredentialFixture(f.dir);
  const reference = f.write(f.leased('gemini-worker'), { toolPolicy, assignment, vertex });
  const profile = readGeminiWorkerProfile(f.s, reference.file, reference.digest);
  const none = { files: 'none', directories: 'none' };
  const report = { outcome: 'completed', validation: 'not-run',
    worktree: { read: { files: ['sample.txt'], directories: ['.'] }, changed: none },
    scratch: { read: none, changed: none } };
  const tool = 'mcp_sassato-worker-files_read_file';
  const forwarded = [];
  const hops = [];
  let sawRead = false;
  const result = await rehearseGeminiWorkerCompletion(f.s, profile, python, {
    canRun: () => true,
    send: async (target, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.signal.aborted, false);
      if (target.href === 'https://oauth2.googleapis.com/token') {
        hops.push('refresh');
        assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
          client_id: adcSource.clientId, client_secret: adcSource.clientSecret,
          refresh_token: adcSource.refreshToken, grant_type: 'refresh_token',
        });
        return Response.json(refreshedFixture);
      }
      if (target.href === 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
        vertex.serviceAccount + ':generateAccessToken') {
        hops.push('impersonate');
        assert.equal(init.headers.authorization, 'Bearer ' + userAccessToken);
        assert.equal(init.headers['x-goog-user-project'], vertex.project);
        assert.deepEqual(JSON.parse(init.body), { scope: ['https://www.googleapis.com/auth/aiplatform'], lifetime: '300s' });
        return Response.json(issuedFixture());
      }
      hops.push('inference');
      forwarded.push({ target, init });
      const parts = JSON.parse(init.body).contents.flatMap(content => content.parts);
      const read = parts.find(part => part.functionResponse?.name === tool);
      sawRead ||= Boolean(read && JSON.stringify(read.functionResponse.response).includes('fixture'));
      const reply = sawRead ? { text: JSON.stringify(report) } : { functionCall: { name: tool,
        args: { root: 'worktree', path: 'sample.txt' } } };
      const chunk = { candidates: [{ content: { role: 'model', parts: [reply] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 } };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  assert.equal(result.status, 'matched');
  assert.equal(result.outcome, 'completed');
  assert.equal(sawRead, true);
  assert.deepEqual(hops, forwarded.flatMap(() => ['refresh', 'impersonate', 'inference']));
  assert.deepEqual(result.paths.worktree.read.files, ['sample.txt']);
  for (const { target, init } of forwarded) {
    assert.equal(target.href, 'https://aiplatform.googleapis.com' + inferencePath.replace('/v1/', '/v1beta1/'));
    assert.equal(init.headers.authorization, 'Bearer ' + vertexAccessToken);
    for (const descriptor of [vertex.adc, vertex.adcDigest, vertex.serviceAccount, ...Object.values(adcSource),
      userAccessToken, vertexAccessToken, 'sassato-local-inference-mode']) {
      assert.equal(init.body.includes(descriptor), false);
    }
  }
  assert.deepEqual(readdirSync(f.worktree), ['.git', 'sample.txt']);
  assert.deepEqual(readdirSync(toolPolicy.directory), []);
});
