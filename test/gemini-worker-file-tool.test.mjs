import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGeminiWorkerFileTool } from '../dist/gemini-worker-file-tool.js';
import { stageGeminiWorkerGuards } from '../dist/gemini-worker-guards.js';

const python = '/usr/bin/python3';
const linux = { skip: process.platform !== 'linux' || !existsSync(python) || !['x64', 'arm64'].includes(process.arch) };

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sassato-worker-file-tool-')));
  const worktree = join(root, 'worktree'), scratch = join(root, 'scratch');
  mkdirSync(worktree);
  mkdirSync(scratch);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const worktreeFd = openSync(worktree, flags), scratchFd = openSync(scratch, flags);
  t.after(() => {
    closeSync(worktreeFd);
    closeSync(scratchFd);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, worktree, scratch, tool: { python, worktreeFd, scratchFd, purpose: 'builder', authorize: () => true } };
}

const read = (tool, path, root = 'worktree') => runGeminiWorkerFileTool(tool, { operation: 'read', path, root });
const create = (tool, path, text, root = 'worktree') => runGeminiWorkerFileTool(tool, { operation: 'create', path, text, root });
const replace = (tool, path, text, expectedSha256, root = 'worktree') =>
  runGeminiWorkerFileTool(tool, { operation: 'replace', path, text, expectedSha256, root });
const digest = text => createHash('sha256').update(text).digest('hex');
const content = text => ({ status: 'ok', text, sha256: digest(text) });
const denied = { status: 'denied' };

function guardFixture(t) {
  const base = fixture(t);
  const policyRoot = join(base.root, 'policy');
  mkdirSync(policyRoot, { mode: 0o700 });
  return {
    ...base, policyRoot,
    guard(name, script) {
      const path = join(base.root, `${name}.mjs`);
      writeFileSync(path, script);
      return { path, digest: digest(script) };
    },
  };
}

test('transports scoped reads and exclusive creation for builders and reviewers', linux, t => {
  const { worktree, scratch, tool } = fixture(t);
  mkdirSync(join(worktree, 'sub'));
  writeFileSync(join(worktree, 'sub', 'source.txt'), 'fixture source\n');
  for (const purpose of ['builder', 'reviewer']) {
    const worker = { ...tool, purpose };
    assert.deepEqual(read(worker, 'sub/source.txt'), content('fixture source\n'));
    assert.deepEqual(create(worker, `${purpose}.txt`, 'scratch data', 'scratch'), { status: 'ok' });
    assert.deepEqual(create(worker, `sub/${purpose}.txt`, 'worktree data'), purpose === 'builder' ? { status: 'ok' } : denied);
  }
  assert.deepEqual(create(tool, 'sub/builder.txt', 'overwrite data'), denied);
  assert.equal(readFileSync(join(worktree, 'sub', 'builder.txt'), 'utf8'), 'worktree data');
  assert.deepEqual(readdirSync(join(worktree, 'sub')).sort(), ['builder.txt', 'source.txt']);
  assert.deepEqual(readdirSync(scratch).sort(), ['builder.txt', 'reviewer.txt']);
});

test('replaces an existing file only at the expected content and preserves its mode', linux, t => {
  const { worktree, scratch, tool } = fixture(t);
  const source = join(worktree, 'run.sh');
  writeFileSync(source, 'old content\n');
  chmodSync(source, 0o750);
  const initial = read(tool, 'run.sh');
  assert.deepEqual(initial, content('old content\n'));
  assert.deepEqual(replace(tool, 'run.sh', 'new content\n', initial.sha256), { status: 'ok' });
  assert.deepEqual(replace(tool, 'run.sh', 'late edit\n', initial.sha256), { status: 'stale' });
  assert.deepEqual(replace(tool, 'run.sh', 'invalid edit\n', 'invalid'), denied);
  const reviewer = { ...tool, purpose: 'reviewer' };
  assert.deepEqual(replace(reviewer, 'run.sh', 'review edit\n', digest('new content\n')), denied);
  writeFileSync(join(scratch, 'notes.txt'), 'old notes\n');
  assert.deepEqual(replace(reviewer, 'notes.txt', 'new notes\n', digest('old notes\n'), 'scratch'), { status: 'ok' });
  assert.equal(readFileSync(source, 'utf8'), 'new content\n');
  assert.equal(statSync(source).mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(worktree), ['run.sh']);
});

test('a concurrent root lock blocks both edits and creation without changing files', linux, async t => {
  const { worktree, tool } = fixture(t);
  writeFileSync(join(worktree, 'source.txt'), 'initial');
  const holder = spawn(python, ['-I', '-c', `
import fcntl, os, sys
fd = os.open('/proc/self/fd/3', os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(fd, fcntl.LOCK_EX)
print('ready', flush=True)
sys.stdin.read()
`], { stdio: ['pipe', 'pipe', 'ignore', tool.worktreeFd] });
  const exited = once(holder, 'exit');
  try {
    const [ready] = await Promise.race([once(holder.stdout, 'data'), exited]);
    assert.equal(String(ready).trim(), 'ready');
    assert.deepEqual(replace(tool, 'source.txt', 'new', digest('initial')), { status: 'busy' });
    assert.deepEqual(create(tool, 'extra.txt', 'new'), { status: 'busy' });
    assert.equal(readFileSync(join(worktree, 'source.txt'), 'utf8'), 'initial');
    assert.deepEqual(readdirSync(worktree), ['source.txt']);
  } finally {
    holder.stdin.end();
    await exited;
  }
  assert.deepEqual(replace(tool, 'source.txt', 'new', digest('initial')), { status: 'ok' });
});

test('fails closed on guard denial, guard failure and unavailable transport', linux, t => {
  const { worktree, tool } = fixture(t);
  let called = 0;
  assert.deepEqual(create({ ...tool, authorize(request) {
    called++;
    assert(Object.isFrozen(request));
    assert.deepEqual(request, { operation: 'create', path: 'denied.txt', root: 'worktree', text: 'content' });
    return false;
  } }, 'denied.txt', 'content'), denied);
  assert.deepEqual(create({ ...tool, authorize() { throw new Error('test guard failure'); } }, 'failed.txt', 'content'), denied);
  assert.deepEqual(create({ ...tool, python: join(worktree, 'absent') }, 'unavailable.txt', 'content'), { status: 'unavailable' });
  assert.equal(called, 1);
  assert.deepEqual(readdirSync(worktree), []);
});

test('rejects scratch that aliases or sits inside reviewer source', linux, t => {
  const { worktree, tool } = fixture(t);
  const nested = join(worktree, 'nested');
  mkdirSync(nested);
  const nestedFd = openSync(nested, constants.O_RDONLY | constants.O_DIRECTORY);
  t.after(() => closeSync(nestedFd));
  for (const scratchFd of [tool.worktreeFd, nestedFd]) {
    assert.deepEqual(create({ ...tool, purpose: 'reviewer', scratchFd }, 'unexpected.txt', 'content', 'scratch'), denied);
  }
  assert.deepEqual(readdirSync(nested), []);
  assert.deepEqual(readdirSync(worktree), ['nested']);
});

test('protects paths, file types and bounded text before returning results', linux, t => {
  const { root, worktree, tool } = fixture(t);
  const outside = join(root, 'synthetic-credential');
  writeFileSync(outside, 'fixture outside scope');
  symlinkSync(outside, join(worktree, 'link'));
  symlinkSync(root, join(worktree, 'dirlink'));
  linkSync(outside, join(worktree, 'hardlink'));
  execFileSync('/usr/bin/mkfifo', [join(worktree, 'pipe')]);
  writeFileSync(join(worktree, '.env'), 'fixture protected name');
  writeFileSync(join(worktree, 'output.txt'), 'api_key=synthetic_fixture_value_0000000000000');
  writeFileSync(join(worktree, 'large.txt'), 'a'.repeat(65_537));
  for (const path of [outside, '../synthetic-credential', 'link', 'hardlink', 'dirlink/synthetic-credential',
    '.git/config', '.env', 'pipe', 'output.txt', 'large.txt']) assert.deepEqual(read(tool, path), denied, path);
  assert.deepEqual(create(tool, 'dirlink/unexpected.txt', 'content'), denied);
  assert.deepEqual(create(tool, 'large-output.txt', 'a'.repeat(65_537)), denied);
  assert.deepEqual(runGeminiWorkerFileTool(tool, { operation: 'shell', root: 'worktree', path: 'irrelevant' }), denied);
  assert.equal(existsSync(join(root, 'unexpected.txt')), false);
  assert.equal(readFileSync(outside, 'utf8'), 'fixture outside scope');
});

test('starts the child without launcher credential environment or descriptors', linux, t => {
  const { root, worktree, tool } = fixture(t);
  const fakeCredential = join(root, 'launcher-credential');
  writeFileSync(fakeCredential, 'fixture credential');
  const credentialFd = openSync(fakeCredential, 'r');
  t.after(() => closeSync(credentialFd));
  const wrapper = join(root, 'verify-file-tool');
  writeFileSync(wrapper, `#!${python} -I
import os, stat, sys
assert set(os.environ) == {'PATH', 'LANG'}
assert all(stat.S_ISDIR(os.fstat(fd).st_mode) for fd in (3, 4))
for name in os.listdir('/proc/self/fd'):
    try:
        target = os.readlink('/proc/self/fd/' + name)
    except FileNotFoundError:
        continue
    assert not target.endswith('/launcher-credential')
os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}, *sys.argv[1:]])
`, { mode: 0o700 });
  const variable = 'SASSATO_FIXTURE_LAUNCHER_TOKEN';
  process.env[variable] = 'synthetic-fixture';
  t.after(() => { delete process.env[variable]; });
  writeFileSync(join(worktree, 'source.txt'), 'fixture source');
  assert.deepEqual(read({ ...tool, python: wrapper }, 'source.txt'), content('fixture source'));
});

test('runs digest-approved Read and Write guards before file transport', linux, t => {
  const f = guardFixture(t);
  const variable = 'SASSATO_FIXTURE_GUARD_LAUNCHER_TOKEN';
  process.env[variable] = 'synthetic-fixture';
  t.after(() => { delete process.env[variable]; });
  const guard = f.guard('file-check', `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
const event = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(event.hook_event_name, 'PreToolUse');
assert.equal(event.cwd, ${JSON.stringify(f.worktree)});
assert.equal(process.cwd(), event.cwd);
assert.equal(process.env.${variable}, undefined);
assert.equal(dirname(event.tool_input.file_path), event.cwd);
if (event.tool_name === 'Write') assert.equal(event.tool_input.content, 'fixture content');
else assert.equal(event.tool_name, 'Read');
const permissionDecision = event.tool_input.file_path.endsWith('/denied.txt') ? 'deny' : 'allow';
console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision } }));
`);
  const policy = stageGeminiWorkerGuards({ ...f, guards: [guard] });
  const tool = { ...f.tool, authorize: policy.authorize };
  assert.deepEqual(create(tool, 'denied.txt', 'fixture content'), denied);
  assert.deepEqual(create(tool, 'allowed.txt', 'fixture content'), { status: 'ok' });
  assert.deepEqual(read(tool, 'allowed.txt'), content('fixture content'));
  assert.deepEqual(replace(tool, 'allowed.txt', 'fixture content', digest('fixture content')), { status: 'ok' });
  assert.deepEqual(readdirSync(f.worktree), ['allowed.txt']);
});

test('fails closed on guard block, escalation, rewritten input and process failure', linux, t => {
  const f = guardFixture(t);
  const allow = f.guard('allow', 'process.exit(0)');
  const cases = [
    ['blocks', 'console.log(JSON.stringify({ decision: "block" }))'],
    ['asks', 'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }))'],
    ['rewrites', 'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: {} } }))'],
    ['malformed', 'console.log("{incomplete")'],
    ['stops', 'console.log(JSON.stringify({ continue: false }))'],
    ['refuses', 'console.log(JSON.stringify({ decision: "approve" })); process.exit(2)'],
    ['crashes', 'throw new Error("fixture guard failure")'],
    ['times-out', 'setTimeout(() => {}, 4000)'],
  ];
  for (const [name, script] of cases) {
    const policy = stageGeminiWorkerGuards({ ...f, guards: [allow, f.guard(name, script)] });
    assert.deepEqual(create({ ...f.tool, authorize: policy.authorize }, `${name}.txt`, 'fixture'), denied, name);
  }
  assert.deepEqual(readdirSync(f.worktree), []);
});

test('refuses changed guards and guard staging inside a tool root', linux, t => {
  const f = guardFixture(t);
  const guard = f.guard('check', 'process.exit(2)');
  const policy = stageGeminiWorkerGuards({ ...f, guards: [guard] });
  assert.throws(() => stageGeminiWorkerGuards({ ...f, policyRoot: f.scratch, guards: [guard] }), /private launcher directory/);
  writeFileSync(guard.path, 'process.exit(0)');
  assert.throws(() => stageGeminiWorkerGuards({ ...f, guards: [guard] }), /guard changed/);
  const staged = join(policy.directory, 'check.mjs');
  chmodSync(staged, 0o600);
  writeFileSync(staged, 'process.exit(0)');
  assert.deepEqual(create({ ...f.tool, authorize: policy.authorize }, 'changed.txt', 'fixture'), denied);
  assert.deepEqual(readdirSync(f.worktree), []);
});
