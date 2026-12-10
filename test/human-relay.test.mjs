import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const cli = resolve('bin/sassato.js');
// T2950: a session whose SASSATO_ROLE is an agent writes as a human only when the workspace names it a relay for that human.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-relay-')), db = join(dir, 'state.db');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  for (const role of ['fable', 'worker']) s.run('INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)', s.ws, role, 'agent');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  // `session` is the SASSATO_ROLE of the caller; '' is a human's own terminal.
  const run = (session, args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, SASSATO_ROLE: session, SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  return { s, run };
}

test('the relay list ships empty, so no agent session writes as a human', (t) => {
  const { s, run } = fixture(t);
  assert.deepEqual(workspaceSettings(s).human_relays, {});
  const out = run('fable', ['add', 'a task', '--as', 'alice']);
  assert.equal(out.status, 4);
  assert.match(out.stderr, /fable \(SASSATO_ROLE\), which is not a relay for alice/);
  assert.equal(s.get('SELECT count(*) n FROM tasks').n, 0);
});

test('a named relay writes as its human and the event records both; another agent session still may not', (t) => {
  const { s, run } = fixture(t);
  setWorkspaceSettings(s, { human_relays: { alice: ['fable'] } });
  assert.equal(run('worker', ['add', 'by an outsider', '--as', 'alice']).status, 4);
  const added = run('fable', ['add', 'by the relay', '--as', 'alice']);
  assert.equal(added.status, 0, added.stderr);
  const event = s.get("SELECT actor,detail FROM events WHERE entity='task' AND action='created' ORDER BY id DESC");
  assert.equal(event.actor, 'alice');
  assert.equal(JSON.parse(event.detail).relayed_by, 'fable');
  // The human's own terminal is unchanged: no relay is recorded.
  assert.equal(run('', ['add', 'by the human', '--as', 'alice']).status, 0);
  assert.equal(JSON.parse(s.get("SELECT detail FROM events WHERE entity='task' AND action='created' ORDER BY id DESC").detail).relayed_by, undefined);
  // A relay for one human is not a relay for the others, and relays are only for humans.
  assert.throws(() => setWorkspaceSettings(s, { human_relays: { fable: ['worker'] } }), /keyed by humans/);
  assert.throws(() => setWorkspaceSettings(s, { human_relays: { alice: ['alice'] } }), /agent roles, not humans/);
});

test('a session role the workspace does not know is no relay and no human', (t) => {
  const { s, run } = fixture(t);
  setWorkspaceSettings(s, { human_relays: { alice: ['fable'] } });
  const out = run('stranger', ['add', 'by a stranger', '--as', 'alice']);
  assert.equal(out.status, 4);
  assert.match(out.stderr, /stranger \(SASSATO_ROLE\), which is not a relay for alice/);
  assert.equal(s.get('SELECT count(*) n FROM tasks').n, 0);
});

test('a relay that has become a viewer no longer writes as the human', (t) => {
  const { s, run } = fixture(t);
  setWorkspaceSettings(s, { human_relays: { alice: ['fable'] } });
  assert.equal(run('fable', ['add', 'before', '--as', 'alice']).status, 0);
  s.run("UPDATE roles SET viewer=1 WHERE workspace_id=? AND name='fable'", s.ws);
  const out = run('fable', ['add', 'after', '--as', 'alice']);
  assert.equal(out.status, 3);
  assert.match(out.stderr, /viewer role may only run/);
  // A name still on the list after its role is gone relays for no one either.
  s.run("DELETE FROM roles WHERE workspace_id=? AND name='fable'", s.ws);
  assert.equal(run('fable', ['add', 'gone', '--as', 'alice']).status, 4);
});

test('a relay answers and stops on the human\'s word, but the human\'s own administration is refused to it', (t) => {
  const { s, run } = fixture(t);
  setWorkspaceSettings(s, { human_relays: { alice: ['fable'] } });
  assert.equal(run('', ['add', 'only mine', '--as', 'alice', '--human-only']).status, 0);
  const task = `T${s.get('SELECT max(id) n FROM tasks').n}`;
  // Administration stays the human's: settings, a human-only task's completion.
  const settings = run('fable', ['workspace', 'set', '--as', 'alice', '--said-relays', 'worker']);
  assert.equal(settings.status, 3);
  assert.match(settings.stderr, /fable relays for alice; this action is the human's own/);
  assert.deepEqual(workspaceSettings(s).said_relays, []);
  const done = run('fable', ['done', task, '--as', 'alice']);
  assert.notEqual(done.status, 0);
  assert.equal(s.get('SELECT status FROM tasks WHERE id=?', Number(task.slice(1))).status !== 'done', true);
  // An answer on the human's word is the relay's job, and it records the relay.
  assert.equal(run('fable', ['add', 'its own work', '--as', 'fable']).status, 0);
  const own = `T${s.get('SELECT max(id) n FROM tasks').n}`;
  const asked = run('fable', ['ask-human', own, 'May it go?', '--for', 'alice', '--as', 'fable']);
  assert.equal(asked.status, 0, asked.stderr);
  const question = `H${s.get('SELECT max(id) n FROM questions').n}`;
  const answered = run('fable', ['answer', question, 'yes', '--as', 'alice']);
  assert.equal(answered.status, 0, answered.stderr);
  assert.equal(JSON.parse(s.get("SELECT detail FROM events WHERE entity='question' AND action='answered' ORDER BY id DESC").detail).relayed_by, 'fable');
  // The relay of record is the session itself: naming another in --relayed-by is refused.
  assert.equal(run('fable', ['add', 'second own work', '--as', 'fable']).status, 0);
  const second = `T${s.get('SELECT max(id) n FROM tasks').n}`;
  assert.equal(run('fable', ['ask-human', second, 'Again?', '--for', 'alice', '--as', 'fable']).status, 0);
  const named = run('fable', ['answer', `H${s.get('SELECT max(id) n FROM questions').n}`, 'yes', '--as', 'alice', '--relayed-by', 'worker']);
  assert.equal(named.status, 3);
  assert.match(named.stderr, /relays as fable/);
});

test('a relay keeps no human power: each granted power is refused to it and works from the human\'s own terminal', (t) => {
  const { s, run } = fixture(t);
  setWorkspaceSettings(s, { human_relays: { alice: ['fable'] } });
  assert.equal(run('worker', ['add', 'owned by worker', '--as', 'worker']).status, 0);
  const cases = [
    ['retitle another role\'s tasks', ['retitle', '--owner', 'worker', '--apply'], 3, /Only a human may retitle/],
    ['accept a Codex version', ['codex', 'accept', '0.168.0'], 3, /Only a human accepts a Codex version/],
    ['send urgent mail without a reason', ['send', 'worker', 'now please', '--urgency', '7', '--no-confirm'], 2, /--reason/],
  ];
  for (const [what, args, status, message] of cases) {
    const relayed = run('fable', [...args, '--as', 'alice']);
    assert.equal(relayed.status, status, `${what}: ${relayed.stderr}`);
    assert.match(relayed.stderr, message, what);
    assert.equal(run('', [...args, '--as', 'alice']).status, 0, `${what} from the human`);
  }
});

test('a relay\'s event is recorded even where the detail is not an object', (t) => {
  const { s } = fixture(t);
  s.actor = 'alice'; s.relay = 'fable';
  s.tx(() => { s.event('task', 1, 'probe', ['a', 'b']); s.event('task', 1, 'probe', 'text'); });
  const rows = s.all("SELECT detail FROM events WHERE action='probe' ORDER BY id").map(r => JSON.parse(r.detail));
  assert.deepEqual(rows, [{ value: ['a', 'b'], relayed_by: 'fable' }, { value: 'text', relayed_by: 'fable' }]);
});
