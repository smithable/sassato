import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Store } from '../dist/storage.js';
import { setHold, clearHold } from '../dist/install-hold.js';
import { initWorkspace } from '../dist/admin.js';
import { inbox, processIdentity, registerSession, send, setRole } from '../dist/coordination.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { tellStalls } from '../dist/stalls.js';
import { addDependency, dropTask, addTask, takeTask, noteTask } from '../dist/tasks.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { CHECKPOINT_ASK_MINUTES, decide, heldLocks, logDestination, lookAt, openLog, readLog, runRound, runService } from '../dist/supervisor-service.js';

// T2228 step 1: the observation-only service. Virtual time as in stalls.test.mjs.
const HOUR = 3_600_000;
function fixture(t) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const entries = [];
  const io = (look) => ({ log: (e) => entries.push(e), locks: [], ...(look ? { look } : {}) });
  const doing = (role, title) => as(role, () => { const task = takeTask(s, addTask(s, { title }).id); noteTask(s, task.id, 'started'); return task.id; });
  const mail = (role, start) => as(role, () => inbox(s, { peek: true })).filter((m) => m.body.includes(start));
  const round = (look) => as('c', () => runRound(s, Date.now(), io(look)));
  return { s, dir, as, entries, io, doing, mail, round, dirOf: () => dir };
}
const base = { role: 'b', at: '2026-12-04T10:00:00.000Z', session: 'running', pid: 1, waiter: 'armed', last_write: null, checkpoint_minutes: 5, tasks: 1, ready: 1, unread: 0, jobs: 0, ping: 'none', nudged: true, stop: false, quiet: false, silent_enough: true, locks: [] };
const look = (over) => ({ ...base, ...over });

// T5100: what a look has read of the log it does not read again.
test('the last write of a role is found once and then only looked for among newer events', (t) => {
  const f = fixture(t), at = () => lookAt(f.s, 'b', Date.now(), []).last_write;
  assert.equal(at(), null);
  f.doing('b', 'first');
  const first = at();
  assert.equal(first, new Date().toISOString());
  mock.timers.tick(HOUR);
  f.doing('a', 'of another role');
  const others = new Date().toISOString();
  f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: 1 })); // no write of its own
  assert.equal(f.s.snapshot(at), first); // as the service looks
  const read = [], get = f.s.get.bind(f.s);
  f.s.get = (sql, ...p) => { if (sql.includes('actor=? AND id>?')) read.push(p); return get(sql, ...p); };
  assert.equal(at(), first);
  assert.equal(read[0][2], f.s.get('SELECT max(id) n FROM events').n, 'only the events since the look before');
  // A look inside a transaction that is rolled back keeps nothing: the next events get its numbers.
  mock.timers.tick(HOUR);
  assert.throws(() => f.s.tx(() => { f.as('b', () => noteTask(f.s, f.s.get("SELECT 'T'||id id FROM tasks WHERE owner='b'").id, 'undone')); assert.notEqual(at(), first); throw new Error('undone'); }), /undone/);
  assert.equal(at(), first);
  f.doing('b', 'second');
  assert.equal(at(), new Date().toISOString());
  assert.equal(lookAt(f.s, 'a', Date.now(), []).last_write, others, 'each role has its own');
});

test('a lost waiter is reported to HA once for its arm and a new arm clears the look (T3929)', { skip: process.platform !== 'linux' }, async (t) => {
  const f = fixture(t);
  setRole(f.s, 'assistant', { kind: 'agent', provider: 'claude' }); setWorkspaceSettings(f.s, { assistant: 'assistant' });
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const arm = (pid, identity) => f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid, identity, beat: true }));
  const seen = () => lookAt(f.s, 'b', Date.now(), []).waiter;
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  await once(child.stdout, 'data');
  const identity = processIdentity(child.pid);
  assert.ok(identity);
  arm(child.pid, identity);
  assert.equal(seen(), 'armed');
  child.kill();
  await exited;
  assert.equal(seen(), 'gone');
  f.round();
  mock.timers.tick(25 * HOUR);
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);
  assert.equal(f.mail('lead', 'waiter gone').length, 0);
  assert.equal(f.mail('b', 'Please save a checkpoint').length, 0);

  const current = processIdentity(process.pid);
  arm(process.pid, current);
  assert.equal(seen(), 'armed');
  f.round();
  f.as('b', () => f.s.event('waiter', 'b', 'ended', { reason: 'timeout' }));
  assert.equal(seen(), 'ended');
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);

  arm(process.pid, null);
  assert.equal(seen(), 'unknown');
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);

  const [boot, ticks] = current.split(':');
  arm(process.pid, `${boot}:${BigInt(ticks) + 1n}`);
  assert.equal(seen(), 'gone', 'the PID belongs to another process');
  f.round();
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 2);

  arm(process.pid, `${boot}:${BigInt(ticks) + 1n}`);
  f.as('c', () => runRound(f.s, Date.now(), { locks: [], log: (entry) => {
    if (entry.event === 'look' && entry.role === 'b') arm(process.pid, current);
  } }));
  assert.equal(f.mail('assistant', 'waiter gone').length, 2, 'a newer arm invalidates the loss before the write');
  arm(process.pid, `${boot}:${BigInt(ticks) + 1n}`);
  f.as('b', () => f.s.event('wake-enrollment', 'b', 'opened'));
  f.round();
  assert.equal(seen(), 'none', 'a newer launcher watch takes over notifications');
  assert.equal(f.mail('assistant', 'waiter gone').length, 2);
});

function heldCodex(t) {
  const f = fixture(t), id = f.doing('b', 'Held');
  const at = new Date().toISOString();
  f.s.run('INSERT INTO sessions(workspace_id,role,provider,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)', f.s.ws, 'b', 'codex', process.pid, 'x', at, at);
  return { ...f, id, read: () => lookAt(f.s, 'b', Date.now(), []) };
}

test('outgoing mail alone is a response, never a task step (T3672)', t => {
  const f = heldCodex(t);
  mock.timers.tick(HOUR / 2);
  f.as('b', () => send(f.s, ['a'], 'Launcher notice', { watcher: true }));
  assert.equal(f.read().stalled_task, undefined);
  f.as('b', () => send(f.s, ['a'], 'Still here', { task: f.id }));
  const state = f.read();
  assert.equal(state.stalled_task, f.id);
  assert.equal(state.silent_enough, false, 'ordinary liveness still sees the write');
  assert.equal(decide({ ...state, session: 'running' }, 15).verdict, 'stalled');
});

test('a new validation result shows local work, repeated evidence and cursor-only saves do not (T3672)', t => {
  const f = heldCodex(t);
  let version = 0;
  const save = result => f.as('b', () => saveCheckpoint(f.s, {
    current: 'Checking the patch', next: 'Submit', notes: 'Wake cursor ' + version,
    expected_version: version++, evidence: { version: 1, validation: [{ command: 'check', result }], artifacts: [], jobs: [] },
  }));
  save('one failure');
  mock.timers.tick(HOUR / 2);
  f.as('b', () => saveNotificationProgress(f.s, { cursor: 1, expected_version: 0 }));
  save('one failure');
  assert.equal(f.read().stalled_task, f.id);
  save('passed');
  mock.timers.tick(HOUR / 4);
  save('passed');
  assert.equal(f.read().stalled_task, undefined, 'the earlier change is still recent');
  mock.timers.tick(HOUR / 4);
  save('passed');
  assert.equal(f.read().stalled_task, f.id, 'no extension for another copy of the same evidence');
});

test('checkpoint comparisons require the same checkout and branch for a changed head (T3672)', t => {
  const f = heldCodex(t);
  const save = (branch, head) => f.as('b', () => {
    const repository = { status: 'available', directory: f.dir, root: f.dir, git_dir: f.dir, common_dir: f.dir,
      observed_at: new Date().toISOString(), branch, head, dirty: false, reason: null };
    const observed = { repository, notification_progress: null, tasks: { items: [], total: 0, truncated: false } };
    f.s.event('checkpoint', 'b', 'saved', { format: 3, evidence: { version: 1, observed, reported: null } });
  });
  save('one', 'a'.repeat(40));
  mock.timers.tick(HOUR / 2);
  save('two', 'b'.repeat(40));
  assert.equal(f.read().stalled_task, f.id);
  save('two', 'c'.repeat(40));
  assert.equal(f.read().stalled_task, undefined);
});

test('a dropped prerequisite needs reconciliation and never grants readiness (T3672)', t => {
  const f = heldCodex(t), prerequisite = addTask(f.s, { title: 'Prerequisite' }).id;
  f.as('b', () => addDependency(f.s, f.id, prerequisite));
  mock.timers.tick(HOUR / 2);
  f.as('b', () => f.s.event('supervisor-ping', 'b', 'acknowledged'));
  assert.equal(f.read().stalled_task, undefined);
  dropTask(f.s, prerequisite, 'Cancelled');
  const state = { ...f.read(), session: 'running' };
  assert.equal(state.ready, 0);
  assert.equal(state.stalled_task, undefined);
  assert.deepEqual(state.dropped_dependency, { task: f.id, prerequisite });
  assert.deepEqual(decide(state, 15).acts, ['report']);
  assert.deepEqual(decide({ ...state, stop: true }, 15).acts, []);
  const next = addTask(f.s, { title: 'Actionable', forRole: 'b' });
  assert.equal(f.read().stalled_task, next.id);
  assert.equal(f.read().dropped_dependency, undefined);
});

test('only task stalls go first to the orchestrator and then along the nudge chain (T3680)', t => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { orchestrator: 'coordinator', nudge_escalate: 'lead', supervised_roles: ['b'] });
  const stalled = () => look({ stalled_task: 'T7', ping: 'acknowledged' });
  f.round(stalled);
  f.round(stalled);
  assert.equal(f.mail('coordinator', 'next T7').length, 1);
  assert.equal(f.mail('lead', 'next T7').length, 0);
  f.round(() => look({ session: 'stale' }));
  assert.equal(f.mail('lead', 'recorded process is gone').length, 1);
  mock.timers.tick(2 * HOUR);
  f.as('c', () => tellStalls(f.s, Date.now()));
  assert.equal(f.mail('lead', 'next T7').length, 1);
});

test('responsive Codex work stalls after thirty minutes without task progress (T3666)', t => {
  const f = heldCodex(t), { id } = f, at = new Date().toISOString();
  const read = () => f.read().stalled_task;
  mock.timers.tick(HOUR / 2 - 1);
  f.as('b', () => {
    f.s.event('supervisor-ping', 'b', 'acknowledged');
    f.s.event('idle', 'b', 'reason');
    f.s.event('checkpoint', 'b', 'saved');
  });
  assert.equal(read(), undefined);
  mock.timers.tick(1);
  assert.equal(read(), id);
  const stalled = look({ stalled_task: id, ping: 'acknowledged', silent_enough: false });
  assert.equal(decide(stalled, 15).verdict, 'stalled');
  assert.equal(decide({ ...stalled, stop: true }, 15).verdict, 'stand-down');
  assert.notEqual(decide({ ...stalled, jobs: 1 }, 15).verdict, 'stalled');
  f.s.run("INSERT INTO blockers(workspace_id,task_id,kind,waiting_on,body,created_by,created_at) VALUES(?,?,'other','human','waiting','b',?)", f.s.ws, Number(id.slice(1)), at);
  assert.equal(read(), undefined);
  f.s.run("UPDATE blockers SET status='resolved'");
  assert.equal(read(), id);
  f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?, 'b','gate','[]','running',1,1,1,?,?)", f.s.ws, process.pid, at);
  assert.equal(read(), undefined);
  f.s.run("UPDATE jobs SET status='done'");
  assert.equal(read(), id);
  setHold(f.s, 'install', 'fixture build');
  assert.equal(read(), undefined);
  clearHold(f.s, 'install');
  assert.equal(read(), id);
  f.as('b', () => noteTask(f.s, id, 'Finished a step'));
  assert.equal(read(), undefined);
});

test('decide: every verdict has its row, and a live process that is silent is never dead', () => {
  const cases = [
    [{ stop: true }, 'stand-down', []],
    [{ tasks: 0, ready: 0, unread: 0 }, 'ok', []],
    [{ session: 'stale' }, 'dead', ['report']],
    [{ session: 'ended' }, 'unverifiable', ['report']],
    [{ session: 'ended', silent_enough: false }, 'ok', []],
    [{ nudged: false }, 'stand-down', []],
    [{ session: 'none' }, 'unverifiable', ['report']],
    [{ session: 'unknown' }, 'unverifiable', ['report']],
    [{ session: 'unknown', silent_enough: false }, 'ok', []],
    [{ quiet: true }, 'ok', []],
    [{ silent_enough: false }, 'ok', []],
    [{ jobs: 1 }, 'busy', []],
    [{ ping: 'none' }, 'nudge', ['ping']],
    [{ ping: 'none', checkpoint_minutes: CHECKPOINT_ASK_MINUTES }, 'nudge', ['ping', 'ask-checkpoint']],
    [{ ping: 'none', checkpoint_minutes: null }, 'nudge', ['ping', 'ask-checkpoint']],
    [{ ping: 'pending' }, 'pending', []],
    [{ ping: 'overdue' }, 'unanswered', ['report']],
    [{ ping: 'acknowledged' }, 'ok', []],
    [{ ping: 'late' }, 'ok', []],
    [{ ping: 'acknowledged', checkpoint_minutes: 90 }, 'ok', ['ask-checkpoint']],
  ];
  for (const [over, verdict, acts] of cases) {
    const d = decide(look(over), 30);
    assert.equal(d.verdict, verdict, JSON.stringify(over));
    assert.deepEqual(d.acts, acts, JSON.stringify(over));
  }
  assert.equal(decide(look({ session: 'stale' }), 0).verdict, 'stand-down', 'nudging off: nothing is done');
  assert.match(decide(look({ ping: 'overdue' }), 30).reason, /not proof of death/);
  assert.equal(decide(look({ session: 'stale', stop: true }), 30).verdict, 'stand-down', 'a STOP wins over proof of death');
});

test('a gone waiter adds its report without changing session verdicts or normal actions (T3929)', () => {
  const cases = [
    [{ session: 'stale' }, 'dead', ['report', 'report-waiter']],
    [{ ping: 'overdue' }, 'unanswered', ['report', 'report-waiter']],
    [{ stalled_task: 'T12' }, 'stalled', ['ping', 'report', 'report-waiter']],
    [{ checkpoint_minutes: null }, 'nudge', ['ping', 'ask-checkpoint', 'report-waiter']],
    [{ tasks: 0, ready: 0, unread: 0 }, 'ok', ['report-waiter']],
    [{ quiet: true, session: 'stale' }, 'dead', ['report']],
    [{ stop: true }, 'stand-down', []],
    [{ nudged: false }, 'stand-down', []],
  ];
  for (const [over, verdict, acts] of cases) {
    const decision = decide(look({ ...over, waiter: 'gone' }), 30);
    assert.equal(decision.verdict, verdict, JSON.stringify(over));
    assert.deepEqual(decision.acts, acts, JSON.stringify(over));
  }
  assert.deepEqual(decide(look({ waiter: 'gone' }), 0).acts, []);
});

test('a gone waiter and a stale session are both reported in one round (T3929)', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  setRole(f.s, 'assistant', { kind: 'agent', provider: 'claude' }); setWorkspaceSettings(f.s, { assistant: 'assistant' });
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const [boot, ticks] = processIdentity(process.pid).split(':');
  f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity: `${boot}:${BigInt(ticks) + 1n}`, beat: true }));
  const round = () => f.round((s, role, now, locks) => ({ ...lookAt(s, role, now, locks), session: 'stale', tasks: 1 }));
  assert.equal(round()[0].decision.verdict, 'dead');
  round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);
  assert.equal(f.mail('lead', 'recorded process is gone').length, 1);
});

test('enrollment is a human setting, by name, for agent roles only, and is absent when empty', (t) => {
  const f = fixture(t);
  assert.equal('supervised_roles' in workspaceSettings(f.s), false);
  assert.throws(() => f.as('a', () => setWorkspaceSettings(f.s, { supervised_roles: ['b'] })));
  assert.deepEqual(setWorkspaceSettings(f.s, { supervised_roles: ['b', 'a'] }).supervised_roles, ['b', 'a']);
  assert.throws(() => setWorkspaceSettings(f.s, { supervised_roles: ['b', 'b'] }), /different/);
  assert.throws(() => setWorkspaceSettings(f.s, { supervised_roles: ['human'] }), /agent roles only/);
  assert.throws(() => setWorkspaceSettings(f.s, { supervised_roles: ['nobody'] }));
  assert.equal('supervised_roles' in setWorkspaceSettings(f.s, { supervised_roles: [] }), false);
});

test('a round with nobody enrolled looks at nothing and writes nothing but the log', (t) => {
  const f = fixture(t);
  const before = Number(f.s.get('SELECT max(id) n FROM events').n);
  assert.deepEqual(f.round(), []);
  assert.equal(Number(f.s.get('SELECT max(id) n FROM events').n), before);
  assert.deepEqual(f.entries.map((e) => e.event), ['round']);
});

test('proof of death is reported through the chain once a day, never to the subject, and the decision is recorded once', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', supervised_roles: ['b'] });
  f.doing('b', 'Held');
  f.s.run("INSERT INTO sessions(workspace_id,role,provider,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)", f.s.ws, 'b', 'claude', 999999, 'gone', '2026-12-04T09:00:00Z', '2026-12-04T09:00:00Z');
  mock.timers.tick(2 * HOUR);
  const [r] = f.round();
  assert.equal(r.decision.verdict, 'dead');
  assert.equal(f.mail('lead', 'Standing still').length, 1);
  assert.match(f.mail('lead', 'Standing still')[0].body, /b: the recorded process is gone/);
  f.round();
  assert.equal(f.mail('lead', 'Standing still').length, 1, 'told once within a day');
  const decisions = f.s.all("SELECT detail FROM events WHERE entity='supervisor' AND action='decision'");
  assert.equal(decisions.length, 1, 'the same decision is recorded once, not every round');
  assert.ok(f.entries.filter((e) => e.event === 'look').length === 2 && f.entries.filter((e) => e.event === 'decision').length === 2, 'the log has every look and decision');
  assert.ok(f.entries.some((e) => e.event === 'action' && e.act === 'report' && /told lead/.test(e.outcome)));
  assert.ok(f.entries.some((e) => e.event === 'action' && /not told/.test(e.outcome)));
});

test('a report about the first role in the chain goes to the second when the reporter is in no chain', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['lead', 'a'], supervised_roles: ['lead'] });
  f.doing('lead', 'Held');
  f.round(() => look({ role: 'lead', session: 'stale' }));
  assert.equal(f.mail('lead', 'Standing still').length, 0);
  assert.equal(f.mail('a', 'Standing still').length, 1);
});

test('a silent live role is pinged, then reported as unanswered, and a checkpoint is asked once an hour', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', supervised_roles: ['b'] });
  f.doing('b', 'Held');
  const live = (s, role, now, locks) => ({ ...lookAt(s, role, now, locks), session: 'running', silent_enough: true, quiet: false, checkpoint_minutes: 200 });
  f.round(live);
  const ping = f.s.get("SELECT * FROM supervisor_pings WHERE role='b'");
  assert.ok(ping, 'a ping was recorded');
  assert.equal(f.mail('b', 'Please save a checkpoint').length, 1);
  f.round(live);
  assert.equal(f.mail('b', 'Please save a checkpoint').length, 1, 'once an hour');
  assert.equal(f.mail('lead', 'Standing still').length, 0, 'nothing reported while the ping waits');
  mock.timers.tick(3 * 60_000);
  assert.equal(f.round(live)[0].decision.verdict, 'pending', 'a session answers only between turns: not overdue after the ping’s own 2 minutes');
  mock.timers.tick(30 * 60_000);
  const [r] = f.round(live);
  assert.equal(r.decision.verdict, 'unanswered');
  assert.equal(f.mail('lead', 'Standing still').length, 1);
  assert.match(f.mail('lead', 'Standing still')[0].body, /not proof of death/);
});

test('a STOP stands the round down before the look and the action, for the role or the supervisor', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', supervised_roles: ['b'] });
  f.doing('b', 'Held');
  f.as('human', () => requestStop(f.s, ['c']));
  assert.deepEqual(f.round(() => look({ session: 'stale' })), [], 'the supervisor’s own STOP');
  assert.ok(f.entries.some((e) => e.event === 'stand-down'));
  assert.equal(f.mail('lead', 'Standing still').length, 0);
});

test('a STOP on the role itself stands that role down', (t) => {
  const g = fixture(t);
  setWorkspaceSettings(g.s, { nudge_escalate: 'lead', supervised_roles: ['b'] });
  g.doing('b', 'Held');
  g.as('human', () => requestStop(g.s, ['b']));
  const [r] = g.round((s, role, now, locks) => ({ ...lookAt(s, role, now, locks), session: 'stale' }));
  assert.equal(r.decision.verdict, 'stand-down');
  assert.equal(g.mail('lead', 'Standing still').length, 0);
});

test('an error on one role is logged and skips that role only', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_escalate: 'lead', supervised_roles: ['a', 'b'] });
  f.doing('b', 'Held');
  const out = f.round((s, role, now, locks) => { if (role === 'a') throw new Error('unreadable'); return look({ role, session: 'stale' }); });
  assert.deepEqual(out.map((o) => o.role), ['b']);
  assert.ok(f.entries.some((e) => e.event === 'stand-down' && e.role === 'a' && /unreadable/.test(e.error)));
});

test('a rotated copy of a log that had a wider mode is made private (T2977)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'supervisor.log');
  writeFileSync(path, 'x'.repeat(300)); chmodSync(path, 0o644);
  openLog(path, 200)({ event: 'look' });
  assert.equal(statSync(`${path}.1`).mode & 0o777, 0o600);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('the log is JSON lines, capped, with one rotated copy, and is never read back', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'logs', 'supervisor.log'), log = openLog(path, 200);
  for (let i = 0; i < 12; i++) log({ event: 'look', n: i, pad: 'x'.repeat(30) });
  assert.ok(existsSync(`${path}.1`) && !existsSync(`${path}.2`), 'one rotated copy');
  assert.ok(statSync(path).size < 400, 'the live file stays small');
  for (const line of readFileSync(path, 'utf8').trim().split('\n')) assert.ok(JSON.parse(line).ts);
});

test('the log touches nothing before its first entry, follows no link, and a destination stays in the state folder', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'made-late', 'supervisor.log'), log = openLog(path);
  assert.equal(existsSync(join(dir, 'made-late')), false, 'opening makes no folder');
  // A link in the file's place is not followed; what it points at stays as it was.
  mkdirSync(join(dir, 'real'));
  writeFileSync(join(dir, 'victim'), 'keep\n');
  symlinkSync(join(dir, 'victim'), join(dir, 'real', 'supervisor.log'));
  openLog(join(dir, 'real', 'supervisor.log'))({ event: 'x' });
  assert.equal(readFileSync(join(dir, 'victim'), 'utf8'), 'keep\n');
  // A link in the folder's place is refused too.
  symlinkSync(join(dir, 'real'), join(dir, 'linked'));
  openLog(join(dir, 'linked', 'other.log'))({ event: 'x' });
  assert.equal(existsSync(join(dir, 'real', 'other.log')), false);
  log({ event: 'ok' });
  assert.match(readFileSync(path, 'utf8'), /"event":"ok"/);
  // A link higher up, between the state folder and the log, is refused too; and a folder or file made wide is narrowed (T2951).
  const state = join(dir, 'st'), root = join(state, 'sassato'), env = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    mkdirSync(root, { recursive: true, mode: 0o755 });
    writeFileSync(join(root, 'wide.log'), '', { mode: 0o644 });
    openLog(join(root, 'wide.log'))({ event: 'x' });
    assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, 'wide.log')).mode & 0o777, 0o600);
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(root, 'hop'));
    openLog(join(root, 'hop', 'deep', 'x.log'))({ event: 'x' });
    assert.equal(existsSync(join(dir, 'elsewhere', 'deep')), false);
  } finally { if (env === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = env; }
  const folder = join(dir, 'state', 'sassato');
  assert.equal(logDestination(join(folder, 'a.log'), folder), join(folder, 'a.log'));
  for (const bad of [join(dir, 'a.log'), join(folder, '..', 'a.log'), folder]) assert.throws(() => logDestination(bad, folder), /names a file inside/);
});

test('heldLocks reads the kernel table by inode and takes nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-locks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, 'gate.lock'), b = join(dir, 'merge.lock');
  writeFileSync(a, ''); writeFileSync(b, '');
  const proc = join(dir, 'locks');
  writeFileSync(proc, `1: FLOCK  ADVISORY  WRITE 4242 08:01:${statSync(a).ino} 0 EOF\n2: POSIX  ADVISORY  READ  1 08:01:999999999 0 EOF\n`);
  assert.deepEqual(heldLocks([a, b, join(dir, 'missing')], proc), [a]);
  assert.deepEqual(heldLocks([a], join(dir, 'no-such-table')), []);
});

test('the service runs one round with --once, logs start, round and end, and writes only through sassato', async (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['b'] });
  f.s.actor = 'c';
  const path = join(f.dir, 'run.log');
  await runService(f.s, { intervalSeconds: 60, once: true, logPath: path, lockPaths: [] });
  const events = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l).event);
  assert.deepEqual(events.filter((e) => ['start', 'round', 'look', 'decision', 'end'].includes(e)), ['start', 'round', 'look', 'decision', 'end']);
  await assert.rejects(runService(f.s, { intervalSeconds: 5, once: true, logPath: path, lockPaths: [] }), /10 to 3600/);
});

test('the command line parses --supervised and the run flags, and --one-round runs once and writes the log', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-cli-')), db = join(dir, 'state.db'), log = join(dir, 'sassato', 'x.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args, role = '') => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', ...args], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '', XDG_STATE_HOME: dir } });
  assert.equal(run(['init', '--config', fixtureConfig]).status, 0);
  const set = run(['workspace', 'set', '--supervised', 'b,a', '--handover-askers', 'a,c', '--as', 'human']);
  assert.equal(set.status, 0, set.stderr);
  assert.match(run(['workspace', 'settings', '--json']).stdout, /"supervised_roles":\s*\[\s*"b",\s*"a"/);
  assert.deepEqual(JSON.parse(run(['workspace', 'settings', '--json']).stdout).handover_askers, ['a','c']);
  assert.equal(run(['workspace', 'set', '--handover-askers', 'none', '--as', 'human']).status, 0);
  assert.deepEqual(JSON.parse(run(['workspace', 'settings', '--json']).stdout).handover_askers, []);
  const once = run(['supervise', 'run', '--one-round', '--interval', '30', '--log', log, '--locks', join(dir, 'none')], 'c');
  assert.equal(once.status, 0, once.stderr);
  assert.match(readFileSync(log, 'utf8'), /"event":"end","reason":"once"/);
  // T2951: a destination outside the supervisor's state folder is refused before anything is written.
  const elsewhere = join(tmpdir(), `sassato-elsewhere-${process.pid}`, 'x.log');
  const refused = run(['supervise', 'run', '--one-round', '--interval', '30', '--log', elsewhere, '--locks', join(dir, 'none')], 'c');
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /--log names a file inside/);
  assert.equal(existsSync(dirname(elsewhere)), false);
  assert.equal(run(['workspace', 'set', '--supervised', 'none', '--as', 'human']).status, 0);
  assert.doesNotMatch(run(['workspace', 'settings', '--json']).stdout, /supervised_roles/);
});

test('a ping belongs to the current session, and an answered one stops counting after the nudge time', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['b'] });
  f.doing('b', 'Held');
  f.s.run('INSERT INTO sessions(workspace_id,role,provider,pid,process_start,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)', f.s.ws, 'b', 'claude', process.pid, 'x', new Date(Date.now() + 5000).toISOString(), new Date().toISOString());
  const at = (ms) => ({ ...lookAt(f.s, 'b', Date.now() + ms, []) });
  assert.equal(at(0).ping, 'none');
  f.as('c', () => f.s.run('INSERT INTO supervisor_pings(id,workspace_id,role,generation,nonce,requested_at,deadline,acknowledged_at,ping_epoch) VALUES(?,?,?,?,?,?,?,?,?)', 'p1', f.s.ws, 'b', 0, 'n', new Date(Date.now() + 1000).toISOString(), new Date(Date.now() + 121_000).toISOString(), null, 0));
  assert.equal(at(0).ping, 'none', 'a ping from before this session started is not this session’s');
  f.s.run('UPDATE sessions SET started_at=? WHERE role=?', new Date(Date.now() - 900_000).toISOString(), 'b');
  assert.equal(at(0).ping, 'pending');
  assert.equal(at(180_000).ping, 'pending');
  assert.equal(at(31 * 60_000).ping, 'overdue');
  f.s.run('UPDATE supervisor_pings SET acknowledged_at=? WHERE id=?', new Date(Date.now() + 30_000).toISOString(), 'p1');
  assert.equal(at(60_000).ping, 'acknowledged');
  assert.equal(at(32 * 60_000).ping, 'none', 'after the nudge time an answer no longer holds a role silent forever');
});

for (const [label, options, session, acts] of [
  ['ordinary', {}, 'running', []],
  ['needs a reply', { needsReply: true }, 'running', ['ping']],
  ['urgent', { urgent: true }, 'running', ['ping']],
  ['urgent and needs a reply', { urgent: true, needsReply: true }, 'running', ['ping']],
  ['ordinary', {}, 'stale', ['report']],
]) test(`one unread mail (${label}) with a ${session} process`, t => {
  const f = fixture(t);
  f.as('c', () => send(f.s, ['b'], 'An update', options));
  const observed = lookAt(f.s, 'b', Date.now(), []);
  assert.equal(observed.unread, 1);
  assert.equal(observed.ready, acts.includes('ping') ? 1 : 0);
  assert.deepEqual(decide({ ...observed, session, nudged: true, quiet: false, silent_enough: true, checkpoint_minutes: 5 }, 15).acts, acts);
});

test('a spare assignment alone cannot wake a live role but remains visible after process death', t => {
  const f = fixture(t);
  addTask(f.s, { title: 'Later', forRole: 'b', spare: true });
  const observed = lookAt(f.s, 'b', Date.now(), []);
  assert.equal(observed.tasks, 1);
  assert.equal(observed.ready, 0);
  addTask(f.s, { title: 'Now', forRole: 'b' });
  assert.equal(lookAt(f.s, 'b', Date.now(), []).ready, 1);
});

test('the checkpoint request is not ready work, and a human-only task is not either', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['b'] });
  f.as('c', () => send(f.s, ['b'], 'Please save a checkpoint now (sassato checkpoint save): none saved.', { watcher: true }));
  assert.equal(lookAt(f.s, 'b', Date.now(), []).unread, 0);
  f.as('c', () => send(f.s, ['b'], 'A real question'));
  assert.equal(lookAt(f.s, 'b', Date.now(), []).unread, 1);
});

test('a report skips the supervisor’s own role in the chain and a recipient under a STOP', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { nudge_chain: ['c', 'lead', 'a'], supervised_roles: ['b'] });
  f.doing('b', 'Held');
  f.round(() => look({ session: 'stale' }));
  assert.equal(f.mail('lead', 'Standing still').length, 1, 'c is the supervisor, so the report goes to lead');
});

test('a report is not told to a recipient under a STOP', (t) => {
  const g = fixture(t);
  setWorkspaceSettings(g.s, { nudge_chain: ['lead', 'a'], supervised_roles: ['b'] });
  g.doing('b', 'Held');
  g.as('human', () => requestStop(g.s, ['lead']));
  g.round(() => look({ session: 'stale' }));
  assert.equal(g.mail('lead', 'Standing still').length, 0);
});

test('readLog reads the log back: both files, oldest first, by time and role, newest last lines kept (T2425)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-readlog-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'supervisor.log'), now = Date.parse('2026-12-06T12:00:00Z');
  const line = (ts, e) => JSON.stringify({ ts, ...e });
  writeFileSync(path + '.1', line('2026-12-06T08:00:00Z', { event: 'round', roles: ['b'] }) + '\n');
  writeFileSync(path, [line('2026-12-06T10:30:00Z', { event: 'round', roles: ['b', 'c'] }), 'not json', 'null', line('2026-12-06T10:30:01Z', { event: 'look', role: 'b' }), line('2026-12-06T10:30:02Z', { event: 'look', role: 'c' }), line('2026-12-06T11:50:00Z', { event: 'stand-down', role: 'c', reason: 'x' })].join('\n') + '\n');
  assert.deepEqual(readLog(path, {}, now).map((e) => e.ts.slice(11, 19)), ['08:00:00', '10:30:00', '10:30:01', '10:30:02', '11:50:00'], 'both files, oldest first, the broken line skipped');
  assert.equal(readLog(path, { since: '2h' }, now).length, 4, 'a time back');
  assert.equal(readLog(path, { since: '2026-12-06T11:00:00Z' }, now).length, 1, 'a date');
  assert.deepEqual(readLog(path, { role: 'c' }, now).map((e) => e.event), ['round', 'look', 'stand-down'], 'one role: its lines and the rounds that list it');
  assert.deepEqual(readLog(path, { limit: 2 }, now).map((e) => e.ts.slice(11, 19)), ['10:30:02', '11:50:00'], 'exactly the last lines are kept');
  mkdirSync(join(dir, 'bad.log'));
  assert.throws(() => readLog(join(dir, 'bad.log'), {}, now), /cannot be read/, 'an unreadable log is an error, not a short history');
  assert.deepEqual(readLog(join(dir, 'none.log'), {}, now), [], 'no file: nothing');
  assert.throws(() => readLog(path, { since: 'soon' }, now), /--since/);
});

test('readLog counts the lines it leaves out: broken JSON, null, no or bad ts; blank lines are no loss (T2475)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-readlog-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'supervisor.log'), now = Date.parse('2026-12-06T12:00:00Z');
  writeFileSync(path, [JSON.stringify({ ts: '2026-12-06T10:00:00Z', event: 'look' }), 'not json', 'null', JSON.stringify({ event: 'look' }), JSON.stringify({ ts: 'x', event: 'look' }), JSON.stringify({ ts: { toString: null } }), '\r', ''].join('\n') + '\n');
  const skipped = { count: 0 };
  assert.equal(readLog(path, { skipped }, now).length, 1);
  assert.equal(skipped.count, 5);
  const older = { count: 0 };
  readLog(path, { since: '1h', skipped: older }, now);
  assert.equal(older.count, 5, 'a line before --since is not a skipped one');
});

import { acknowledgeSupervisorPing, PING_DEADLINE_MS } from '../dist/supervisor-monitor.js';
import { currentPing } from '../dist/supervisor-notices.js';

test('two sleeps renew the response window twice, then genuine silence counts', t => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  f.doing('b', 'Held');
  const io = { ...f.io((...args) => ({ ...lookAt(...args), session: 'running', silent_enough: true,
    quiet: false, checkpoint_minutes: 5, stalled_task: null })), clock: { previous: Date.now(), interval: 60000 } };
  const round = () => f.as('c', () => runRound(f.s, Date.now(), io))[0].decision.verdict;
  assert.equal(round(), 'nudge');
  for (let i = 0; i < 2; i++) {
    const old = currentPing(f.s, 'b');
    mock.timers.tick(HOUR);
    assert.equal(round(), 'nudge');
    const fresh = currentPing(f.s, 'b');
    assert.notEqual(fresh.nonce, old.nonce);
    assert.equal(Date.parse(fresh.deadline), Date.now() + PING_DEADLINE_MS);
    assert.throws(() => f.as('b', () => acknowledgeSupervisorPing(f.s, old.nonce, 0)), /superseded/);
    mock.timers.tick(60000);
    assert.equal(round(), 'pending');
    assert.equal(currentPing(f.s, 'b').nonce, fresh.nonce);
  }
  for (let i = 0; i < 30; i++) { mock.timers.tick(60000); round(); }
  assert.equal(round(), 'unanswered');
  assert.equal(f.s.get('SELECT count(*) n FROM supervisor_pings').n, 3);
  f.s.run("UPDATE tasks SET owner='a' WHERE owner='b'");
  mock.timers.tick(HOUR);
  assert.equal(round(), 'ok');
  assert.equal(currentPing(f.s, 'b'), undefined);
});

test('a role stopped across sleep gets its own fresh window on resume (T4097)', t => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['a', 'b'], nudge_escalate: 'lead' });
  for (const role of ['a','b']) f.doing(role, 'Held by ' + role);
  const io = { ...f.io((...args) => ({ ...lookAt(...args), session: 'running', silent_enough: true,
    quiet: false, checkpoint_minutes: 5, stalled_task: null })), clock: { previous: Date.now(), interval: 60000 } };
  const round = () => Object.fromEntries(f.as('c', () => runRound(f.s, Date.now(), io)).map(r => [r.role, r.decision.verdict]));
  assert.deepEqual(round(), { a: 'nudge', b: 'nudge' });
  const old = currentPing(f.s, 'b'), other = currentPing(f.s, 'a');
  requestStop(f.s, ['b']);
  mock.timers.tick(HOUR);
  assert.deepEqual(round(), { a: 'nudge', b: 'stand-down' });
  const renewed = currentPing(f.s, 'a');
  assert.notEqual(renewed.id, other.id);
  mock.timers.tick(60000);
  assert.equal(round().a, 'pending');
  assert.equal(currentPing(f.s, 'b').id, old.id);
  resumeWork(f.s, ['b']);
  assert.equal(round().b, 'nudge');
  const fresh = currentPing(f.s, 'b');
  assert.notEqual(fresh.id, old.id);
  assert.equal(Date.parse(fresh.deadline), Date.now() + PING_DEADLINE_MS);
  assert.equal(currentPing(f.s, 'a').id, renewed.id);
  assert.throws(() => f.as('b', () => acknowledgeSupervisorPing(f.s, old.nonce, 0)), /superseded/);
  for (let i = 0; i < 30; i++) { mock.timers.tick(60000); round(); }
  assert.equal(round().b, 'unanswered');
  requestStop(f.s, ['b']);
  mock.timers.tick(HOUR);
  round();
  f.s.run("UPDATE tasks SET owner='a' WHERE owner='b'");
  resumeWork(f.s, ['b']);
  assert.equal(round().b, 'ok');
  assert.equal(currentPing(f.s, 'b'), undefined);
});

test('a simulated install: a waiter gone after a newer build armed is held one round and its re-arm sends no urgent mail (T4192)', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  setRole(f.s, 'assistant', { kind: 'agent', provider: 'claude' }); setWorkspaceSettings(f.s, { assistant: 'assistant' });
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const current = processIdentity(process.pid), [boot, ticks] = current.split(':'), dead = `${boot}:${BigInt(ticks) + 1n}`;
  const arm = (role, identity, build) => f.as(role, () => f.s.event('waiter', role, 'armed', { pid: process.pid, identity, beat: true, build }));
  const urgent = () => f.as('assistant', () => inbox(f.s, { peek: true })).filter((m) => m.body.includes('waiter gone'));
  // b's waiter of the old build ended with the install; another role has already armed on the new build.
  arm('b', dead, 'old-build');
  arm('a', current, 'new-build');
  f.round();
  assert.equal(urgent().length, 0, 'the first round only marks the loss');
  assert.equal(f.s.all("SELECT 1 FROM events WHERE entity='supervisor' AND action='waiter-gone-held'").length, 1);
  // b re-arms within the minute, on the new build: nothing to tell, ever.
  arm('b', current, 'new-build');
  f.round();
  f.round();
  assert.equal(urgent().length, 0);
  // A waiter of the same build that is lost is told at once, as before.
  arm('b', dead, 'new-build');
  f.round();
  assert.equal(urgent().length, 1);
});

test('a waiter of an old build still gone a round later is told once (T4192)', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  setRole(f.s, 'assistant', { kind: 'agent', provider: 'claude' }); setWorkspaceSettings(f.s, { assistant: 'assistant' });
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const current = processIdentity(process.pid), [boot, ticks] = current.split(':');
  f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity: `${boot}:${BigInt(ticks) + 1n}`, beat: true, build: 'old-build' }));
  f.as('a', () => f.s.event('waiter', 'a', 'armed', { pid: process.pid, identity: current, beat: true, build: 'new-build' }));
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 0);
  f.round();
  f.round();
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);
});

test('a retired role raises no alarm for its dead session or its last waiter, until it starts again (T4192)', { skip: process.platform !== 'linux' }, (t) => {
  const f = fixture(t);
  setRole(f.s, 'assistant', { kind: 'agent', provider: 'claude' }); setWorkspaceSettings(f.s, { assistant: 'assistant' });
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  const current = processIdentity(process.pid), [boot, ticks] = current.split(':');
  f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity: `${boot}:${BigInt(ticks) + 1n}`, beat: true }));
  f.as('human', () => f.s.event('supervisor-replace', 'b', 'retired', { reason: 'ended on purpose' }));
  const stale = (s, role, now, locks) => ({ ...lookAt(s, role, now, locks), session: 'stale', tasks: 1 });
  assert.equal(lookAt(f.s, 'b', Date.now(), []).retired, true);
  const [first] = f.round(stale);
  assert.equal(first.decision.verdict, 'stand-down');
  mock.timers.tick(25 * HOUR);
  f.round(stale);
  assert.equal(f.mail('assistant', 'waiter gone').length, 0);
  assert.equal(f.mail('lead', 'recorded process is gone').length, 0);
  // A new waiter of the role after the retirement is a new start: alarms count again.
  f.as('b', () => f.s.event('waiter', 'b', 'armed', { pid: process.pid, identity: `${boot}:${BigInt(ticks) + 2n}`, beat: true }));
  assert.equal(lookAt(f.s, 'b', Date.now(), []).retired, undefined);
  f.round(stale);
  assert.equal(f.mail('assistant', 'waiter gone').length, 1);
  assert.equal(f.mail('lead', 'recorded process is gone').length, 1);
});

test('a session registered for a retired role ends its retirement: a later death is reported (T4192)', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { supervised_roles: ['b'], nudge_escalate: 'lead' });
  f.as('human', () => f.s.event('supervisor-replace', 'b', 'retired', { reason: 'ended on purpose' }));
  assert.equal(lookAt(f.s, 'b', Date.now(), []).retired, true);
  // The real registration: coordination's session start writes 'registered' with the role in its detail.
  f.as('b', () => registerSession(f.s, { provider: 'claude', external_id: 'conversation-after' }));
  assert.ok(f.s.get("SELECT 1 FROM events WHERE entity='session' AND action='registered' AND json_extract(detail,'$.role')='b'"));
  assert.equal(lookAt(f.s, 'b', Date.now(), []).retired, undefined);
  const stale = (s, role, now, locks) => ({ ...lookAt(s, role, now, locks), session: 'stale', tasks: 1 });
  assert.equal(f.round(stale)[0].decision.verdict, 'dead');
  assert.equal(f.mail('lead', 'recorded process is gone').length, 1);
});

test('decide: a retired look stands down before any session verdict (T4192)', () => {
  assert.deepEqual(decide(look({ retired: true, session: 'stale', waiter: 'gone' }), 15), { verdict: 'stand-down', reason: 'the role was retired and nothing of it has started since', acts: [] });
});
