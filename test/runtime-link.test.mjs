import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linkCli, newerBuildMessage } from '../dist/runtime-link.js';

const fake = (dir, name, says) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), `#!/bin/sh\necho ${says}\n`); chmodSync(join(dir, name), 0o755); };
const run = (dir, name, args = []) => spawnSync(join(dir, name), args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });

test('T2695: a launch link runs the sassato found on the launcher PATH when the command runs, not a build fixed at the launch', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-link-')));
  try {
    const runtime = join(root, 'rt'), old = join(root, '.runtime-a-X'), empty = join(root, 'empty'), installed = join(root, 'installed');
    mkdirSync(runtime); mkdirSync(empty); fake(old, 'sassato', 'old-runtime');
    linkCli(runtime, ['sassato', 'sas'], [old, runtime, empty, installed, 'relative'].join(':'));
    fake(installed, 'sassato', 'installed-build'); fake(installed, 'sas', 'unrelated-sas');
    assert.equal(run(runtime, 'sassato').stdout.trim(), 'installed-build', 'found when the command runs; another runtime directory and the launcher own directory are skipped');
    assert.equal(run(runtime, 'sas').stdout.trim(), 'installed-build', 'sas runs the sassato found, never another program called sas');
    fake(empty, 'sassato', 'newer-install');
    assert.equal(run(runtime, 'sassato').stdout.trim(), 'newer-install', 'an earlier PATH directory that gains the command wins at once');
    assert.throws(() => linkCli(runtime, ['sassato'], ''), /EEXIST/, 'never overwrites an existing link');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('T2695: with no PATH directory holding it, the link falls back to the launcher own build', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-link-')));
  try {
    const runtime = join(root, 'rt'); mkdirSync(runtime);
    linkCli(runtime, ['sassato'], join(root, 'nothing'));
    const out = run(runtime, 'sassato', ['--version']);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /\d+\.\d+/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('T2695: the newer-database refusal names this build and another sassato on PATH', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-link-')));
  try {
    const mine = join(root, 'mine'), other = join(root, 'other');
    fake(mine, 'sassato', 'a'); fake(other, 'sassato', 'b');
    const text = newerBuildMessage(`${mine}:${other}`, join(mine, 'sassato'));
    assert.match(text, /upgrade this CLI/);
    assert.ok(text.includes(`this one is ${join(mine, 'sassato')}`) && text.includes(join(other, 'sassato')), text);
    const wrapper = join(root, '.runtime-a-X');
    mkdirSync(wrapper); linkCli(wrapper, ['sassato'], mine);
    assert.ok(!newerBuildMessage(`${wrapper}:${mine}`, join(mine, 'sassato')).includes('another on PATH'), 'a runtime wrapper is never named');
    const alone = newerBuildMessage(mine, join(mine, 'sassato'));
    assert.ok(!alone.includes('another on PATH'), alone);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
