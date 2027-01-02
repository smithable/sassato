// T5985: a ping's two minutes start when a wake has given it to the session, an old one is replaced, and only two that were
// given and let pass count as silence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initWorkspace } from '../dist/admin.js';
import { Store } from '../dist/storage.js';
import { deliverPing, showPing } from '../dist/supervisor-notices.js';
import { acknowledgeSupervisorPing, requestSupervisorPing, supervisorStatus } from '../dist/supervisor-monitor.js';
import { decide, lookAt, runRound } from '../dist/supervisor-service.js';
import { endedIn } from '../dist/supervisor-silence.js';
import { wake } from '../dist/wake.js';
import { getNotificationProgress, saveNotificationProgress } from '../dist/notification-progress.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const MIN = 60_000;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-ping-')), db = join(dir, 'state.db'), s = new Store(db, 'reviewer', { create: true });
  initWorkspace(s, 'demo'); const w = new Store(db, 'builder'); w.use('demo');
  t.after(() => { w.close(); s.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now(), ask = (at = 0) => requestSupervisorPing(s, 'builder', now + at);
  /** The wake that gives the ping, as `wake` and `wake --pending` end. */
  const give = (ping, at) => { const result = { role: 'builder', reason: 'supervisor-ping', nonce: ping.nonce, ping_deadline: ping.deadline }; showPing(w, result, now + at); w.tx(() => deliverPing(w, result, now + at)); return result; };
  const look = (at) => lookAt(s, 'builder', now + at, []), state = (at) => supervisorStatus(s, now + at).workers.find((x) => x.role === 'builder').responsiveness.state;
  const late = () => JSON.parse(s.get("SELECT detail FROM events WHERE entity='supervisor-ping' AND action='acknowledged' ORDER BY id DESC LIMIT 1").detail).late;
  return { s, w, now, ask, give, look, state, late };
}
const RUNNING = { role: 'b', session: 'running', waiter: 'armed', checkpoint_minutes: 5, tasks: 1, ready: 1, unread: 0, jobs: 0, nudged: true, stop: false, quiet: false, silent_enough: true };

test('a wake three minutes after the ping leaves two minutes to answer in', (t) => {
  const f = fixture(t), ping = f.ask();
  assert.equal(f.state(3 * MIN), 'pending'); assert.equal(f.give(ping, 3 * MIN).ping_deadline, new Date(f.now + 5 * MIN).toISOString());
  assert.equal(f.state(4 * MIN), 'pending');
  acknowledgeSupervisorPing(f.w, ping.nonce, 0, f.now + 4 * MIN);
  assert.equal(f.state(4 * MIN), 'acknowledged'); assert.equal(f.late(), false);
});

test('no answer after the delivery is late, and a second wake with the same ping gives no more time', (t) => {
  const f = fixture(t), ping = f.ask(); f.give(ping, 3 * MIN);
  assert.equal(f.give(ping, 4 * MIN).ping_deadline, ping.deadline, 'left as it was read'); assert.equal(f.state(5 * MIN + 1), 'overdue');
  acknowledgeSupervisorPing(f.w, ping.nonce, 0, f.now + 6 * MIN); assert.equal(f.late(), true);
});

test('wake itself records the delivery and shows the deadline that holds', async (t) => {
  const f = fixture(t), since = f.s.get('SELECT max(id) n FROM events').n;
  saveNotificationProgress(f.w, { cursor: since, expected_version: 0 });
  const ping = requestSupervisorPing(f.s, 'builder', Date.now() - 3 * MIN), before = Date.now();
  const { text, commit } = await wake(f.w, { since, idleMinutes: 1 });
  const given = () => f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-ping' AND entity_id=? AND action='delivered'", ping.id).n;
  assert.equal(given(), 0, 'not before its text is out'); assert.equal(commit().saved, true);
  const row = f.s.get('SELECT deadline FROM supervisor_pings WHERE id=?', ping.id);
  assert.ok(text.includes(`deadline ${row.deadline}`), text); assert.ok(Date.parse(row.deadline) >= before + 2 * MIN);
  assert.equal(given(), 1);
});

test('a wake whose reader is gone has given no ping and saves no cursor (T7083)', async (t) => {
  const f = fixture(t), since = f.s.get('SELECT max(id) n FROM events').n;
  saveNotificationProgress(f.w, { cursor: since, expected_version: 0 });
  const ping = requestSupervisorPing(f.s, 'builder', Date.now()), cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'wake', '--since', String(since), '--settle', '0', '--as', 'builder', '--workspace', 'demo', '--db', f.s.path],
    { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, SASSATO_ROLE: '' } });
  child.stdout.destroy();
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0); assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='waiter' AND action='ended'").n, 1, 'it did wake');
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-ping' AND entity_id=? AND action='delivered'", ping.id).n, 0);
  assert.equal(getNotificationProgress(f.w).cursor, since);
});

test('one that was let pass is asked again, a third is not; one that was never given is no miss', (t) => {
  const f = fixture(t), first = f.ask(), pace = 16 * MIN;
  let look = f.look(pace); assert.deepEqual([look.ping, look.missed, look.unseen], ['overdue', 0, first.requested_at]);
  let said = decide({ ...RUNNING, ...{ ping: look.ping, missed: look.missed, unseen: look.unseen } }, 15);
  assert.equal(said.verdict, 'unanswered'); assert.ok(said.reason.startsWith(`no wake has given the session the ping asked at ${first.requested_at.slice(0, 16)}Z`)); assert.match(said.reason, /will not end it for this/); assert.deepEqual(said.acts, ['report']);
  f.give(first, pace); look = f.look(pace + 3 * MIN); assert.deepEqual([look.ping, look.missed], ['overdue', 1]);
  assert.deepEqual(decide({ ...RUNNING, ping: 'overdue', missed: 1 }, 15).acts, ['report', 'ping']);
  const second = f.ask(20 * MIN); assert.notEqual(second.id, first.id);
  look = f.look(21 * MIN); assert.deepEqual([look.ping, look.missed], ['pending', 1]);
  assert.equal(decide({ ...RUNNING, ping: 'pending', missed: 1, stalled_task: 'T7' }, 15).verdict, 'pending', 'it is not called responsive meanwhile');
  look = f.look(36 * MIN); assert.deepEqual([look.ping, look.missed, look.unseen], ['overdue', 1, second.requested_at], 'the second was not given');
  f.give(second, 36 * MIN); look = f.look(39 * MIN); assert.deepEqual([look.ping, look.missed], ['overdue', 2]);
  said = decide({ ...RUNNING, ping: 'overdue', missed: 2 }, 15); assert.match(said.reason, /^2 pings passed their deadlines unanswered/); assert.deepEqual(said.acts, ['report']);
});

test('an answer to the first is an answer to the second, and a write of its own ends the count', (t) => {
  const f = fixture(t), first = f.ask(); f.give(first, 0); const second = f.ask(16 * MIN);
  acknowledgeSupervisorPing(f.w, first.nonce, 0, f.now + 17 * MIN);
  assert.equal(f.s.get('SELECT count(*) n FROM supervisor_pings WHERE acknowledged_at IS NULL').n, 0); assert.equal(f.look(18 * MIN).missed, undefined);
  assert.ok(f.s.get('SELECT acknowledged_at at FROM supervisor_pings WHERE id=?', second.id).at);
  const g = fixture(t); g.give(g.ask(), 0); assert.equal(g.look(16 * MIN).missed, 1);
  g.s.run("INSERT INTO events(workspace_id,actor,entity,entity_id,action,detail,created_at) VALUES(?,'builder','task','T1','note','{}',?)", g.s.ws, new Date(g.now + 17 * MIN).toISOString());
  assert.equal(g.look(40 * MIN).ping, 'none');
});

test('an unanswered ping from hours ago is replaced when one is asked for', (t) => {
  const f = fixture(t), old = f.ask(), next = f.ask(4 * 60 * MIN);
  assert.notEqual(next.nonce, old.nonce); assert.ok(Date.parse(next.deadline) > f.now + 4 * 60 * MIN);
  assert.equal(f.ask(4 * 60 * MIN + MIN).nonce, next.nonce, 'one that still runs is kept');
});

test('a ping no wake had given before the machine slept is dropped, whatever is left of its time', (t) => {
  const f = fixture(t); f.s.actor = 'human'; setWorkspaceSettings(f.s, { supervised_roles: ['builder'] });
  const ping = f.ask(), io = { clock: { previous: f.now, interval: MIN }, locks: [], log() {} };
  runRound(f.s, f.now + 10 * MIN, io);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='supervisor-ping' AND entity_id=? AND action='overtaken'", ping.id).n, 1);
  const next = f.ask(11 * MIN); acknowledgeSupervisorPing(f.w, next.nonce, 0, f.now + 12 * MIN);
  assert.equal(f.s.get('SELECT acknowledged_at at FROM supervisor_pings WHERE id=?', ping.id).at, null, 'the answer to a later one does not answer it');
});

test('a start that failed names the step it failed in', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-step-')), log = join(dir, 'supervisor.log'), before = process.env.SASSATO_SUPERVISOR_LOG;
  t.after(() => { if (before === undefined) delete process.env.SASSATO_SUPERVISOR_LOG; else process.env.SASSATO_SUPERVISOR_LOG = before; rmSync(dir, { recursive: true, force: true }); });
  process.env.SASSATO_SUPERVISOR_LOG = log;
  const said = (...steps) => { writeFileSync(log, steps.map((x) => JSON.stringify({ ts: new Date().toISOString(), event: 'codex-generation', role: 'builder', worker_id: 'w', generation: 1, ...x })).join('\n') + '\n'); return endedIn('builder', 'w', 1); };
  const seed = { step: 'seed ended', code: 0, thread: 'x' };
  assert.equal(said({ step: 'seed started' }, { step: 'seed ended', code: 1, thread: null }), ' at the seed (last: seed ended, exit 1)');
  assert.equal(said({ step: 'seed ended', code: null, thread: null }), ' at the seed (last: seed ended, timed out or not started)');
  assert.equal(said(seed), ' at the app server (last: seed ended, exit 0)'); assert.equal(said(seed, { step: 'app server not ready' }), ' at the app server (last: app server not ready)');
  assert.equal(said(seed, { step: 'children started' }), ' at the registration (last: children started)');
  assert.equal(said({ step: 'seed started', generation: 2 }), '', 'another generation\'s'); assert.equal(endedIn('builder', 'other', 1), '');
});

test('a ping that was never given is reported once a day on its own, beside a report of a passed one', (t) => {
  const f = fixture(t); f.s.actor = 'human'; setWorkspaceSettings(f.s, { supervised_roles: ['builder'], nudge_escalate: 'reviewer' });
  const told = () => f.s.all("SELECT body FROM messages WHERE body LIKE 'Standing still%'").map((x) => x.body), base = f.look(0);
  const round = (at, more) => runRound(f.s, f.now + at, { look: () => ({ ...base, ...RUNNING, role: 'builder', ping: 'overdue', ...more }), locks: [], log() {} });
  round(0, { missed: 2 }); round(MIN, { missed: 0, unseen: new Date(f.now).toISOString() }); round(2 * MIN, { missed: 0, unseen: new Date(f.now).toISOString() });
  assert.equal(told().length, 2, told().join('\n')); assert.match(told()[1], /no wake has given the session the ping asked at .*somebody has to look at it/s);
});
