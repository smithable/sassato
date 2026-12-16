import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { getCheckpoint } from '../dist/checkpoints.js';
import { context, renderContext, setRole } from '../dist/coordination.js';
import { planLaunch } from '../dist/launch.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { readRoleNotes, saveRoleNotes } from '../dist/role-notes.js';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { supervisedPrompt } from '../dist/supervised.js';
import { addTask, askHuman } from '../dist/tasks.js';
import { fixtureConfig, stripRoleNotesSql } from './fixtures/team.mjs';

const cli = new URL('../bin/sassato.js', import.meta.url);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-role-notes-'));
  const path = join(dir, 'state.db');
  const stores = [];
  t.after(() => {
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const s = new Store(path, 'human', { create: true });
  stores.push(s);
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  function open(role, workspace = 'team') {
    const store = new Store(path, role);
    stores.push(store);
    store.use(workspace);
    return store;
  }
  function run(own, actor, args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_')));
    return spawnSync(process.execPath, [cli.pathname, ...args, '--as', actor, '--workspace', 'team', '--db', path, '--json'],
      { env: { ...env, SASSATO_ROLE: own }, encoding: 'utf8' });
  }
  return { dir, s, open, run };
}

test('standing notes are readable by teammates, only writable by their role, and keep a version after clearing', t => {
  const { s, run, open, dir } = fixture(t);
  setRole(s, 'viewer', { kind: 'agent', viewer: true });
  const first = run('a', 'a', ['role-notes', 'show']);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { role: 'a', version: 0, body: '', updated_at: null });

  const content = '# Routine\nCheck blockers and due dates.';
  const path = join(dir, 'notes.md');
  writeFileSync(path, content);
  const write = run('a', 'a', ['role-notes', 'set', '--file', path, '--expect', '0']);
  assert.equal(write.status, 0, write.stderr);
  assert.equal(JSON.parse(write.stdout).version, 1);
  assert.ok(!write.stdout.includes(content));
  const read = run('b', 'b', ['role-notes', 'show', 'a']);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).body, content);
  const wrongRole = run('b', 'a', ['role-notes', 'set', 'wrong role', '--expect', '1']);
  assert.equal(wrongRole.status, 4);
  assert.match(wrongRole.stderr, /session is b/);
  assert.equal(run('b', 'b', ['role-notes', 'set', 'a', 'wrong role', '--expect', '0']).status, 2);
  assert.equal(run('viewer', 'viewer', ['role-notes', 'show', 'a']).status, 3);
  assert.equal(run('a', 'a', ['role-notes', 'set', 'no version']).status, 2);
  assert.equal(run('a', 'a', ['role-notes', 'set', 'stale version', '--expect', '0']).status, 4);
  assert.equal(run('a', 'a', ['role-notes', 'set', 'attempted relay', '--expect', '1', '--approved-by-human', 'H1']).status, 3);
  assert.equal(readRoleNotes(open('a'), 'a').body, content);

  const clear = run('a', 'a', ['role-notes', 'set', '', '--expect', '1']);
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(JSON.parse(clear.stdout).version, 2);
  assert.equal(readRoleNotes(open('a'), 'a').body, '');
});

test('standing notes count Unicode characters and warn before the maximum', t => {
  const { open } = fixture(t);
  const s = open('a');
  const then = saveRoleNotes(s, '😀'.repeat(6999), 0);
  assert.deepEqual(then.warnings, []);
  const warned = saveRoleNotes(s, '😀'.repeat(7000), 1);
  assert.match(warned.warnings[0], /7000 of 8000/);
  const last = saveRoleNotes(s, '😀'.repeat(8000), 2);
  assert.equal(last.characters, 8000);
  assert.throws(() => saveRoleNotes(s, '😀'.repeat(8001), 3), /at most 8000/);
  assert.throws(() => saveRoleNotes(s, 'heading\x1b[31m', 3), /control/);
  assert.equal(readRoleNotes(s, 'a').version, 3);
});

test('a fresh ordinary or supervised launch has the complete reference once, resume and contexts have its pointer', t => {
  const { s, open, dir } = fixture(t);
  setRole(s, 'a', { provider: 'claude', working_dir: dir });
  setRole(s, 'b', { provider: 'codex', working_dir: dir });
  const body = 'Standing routine marker\nBring the handoff receipt.';
  for (const role of ['a', 'b']) {
    saveRoleNotes(open(role), body, 0);
    const fresh = planLaunch(s, [role], { fresh: true })[0];
    const startup = fresh.args.at(-1);
    assert.equal(startup.split(JSON.stringify(body)).length, 2);
    assert.match(startup, /role-authored reference text/);
    const thread = '1c6de3f7-a878-4e16-a876-9c0815872c52';
    const supervised = supervisedPrompt(s, role, 'T1', 1, thread);
    assert.equal(supervised.split(JSON.stringify(body)).length, 2);
    assert.ok(supervised.indexOf('supervise reconcile') < supervised.indexOf('Standing routine marker'));
    assert.ok(supervised.indexOf('Standing routine marker') < supervised.indexOf('Handing over:'));
    s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at,ended_at) VALUES(?,?,?,?,?,?,?)',
      s.ws, role, fresh.provider, thread, '2026-01-01', '2026-01-01', '2026-01-01');
    const resumed = planLaunch(s, [role], { resume: true })[0];
    assert.match(resumed.args.at(-1), /Standing notes .*\(version 1\)/);
    assert.doesNotMatch(resumed.args.at(-1), /Standing routine marker/);
    assert.ok(!planLaunch(s, [role], { fresh: true, noPrompt: true })[0].args.some(arg => arg.includes('Standing routine marker')));
    const reader = open(role);
    const first = context(reader, { brief: true });
    for (const view of [first, context(reader, { brief: true, since: first.snapshot_cursor }), context(reader)]) {
      assert.equal(view.standing_notes.role, role);
      assert.equal(view.standing_notes.version, 1);
      assert.match(renderContext(view), /sassato role-notes show/);
      assert.ok(!JSON.stringify(view).includes('Standing routine marker'));
    }
  }
});

test('migration preserves existing question next steps and WIP, and checkpoint saves leave standing notes intact', t => {
  const { s, open } = fixture(t);
  const before = open('a');
  const task = addTask(before, { title: 'Migration fixture', owner: 'a' });
  const question = askHuman(before, task.id, { question: 'Continue?', nextSteps: 'Read the follow-up' });
  saveCheckpoint(before, { current: 'before', next: 'next', notes: 'old WIP', expected_version: 0 });
  s.db.exec(stripRoleNotesSql + 'PRAGMA user_version=41');
  const after = open('a');
  assert.equal(after.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.equal(getCheckpoint(after).notes, 'old WIP');
  assert.equal(after.get('SELECT next_steps FROM question_next_steps WHERE question_id=?', Number(question.id.slice(1))).next_steps, 'Read the follow-up');
  assert.equal(readRoleNotes(after, 'a').version, 0);
  saveRoleNotes(after, 'Regular checks', 0);
  assert.equal(getCheckpoint(after).own_changes_since, 0);
  saveCheckpoint(after, { current: 'after', next: 'new next', notes: 'new WIP', expected_version: 1 });
  assert.equal(getCheckpoint(after).notes, 'new WIP');
  assert.equal(readRoleNotes(after, 'a').body, 'Regular checks');
  assert.equal(readRoleNotes(after, 'a').version, 1);
});
