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
import { acknowledge, inbox, processIdentity, setRole } from '../dist/coordination.js';
import { addTask, takeTask } from '../dist/tasks.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { registerCheckout } from '../dist/checkouts.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { endUnclaimedHolds, HOLD_TAKE_MS, OFFER_MS, placementRound, PLACEMENT } from '../dist/supervisor-placement.js';
import { assertFinishStart, startNext } from '../dist/supervisor-next.js';
import { openStart, placesTaken } from '../dist/supervisor-start.js';
import { holdOf } from '../dist/kinds.js';

// T4240: work for a kind (NAME-*) through the placement step, in synthetic rounds. Slots are opus-1..3 (opus) and
// sonnet-1; a live worker is a managed record whose recorded process is this test's own. Nothing is launched.
const OPUS = { kind: 'agent', provider: 'claude', model: 'claude-opus-5-5' }, SONNET = { kind: 'agent', provider: 'claude', model: 'claude-sonnet-5-5' };
const ROLES = ['opus-1', 'opus-2', 'opus-3', 'sonnet-1'];
function fixture(t, { placement = ROLES, start = [], maximum = 4, workspace = 'team', dir } = {}) {
  dir ??= mkdtempSync(join(tmpdir(), 'sassato-placement-kind-'));
  const path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, workspace, fixtureConfig); s.use(workspace);
  t.after(() => { if (s.db.isOpen) s.close(); if (workspace === 'team') rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  for (const r of ROLES) setRole(s, r, r.startsWith('sonnet') ? SONNET : OPUS);
  setWorkspaceSettings(s, { supervised_roles: ROLES, replace_roles: ROLES, actuate_roles: ROLES, real_roles: ROLES, finish_roles: ROLES, placement_roles: placement, placement_start_roles: start });
  const repo = join(dir, `repo-${workspace}`); spawnSync('git', ['init', '-q', repo]);
  const checkout = registerCheckout(s, repo).checkout_id;
  const controller = randomUUID();
  setSupervisorPolicy(s, { version: 1, controller_id: controller, controller_role: 'lead', worker_roles: ROLES, repository_ids: [], controller_lock: join(dir, `${workspace}-c.lock`), maintenance_lock: join(dir, `${workspace}-m.lock`), maximum_workers: maximum });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, `${workspace}-c.lock`), null, null, new Date().toISOString());
  const tokens = {};
  const live = (role, { born = new Date(Date.now() - 3_600_000).toISOString(), key = `k-${role}`, released = null } = {}) => {
    tokens[role] = randomUUID() + randomUUID();
    s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
      VALUES(?,?,?,?,1,?,'running','claude',?,?,?,?,?)`, `w-${workspace}-${role}`, s.ws, role, controller, workerTokenHash(tokens[role]), process.pid, processIdentity(process.pid), '0'.repeat(64), new Date().toISOString(), JSON.stringify({ evidence_kind: 'supervised' }));
    s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at,bootstrap_released_at) VALUES(?,?,1,?,'complete','{}',?,?,?)`,
      `tr-${workspace}-${role}`, `w-${workspace}-${role}`, key, born, born, released);
  };
  /** The slot's own session, authenticated as its managed generation. */
  const slot = (role) => { const x = new Store(path, role, { managedCredentials: { generation: '1', token: tokens[role] } }); x.use(workspace); t.after(() => { if (x.db.isOpen) x.close(); }); return x; };
  const retired = (role) => as('human', () => s.event('supervisor-replace', role, 'retired', { reason: 'finished', checkout_id: checkout }));
  const task = (title, more = {}) => as('human', () => addTask(s, { title, needs: 'standard', ...more })).id;
  const kind = (title, more = {}) => task(title, { forRole: 'opus-*', ...more });
  const doing = (role, title, area) => { const id = task(title, { area }); as(role, () => takeTask(s, id)); return id; };
  const done = (role, title, area) => { const id = doing(role, title, area); s.run("UPDATE tasks SET status='done' WHERE id=?", Number(id.slice(1))); return id; };
  const log = [];
  const round = (now = Date.now(), room = { load: 0, mem: 64_000 }) => as('lead', () => placementRound(s, { log: (e) => log.push(e), room, now }));
  const events = (action, task) => s.all(`SELECT entity_id,detail FROM events WHERE workspace_id=? AND entity='${PLACEMENT}'${action ? ` AND action='${action}'` : ''} ORDER BY id`, s.ws)
    .map((e) => ({ task: e.entity_id, ...JSON.parse(e.detail) })).filter((e) => !task || e.task === task);
  const mails = (role, text) => as(role, () => inbox(s, { peek: true })).filter((m) => m.body.includes(text));
  return { s, as, dir, live, slot, retired, task, kind, doing, done, round, events, mails, log, checkout, tokens };
}

test('slots outside placement_roles are opted out: nothing is written, and a fresh slot still takes the work itself (T4240)', (t) => {
  const f = fixture(t, { placement: ['sonnet-1'] });
  const id = f.kind('Kind work');
  f.live('opus-2');
  const [w] = f.round();
  assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /opted out: opus-1, opus-2, opus-3/);
  assert.equal(f.s.task(id).owner, null);
  f.slot('opus-2').tx(() => {});
  takeTask(f.slot('opus-2'), id);
  assert.equal(f.s.task(id).owner, 'opus-2');
});

test('no slot that fits: a STOP keeps the only placement slot out, and the wait says so (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'] });
  f.kind('Kind work');
  f.as('human', () => requestStop(f.s, ['opus-1']));
  const [w] = f.round();
  assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /no slot of opus-\* fits: a STOP is active for opus-1/);
});

test('an idle slot with context is named for it: the kind is cleared and kept as provenance; one at a time (T4240)', (t) => {
  const f = fixture(t);
  const before = f.done('opus-1', 'Before', 'studio');
  f.live('opus-1');
  const id = f.kind('In studio', { area: 'studio' }), second = f.kind('Also studio', { area: 'studio' });
  const placed = f.round();
  const first = placed.find((p) => p.task === id);
  assert.equal(first.outcome, 'assigned'); assert.equal(first.role, 'opus-1'); assert.equal(first.evidence.task, before);
  const row = f.s.task(id);
  assert.equal(row.owner, 'opus-1'); assert.equal(row.for_role, 'opus-1'); assert.equal(row.for_kind, null);
  const assigned = JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='assigned' ORDER BY id DESC LIMIT 1", id).detail);
  assert.equal(assigned.from_kind, 'opus-*'); assert.equal(assigned.context.role, 'opus-1');
  assert.equal(f.mails('opus-1', `gave you ${id}`).length, 1);
  // B1: the queue cap holds for idle assignments too: the second is not given to opus-1 as well.
  assert.notEqual(f.s.task(second).owner, 'opus-1');
});

test('a busy slot gets kind work queued only on strong evidence; an area match on done work alone is not enough (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'] });
  const current = f.doing('opus-1', 'Current', 'studio');
  f.live('opus-1');
  const id = f.kind('Next in studio', { area: 'studio' });
  const [q] = f.round();
  assert.equal(q.outcome, 'queued-next'); assert.equal(q.evidence.task, current); assert.equal(f.s.task(id).owner, 'opus-1');
  const g = fixture(t, { placement: ['opus-2'] });
  g.done('opus-2', 'Done in studio', 'studio'); g.doing('opus-2', 'Busy in docs', 'docs');
  g.live('opus-2');
  const other = g.kind('In studio', { area: 'studio' });
  const [w] = g.round();
  assert.equal(w.outcome, 'waiting'); assert.equal(g.s.task(other).owner, null);
});

test('a fresh live slot is offered kind work once, nothing assigned; the offer lapses by time at its boundary (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2', 'opus-3'], start: ['opus-3'] });
  f.retired('opus-3');
  f.live('opus-2');
  const id = f.kind('Offer me'), now = Date.now();
  const [o] = f.round(now);
  assert.equal(o.outcome, 'offered'); assert.equal(o.role, 'opus-2'); assert.equal(o.until, now + OFFER_MS);
  assert.deepEqual([...placesTaken(f.s)], ['opus-2'], 'an offer takes no place of its own (T4726)');
  assert.equal(f.s.task(id).owner, null);
  assert.equal(f.mails('opus-2', id).length, 1);
  // Still standing a moment before its end: a wait, said once, and no second mail.
  const [w] = f.round(now + OFFER_MS - 1);
  assert.equal(w.outcome, 'waiting'); assert.match(w.reason, /offered to opus-2 until/);
  assert.deepEqual(f.round(now + OFFER_MS - 1), []);
  // At its end it lapses; the same generation is not offered it again, and a fresh slot is started.
  const [s] = f.round(now + OFFER_MS);
  assert.equal(s.outcome, 'fresh-start'); assert.equal(s.role, 'opus-3');
  assert.deepEqual([...placesTaken(f.s)], ['opus-2', 'opus-3'], 'the lapse gives none back: the worker still runs');
  assert.equal(f.mails('opus-2', id).length, 1);
});

test('an offer lapses when the slot acknowledges it, stops, is opted out, or its process is gone (T4240)', (t) => {
  for (const lapse of ['ack', 'stop', 'opt-out', 'gone']) {
    const f = fixture(t, { placement: ['opus-2', 'opus-3'], start: ['opus-3'] });
    f.retired('opus-3'); f.live('opus-2');
    const id = f.kind(`Lapse by ${lapse}`);
    const [o] = f.round();
    assert.equal(o.outcome, 'offered', lapse);
    if (lapse === 'ack') acknowledge(f.slot('opus-2'), `M${String(o.message).replace(/^M/, '')}`);
    if (lapse === 'stop') f.as('human', () => requestStop(f.s, ['opus-2']));
    if (lapse === 'opt-out') f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['opus-3'], placement_start_roles: ['opus-3'] }));
    if (lapse === 'gone') f.s.run("UPDATE managed_workers SET process_start='gone' WHERE role='opus-2'");
    const [s] = f.round();
    assert.equal(s?.outcome, 'fresh-start', `${lapse}: ${JSON.stringify(f.log.slice(-2))}`);
    assert.equal(f.s.task(id).owner, 'opus-3');
  }
});

test('a fresh generation with an offer standing is offered nothing else (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2'] });
  f.live('opus-2');
  const one = f.kind('First', { priority: 60 }), two = f.kind('Second', { priority: 50 });
  const placed = f.round();
  assert.equal(placed.find((p) => p.task === one).outcome, 'offered');
  assert.equal(placed.find((p) => p.task === two).outcome, 'waiting');
  assert.equal(f.events('offered').length, 1);
});

test('a fresh start holds kind work as startNext does, and the start is refused once the slot is opted out (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'], start: ['opus-1'] });
  f.retired('opus-1');
  const id = f.kind('Start one');
  const [p] = f.round();
  assert.equal(p.outcome, 'fresh-start'); assert.equal(p.role, 'opus-1');
  const row = f.s.task(id);
  assert.equal(row.owner, 'opus-1'); assert.equal(row.for_kind, 'opus-*');
  assert.equal(holdOf(f.s, row).request, p.request);
  const asked = openStart(f.s, 'opus-1');
  assert.equal(asked.id, p.request); assert.deepEqual(asked.reserved.kind, 'opus-*');
  assert.doesNotThrow(() => f.as('lead', () => assertFinishStart(f.s, 'opus-1', asked)));
  f.as('human', () => setWorkspaceSettings(f.s, { placement_start_roles: [] }));
  assert.throws(() => f.as('lead', () => assertFinishStart(f.s, 'opus-1', asked)), /placement_start_roles/);
  // A second round gives no second hold or request.
  assert.deepEqual(f.round().filter((x) => x.task === id), []);
});

test('a claim between the plan and its write leaves placement writing nothing (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2'] });
  f.live('opus-2');
  const id = f.kind('Raced');
  const mine = f.slot('opus-2'), real = f.s.tx.bind(f.s);
  // With no offer to settle the round's first transaction is the write (T5100): the claim lands between plan and write.
  let n = 0;
  f.s.tx = (fn) => { if (++n === 1) takeTask(mine, id); return real(fn); };
  const placed = f.round();
  f.s.tx = real;
  assert.deepEqual(placed.filter((p) => p.task === id), []);
  assert.ok(n >= 1, 'the round went as far as the write');
  assert.equal(f.s.task(id).owner, 'opus-2'); assert.equal(f.events('offered').length, 0);
});

test('an unclaimed placement hold ends an hour after its launch was released, never before release, in a STOP or recovery (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'], start: ['opus-1'] });
  f.retired('opus-1');
  const id = f.kind('Held');
  const [p] = f.round();
  const released = Date.now();
  f.live('opus-1', { key: `start-${p.request}` });
  const end = (now, recovering) => f.as('lead', () => endUnclaimedHolds(f.s, now, recovering));
  assert.deepEqual(end(released + 2 * HOLD_TAKE_MS), [], 'not before the launch is released');
  f.s.run('UPDATE managed_transitions SET bootstrap_released_at=? WHERE worker_id=?', new Date(released).toISOString(), 'w-team-opus-1');
  assert.deepEqual(end(released + HOLD_TAKE_MS - 1), []);
  assert.deepEqual(end(released + HOLD_TAKE_MS, new Set(['opus-1'])), [], 'kept in recovery');
  f.as('human', () => requestStop(f.s, ['opus-1']));
  assert.deepEqual(end(released + HOLD_TAKE_MS), [], 'kept during a STOP');
  f.as('human', () => resumeWork(f.s, ['opus-1']));
  assert.deepEqual(end(released + HOLD_TAKE_MS), [id]);
  assert.equal(f.s.task(id).owner, null); assert.equal(f.s.task(id).for_kind, 'opus-*');
});

test('a legacy hold (startNext) is left alone by the placement timeout (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'] });
  f.as('human', () => setWorkspaceSettings(f.s, { pick_start_roles: ['opus-2'] }));
  f.retired('opus-2');
  const id = f.kind('Legacy');
  const next = f.as('lead', () => startNext(f.s, 'opus-2', f.checkout, { load: 0, mem: 64_000 }));
  assert.equal(next.task, id, next.reason);
  const request = openStart(f.s, 'opus-2').id;
  f.live('opus-2', { key: `start-${request}`, released: new Date(0).toISOString() });
  assert.deepEqual(f.as('lead', () => endUnclaimedHolds(f.s, Date.now())), []);
  assert.equal(holdOf(f.s, f.s.task(id)).slot, 'opus-2');
  // Placement does not touch the held task either: one scheduler.
  assert.deepEqual(f.round().filter((x) => x.task === id), []);
  assert.equal(f.events('fresh-start', id).length, 0);
});

test('a slot is not started a third time after two holds it never took; an edit, a role change or a day resets that (T4240)', (t) => {
  for (const reset of ['none', 'edit-before', 'edit', 'role', 'day']) {
    const f = fixture(t, { placement: ['opus-1', 'opus-2'], start: ['opus-1', 'opus-2'] });
    f.retired('opus-1'); f.retired('opus-2');
    const id = f.kind(`Retry ${reset}`);
    // An edit before the failures resets nothing: the order of events decides, not the clock (the same millisecond is common).
    if (reset === 'edit-before') f.as('human', () => f.s.event('task', id, 'noted', { note: 'before' }));
    for (let i = 0; i < 2; i += 1) f.as('lead', () => f.s.event('task', id, 'reservation-ended', { reservation: { request: i, kind: 'opus-*', slot: 'opus-1' } }));
    if (reset === 'edit') f.as('human', () => f.s.event('task', id, 'noted', { note: 'scope narrowed' }));
    if (reset === 'role') f.as('human', () => setRole(f.s, 'opus-1', OPUS));
    const [p] = f.round(reset === 'day' ? Date.now() + 86_400_000 + 1000 : Date.now());
    assert.equal(p.role, ['none', 'edit-before'].includes(reset) ? 'opus-2' : 'opus-1', reset);
  }
});

test('owned kind work is never moved; bound work is passed over (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1', 'opus-2'], start: ['opus-1', 'opus-2'] });
  f.retired('opus-1'); f.retired('opus-2');
  const owned = f.kind('Kept by its owner');
  f.s.run("UPDATE tasks SET owner='opus-3' WHERE id=?", Number(owned.slice(1)));
  const tied = f.kind('Bound');
  f.s.db.exec('PRAGMA foreign_keys=OFF');
  f.s.run("INSERT INTO checkout_bindings(id,workspace_id,task_id,role,checkout_id,working_dir,cwd_device,cwd_inode,session_row_id,provider,provider_session_id,mode,created_at) VALUES('b1',?,?,'opus-3',?,'/x','1','1',1,'claude','p','coding',?)",
    f.s.ws, Number(tied.slice(1)), f.checkout, new Date().toISOString());
  f.s.db.exec('PRAGMA foreign_keys=ON');
  assert.deepEqual(f.round().filter((p) => p.task === owned || p.task === tied), []);
  assert.equal(f.s.task(owned).owner, 'opus-3'); assert.equal(f.s.task(tied).owner, null);
});

test('an unstartable kind task takes no worker from the next; ordinary work keeps its room; workspaces stay apart (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1', 'sonnet-1'], start: ['opus-1', 'sonnet-1'], maximum: 1 });
  f.retired('opus-1'); f.retired('sonnet-1');
  const blocked = f.kind('Higher, unstartable', { priority: 70 }), next = f.kind('Lower, startable', { priority: 60 });
  for (let i = 0; i < 2; i += 1) f.as('lead', () => f.s.event('task', blocked, 'reservation-ended', { reservation: { request: i, kind: 'opus-*', slot: 'opus-1' } }));
  // The same names in another workspace of the same database are not touched.
  const g = fixture(t, { workspace: 'other', dir: f.dir, placement: ['opus-1'], start: ['opus-1'] });
  const there = g.kind('Elsewhere');
  const placed = f.round();
  assert.equal(placed.find((p) => p.task === blocked).outcome, 'waiting');
  assert.equal(placed.find((p) => p.task === next).outcome, 'fresh-start');
  assert.equal(g.s.task(there).owner, null); assert.equal(g.events().length, 0);
  // The one worker is used: ordinary work waits for room, as the pick says.
  const h = fixture(t, { placement: ['sonnet-1'], start: ['sonnet-1'], maximum: 1 });
  h.retired('sonnet-1');
  h.kind('Kind work nobody here can start', { priority: 90 });
  const ordinary = h.task('Ordinary', { needs: 'light', priority: 10 });
  const [o] = h.round().filter((p) => p.task === ordinary);
  assert.equal(o.outcome, 'fresh-start'); assert.equal(o.role, 'sonnet-1');
});

test('an offer that lapsed stays lapsed after a resume or a return to placement (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2'] });
  f.live('opus-2');
  const id = f.kind('Revive?'), now = Date.now();
  assert.equal(f.round(now)[0].outcome, 'offered');
  // Stopped and resumed between two rounds: no round saw the STOP, and the offer still ends.
  f.as('human', () => requestStop(f.s, ['opus-2']));
  f.as('human', () => resumeWork(f.s, ['opus-2']));
  const after = f.round(now + 2000).filter((p) => p.task === id);
  assert.ok(after.every((p) => !/offered to opus-2/.test(p.reason)), JSON.stringify(after));
  assert.equal(f.events('offered', id).length, 1);
  assert.equal(f.events('offer-lapsed', id).length, 1);
});

test('a STOP for the supervisor between the scan and the write keeps an unclaimed hold (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-1'], start: ['opus-1'] });
  f.retired('opus-1');
  const id = f.kind('Held');
  const [p] = f.round();
  f.live('opus-1', { key: `start-${p.request}`, released: new Date(0).toISOString() });
  const real = f.s.tx.bind(f.s);
  let once = true;
  f.s.tx = (fn) => { if (once) { once = false; f.as('human', () => requestStop(f.s, ['lead'])); } return real(fn); };
  assert.deepEqual(f.as('lead', () => endUnclaimedHolds(f.s, Date.now())), []);
  f.s.tx = real;
  assert.equal(f.s.task(id).owner, 'opus-1');
});

test('an offer ends when its task is moved to another kind (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2', 'sonnet-1'] });
  f.live('opus-2'); f.live('sonnet-1');
  const id = f.kind('Moved');
  const first = f.round();
  assert.equal(first[0]?.role, 'opus-2', JSON.stringify(first));
  f.s.run("UPDATE tasks SET for_kind='sonnet-*', needs='light', version=version+1 WHERE id=?", Number(id.slice(1)));
  const [o] = f.round().filter((p) => p.task === id);
  assert.equal(o.outcome, 'offered'); assert.equal(o.role, 'sonnet-1');
});

test('an offer ends when its slot is opted out and back in between rounds (T4240)', (t) => {
  const f = fixture(t, { placement: ['opus-2', 'opus-3'] });
  f.live('opus-2');
  const id = f.kind('Opt out and in');
  assert.equal(f.round()[0].outcome, 'offered');
  f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['opus-3'] }));
  f.as('human', () => setWorkspaceSettings(f.s, { placement_roles: ['opus-2', 'opus-3'] }));
  const after = f.round().filter((p) => p.task === id);
  assert.ok(after.every((p) => !/offered to opus-2/.test(p.reason)), JSON.stringify(after));
  assert.match(f.events('offer-lapsed', id)[0].reason, /opted out/);
});
