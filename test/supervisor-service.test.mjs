import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { inbox, send } from '../dist/coordination.js';
import { addTask, takeTask, noteTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { CHECKPOINT_ASK_MINUTES, decide, heldLocks, lookAt, openLog, runRound, runService } from '../dist/supervisor-service.js';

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
const base = { role: 'b', at: '2026-12-04T10:00:00.000Z', session: 'running', pid: 1, waiter: 'armed', last_write: null, checkpoint_minutes: 5, tasks: 1, unread: 0, jobs: 0, ping: 'none', stop: false, quiet: false, silent_enough: true, locks: [] };
const look = (over) => ({ ...base, ...over });

test('decide: every verdict has its row, and a live process that is silent is never dead', () => {
  const cases = [
    [{ stop: true }, 'stand-down', []],
    [{ tasks: 0, unread: 0 }, 'ok', []],
    [{ session: 'stale' }, 'dead', ['report']],
    [{ session: 'ended' }, 'dead', ['report']],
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

test('a report about the first role in the chain goes to the next, never to itself', (t) => {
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

test('the log is JSON lines, capped, with one rotated copy, and is never read back', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-supervisor-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'logs', 'supervisor.log'), log = openLog(path, 200);
  for (let i = 0; i < 12; i++) log({ event: 'look', n: i, pad: 'x'.repeat(30) });
  assert.ok(existsSync(`${path}.1`) && !existsSync(`${path}.2`), 'one rotated copy');
  assert.ok(statSync(path).size < 400, 'the live file stays small');
  for (const line of readFileSync(path, 'utf8').trim().split('\n')) assert.ok(JSON.parse(line).ts);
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
