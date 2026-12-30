import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { inbox, processIdentity, setRole } from '../dist/coordination.js';
import { addTask, blockTask, takeTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { registerCheckout } from '../dist/checkouts.js';
import { placementRound, PLACEMENT } from '../dist/supervisor-placement.js';
import { idleBlocker, idleAlreadyAsked, IDLE_RETRY_MS } from '../dist/supervisor-idle.js';
import { offerSameFiles, startNext, assertFinishStart, returnPicked } from '../dist/supervisor-next.js';
import { openStart } from '../dist/supervisor-start.js';
import { offeredTask, pick, placementWarning } from '../dist/pick.js';

// T4227: the placement step, in synthetic rounds. Workers are managed records whose recorded process is this test's own,
// so they count as live; nothing is launched and no provider runs.
const OPUS = { kind: 'agent', provider: 'claude', model: 'claude-opus-5-5' }, SONNET = { kind: 'agent', provider: 'claude', model: 'claude-sonnet-5-5' };
function fixture(t, { placement = ['a', 'b', 'c'], start = [], maximum = 3 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-placement-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  setRole(s, 'a', OPUS); setRole(s, 'b', OPUS); setRole(s, 'c', SONNET);
  const roles = ['a', 'b', 'c'];
  setWorkspaceSettings(s, { supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles, finish_roles: roles, placement_roles: placement, placement_start_roles: start });
  const repo = join(dir, 'repo'); spawnSync('git', ['init', '-q', repo]);
  const checkout = registerCheckout(s, repo).checkout_id;
  const controller = randomUUID();
  setSupervisorPolicy(s, { version: 1, controller_id: controller, controller_role: 'lead', worker_roles: roles, repository_ids: [], controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: maximum });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, 'c.lock'), null, null, new Date().toISOString());
  const live = (role, launch = 'T1', born = new Date(Date.now() - 3_600_000).toISOString()) => s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
    VALUES(?,?,?,?,1,?,'running','claude',?,?,?,?,?)`, `w-${role}`, s.ws, role, controller, '0'.repeat(64), process.pid, processIdentity(process.pid), '0'.repeat(64), new Date().toISOString(), JSON.stringify({ evidence_kind: 'supervised', task_id: launch }))
    && s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at) VALUES(?,?,1,?,'complete','{}',?,?)`,
      `tr-${role}`, `w-${role}`, `k-${role}`, born, born);
  // A role that worked before and was retired: its checkout is known for a fresh start.
  const retired = (role) => as('human', () => s.event('supervisor-replace', role, 'retired', { reason: 'finished', checkout_id: checkout }));
  const task = (title, more = {}) => as('human', () => addTask(s, { title, needs: 'opus', ...more })).id;
  const doing = (role, title, area) => { const id = task(title, { area }); as(role, () => takeTask(s, id)); return id; };
  const done = (role, title, area) => { const id = doing(role, title, area); s.run("UPDATE tasks SET status='done' WHERE id=?", Number(id.slice(1))); return id; };
  const log = [];
  const round = (room = { load: 0, mem: 64_000 }, now = Date.now()) => as('lead', () => placementRound(s, { log: (e) => log.push(e), room, now }));
  const events = (action) => s.all(`SELECT entity_id,detail FROM events WHERE entity='${PLACEMENT}'${action ? ` AND action='${action}'` : ''} ORDER BY id`).map((e) => ({ task: e.entity_id, ...JSON.parse(e.detail) }));
  const worker = (role) => s.get('SELECT * FROM managed_workers WHERE role=?', role);
  return { s, as, live, retired, task, doing, done, round, events, log, worker, checkout };
}

test('an empty placement_roles writes nothing at all, and the legacy offer and pick stay as they are (T4227)', (t) => {
  const f = fixture(t, { placement: [] });
  f.live('a'); f.task('Ready', { area: 'studio' });
  const before = f.s.get('SELECT max(id) id FROM events').id;
  assert.deepEqual(f.round(), []);
  assert.equal(f.s.get('SELECT max(id) id FROM events').id, before);
});

test('a busy worker with context gets the task queued after its current one; an idle unrelated one gets nothing and is idle (T4227)', (t) => {
  const f = fixture(t);
  const current = f.doing('a', 'Current', 'studio');
  f.live('a'); f.live('b');
  const next = f.task('Next', { area: 'studio' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'queued-next');
  assert.equal(placed.role, 'a');
  assert.equal(placed.evidence.task, current);
  assert.equal(f.s.task(next).owner, 'a');
  assert.equal(f.s.task(next).status, 'open');
  assert.equal(f.s.task(current).status, 'doing', 'the current work is not replaced');
  assert.ok(f.as('a', () => inbox(f.s, { peek: true })).some((m) => m.body.includes(`queued ${next}`)));
  // b holds nothing: with the launch task not needed for a placement role it is idle, and the round says nothing of it.
  assert.equal(idleBlocker(f.s, f.worker('b')), undefined);
  // A second round finds nothing new: the task is a's now.
  assert.deepEqual(f.round(), []);
  assert.equal(f.events('queued-next').length, 1);
});

test('context held by a role of the wrong model does not win the task; the right model starts fresh where allowed (T4227)', (t) => {
  const f = fixture(t, { start: ['b'] });
  f.done('c', 'Sonnet work', 'studio'); f.live('c');
  f.live('a');
  f.retired('b');
  const id = f.task('Opus work', { area: 'studio' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'fresh-start', JSON.stringify(f.log));
  assert.equal(placed.role, 'b', 'a and b fit alike; a has no context, b is absent and may start: the name order says b only after a is passed over');
  assert.equal(f.s.task(id).owner, 'b');
  const asked = openStart(f.s, 'b');
  assert.equal(asked.by, 'placement'); assert.equal(asked.task, id); assert.equal(asked.checkout, f.checkout);
  assert.equal(placed.request, asked.id);
  assert.doesNotThrow(() => f.as('lead', () => assertFinishStart(f.s, 'b', asked)));
});

test('with no context and no start allowed the task waits, saying there is no resume path, once per version and reason (T4227)', (t) => {
  const f = fixture(t);
  f.live('a');
  f.retired('b');
  const id = f.task('Fresh only', { area: 'spec' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'waiting');
  assert.match(placed.reason, /no supported resume path/);
  assert.match(placed.reason, /a fresh start of a is not allowed/);
  assert.match(placed.reason, /a fresh start of b is not allowed/);
  assert.equal(f.s.task(id).owner, null);
  f.round(); f.round();
  assert.equal(f.events('waiting').length, 1, 'said once');
});

test('a round with nothing new to say opens no transaction and reads what a worker touched once for all tasks (T5100)', (t) => {
  const f = fixture(t);
  f.doing('a', 'Current', 'studio'); f.live('a');
  for (const n of [1, 2, 3, 4]) f.task(`Unrelated ${n}`, { area: 'docs' });
  assert.equal(f.round().length, 4);
  let writes = 0, reads = 0;
  const tx = f.s.tx.bind(f.s), all = f.s.all.bind(f.s);
  f.s.tx = (fn) => { writes += 1; return tx(fn); };
  f.s.all = (sql, ...p) => { if (sql.includes('max(e.created_at) at FROM tasks t JOIN events e')) reads += 1; return all(sql, ...p); };
  assert.deepEqual(f.round(), []);
  assert.deepEqual([writes, reads], [0, 1]);
  // What the round remembers ends with it: work that gives context since is seen by the next.
  const next = f.task('Related', { area: 'studio' });
  assert.deepEqual(f.round().map((p) => [p.task, p.outcome, p.role]), [[next, 'queued-next', 'a']]);
});

test('stale context, over eight hours, is no context (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Old work', 'studio');
  f.live('a');
  f.task('New in x', { area: 'studio' });
  const [placed] = f.round(undefined, Date.now() + 9 * 3_600_000);
  assert.equal(placed.outcome, 'waiting');
});

test('two ready tasks in one area: the idle worker with context gets one, the other waits (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.live('a');
  const first = f.task('First', { area: 'studio', priority: 60 }), second = f.task('Second', { area: 'studio', priority: 50 });
  const placed = f.round();
  assert.deepEqual(placed.map((p) => [p.task, p.outcome]), [[first, 'assigned'], [second, 'waiting']]);
  assert.equal(f.s.task(first).owner, 'a'); assert.equal(f.s.task(second).owner, null);
});

test('no room, or every worker in use counting pending starts, makes the task wait; it is started once room returns (T4227)', (t) => {
  const f = fixture(t, { start: ['a', 'b'], maximum: 1 });
  f.retired('a'); f.retired('b');
  const id = f.task('Needs a slot', { area: 'docs' });
  const [low] = f.round({ load: 0, mem: 100 });
  assert.equal(low.outcome, 'waiting'); assert.match(low.reason, /no room/);
  const [started] = f.round();
  assert.equal(started.outcome, 'fresh-start'); assert.equal(started.role, 'a');
  // The one worker is asked for: the next task waits, its pending start counted.
  const other = f.task('Another', { area: 'ai' });
  const [full] = f.round();
  assert.equal(full.task, other); assert.equal(full.outcome, 'waiting'); assert.match(full.reason, /workers are all in use or asked for/);
  assert.equal(f.s.task(id).owner, 'a');
});

test('tier affinity for an ineligible holder does not hide a draft from the fresh-start room check', (t) => {
  const f = fixture(t, { start: ['b'], maximum: 2 });
  setRole(f.s, 'b', { provider: 'claude', model: 'claude-opus-5-6' });
  const held = f.task('Tier-2 build', { area: 'studio', needs: 'tier-2' });
  f.as('a', () => takeTask(f.s, held));
  f.live('a', held);
  f.retired('b');
  const draft = f.task('Tier-1 UI draft', { area: 'studio', needs: 'tier-1', ui: 'draft' });
  const [low] = f.round({ load: 0, mem: 100 });
  assert.equal(low.outcome, 'waiting');
  assert.match(low.reason, /no room/);
  const [placed] = f.round();
  assert.equal(placed.outcome, 'fresh-start', JSON.stringify(f.log));
  assert.equal(placed.role, 'b');
  assert.equal(openStart(f.s, 'b').task, draft);
  assert.equal(f.s.task(held).owner, 'a');
});

test('a start whose permission is withdrawn before actuation is refused, and a STOP keeps a role out (T4227)', (t) => {
  const f = fixture(t, { start: ['a'] });
  f.retired('a');
  f.task('Start me', { area: 'docs' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'fresh-start');
  const asked = openStart(f.s, 'a');
  f.as('human', () => setWorkspaceSettings(f.s, { placement_start_roles: [] }));
  assert.throws(() => f.as('lead', () => assertFinishStart(f.s, 'a', asked)), /no longer in placement_start_roles/);
  const g = fixture(t, { start: ['a'] });
  g.retired('a');
  g.as('human', () => requestStop(g.s, ['a']));
  g.task('Not now', { area: 'docs' });
  const [held] = g.round();
  assert.equal(held.outcome, 'waiting'); assert.equal(openStart(g.s, 'a'), undefined);
  assert.doesNotMatch(held.reason, /fresh start of a/, 'a STOPped role is not even a candidate');
});

test('a parked worker is never finished; it may get related work; an owned task of an absent role is reported, never started (T4227)', (t) => {
  const f = fixture(t, { start: ['b'] });
  const parked = f.doing('a', 'Parked', 'studio');
  f.as('a', () => blockTask(f.s, parked, { body: 'waits on a reader', kind: 'other', waitingOn: 'lead' }));
  f.live('a');
  assert.match(idleBlocker(f.s, f.worker('a')), /holds .* \(blocked\)/);
  const related = f.task('Related', { area: 'studio' });
  const [given] = f.round();
  assert.equal(given.outcome, 'assigned'); assert.equal(given.role, 'a'); assert.equal(f.s.task(related).owner, 'a');
  // An owned task of a role with no live generation is not a reason to start that role.
  f.retired('b');
  const owned = f.as('human', () => addTask(f.s, { title: 'Owned', owner: 'b', needs: 'opus' })).id;
  const [said] = f.round().filter((p) => p.task === owned);
  assert.equal(said.outcome, 'waiting'); assert.match(said.reason, /starts none for a named task/);
  assert.equal(openStart(f.s, 'b'), undefined);
  // Work of an absent role that came back as doing is reported apart, once.
  f.s.run("UPDATE tasks SET status='doing', version=version+1 WHERE id=?", Number(owned.slice(1)));
  const back = f.round().filter((p) => p.task === owned);
  assert.equal(back.length, 1); assert.match(back[0].reason, /doing for b, which has no live generation/);
  assert.equal(f.round().filter((p) => p.task === owned).length, 0);
});

test('a live idle worker that cannot be finished says why once; a withdrawn idle request allows a new one after an hour (T4227)', (t) => {
  const f = fixture(t, { placement: ['a', 'b'] });
  f.live('a');
  f.as('human', () => setWorkspaceSettings(f.s, { finish_roles: ['b', 'c'], placement_roles: ['a', 'b'] }));
  f.round(); f.round();
  const said = f.events('ineligible');
  assert.equal(said.length, 1); assert.equal(said[0].reason, 'not in finish_roles');
  // An idle request, then its withdrawal.
  const w = f.worker('a');
  f.s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)", f.s.ws, 'supervisor-idle', 'a', 'lead', 'requested', JSON.stringify({ worker_id: w.id, generation: 1, message: 'M999' }), new Date().toISOString());
  assert.equal(idleAlreadyAsked(f.s, w), true);
  const at = Date.now();
  f.s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)", f.s.ws, 'message', 'M999', 'a', 'handover-withdrawn', '{}', new Date(at).toISOString());
  assert.equal(idleAlreadyAsked(f.s, w, at + 60_000), true);
  assert.equal(idleAlreadyAsked(f.s, w, at + IDLE_RETRY_MS + 1), false);
  // A role outside placement keeps the old rule: asked once, for good.
  f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['b'] }));
  assert.equal(idleAlreadyAsked(f.s, w, at + IDLE_RETRY_MS + 1), true);
});

test('opted-out roles beside opted-in ones: untouched, and their tasks stay on the legacy path (T4227)', (t) => {
  const f = fixture(t, { placement: ['a'] });
  f.done('b', 'B work', 'studio');
  f.live('a'); f.live('b');
  const routed = f.as('human', () => addTask(f.s, { title: 'For b', forRole: 'b', needs: 'opus' })).id;
  const open = f.task('In x', { area: 'studio' });
  const placed = f.round();
  assert.equal(placed.find((p) => p.task === routed), undefined, 'a task routed to an opted-out role is left alone');
  // b has the context but is opted out: a has none, so the open task waits.
  assert.equal(placed.find((p) => p.task === open).outcome, 'waiting');
  assert.equal(f.s.task(open).owner, null);
  // For the placement role the legacy pick in startNext and the same-files offer stand down.
  assert.match(f.as('lead', () => startNext(f.s, 'a', f.checkout)) ?.reason ?? 'not listed', /placement step|not listed/);
  assert.equal(f.as('lead', () => offerSameFiles(f.s, f.worker('a'), Date.now())), false);
});

test('a task changed between the read and the write is not placed; two rounds never give one task twice (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.done('b', 'Before b', 'studio');
  f.live('a'); f.live('b');
  const id = f.task('Contested', { area: 'studio' });
  const real = f.s.tx.bind(f.s);
  let once = true;
  // Someone takes the task between the plan and its transaction.
  f.s.tx = (fn) => { if (once) { once = false; f.as('c', () => f.s.run('UPDATE tasks SET version=version+1 WHERE id=?', Number(id.slice(1)))); } return real(fn); };
  assert.deepEqual(f.round(), []);
  f.s.tx = real;
  const placed = f.round();
  assert.equal(placed.length, 1); assert.equal(placed[0].task, id);
  assert.deepEqual(f.round(), []);
  assert.equal(f.s.all("SELECT 1 FROM events WHERE entity='task' AND entity_id=? AND action='assigned'", id).length, 1, 'one owner');
});

test('a STOP for the supervisor or an install hold stands the whole step down (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.live('a');
  f.task('Held', { area: 'studio' });
  f.as('human', () => requestStop(f.s, ['lead']));
  assert.deepEqual(f.round(), []);
  assert.match(JSON.stringify(f.log), /a STOP covers the supervisor/);
});

test('settings: placement_start_roles lies within placement_roles, which lies within real_roles (T4227)', (t) => {
  const f = fixture(t, { placement: ['a'] });
  assert.throws(() => f.as('human', () => setWorkspaceSettings(f.s, { placement_start_roles: ['b'] })), /placement_start_roles lists only roles in placement_roles/);
  assert.throws(() => f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['lead'] })), /placement_roles lists only roles in real_roles/);
  assert.deepEqual(workspaceSettings(f.s).placement_roles, ['a']);
});

test('a Codex worker fits only what placement gives Codex: a review, never an opus task, whatever its context (T4227)', (t) => {
  const f = fixture(t);
  f.as('human', () => setRole(f.s, 'c', { kind: 'agent', provider: 'codex', model: 'gpt-6.3-astra' }));
  f.done('c', 'Codex read', 'studio'); f.live('c');
  const build = f.task('Build in studio', { area: 'studio' });
  const read = f.task('Read in studio', { area: 'studio', needs: 'review', category: 'review' });
  const placed = f.round();
  assert.equal(f.s.task(build).owner, null, JSON.stringify(placed));
  assert.equal(placed.find((p) => p.task === build).outcome, 'waiting');
  const r = placed.find((p) => p.task === read);
  assert.equal(r.outcome, 'assigned'); assert.equal(r.role, 'c');
});

test('review fixes: startNext never starts a placement role, even on work that came for it and with pick_start_roles (T4227)', (t) => {
  const f = fixture(t);
  f.as('human', () => setWorkspaceSettings(f.s, { pick_start_roles: ['a'] }));
  f.as('human', () => addTask(f.s, { title: 'Came for a', owner: 'a', needs: 'opus' }));
  const next = f.as('lead', () => startNext(f.s, 'a', f.checkout));
  assert.match(next.reason, /placement step/);
  assert.equal(openStart(f.s, 'a'), undefined);
});

test('review fixes: a coordinator change between the plan and its write is seen in the write (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.live('a');
  const id = f.task('Contested', { area: 'studio' });
  const real = f.s.tx.bind(f.s);
  let once = true;
  f.s.tx = (fn) => { if (once) { once = false; f.as('human', () => setWorkspaceSettings(f.s, { orchestrator: 'a' })); } return real(fn); };
  assert.deepEqual(f.round(), []);
  f.s.tx = real;
  assert.equal(f.s.task(id).owner, null);
});

test('review fixes: an idle match is not told to take heavy work while a heavy job runs (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.live('a');
  f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,'b','gate','true','running',1,1,1,?,?)", f.s.ws, process.pid, new Date().toISOString());
  const heavy = f.task('Heavy', { area: 'studio', heavy: true });
  const [w] = f.round();
  assert.equal(w.task, heavy); assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /heavy job runs/);
  assert.equal(f.s.task(heavy).owner, null);
});

test('review fixes: a wait said for a version and reason is not said again after another reason came between (T4227)', (t) => {
  const f = fixture(t, { start: ['a'], maximum: 1 });
  f.retired('a');
  const id = f.task('Flip', { area: 'docs' });
  f.round({ load: 0, mem: 100 });
  f.as('human', () => setWorkspaceSettings(f.s, { placement_start_roles: [] }));
  f.round();
  f.as('human', () => setWorkspaceSettings(f.s, { placement_start_roles: ['a'] }));
  f.round({ load: 0, mem: 100 });
  const said = f.events('waiting').filter((e) => e.task === id).map((e) => e.reason);
  assert.equal(said.length, 2, JSON.stringify(said));
});

test('review round 2: a legacy finish start is refused once its role is in placement_roles (T4227)', (t) => {
  const f = fixture(t, { placement: ['b'] });
  f.as('human', () => setWorkspaceSettings(f.s, { pick_start_roles: ['a'] }));
  const id = f.as('human', () => addTask(f.s, { title: 'Picked', owner: 'a', needs: 'opus' })).id;
  const { provider, model } = f.s.role('a');
  f.as('lead', () => f.s.event('supervisor-start', 'a', 'requested', { task: id, checkout: f.checkout, by: 'finish', picked: false, provider, model }));
  const asked = openStart(f.s, 'a');
  assert.doesNotThrow(() => f.as('lead', () => assertFinishStart(f.s, 'a', asked)));
  f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['a', 'b'] }));
  assert.throws(() => f.as('lead', () => assertFinishStart(f.s, 'a', asked)), /now in placement_roles/);
});

test('review round 2: a task no longer ready at the write is not placed, though its version did not change (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio'); f.live('a');
  const dep = f.task('Dependency'); f.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(dep.slice(1)));
  const id = f.task('Dependent', { area: 'studio' });
  f.s.run('INSERT INTO dependencies(workspace_id,task_id,depends_on) VALUES(?,?,?)', f.s.ws, Number(id.slice(1)), Number(dep.slice(1)));
  const real = f.s.tx.bind(f.s);
  let once = true;
  f.s.tx = (fn) => { if (once) { once = false; f.s.run("UPDATE tasks SET status='open' WHERE id=?", Number(dep.slice(1))); } return real(fn); };
  assert.deepEqual(f.round().filter((p) => p.task === id), []);
  f.s.tx = real;
  assert.equal(f.s.task(id).owner, null);
});

test('review round 2: every start asked for counts against maximum_workers, whoever asked (T4227)', (t) => {
  const f = fixture(t, { start: ['a'], placement: ['a'], maximum: 1 });
  f.retired('a');
  // A start for c, outside placement, asked for by a human and not yet answered.
  const other = f.as('human', () => addTask(f.s, { title: 'For c', owner: 'c', needs: 'sonnet' })).id;
  f.as('lead', () => f.s.event('supervisor-start', 'c', 'requested', { task: other, checkout: f.checkout }));
  f.task('Needs a slot', { area: 'docs' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'waiting'); assert.match(placed.reason, /workers are all in use or asked for/);
});

test('review round 3: a generation started after the context was written has no context; one heavy task a round (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Earlier generation', 'studio');
  f.live('a', 'T1', new Date(Date.now() + 1000).toISOString());
  f.task('In studio', { area: 'studio' });
  const [placed] = f.round();
  assert.equal(placed.outcome, 'waiting', 'what an earlier generation did is not this one\'s context');
  const g = fixture(t);
  g.done('a', 'A before', 'studio'); g.done('b', 'B before', 'docs');
  g.live('a'); g.live('b');
  const one = g.task('Heavy studio', { area: 'studio', heavy: true, priority: 60 }), two = g.task('Heavy docs', { area: 'docs', heavy: true, priority: 50 });
  const out = g.round();
  assert.equal(out.find((p) => p.task === one).outcome, 'assigned');
  const second = out.find((p) => p.task === two);
  assert.equal(second.outcome, 'waiting'); assert.match(second.reason, /heavy task was given already this round/);
});

test('review round 4: an unreadable generation start is no context; a start asked between read and write wins (T4227)', (t) => {
  const f = fixture(t);
  f.done('a', 'Before', 'studio');
  f.live('a', 'T1', 'not a time');
  const id = f.task('In studio', { area: 'studio' });
  const [placed] = f.round();
  assert.equal(placed.task, id); assert.equal(placed.outcome, 'waiting');
  const g = fixture(t);
  g.done('a', 'Before', 'studio'); g.live('a');
  const other = g.task('Raced', { area: 'studio' });
  const real = g.s.tx.bind(g.s);
  let once = true;
  g.s.tx = (fn) => { if (once) { once = false; g.as('lead', () => g.s.event('supervisor-start', 'b', 'requested', { task: other, checkout: g.checkout })); } return real(fn); };
  assert.deepEqual(g.round().filter((p) => p.task === other), []);
  g.s.tx = real;
  assert.equal(g.s.task(other).owner, null);
});

test('review round 4: one heavy task a round across a fresh start and a live assignment, in both orders (T4227)', (t) => {
  for (const freshFirst of [true, false]) {
    const f = fixture(t, { start: ['b'] });
    f.done('a', 'Before', 'studio'); f.live('a');
    f.retired('b');
    const live = f.task('Heavy for a', { area: 'studio', heavy: true, priority: freshFirst ? 50 : 60 });
    const fresh = f.task('Heavy for a fresh one', { area: 'docs', heavy: true, priority: freshFirst ? 60 : 50 });
    const out = f.round();
    const first = out.find((p) => p.task === (freshFirst ? fresh : live)), second = out.find((p) => p.task === (freshFirst ? live : fresh));
    assert.equal(first.outcome, freshFirst ? 'fresh-start' : 'assigned', JSON.stringify(out));
    assert.equal(second.outcome, 'waiting'); assert.match(second.reason, /heavy task was given already this round/);
  }
});

test('work for a kind with no slot takes no room from the placement step (T4155, T4240)', (t) => {
  const f = fixture(t, { start: ['b'], maximum: 1 });
  f.retired('b');
  // Higher-priority work for a kind (written directly: this fixture's roles are no kind's slots), then ordinary opus work.
  const kind = f.task('For a kind', { priority: 70 });
  f.s.run("UPDATE tasks SET for_kind='opus-*' WHERE id=?", Number(kind.slice(1)));
  const id = f.task('Ordinary opus work', { priority: 10 });
  const placed = f.round();
  // T4240: the kind task has no slot here, so it waits and takes no room from the ordinary one.
  assert.deepEqual(placed.map((p) => [p.task, p.outcome, p.role]), [[kind, 'waiting', undefined], [id, 'fresh-start', 'b']], JSON.stringify(f.log));
  assert.equal(f.s.task(kind).owner, null);
});

test('a fresh start is not asked for a role whose checkout is bound (T4268)', (t) => {
  const f = fixture(t, { start: ['b'] });
  f.retired('b');
  const id = f.task('Needs a fresh b');
  f.s.db.exec('PRAGMA foreign_keys=OFF');
  f.s.run("INSERT INTO checkout_bindings(id,workspace_id,task_id,role,checkout_id,working_dir,cwd_device,cwd_inode,session_row_id,provider,provider_session_id,mode,created_at) VALUES('b1',?,999,'a',?,'/x','1','1',1,'claude','p','coding',?)",
    f.s.ws, f.checkout, new Date().toISOString());
  f.s.db.exec('PRAGMA foreign_keys=ON');
  const [w] = f.round();
  assert.equal(w.task, id); assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /checkout is bound or reserved/);
  assert.equal(openStart(f.s, 'b'), undefined);
  assert.deepEqual(f.round(), [], 'said once; no request, no churn');
  assert.equal(f.s.task(id).version, 1);
});

test('no third fresh start of a role for a task after two the start refused, until the task changes (T4268)', (t) => {
  const f = fixture(t, { start: ['b'] });
  // The round runs as another actor than the controller ('lead') that frees the task.
  f.s.run("INSERT INTO roles(workspace_id,name,kind) VALUES(?,'placer','agent')", f.s.ws);
  const round = () => f.as('placer', () => placementRound(f.s, { log: () => {}, room: { load: 0, mem: 64_000 } }));
  f.retired('b');
  const id = f.task('Refused twice');
  const refuse = () => {
    const [p] = round();
    assert.equal(p.outcome, 'fresh-start');
    const asked = openStart(f.s, 'b');
    // The outcome is written by another supervisor actor than the round's: the policy's controller still does not reset.
    f.as('lead', () => f.s.tx(() => f.s.event('supervisor-start', 'b', 'refused', { request: asked.id, reason: 'Existing checkout/worker reservation blocks launch' })));
    f.as('lead', () => f.s.tx(() => returnPicked(f.s, 'b', asked, 'refused')));
    assert.equal(f.s.task(id).owner, null);
  };
  refuse(); refuse();
  const [w] = round();
  assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /fresh start of b for it was refused twice/);
  assert.deepEqual(round(), []);
  f.as('human', () => f.s.event('task', id, 'noted', { note: 'checkout freed' }));
  assert.equal(round()[0].outcome, 'fresh-start');
});

test('placement lists that pick bars entirely are warned about when set and by each round (T4315)', (t) => {
  const f = fixture(t);
  assert.equal(placementWarning(f.s), undefined, 'open_work_roles unset: nobody is barred');
  setWorkspaceSettings(f.s, { open_work_roles: ['a'] });
  assert.equal(placementWarning(f.s), undefined, 'a placement role still open: no warning');
  setWorkspaceSettings(f.s, { open_work_roles: [] });
  const said = placementWarning(f.s);
  assert.match(said, /every role in placement_roles \(a, b, c\) is barred by pick/);
  assert.match(said, /open_work_roles = empty: no worker/);
  f.round();
  assert.ok(f.log.some((e) => e.event === 'placement' && e.step === 'warning' && /barred by pick/.test(e.reason)), JSON.stringify(f.log));
  // no placement roles, nothing to warn about
  setWorkspaceSettings(f.s, { placement_roles: [], placement_start_roles: [] });
  assert.equal(placementWarning(f.s), undefined);
});

test('named-task waits recheck the role inside the write transaction (T4234)', async (t) => {
  for (const change of ['live', 'opted out', 'doing opted out']) await t.test(change, (t) => {
    const f = fixture(t, { placement: ['a', 'b'] });
    const id = f.as('human', () => addTask(f.s, { title: 'Named', owner: 'a', needs: 'opus' })).id;
    if (change === 'doing opted out') f.s.run("UPDATE tasks SET status='doing' WHERE id=?", Number(id.slice(1)));
    const real = f.s.tx.bind(f.s); let once = true;
    f.s.tx = (fn) => {
      if (once) {
        once = false;
        if (change === 'live') f.live('a');
        else f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['b'] }));
      }
      return real(fn);
    };
    f.round();
    assert.equal(f.events('waiting').filter((e) => e.task === id).length, 0);
  });
});

test('ineligible diagnostics recheck state and deduplication in the write transaction (T4234)', async (t) => {
  for (const change of ['stop', 'opted out', 'busy', 'worker gone', 'duplicate']) await t.test(change, (t) => {
    const f = fixture(t, { placement: ['a', 'b'] });
    f.live('a');
    f.as('human', () => setWorkspaceSettings(f.s, { finish_roles: ['b', 'c'] }));
    const busy = change === 'busy' ? f.task('Now busy') : undefined;
    if (busy) f.s.run("UPDATE tasks SET status='blocked' WHERE id=?", Number(busy.slice(1)));
    const real = f.s.tx.bind(f.s); let once = true;
    f.s.tx = (fn) => {
      if (once) {
        once = false;
        if (change === 'stop') f.as('human', () => requestStop(f.s, ['lead']));
        if (change === 'opted out') f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['b'] }));
        if (change === 'busy') f.s.run("UPDATE tasks SET status='doing', owner='a' WHERE id=?", Number(busy.slice(1)));
        if (change === 'worker gone') f.s.run("UPDATE managed_workers SET state='exited' WHERE role='a'");
        if (change === 'duplicate') f.as('lead', () => f.s.event(PLACEMENT, 'a', 'ineligible', { role: 'a', worker_id: 'w-a', generation: 1, reason: 'not in finish_roles' }));
      }
      return real(fn);
    };
    f.round();
    assert.equal(f.events('ineligible').length, change === 'duplicate' ? 1 : 0);
    assert.equal(f.log.filter((e) => e.step === 'not finished').length, 0);
  });
});

for (const why of ['offline owner', 'offline route', 'busy affinity', 'busy route', 'stopped route']) {
  test(`an unavailable heavy task leaves room for a fresh start and an offer (${why})`, t => {
    const f = fixture(t, { start: ['b'] });
    f.retired('b');
    if (why.startsWith('busy')) f.doing('a', 'Current', 'studio');
    if (!why.startsWith('offline')) f.live('a');
    if (why === 'stopped route') requestStop(f.s, ['a']);
    const route = why === 'offline owner' ? { owner: 'a' } : why === 'busy affinity' ? { area: 'studio' } : { forRole: 'a' };
    const first = f.task('Cannot start', { ...route, expectedMachineDemand: 'heavy' });
    const next = f.task('Ready', { area: 'spec', heavy: true });
    const room = { load: 0, mem: 64000 };
    const picked = pick(f.s, room).picked.map(x => x.task), offered = offeredTask(f.s, 'b', room);
    const starts = f.round().filter(x => x.outcome === 'fresh-start').map(x => x.task);
    assert.deepEqual({ picked, offered, starts }, { picked: [next], offered: next, starts: [next] });
    assert.equal(f.s.task(first).owner, route.owner ?? (why === 'busy affinity' ? 'a' : null));
  });
}

test('pick explains a heavy assignment to an absent name outside the workers setting', t => {
  const f = fixture(t);
  const named = f.task('Named', { forRole: 'a', heavy: true });
  const result = pick(f.s, { load: 0, mem: 64000 });
  assert.deepEqual(result.picked, []);
  assert.match(result.waiting?.[0] ?? '', new RegExp(named + ' waits: .*a has no .*generation'));
});

test('one reading of completed times per placement round including transaction rechecks', t => {
  const f = fixture(t, { start: ['a'] });
  f.retired('a');
  for (const n of [20, 10, 30]) f.task('Timed', { category: 'docs', expectedActiveMinutes: n });
  const all = f.s.all.bind(f.s);
  let reads = 0;
  f.s.all = (sql, ...args) => {
    if (sql.includes('task_runtime_attempts')) reads++;
    return all(sql, ...args);
  };
  assert.equal(f.round().filter(p => p.outcome === 'fresh-start').length, 1);
  assert.equal(reads, 1);
  f.round();
  assert.equal(reads, 2);
});
