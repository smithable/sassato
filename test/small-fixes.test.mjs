import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { fixtureConfig } from './fixtures/team.mjs';
import { observeRepository } from '../dist/recovery-evidence.js';
import { humanWaits } from '../dist/humans.js';
import { activeStop, stopFilesOf } from '../dist/control.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-small-')), s = new Store(join(dir, 'state.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, s };
}

test('the checkpoint repository probe runs git without lazy fetch or replace objects (T2967 L4)', (t) => {
  const { dir } = fixture(t), repo = join(dir, 'repo'), bin = join(dir, 'bin'), log = join(dir, 'env.log');
  mkdirSync(repo); mkdirSync(bin);
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  spawnSync(real, ['-C', repo, 'init', '-q']);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$GIT_NO_LAZY_FETCH $GIT_NO_REPLACE_OBJECTS" >> '${log}'\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const before = process.env.PATH; process.env.PATH = `${bin}:${before}`;
  try { observeRepository(repo); } finally { process.env.PATH = before; }
  const seen = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(seen.length > 1);
  assert.ok(seen.every((line) => line === '1 1'), seen.join('|'));
});

test('a long run of hyphens after "waiting on" is checked in linear time (T2967 L8)', (t) => {
  const { s } = fixture(t);
  const started = Date.now();
  assert.deepEqual(humanWaits(s, { notes: `waiting on ${'-'.repeat(60_000)} x` }), []);
  assert.deepEqual(humanWaits(s, { notes: `waiting on ${"'-".repeat(30_000)} x` }), []);
  assert.ok(Date.now() - started < 2000, 'no backtracking stall');
  assert.equal(humanWaits(s, { notes: 'waiting on the answer from human' }).length, 1, 'a real wait is still named');
  assert.equal(humanWaits(s, { notes: "waiting for the on-call lead's human" }).length, 1, 'hyphenated and apostrophe words still count as one word each');
});

test('a stop file the caller names adds to the workspace stop file, never replaces it (T2967 L9)', (t) => {
  const { dir, s } = fixture(t), machine = join(dir, 'stop'), other = join(dir, 'nonexistent');
  setWorkspaceSettings(s, { stop_file: machine });
  assert.equal(activeStop(s, [], other), false);
  writeFileSync(machine, '');
  assert.equal(activeStop(s, [], other), true, 'the configured file still stops');
  assert.equal(activeStop(s), true);
  assert.deepEqual(stopFilesOf(other, machine), [other, machine]);
  const broken = join(machine, 'inside');   // ENOTDIR: the stop file is a file, not a folder
  assert.equal(activeStop(s, [], broken), true, 'an unreadable caller path does not hide the configured file that exists');
  rmSync(machine); writeFileSync(machine, 'x');   // now nothing exists beside the unreadable path
  setWorkspaceSettings(s, { stop_file: null });
  assert.throws(() => activeStop(s, [], broken), /ENOTDIR/, 'with nothing found the lookup error is still raised');
  assert.deepEqual(stopFilesOf(machine, machine), [machine]);
  assert.deepEqual(stopFilesOf(undefined, null), []);
});

test('the environment given to another role\'s provider carries no managed generation credentials (T2967 L2)', async () => {
  const { launcherEnvironment } = await import('../dist/launcher-env.js');
  const env = launcherEnvironment({ PATH: '/bin', HOME: '/h', SASSATO_DB: '/x.db', SASSATO_WORKER_TOKEN: 't', SASSATO_WORKER_GENERATION: '3', SASSATO_SUCCESSOR_LAUNCH_TOKEN: 'l', SASSATO_ATTENDED_LAUNCH_TOKEN: 'a', SASSATO_CODEX_THREAD: 'c' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', SASSATO_DB: '/x.db' });
});

test('the ancestry proof runs a pinned interpreter in isolated mode with a scrubbed environment (T2967 L1)', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../src/attended.ts', import.meta.url), 'utf8');
  const call = text.slice(text.indexOf('export function ownCaller'), text.indexOf('export function attendedAssignment'));
  assert.match(call, /spawnSync\(PYTHON,\['-I','-B'/);
  assert.match(call, /env:\{PATH:'\/usr\/bin:\/bin'/);
  assert.doesNotMatch(call, /'python3'/);
});
