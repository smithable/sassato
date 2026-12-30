import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { inbox, processIdentity, setRole } from '../dist/coordination.js';
import { requestStop } from '../dist/control.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { runRound } from '../dist/supervisor-service.js';
import { watcherOf } from '../dist/supervisor-sidecar.js';

// T2484: a supervised Codex sidecar killed outright. The window and the sidecar are real processes.
const linux = { skip: process.platform !== 'linux' };

const until = async (read) => { for (let i = 0; i < 500; i++) { if (read()) return; await delay(10); } assert.fail('the process did not get there'); };

/** A "window" that never reaps its child, as the real one, with a sidecar under it. */
async function window(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-sidecar-')), script = join(dir, 'supervised-watch.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const parent = spawn('sh', ['-c', '"$0" "$1" & echo $!; exec sleep 60', process.execPath, script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [out] = await once(parent.stdout, 'data'), sidecar = Number(String(out).trim());
  t.after(() => { try { process.kill(sidecar, 'SIGKILL'); } catch { /* gone */ } parent.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await until(() => watcherOf(parent.pid) === 'present');
  return { pid: parent.pid, kill: async () => { process.kill(sidecar, 'SIGKILL'); await until(() => watcherOf(parent.pid) === 'missing'); return sidecar; } };
}

async function fixture(t, over = {}) {
  const win = await window(t);
  const dir = mkdtempSync(join(tmpdir(), 'sassato-sidecar-db-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  setRole(s, 'hassist', { kind: 'agent', provider: 'claude' });
  setWorkspaceSettings(s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const w = { id: 'worker-1', generation: 1, state: 'running', provider: 'codex', kind: 'supervised', pid: win.pid, start: processIdentity(win.pid), ...over };
  s.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,?,?,?)', 'controller', s.ws, 'c', join(dir, 'lock'), new Date().toISOString());
  s.run('INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    w.id, s.ws, 'b', 'controller', w.generation, 'x', w.state, w.provider, w.pid, w.start, 'x', new Date().toISOString(), JSON.stringify({ evidence_kind: w.kind }));
  const entries = [];
  const round = (more = {}) => {
    entries.length = 0;
    as('c', () => runRound(s, Date.now(), { log: (e) => entries.push(e), locks: [], ...more }));
    assert.deepEqual(entries.filter((e) => e.error), []);
    return entries.find((e) => e.event === 'sidecar')?.outcome;
  };
  const mail = () => as('hassist', () => inbox(s, { peek: true })).filter((m) => m.body.includes('sidecar of Codex generation'));
  const enroll = (generation) => as('c', () => s.event('wake-enrollment', 'b', 'opened', { target: { worker_id: w.id, generation } }));
  const close = (epoch) => as('c', () => s.event('wake-enrollment', 'b', 'closed', { epoch }));
  const marks = () => s.all("SELECT action FROM events WHERE entity='supervisor' AND action LIKE 'sidecar-%' ORDER BY id").map((e) => e.action);
  return { s, win, round, mail, enroll, close, marks, as };
}

test('a zombie sidecar is missing, a live one present, an unreadable table unknown (T2484)', linux, async (t) => {
  const win = await window(t);
  assert.equal(watcherOf(win.pid), 'present');
  assert.equal(watcherOf(process.pid), 'missing', 'only the window\'s own children count');
  const sidecar = await win.kill();
  process.kill(sidecar, 0); // still in the table: nobody reaps it
  assert.equal(watcherOf(win.pid), 'missing');
  assert.equal(watcherOf(win.pid, '/nonexistent'), 'unknown');
});

test('a killed sidecar is told to HA on the second round, once per generation, and nothing is ended (T2484)', linux, async (t) => {
  const f = await fixture(t);
  f.enroll(1);
  assert.equal(f.round(), undefined, 'a live sidecar says nothing');
  await f.win.kill();
  assert.equal(f.round(), 'held one round');
  assert.equal(f.mail().length, 0);
  assert.match(f.round(), /^told hassist/);
  assert.equal(f.round(), 'already told for this generation');
  assert.equal(f.mail().length, 1);
  assert.equal(f.mail()[0].urgent, true);
  assert.ok(processIdentity(f.win.pid), 'the window runs on');
  assert.equal(f.s.get("SELECT state FROM managed_workers WHERE role='b'").state, 'running');
  // The next generation of the same record is its own case.
  f.s.run("UPDATE managed_workers SET generation=2 WHERE role='b'");
  assert.equal(f.round(), 'held one round');
  assert.match(f.round(), /^told hassist/);
});

test('a watch that closed its own enrollment is clean, an older generation\'s close is not (T2484)', linux, async (t) => {
  const f = await fixture(t);
  await f.win.kill();
  f.close(f.enroll(1));
  assert.equal(f.round(), undefined);
  assert.equal(f.round(), undefined);
  assert.deepEqual(f.marks(), []);
  f.s.run("UPDATE managed_workers SET generation=2 WHERE role='b'");
  assert.equal(f.round(), 'held one round', 'no enrollment of its own yet');
  assert.match(f.round(), /^told hassist/);
});

test('one missed look followed by a sidecar starts the count again (T2484)', linux, async (t) => {
  const f = await fixture(t);
  let seen = 'missing';
  const look = { watcher: () => seen };
  assert.equal(f.round(look), 'held one round');
  seen = 'present';
  assert.equal(f.round(look), undefined);
  seen = 'missing';
  assert.equal(f.round(look), 'held one round');
  assert.equal(f.mail().length, 0);
});

test('an unreadable read writes and tells nothing (T2484)', linux, async (t) => {
  const f = await fixture(t);
  const look = { watcher: () => 'unknown' };
  assert.equal(f.round(look), 'the processes could not be read');
  assert.equal(f.round(look), 'the processes could not be read');
  assert.deepEqual(f.marks(), []);
  assert.equal(f.mail().length, 0);
});

test('a STOP writes and tells nothing (T2484)', linux, async (t) => {
  const f = await fixture(t);
  await f.win.kill();
  assert.equal(f.round(), 'held one round');
  requestStop(f.s, ['b']);
  assert.equal(f.round(), undefined);
  assert.equal(f.round(), undefined);
  assert.equal(f.mail().length, 0);
});

for (const [name, over] of [['a Claude worker', { provider: 'claude' }], ['another kind of generation', { kind: 'attended' }],
  ['a generation not yet running', { state: 'reconciling' }], ['a window that is another process', { start: 'x:1' }]]) {
  test(`${name} is not looked at (T2484)`, linux, async (t) => {
    const f = await fixture(t, over);
    await f.win.kill();
    assert.equal(f.round(), undefined);
    assert.equal(f.round(), undefined);
    assert.deepEqual(f.marks(), []);
  });
}
