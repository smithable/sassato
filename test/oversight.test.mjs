// T6239: one read over planning, places, usage and effort. Made-up records, readings and machines; no provider runs.
import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { processIdentity, send, setRole } from '../dist/coordination.js';
import { registerCheckout } from '../dist/checkouts.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { setHold } from '../dist/install-hold.js';
import { oversight, renderOversight } from '../dist/oversight.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { recordEffort } from '../dist/task-effort.js';
import { addTask, doneTask, noteTask, takeTask } from '../dist/tasks.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { proposalRound } from '../dist/worker-proposal.js';
import { parseWorkers } from '../dist/workers.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const OPUS = 'claude-opus-5-6', SOL = 'gpt-6.2-sol', MINUTE = 60_000, HOUR = 60 * MINUTE;
process.env.SASSATO_JOB_CORES = '16';
const ROOM = { load: 1, mem: 32_000 };
const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
const iso = (ms) => new Date(ms).toISOString();

function fixture(t, { workers = `${OPUS}=2,${SOL}=1` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-oversight-')), db = join(dir, 'state.db'), now = Date.now();
  const s = new Store(db, 'human', { create: true });
  for (const name of ['team', 'other']) initWorkspace(s, name, fixtureConfig);
  s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const names = ['opus-1', 'opus-2', 'sol-1'];
  for (const role of [...names, 'hassist', 'planner', 'numbers']) setRole(s, role, role === 'sol-1' ? { kind: 'agent', provider: 'codex', model: SOL } : { kind: 'agent', provider: 'claude', model: OPUS, reasoning_effort: 'high' });
  const settings = (patch) => setWorkspaceSettings(s, { ...workspaceSettings(s), ...patch });
  settings({ orchestrator: 'planner', supervised_roles: names, replace_roles: names, actuate_roles: names, real_roles: names, workers_names: names, workers_setters: ['numbers'], ...(workers ? { workers: parseWorkers(workers) } : {}) });
  const controller = randomUUID();
  setSupervisorPolicy(s, { version: 1, controller_id: controller, controller_role: 'lead', worker_roles: names, repository_ids: [], controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: 3 });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, 'c.lock'), null, null, iso(now));
  /** A folder to start in for each name, without which none is free. */
  const folders = () => { for (const role of names) { const repo = join(dir, `repo-${role}`); spawnSync('git', ['init', '-q', repo]); s.event('supervisor-replace', role, 'retired', { reason: 'test', worker_id: `old-${role}`, generation: 1, checkout_id: registerCheckout(s, repo).checkout_id }); } };
  const live = (role, task) => {
    const id = `w-${role}`;
    s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
      VALUES(?,?,?,?,1,?,'running',?,?,?,?,?,?)`, id, s.ws, role, controller, '0'.repeat(64), role === 'sol-1' ? 'codex' : 'claude', process.pid, processIdentity(process.pid), '0'.repeat(64), iso(now),
    JSON.stringify({ evidence_kind: 'supervised', task_id: task, configuration: { model: role === 'sol-1' ? SOL : OPUS, argv_template: [] } }));
    return { worker_id: id, generation: 1 };
  };
  const use = (provider, at, short, weekly) => {
    const windows = {};
    for (const [window, used, reset] of [['short', short, now + 4 * HOUR], ['weekly', weekly, now + 72 * HOUR]]) if (used !== undefined) windows[window] = { provider, window, used_percent: used, resets_at: reset / 1000, read_at: iso(at), source: 'fixture' };
    as('lead', () => keepUsageSample(s, { provider, at, windows }, at));
  };
  const planned = { needs: 'tier-1', effort: 'high', expectedActiveMinutes: 60, expectedMachineDemand: 'light' };
  const task = (title, more = {}, by = 'planner') => as(by, () => addTask(s, { title, ...more }).id);
  const look = (at = now, by = 'hassist', more = {}) => as(by, () => oversight(s, { now: at, room: ROOM, ...more }));
  const run = (args, actor, workspace = 'team') => spawnSync(process.execPath, [cli, ...args, '--db', db, '--workspace', workspace, '--as', actor], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
  return { s, dir, db, as, settings, folders, live, use, planned, task, look, run, now };
}
const provider = (r, name) => r.usage.find((u) => u.provider === name);
const windowOf = (r, name, window) => provider(r, name).windows.find((w) => w.window === window);
const model = (r, name) => r.places.models.find((m) => m.model === name);

test('tasks lacking a tier, an effort, minutes or a demand are listed, ready ones first', (t) => {
  const f = fixture(t);
  const full = f.task('Planned in full', f.planned), bare = f.task('Nothing said', { priority: 85 }), parked = f.task('Parked', { ...f.planned, expectedActiveMinutes: undefined, priority: 89 });
  f.as('planner', () => f.s.run("UPDATE tasks SET status='blocked' WHERE id=?", Number(parked.slice(1))));
  const heavy = f.task('Heavy says its demand', { ...f.planned, expectedMachineDemand: undefined, heavy: true });
  f.task('A human does it', { humanOnly: true }); f.task('When there is time', { spare: true }); f.task('Feedback (issue): not work yet');
  const { planning } = f.look();
  assert.deepEqual(planning.tasks.map((x) => [x.task, x.status, x.lacks]), [[bare, 'ready', ['tier', 'effort', 'minutes', 'demand']], [parked, 'blocked', ['minutes']]]);
  assert.deepEqual([planning.looked_at, planning.incomplete, planning.ready_incomplete, planning.missing], [4, 2, 1, { tier: 1, effort: 1, minutes: 2, demand: 1 }]);
  assert.ok(![full, heavy].some((id) => planning.tasks.some((x) => x.task === id)));
  const one = f.look(f.now, 'hassist', { limit: 1 }).planning;
  assert.deepEqual([one.tasks.length, one.omitted, one.incomplete], [1, 1, 2]);
});

test('an estimate is compared with what was measured, as it stood when the work began', (t) => {
  const f = fixture(t), id = f.task('Took longer', { ...f.planned, needs: 'tier-2', effort: 'medium' }), number = Number(id.slice(1)), unmeasured = f.task('Never begun', f.planned), none = f.task('No estimate');
  f.as('opus-1', () => { takeTask(f.s, id); f.s.run('UPDATE tasks SET expected_active_minutes=200 WHERE id=?', number); });
  f.s.run('UPDATE task_runtime_attempts SET started_at=? WHERE task_id=?', iso(Date.now() - 90 * MINUTE), number);
  f.as('opus-1', () => doneTask(f.s, id));
  f.s.run('UPDATE task_runtime_attempts SET active_ms=? WHERE task_id=?', 90 * MINUTE, number);
  for (const other of [unmeasured, none]) f.s.run("UPDATE tasks SET status='done',completed_at=? WHERE id=?", iso(f.now - HOUR), Number(other.slice(1)));
  const { estimates } = f.look(Date.now() + MINUTE);
  assert.deepEqual([estimates.finished, estimates.estimated, estimates.measured, estimates.expected_minutes, estimates.actual_minutes], [3, 2, 1, 60, 90]);
  assert.deepEqual(estimates.tasks.map((x) => [x.task, x.expected_minutes, x.actual_minutes, x.ratio, x.expected_demand]), [[id, 60, 90, 1.5, 'light'], [unmeasured, 60, null, null, 'light']]);
  assert.equal(estimates.tasks[1].load_at_finish, null);
  assert.match(renderOversight(f.look(Date.now() + MINUTE)), new RegExp(`${unmeasured}: expected 60 min, took unknown; demand light, at its end load unknown and unknown MiB free`));
  assert.equal(f.look(f.now + 8 * 24 * HOUR).estimates.finished, 0, 'a week back and no further');
});

test('a free place beside ready work is shown with the reason it is empty', (t) => {
  const f = fixture(t), id = f.task('Ready for a top model', f.planned), sol = f.task('For Sol', { ...f.planned, needs: 'tier-2', effort: 'medium' });
  assert.match(model(f.look(), OPUS).work.find((x) => x.task === id).reason, /no free name: no checkout is known for opus-1/);
  f.folders();
  const high = f.look(f.now, 'hassist', { room: { load: 99, mem: 32_000 } }), opus = model(high, OPUS);
  assert.deepEqual([opus.number, opus.taken, opus.free], [2, 0, 2]);
  const work = opus.work.find((x) => x.task === id);
  assert.equal(work.setting, 'wait'); assert.match(work.reason, /the load is high/);
  assert.ok(model(high, SOL).work.some((x) => x.task === sol)); assert.ok(!model(high, SOL).work.some((x) => x.task === id), 'work it may not do is not held against it');
  assert.match(renderOversight(high), /Empty while work they may do is ready:\n {2}claude-opus-5-6, 2 free, \d ready:/);
  assert.match(model(f.look(), OPUS).work.find((x) => x.task === id).setting, /^start claude-opus-5-6 as opus-1/, 'with room it is the next to start');
  f.live('opus-1', id); f.live('opus-2', id);
  const full = model(f.look(), OPUS);
  assert.deepEqual([full.free, full.ready, full.work], [0, null, []]);
});

test('a worker that holds no work is shown with what the setting would do with it', (t) => {
  const f = fixture(t), done = f.task('Finished', f.planned);
  f.live('opus-1', done); f.s.run("UPDATE tasks SET status='done',completed_at=? WHERE id=?", iso(f.now), Number(done.slice(1)));
  const [idle] = f.look().places.idle;
  assert.equal(idle.role, 'opus-1'); assert.equal(idle.setting, 'retire'); assert.match(renderOversight(f.look()), /opus-1 holds no work: retire/);
});

test('usage says what lasts, what is off its pace, what is old and what was never read', (t) => {
  const f = fixture(t), nothing = f.look();
  for (const name of ['claude', 'codex']) for (const window of ['short', 'weekly']) assert.deepEqual([windowOf(nothing, name, window).pace, windowOf(nothing, name, window).why, windowOf(nothing, name, window).read_at], ['unknown', 'missing window', null]);
  assert.match(renderOversight(nothing), /claude unknown: short pace unknown \(missing window; last read never\)/);
  f.use('claude', f.now - HOUR, 20, 50); f.use('claude', f.now, 60, 50.1); f.use('codex', f.now, 10, undefined);
  const r = f.look(), short = windowOf(r, 'claude', 'short');
  assert.deepEqual([short.pace, short.points_per_hour, short.runs_out_at, short.left_percent], ['off', 40, iso(f.now + HOUR), 40]);
  assert.equal(windowOf(r, 'claude', 'weekly').pace, 'lasts');
  assert.deepEqual([windowOf(r, 'codex', 'short').pace, windowOf(r, 'codex', 'short').why], ['unknown', 'its readings do not span half an hour yet']);
  assert.match(renderOversight(r), /short 40% left until .*OFF PACE at 40 points an hour/);
  const late = f.look(f.now + 20 * MINUTE), old = windowOf(late, 'claude', 'short');
  assert.deepEqual([old.pace, old.why, old.left_percent, old.read_at], ['unknown', 'stale reading', null, iso(f.now)]);
  assert.equal(windowOf(f.look(f.now + 5 * HOUR), 'claude', 'short').why, 'window reset since reading');
  f.use('claude', f.now + MINUTE, 100, 50.1);
  const out = f.look(f.now + MINUTE);
  assert.equal(windowOf(out, 'claude', 'short').pace, 'out'); assert.equal(provider(out, 'claude').state, 'out');
});

test('the proposed numbers are the supervisor\'s own, and none is said when there is none', (t) => {
  const f = fixture(t);
  assert.equal(f.look().proposal.none, 'the supervisor has made none yet');
  const made = f.as('lead', () => proposalRound(f.s, f.now, () => {}, ROOM));
  assert.deepEqual(f.look(f.now + MINUTE).proposal.numbers.map((n) => [n.model, n.proposed]), made.numbers.map((n) => [n.model, n.proposed]));
  assert.match(f.look(f.now + HOUR).proposal.none, /ended at/);
});

test('the last decision and the last planning are named, and a quiet supervisor is said to be', (t) => {
  const f = fixture(t), empty = f.look();
  assert.deepEqual([empty.supervisor.role, empty.supervisor.last_decision, empty.supervisor.quiet, empty.orchestrator.last_planning], ['lead', null, null, null]);
  const id = f.task('Planned', f.planned);
  f.task('Added by another', {}, 'hassist');
  f.as('lead', () => f.s.event('supervisor-start', 'opus-1', 'refused', { request: 1, reason: 'no place is free' }));
  const r = f.look(Date.now());
  assert.deepEqual([r.orchestrator.role, r.orchestrator.last_planning.about, r.orchestrator.last_planning.what], ['planner', id, 'created']);
  assert.deepEqual([r.supervisor.last_decision.about, r.supervisor.last_decision.what, r.supervisor.last_decision.reason, r.supervisor.quiet], ['opus-1', 'supervisor-start refused', 'no place is free', false]);
  const later = f.look(Date.now() + HOUR);
  assert.equal(later.supervisor.quiet, true); assert.match(renderOversight(later), /Last sign of it 60 min ago, longer than a running supervisor is quiet/);
});

test('the effort a worker runs at is compared with its task\'s, and unknown where none is recorded', (t) => {
  const f = fixture(t), rows = [['opus-1', 'medium', { ...f.planned, needs: 'tier-2' }, 'below'], ['opus-2', undefined, f.planned, 'unknown'], ['sol-1', 'high', { ...f.planned, needs: 'tier-2' }, 'as recommended']];
  for (const [role, effort, plan] of rows) {
    const id = f.task(`Done by ${role}`, plan), at = f.live(role, id);
    f.s.run("UPDATE tasks SET status='doing',owner=?,lease_until=? WHERE id=?", role, iso(f.now + HOUR), Number(id.slice(1)));
    if (effort) f.as('lead', () => recordEffort(f.s, role, at, { effort, source: 'fixture' }));
  }
  assert.deepEqual(f.look().effort.map((x) => [x.role, x.running, x.recommended, x.compared]), rows.map(([role, effort, , compared]) => [role, effort ?? null, 'high', compared]));
  f.s.run("UPDATE tasks SET must_effort='high' WHERE owner='opus-1'");
  assert.equal(f.look().effort[0].compared, 'below the least it must have');
});

test('while the supervisor is stopped, held or cannot be read nothing is said to be decided', (t) => {
  const f = fixture(t); f.task('Ready', f.planned);
  assert.equal(f.look().paused, null);
  requestStop(f.s, ['lead']);
  const stopped = f.look();
  assert.deepEqual([stopped.paused, stopped.stopped_roles, stopped.places.unknown, stopped.proposal.none], ['a STOP covers the supervisor', ['lead'], 'a STOP covers the supervisor', 'a STOP covers the supervisor']);
  assert.ok(stopped.places.models.every((m) => m.ready === null && !m.work.length)); assert.equal(stopped.planning.looked_at, 1);
  assert.match(renderOversight(stopped), /Paused: a STOP covers the supervisor\. STOP asked of lead\./);
  resumeWork(f.s, ['lead']);
  requestStop(f.s, ['hassist']);
  assert.deepEqual([f.look().paused, f.look().places.unknown], [null, 'a STOP covers hassist']);
  resumeWork(f.s, ['hassist']);
  setHold(f.s, 'install', 'a new build is put in');
  assert.match(f.look().paused, /a new build is put in/);
});

test('a stop file that cannot be read pauses, and no number or policy leaves the rest readable', (t) => {
  const f = fixture(t); mkdirSync(join(f.dir, 'files'));
  f.settings({ stop_file: join(f.dir, 'state.db', 'stop') });
  assert.equal(f.look().paused, 'whether a STOP stands cannot be read');
  const bare = new Store(f.db, 'human'); bare.use('other');
  try {
    const r = oversight(bare, { now: f.now, room: ROOM });
    assert.deepEqual([r.supervisor.role, r.supervisor.last_sign, r.orchestrator.role, r.places.unknown, r.places.models], [null, null, null, 'no number is set (workers set)', []]);
    assert.match(renderOversight(r), /Supervisor: unknown \(no policy is set\)\.\nOrchestrator: unknown \(none is set\)\./);
  } finally { bare.close(); }
});

test('it is read by a human, a coordinator or a role that sets the numbers, of this workspace alone, and writes nothing', (t) => {
  const f = fixture(t), secret = 'k-SECRET-5f1c', id = f.task('Planned', { body: `The key is ${secret}` });
  f.as('planner', () => { noteTask(f.s, id, `A note with ${secret}`); send(f.s, ['hassist'], `A mail with ${secret}`, {}); });
  const other = new Store(f.db, 'human'); other.use('other');
  try { addTask(other, { title: 'Only in the other workspace' }); } finally { other.close(); }
  const before = f.s.get('SELECT max(id) id FROM events').id, unread = f.s.get("SELECT count(*) n FROM receipts WHERE state='unread'").n;
  for (const actor of ['human', 'hassist', 'planner', 'numbers']) {
    const text = f.run(['oversight'], actor), json = f.run(['oversight', '--json'], actor);
    assert.equal(text.status, 0, text.stderr); assert.match(text.stdout, /^Oversight of team at .*\nPaused: no\./);
    assert.equal(JSON.parse(json.stdout).workspace, 'team');
    for (const out of [text.stdout, json.stdout]) { assert.ok(out.includes(id)); assert.ok(!out.includes(secret)); assert.ok(!out.includes('Only in the other workspace')); }
  }
  for (const actor of ['opus-1', 'lead']) { const no = f.run(['oversight'], actor); assert.equal(no.status, 3); assert.match(no.stderr, /Only a human, a coordinator or a role in workers_setters/); assert.equal(no.stdout, ''); }
  // hassist, planner and numbers are roles of this workspace only.
  const across = f.run(['oversight'], 'hassist', 'other');
  assert.notEqual(across.status, 0); assert.equal(across.stdout, '');
  assert.deepEqual([f.s.get('SELECT max(id) id FROM events').id, f.s.get("SELECT count(*) n FROM receipts WHERE state='unread'").n], [before, unread]);
});
