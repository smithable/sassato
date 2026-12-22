import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { requestStop } from '../dist/control.js';
import { setRole } from '../dist/coordination.js';
import { launchLockPath } from '../dist/launch-admission.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

// Use the real CLI dispatcher with a controlled caller origin, independent of the test runner's session.
function runCli(f, role, args, actor = 'human', terminal = false) {
  const cli = new URL('../dist/cli.js', import.meta.url).href;
  const entry = `import { main } from ${JSON.stringify(cli)};
await main(process.argv.slice(1), { parentRole: () => undefined, hasControllingTerminal: () => ${terminal} });`;
  return spawnSync(process.execPath, [
    '--input-type=module', '--eval', entry, '--',
    '--db', f.db, '--workspace', 'demo', '--as', actor, ...args,
  ], {
    encoding: 'utf8', timeout: 20000,
    env: { PATH: `${f.dir}:${process.env.PATH}`, XDG_STATE_HOME: f.dir, SASSATO_ROLE: role },
  });
}

test('a named relay can run the seven session commands and each command audits the relay', async (t) => {
  const f = fixture(t);
  await f.launch();
  f.lock.close();
  f.maintenance.close();
  f.s.actor = 'human';
  setRole(f.s, 'relay', { kind: 'agent' });
  setRole(f.s, 'extra', { kind: 'agent', provider: 'claude', model: 'claude-opus-5-6', working_dir: f.root });
  setRole(f.s, 'builder', { provider: 'claude' });
  setWorkspaceSettings(f.s, {
    human_relays: { human: ['relay'] },
    supervised_roles: ['builder'], replace_roles: ['builder'],
    actuate_roles: ['builder'], real_roles: ['builder'],
  });

  // Simulate a retired host's empty unit. The fixture launch writes a record without starting a worker.
  f.s.run("UPDATE managed_transitions SET created_at='2000-01-01', updated_at='2000-01-01'");
  writeFileSync(join(f.dir, 'systemctl'), `#!/bin/sh
case "$3" in
  --property=ControlGroup) printf '%s\\n' '/sassato-relay-test' ;;
  *) printf '%s\\n' 'ActiveState=inactive' 'MainPID=0' 'ControlGroup=' ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(f.dir, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--version')) console.log('fixture 1');
else setTimeout(() => {}, 400);
`, { mode: 0o700 });
  const epoch = f.s.event('wake-enrollment', 'extra', 'opened', {});
  const run = (role, args, actor) => runCli(f,role,args,actor);
  const cases = [
    { args: ['supervise', 'retire', 'builder', '--reason', 'fixture exited'], entity: 'supervisor-replace', action: 'retired' },
    { args: ['supervise', 'add-roles', '--roles', 'extra'], entity: 'supervisor-policy', action: 'configured' },
    { args: ['watch-close', 'extra', '--epoch', String(epoch)], entity: 'watch', action: 'reconciled' },
    {
      args: ['supervise', 'unblock', 'builder', '--reason', 'fixture checked'], entity: 'supervisor-replace', action: 'cleared',
      prepare: () => f.s.event('supervisor-replace', 'builder', 'blocked', {}),
    },
    { args: ['supervise', 'start', 'builder', '--task', f.task.id, '--checkout', f.checkout.checkout_id], entity: 'supervisor-start', action: 'requested' },
    {
      args: ['launch-unlock', 'extra'], entity: 'launch-lock', action: 'unlocked',
      prepare: () => {
        const path = launchLockPath(f.s, 'extra');
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ pid: 2147483647, identity: 'fixture:1' }));
      },
    },
    { args: ['launch', 'extra', '--fresh', '--no-prompt'], entity: 'launch', action: 'requested' },
  ];
  for (const { args, entity, action, prepare } of cases) {
    await t.test(args.slice(0, args[0] === 'supervise' ? 2 : 1).join(' '), () => {
      prepare?.();
      const before = f.s.get('SELECT max(id) AS id FROM events').id;
      const worker = run('reviewer', args);
      assert.equal(worker.status, 4, worker.stderr);
      assert.match(worker.stderr, /not a relay for human/);
      const unbound = run('', args);
      assert.equal(unbound.status, 4, unbound.stderr);
      assert.match(unbound.stderr, /a write as a human comes from the human's own terminal/i);
      const ownRole = run('reviewer', args, 'reviewer');
      assert.equal(ownRole.status, 3, ownRole.stderr);
      assert.match(ownRole.stderr, /requires a human role/);
      assert.equal(f.s.get('SELECT max(id) AS id FROM events').id, before);

      const relayed = run('relay', args);
      assert.equal(relayed.status, 0, relayed.stderr);
      const event = f.s.get('SELECT actor,detail FROM events WHERE entity=? AND action=? AND id>?', entity, action, before);
      assert.equal(event?.actor, 'human');
      assert.equal(JSON.parse(event.detail).relayed_by, 'relay');
    });
  }

  for (const args of [
    ['launch', 'extra', '--watched'],
    ['workspace', 'set', '--human-relays', 'none'],
  ]) {
    const denied = run('relay', args);
    assert.equal(denied.status, 3, denied.stderr);
    assert.match(denied.stderr, /this action is the human's own/);
  }
});

test('a named relay clears only agent-ordered stops and refuses a mixed selection atomically', (t) => {
  const f = fixture(t);
  f.s.actor = 'human';
  setRole(f.s, 'relay', { kind: 'agent' });
  setRole(f.s, 'extra', { kind: 'agent' });
  setWorkspaceSettings(f.s, { human_relays: { human: ['relay'] } });

  // Use a fixture request from a session without changing who can issue stops via the CLI.
  const agentStop = `R${f.s.run('INSERT INTO stop_requests(workspace_id,role,requested_at,requested_by) VALUES(?,?,?,?)',
    f.s.ws, 'builder', new Date().toISOString(), 'reviewer').lastInsertRowid}`;
  const [humanStop] = requestStop(f.s, ['extra']);
  const active = () => f.s.all('SELECT role FROM stop_requests WHERE workspace_id=? AND cleared_at IS NULL ORDER BY role',
    f.s.ws).map(row => row.role);
  const run = (role, ...args) => runCli(f, role, ['resume-work', ...args]);
  const worker = run('reviewer', 'builder');
  assert.equal(worker.status, 4, worker.stderr);
  assert.match(worker.stderr, /not a relay for human/);
  const unbound = run('', 'builder');
  assert.equal(unbound.status, 4, unbound.stderr);
  assert.match(unbound.stderr, /human's own terminal/);

  for (const selection of ['extra', '--all']) {
    const refused = run('relay', selection);
    assert.equal(refused.status, 3, refused.stderr);
    assert.ok(refused.stderr.includes(`${humanStop.id} (extra, requested by human)`), refused.stderr);
    assert.ok(!refused.stderr.includes(`${agentStop} (`), refused.stderr);
    assert.deepEqual(active(), ['builder', 'extra']);
    assert.equal(f.s.get("SELECT count(*) AS n FROM events WHERE entity='stop' AND action='cleared'").n, 0);
  }

  const allowed = run('relay', 'builder');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(active(), ['extra']);
  const audit = f.s.get("SELECT actor,detail FROM events WHERE entity='stop' AND entity_id=? AND action='cleared'", agentStop);
  assert.equal(audit.actor, 'human');
  assert.deepEqual(JSON.parse(audit.detail), { role: 'builder', relayed_by: 'relay' });

  const direct = runCli(f, '', ['resume-work', '--all'], 'human', true);
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(active(), []);
});

test('changing a stop requester from human to agent does not release the stored authorization', (t) => {
  const f = fixture(t);
  f.s.actor = 'human';
  setRole(f.s, 'relay', { kind: 'agent' });
  setRole(f.s, 'operator', { kind: 'human' });
  setWorkspaceSettings(f.s, { human_relays: { human: ['relay'] } });
  f.s.actor = 'operator';
  const [stop] = requestStop(f.s, ['builder']);
  f.s.actor = 'human';
  setRole(f.s, 'operator', { kind: 'agent' });

  function assertProtected() {
    const refused = runCli(f, 'relay', ['resume-work', 'builder']);
    assert.equal(refused.status, 3, refused.stderr);
    assert.ok(refused.stderr.includes(`${stop.id} (builder, requested by operator)`), refused.stderr);
    assert.equal(f.s.get('SELECT cleared_at FROM stop_requests').cleared_at, null);
  }
  assertProtected();
  const archived = "WHERE (entity='stop' AND entity_id=? AND action='requested') OR (entity='role' AND entity_id='operator' AND action='updated')";
  f.s.tx(() => {
    f.s.run(`INSERT INTO archive_events SELECT * FROM events ${archived}`, stop.id);
    f.s.run(`DELETE FROM events ${archived}`, stop.id);
  });
  assertProtected();
});
