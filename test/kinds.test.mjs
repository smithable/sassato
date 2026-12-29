import { fixtureConfig, stripKindSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addDependency, doneTask, addTask, updateTask, takeTask, releaseTask, submitTask, reviewTask, handoffTask, listTaskPage, dropTask, reopenTask, blockTask, resolveBlocker } from '../dist/tasks.js';
import { idleWorkFinished } from '../dist/supervisor-idle.js';
import { setRole, send, registerSession } from '../dist/coordination.js';
import { setRoleAdvisor, setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { pick, offeredTask } from '../dist/pick.js';
import { slotsOf, kindsOf, fresh, currentReservation, launchedBy } from '../dist/kinds.js';
import { waitForWork } from '../dist/mail-wait.js';
import { checkCommand } from '../dist/placement.js';
import { requestStop } from '../dist/control.js';
import { wake } from '../dist/wake.js';
import { enrollPendingWake, readPendingWake, stagePendingWake } from '../dist/pending-wake.js';
import { getNotificationProgress, saveNotificationProgress } from '../dist/notification-progress.js';
import { startNext, assertFinishStart, returnPicked, endReservation } from '../dist/supervisor-next.js';
import { openStart, rolesAsked } from '../dist/supervisor-start.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { registerCheckout } from '../dist/checkouts.js';
import { execFileSync } from 'node:child_process';

// T4155: work for a kind of worker. Each test builds the records it reads; no live role is touched.
const MODELS = { 'opus-1': 'claude-opus-5-5', 'opus-2': 'claude-opus-5-5', 'opus-3': 'claude-opus-5-5', 'astra-1': 'gpt-6.3-astra', 'astra-2': 'gpt-6.3-astra', 'astra-3': 'gpt-6.3-astra',
  'sonnet-opus-1': 'claude-sonnet-5-5', 'sonnet-opus-2': 'claude-sonnet-5-5', 'opus-x': 'claude-opus-5-5', astra: 'gpt-6.2-astra', 'opus-9': 'gpt-6.3-sol' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-kinds-')), path = join(dir, 'state.db'), meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal: ${20_000 * 1024} kB\nMemAvailable: ${16_000 * 1024} kB\n`);
  process.env.SASSATO_JOB_MEMINFO = meminfo; process.env.SASSATO_JOB_CORES = '8';
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  for (const [name, model] of Object.entries(MODELS)) setRole(s, name, { provider: /^claude/.test(model) ? 'claude' : 'codex', model });
  setRoleAdvisor(s, 'sonnet-opus-1', 'opus');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, path };
}
const as = (s, role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
const code = (fn, n, pattern) => assert.throws(fn, e => e.code === n && (!pattern || pattern.test(e.message)) || assert.fail(`${e.code}: ${e.message}`));
const iso = ms => new Date(ms).toISOString();
const finishing = roles => ({ supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles, finish_roles: roles, pick_start_roles: roles });
const live = (s, role, at = Date.now() - 60_000) => s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)', s.ws, role, 'claude', iso(at), iso(Date.now()));
const kindTask = (s, kind = 'opus-*', more = {}) => as(s, 'human', () => addTask(s, { title: `For ${kind}`, forRole: kind, ...more }));
/** A running managed generation of the role, started at `at`, with its launch intent's key. */
function generation(s, role, { key = 'initial', generation: g = 1, at = Date.now() - 60_000 } = {}) {
  if (!s.get('SELECT 1 FROM managed_controllers WHERE id=?', 'c1')) s.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,?,?,?)', 'c1', s.ws, 'human', '/tmp/lock', iso(at));
  const id = `w-${role}-${g}`, token = `token-${role}-${g}`.padEnd(40, 'x');
  s.run('DELETE FROM managed_transitions WHERE worker_id IN (SELECT id FROM managed_workers WHERE role=?)', role); s.run('DELETE FROM managed_workers WHERE role=?', role);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at) VALUES(?,?,?,?,?,?,'running','claude','d',?)", id, s.ws, role, 'c1', g, workerTokenHash(token), iso(at));
  s.run("INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at) VALUES(?,?,?,?,'released','{}',?,?)", `${id}-t`, id, g, key, iso(at), iso(at));
  return { id, generation: g, token };
}
/** A write by that generation itself, with its credentials, as its own session makes it. */
function byGeneration(path, role, made, fn) {
  const own = new Store(path, role, { managedCredentials: { generation: String(made.generation), token: made.token } }); own.use('team');
  try { return fn(own); } finally { own.close(); }
}

test('a kind is its exactly named slots of the right model; the orchestrator, coordinators and named roles are kept out, read each time', t => {
  const { s } = fixture(t);
  assert.deepEqual(slotsOf(s, 'opus-*').slots, ['opus-1', 'opus-2', 'opus-3']);
  assert.deepEqual(slotsOf(s, 'opus-*').left.map(l => l.role), ['opus-9']); // a sol model named like an opus slot
  assert.deepEqual(slotsOf(s, 'sonnet-opus-*').slots, ['sonnet-opus-1']);
  assert.match(slotsOf(s, 'sonnet-opus-*').left.find(l => l.role === 'sonnet-opus-2').why, /advisor \(none\)/);
  assert.deepEqual(slotsOf(s, 'astra-*').slots, ['astra-1', 'astra-2', 'astra-3']);
  as(s, 'human', () => setWorkspaceSettings(s, { orchestrator: 'astra-2', named_roles: ['opus-3'] }));
  assert.deepEqual(slotsOf(s, 'astra-*').slots, ['astra-1', 'astra-3']);
  assert.deepEqual(slotsOf(s, 'opus-*').slots, ['opus-1', 'opus-2']);
  as(s, 'human', () => setWorkspaceSettings(s, { orchestrator: 'astra-3' }));
  assert.deepEqual(slotsOf(s, 'astra-*').slots, ['astra-1', 'astra-2'], 'a new orchestrator moves the exclusion with it');
  assert.deepEqual(kindsOf(s, 'astra-1'), ['astra-*']); assert.deepEqual(kindsOf(s, 'astra'), []); assert.deepEqual(kindsOf(s, 'astra-3'), []);
  code(() => kindTask(s, 'haiku-*'), 2, /haiku-\* has no slot/);
  code(() => kindTask(s, 'Opus-*'), 2, /not a kind/);
  // A bare legacy role keeps its meaning.
  assert.equal(as(s, 'human', () => addTask(s, { title: 'Legacy', forRole: 'astra' })).for_role, 'astra');
});

test('a kind task has no owner and no role, and the trigger refuses both together (migration 47)', t => {
  const { s } = fixture(t);
  const row = kindTask(s);
  assert.equal(row.for_kind, 'opus-*'); assert.equal(row.for_role, null); assert.equal(row.owner, null);
  assert.throws(() => s.run('UPDATE tasks SET for_role=? WHERE id=?', 'opus-1', Number(row.id.slice(1))), /for a kind or for a role, not both/);
  code(() => as(s, 'human', () => addTask(s, { title: 'x', forRole: 'opus-*', owner: 'opus-1' })), 2, /has no owner/);
  code(() => as(s, 'human', () => addTask(s, { title: 'x', forRole: 'opus-*', spare: true })), 2, /not human-only, spare/);
});

test('fresh slots race for kind work: the first take wins, a slot that already took work is refused and not offered', t => {
  const { s } = fixture(t);
  const row = kindTask(s), other = as(s, 'human', () => addTask(s, { title: 'Earlier work', forRole: 'opus-2' }));
  for (const r of ['opus-1', 'opus-2', 'opus-3']) live(s, r);
  as(s, 'opus-2', () => takeTask(s, other.id));
  assert.equal(fresh(s, 'opus-1'), true); assert.equal(fresh(s, 'opus-2'), false);
  const listed = r => as(s, r, () => listTaskPage(s, { available: true })).items.map(x => x.id);
  assert.ok(listed('opus-1').includes(row.id)); assert.ok(!listed('opus-2').includes(row.id)); assert.ok(!listed('astra-1').includes(row.id));
  code(() => as(s, 'opus-2', () => takeTask(s, row.id)), 3, /wants a fresh session: opus-2's took T/);
  code(() => as(s, 'astra-1', () => takeTask(s, row.id)), 3, /not a slot of it/);
  assert.equal(as(s, 'opus-1', () => takeTask(s, row.id)).owner, 'opus-1');
  code(() => as(s, 'opus-3', () => takeTask(s, row.id)), 4, /not open for claiming/);
  assert.equal(s.task(row.id).for_kind, 'opus-*', 'the kind stays as provenance');
  // A slot with no live session is neither fresh nor eligible; a human takes any kind work.
  const next = kindTask(s);
  code(() => as(s, 'opus-x', () => takeTask(s, next.id)), 3, /not a slot of it/);
  assert.equal(as(s, 'human', () => takeTask(s, next.id)).owner, 'human');
});

test('the pick says new opus-*, offers it only to a fresh slot, and with no fresh slot says what would start one', t => {
  const { s } = fixture(t);
  const row = kindTask(s);
  let line = pick(s, { slots: 5, load: 0, mem: 9000 }).picked.find(p => p.task === row.id);
  assert.equal(line.kind, 'opus-*'); assert.match(line.why, /no fresh opus-\* slot is live/);
  live(s, 'opus-1'); live(s, 'opus-2');
  as(s, 'opus-2', () => takeTask(s, as(s, 'human', () => addTask(s, { title: 'Other', forRole: 'opus-2' })).id));
  line = pick(s, { slots: 5, load: 0, mem: 9000 }).picked.find(p => p.task === row.id);
  assert.doesNotMatch(line.why, /no fresh/);
  assert.equal(offeredTask(s, 'opus-1', { load: 0, mem: 9000 }), row.id);
  assert.equal(offeredTask(s, 'opus-2', { load: 0, mem: 9000 }), undefined);
  // No capacity: the task waits open, nothing is started.
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='supervisor-start'").n, 0);
  assert.equal(s.task(row.id).status, 'open');
});

test('handoff to a kind gives the task back to it; a named handoff or retarget clears the kind; owned work is not retargeted', t => {
  const { s } = fixture(t);
  live(s, 'opus-1');
  const row = as(s, 'human', () => addTask(s, { title: 'Named first', forRole: 'opus-1' }));
  as(s, 'opus-1', () => takeTask(s, row.id));
  code(() => as(s, 'human', () => updateTask(s, row.id, { version: s.task(row.id).version, forRole: 'opus-*' })), 4, /held by opus-1/);
  let back = as(s, 'opus-1', () => handoffTask(s, row.id, 'opus-*', 'Any fresh opus slot can do the rest'));
  assert.deepEqual([back.owner, back.for_role, back.for_kind, back.status], [null, null, 'opus-*', 'open']);
  assert.equal(as(s, 'human', () => releaseTask(s, (as(s, 'human', () => takeTask(s, row.id))).id, 'not now')).for_kind, 'opus-*', 'release keeps the kind');
  back = as(s, 'human', () => handoffTask(s, row.id, 'opus-2', 'opus-2 knows this code', { context: 'opus-2 wrote the parser this touches last week' }));
  assert.deepEqual([back.owner, back.for_role, back.for_kind], ['opus-2', 'opus-2', null]);
  const ctx = s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='handed-off' ORDER BY id DESC LIMIT 1", row.id);
  assert.equal(JSON.parse(ctx.detail).context.text, 'opus-2 wrote the parser this touches last week');
  // A coordinator retargets open, unowned kind work; naming a slot clears the kind.
  as(s, 'human', () => setWorkspaceSettings(s, { orchestrator: 'astra-2' }));
  const open = kindTask(s);
  const named = as(s, 'astra-2', () => updateTask(s, open.id, { version: open.version, forRole: 'opus-3', context: 'opus-3 holds the review of the same files', placementReason: 'The files are read there already' }));
  assert.deepEqual([named.for_role, named.for_kind], ['opus-3', null]);
  const again = as(s, 'astra-2', () => updateTask(s, open.id, { version: named.version, forRole: 'opus-*', placementReason: 'The files are read there already' }));
  assert.deepEqual([again.for_role, again.for_kind], [null, 'opus-*']);
});

test('a slot named without context warns, or with slot_context refuse is refused; a role that is no slot is never asked', t => {
  const { s } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, { orchestrator: 'astra-2' }));
  const row = as(s, 'astra-2', () => addTask(s, { title: 'Named', forRole: 'opus-1' }));
  const made = JSON.parse(s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='created'", row.id).detail);
  assert.deepEqual(made.context, { role: 'opus-1', text: null });
  as(s, 'human', () => setWorkspaceSettings(s, { ...workspaceSettings(s), slot_context: 'refuse' }));
  code(() => as(s, 'astra-2', () => addTask(s, { title: 'Named', forRole: 'opus-1' })), 3, /slot_context is refuse/);
  assert.ok(as(s, 'astra-2', () => addTask(s, { title: 'Named', forRole: 'opus-1', context: 'opus-1 merged the change this one follows' })));
  assert.ok(as(s, 'astra-2', () => addTask(s, { title: 'Legacy', forRole: 'astra' })));
  code(() => as(s, 'astra-2', () => addTask(s, { title: 'x', forRole: 'astra', context: 'a context for a role that is no slot' })), 2, /--context goes with a slot/);
});

test('a kind read is given once per submission: a second slot and the same slot again are refused, a named one counts, a new submission reopens it', t => {
  const { s } = fixture(t);
  const row = as(s, 'human', () => addTask(s, { title: 'Read me', forRole: 'opus-1' }));
  as(s, 'opus-1', () => takeTask(s, row.id));
  let sub = as(s, 'opus-1', () => submitTask(s, row.id, 'done', ['astra-*', 'astra-3']));
  const detail = JSON.parse(s.get("SELECT detail FROM events WHERE entity='task' AND entity_id=? AND action='submitted'", row.id).detail);
  assert.deepEqual([detail.reviewers, detail.reviewer_kinds], [['astra-3'], ['astra-*']]);
  let v = as(s, 'astra-1', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: sub.version }));
  code(() => as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'me too', expected_version: v.version })), 4, /given by astra-1/);
  code(() => as(s, 'astra-1', () => reviewTask(s, row.id, { approve: false, note: 'second thoughts', expected_version: v.version })), 4, /given by astra-1/);
  v = as(s, 'astra-3', () => reviewTask(s, row.id, { approve: true, note: 'named read', expected_version: v.version }));
  assert.equal(v.reviewed_by, 'astra-3');
  v = as(s, 'human', () => reviewTask(s, row.id, { approve: false, note: 'again', expected_version: v.version }));
  sub = as(s, 'opus-1', () => submitTask(s, row.id, 'fixed', ['astra-*']));
  assert.equal(as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'new submission', expected_version: sub.version })).reviewed_by, 'astra-2');
  // Own work: a kind of the author's family is refused at the submission.
  as(s, 'human', () => reviewTask(s, row.id, { approve: false, note: 'once more', expected_version: s.task(row.id).version }));
  assert.throws(() => as(s, 'opus-1', () => submitTask(s, row.id, 'again', ['opus-*'])), /Placement refused|own/);
});

test('mail to a kind is taken (T4245), and a bare legacy name is a role', t => {
  const { s } = fixture(t);
  assert.equal(as(s, 'opus-1', () => send(s, ['astra-*'], 'Can one of you read this?')).kind, 'astra-*');
  assert.ok(as(s, 'opus-1', () => send(s, ['astra'], 'For the legacy role')).id);
});

test('migration 47: an older database gains for_kind with its rows unchanged', t => {
  const { s, path } = fixture(t);
  const row = as(s, 'human', () => addTask(s, { title: 'Old', forRole: 'opus-1' }));
  s.close();
  const old = new Store(path, 'human'); old.db.exec(stripKindSql + 'PRAGMA user_version=46'); old.close();
  const again = new Store(path, 'human'); again.use('team');
  const back = again.task(row.id);
  assert.deepEqual([back.for_role, back.for_kind], ['opus-1', null]);
  assert.equal(again.get('SELECT max(version) v FROM schema_migrations').v, SCHEMA_VERSION);
  again.close();
});

test('a start holds kind work for the slot: the request stays the last START event, only its launched generation claims it, a refusal writes nothing', t => {
  const { s, path } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1', 'opus-2'])));
  const row = kindTask(s), request = id => Number(id);
  // The hold, as the retirement's transaction writes it (startNext's own writes; its start checks are read first).
  let asked;
  s.tx(() => as(s, 'human', () => {
    const r = s.event('supervisor-start', 'opus-1', 'requested', { task: row.id, checkout: 'c', by: 'finish', picked: true, provider: 'claude', model: 'claude-opus-5-5', reserved: { kind: 'opus-*', retired: { worker_id: 'w-old', generation: 1 } } });
    s.run("UPDATE tasks SET owner='opus-1',version=version+1 WHERE id=?", Number(row.id.slice(1)));
    s.event('task', row.id, 'assigned', { before: { owner: null }, after: { owner: 'opus-1' }, reservation: { request: r, kind: 'opus-*', slot: 'opus-1' } });
    asked = r;
  }));
  assert.equal(openStart(s, 'opus-1').id, asked); assert.deepEqual(openStart(s, 'opus-1').reserved.kind, 'opus-*');
  assert.ok(rolesAsked(s).includes('opus-1'));
  assert.equal(currentReservation(s, s.task(row.id)).request, request(asked));
  // Another slot, an attended session of the slot, and a wrong generation are refused; the owner stays and nothing is written.
  live(s, 'opus-2'); live(s, 'opus-1');
  const version = s.task(row.id).version;
  code(() => as(s, 'opus-2', () => takeTask(s, row.id)), 4, /assigned to another role/);
  code(() => as(s, 'opus-1', () => takeTask(s, row.id)), 4, /this session of opus-1 is not it/);
  const wrong = generation(s, 'opus-1', { key: 'start-99999' });
  assert.throws(() => as(s, 'opus-1', () => takeTask(s, row.id)), /Managed worker (generation|authentication)/); // an unmanaged session of the slot cannot write at all
  code(() => byGeneration(path, 'opus-1', wrong, own => takeTask(own, row.id)), 4, /this session of opus-1 is not it/);
  assert.equal(s.task(row.id).version, version); assert.equal(s.task(row.id).owner, 'opus-1');
  // An early claim: the launch intent exists, the outcome is not written yet.
  const right = generation(s, 'opus-1', { key: `start-${asked}`, generation: 2 });
  assert.equal(launchedBy(s, 'opus-1', asked), true);
  const taken = byGeneration(path, 'opus-1', right, own => takeTask(own, row.id));
  assert.deepEqual([taken.owner, taken.status, taken.for_kind], ['opus-1', 'doing', 'opus-*']);
  // The claim used the hold: a late refusal of that start, or the supervisor's return, writes nothing.
  assert.equal(currentReservation(s, s.task(row.id)), undefined);
  const after = s.task(row.id).version;
  s.tx(() => as(s, 'human', () => s.event('supervisor-start', 'opus-1', 'refused', { reason: 'late' })));
  s.tx(() => as(s, 'human', () => returnPicked(s, 'opus-1', { ...openStart(s, 'opus-1') ?? { id: asked, task: row.id, by: 'finish', picked: true, reserved: { kind: 'opus-*' } } }, 'late')));
  assert.equal(s.tx(() => as(s, 'human', () => endReservation(s, row.id, asked, 'forced'))), false);
  assert.equal(s.task(row.id).version, after); assert.equal(s.task(row.id).owner, 'opus-1');
});

/** startNext in a retirement-like transaction for a slot with no managed record, its checkout registered nowhere (startable is read, and its checkout check refuses). */
test('startNext: a kind task is held with the request written first; a refused start gives it back, a bound checkout or a later assignment keeps it', t => {
  const { s } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1'])));
  const hold = (task) => s.tx(() => as(s, 'human', () => {
    const r = s.event('supervisor-start', 'opus-1', 'requested', { task, checkout: 'c', by: 'finish', picked: true, provider: 'claude', model: 'claude-opus-5-5', reserved: { kind: 'opus-*', retired: null } });
    const row = s.task(task);
    s.run("UPDATE tasks SET owner='opus-1',version=version+1 WHERE id=?", row.id);
    s.event('task', task, 'assigned', { before: { owner: null }, after: { owner: 'opus-1' }, reservation: { request: r, kind: 'opus-*', slot: 'opus-1' } });
    return r;
  }));
  const refuse = r => s.tx(() => as(s, 'human', () => { s.event('supervisor-start', 'opus-1', 'refused', { reason: 'test' }); returnPicked(s, 'opus-1', { id: r, task: s.get("SELECT json_extract(detail,'$.task') t FROM events WHERE id=?", r).t, by: 'finish', picked: true, reserved: { kind: 'opus-*' } }, 'test'); }));
  // Refused: back to the kind.
  const a = kindTask(s), ra = hold(a.id);
  refuse(ra);
  assert.deepEqual([s.task(a.id).owner, s.task(a.id).for_kind, s.task(a.id).status], [null, 'opus-*', 'open']);
  assert.equal(s.get("SELECT action FROM events WHERE entity='task' AND entity_id=? ORDER BY id DESC LIMIT 1", a.id).action, 'reservation-ended');
  // A later named handoff stays: the hold is not current any more.
  const b = kindTask(s), rb = hold(b.id);
  as(s, 'human', () => handoffTask(s, b.id, 'opus-3', 'opus-3 should do this', { context: 'opus-3 knows the files from T1' }));
  refuse(rb);
  assert.deepEqual([s.task(b.id).owner, s.task(b.id).for_role, s.task(b.id).for_kind], ['opus-3', 'opus-3', null]);
  // A stale request cannot end a newer hold of the same slot.
  const c = kindTask(s), rc1 = hold(c.id);
  s.tx(() => as(s, 'human', () => { s.event('supervisor-start', 'opus-1', 'refused', { reason: 'cut' }); }));
  s.run("UPDATE tasks SET owner=NULL,version=version+1 WHERE id=?", Number(c.id.slice(1)));
  s.tx(() => as(s, 'human', () => s.event('task', c.id, 'reservation-ended', { before: { owner: 'opus-1' }, after: { owner: null } })));
  const rc2 = hold(c.id);
  assert.equal(s.tx(() => as(s, 'human', () => endReservation(s, c.id, rc1, 'stale'))), false);
  assert.equal(currentReservation(s, s.task(c.id)).request, rc2);
  // A pending handoff keeps the hold, said once.
  s.tx(() => as(s, 'human', () => s.event('task-handoff', c.id, 'pending', { to: 'opus-2' })));
  assert.equal(s.tx(() => as(s, 'human', () => endReservation(s, c.id, rc2, 'refused'))), false);
  assert.equal(s.tx(() => as(s, 'human', () => endReservation(s, c.id, rc2, 'refused'))), false);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='task-reservation' AND entity_id=? AND action='kept'", c.id).n, 1);
  assert.equal(s.task(c.id).owner, 'opus-1');
});

test('assertFinishStart refuses a held start once the slot left the kind, placement refuses it, or the task changed', t => {
  const { s } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1'])));
  const row = kindTask(s);
  const r = s.tx(() => as(s, 'human', () => {
    const id = s.event('supervisor-start', 'opus-1', 'requested', { task: row.id, checkout: 'c', by: 'finish', picked: true, provider: 'claude', model: 'claude-opus-5-5', reserved: { kind: 'opus-*', retired: null } });
    s.run("UPDATE tasks SET owner='opus-1',version=version+1 WHERE id=?", Number(row.id.slice(1)));
    s.event('task', row.id, 'assigned', { before: { owner: null }, after: { owner: 'opus-1' }, reservation: { request: id, kind: 'opus-*', slot: 'opus-1' } });
    return id;
  }));
  const asked = () => openStart(s, 'opus-1');
  as(s, 'human', () => assertFinishStart(s, 'opus-1', asked()));
  as(s, 'human', () => setWorkspaceSettings(s, { ...workspaceSettings(s), orchestrator: 'opus-1' }));
  code(() => as(s, 'human', () => assertFinishStart(s, 'opus-1', asked())), 4, /no longer a slot of opus-\*/);
  as(s, 'human', () => setWorkspaceSettings(s, { ...workspaceSettings(s), orchestrator: null }));
  as(s, 'human', () => updateTask(s, row.id, { version: s.task(row.id).version, forRole: 'opus-2', context: 'opus-2 is the better place for this' }));
  code(() => as(s, 'human', () => assertFinishStart(s, 'opus-1', asked())), 4, /no longer held for this start/);
  assert.equal(r, asked().id);
});

test('the retirement round itself: startNext holds the picked kind work, the launch it asks for claims it, and a later round gives back a hold its start never took', t => {
  const { s, path } = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'sassato-kinds-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-b', 'main'); writeFileSync(join(root, 'file.txt'), 'initial'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Initial');
  const checkout = registerCheckout(s, root).checkout_id;
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1', 'opus-2'])));
  const row = kindTask(s), room = { load: 0, mem: 9000 };
  const asked = s.tx(() => { s.event('supervisor-replace', 'opus-1', 'retired', { reason: 'test', worker_id: 'w-old', generation: 3 }); return startNext(s, 'opus-1', checkout, room, { worker_id: 'w-old', generation: 3 }); });
  assert.equal(asked.task, row.id, JSON.stringify(asked));
  const start = openStart(s, 'opus-1');
  assert.deepEqual(start.reserved, { kind: 'opus-*', retired: { worker_id: 'w-old', generation: 3 } });
  assert.ok(rolesAsked(s).includes('opus-1'));
  const held = s.task(row.id);
  assert.deepEqual([held.owner, held.for_role, held.for_kind, held.status], ['opus-1', null, 'opus-*', 'open']);
  assert.equal(currentReservation(s, held).request, start.id);
  const last = s.get("SELECT action FROM events WHERE entity='supervisor-start' AND entity_id='opus-1' ORDER BY id DESC LIMIT 1");
  assert.equal(last.action, 'requested', 'the request stays the last START event');
  as(s, 'human', () => assertFinishStart(s, 'opus-1', start));
  // Another slot's round does not take what is held.
  assert.notEqual(s.tx(() => startNext(s, 'opus-2', checkout, room))?.task, row.id);
  // The launch it asked for, keyed as the supervisor keys it, claims the hold.
  const made = generation(s, 'opus-1', { key: `start-${start.id}`, generation: 4 });
  const taken = byGeneration(path, 'opus-1', made, own => takeTask(own, row.id));
  assert.deepEqual([taken.owner, taken.status], ['opus-1', 'doing']);
  assert.equal(currentReservation(s, s.task(row.id)), undefined);
  // A hold whose start was refused before its generation took it goes back at the role's next round.
  s.run("DELETE FROM managed_transitions WHERE worker_id IN (SELECT id FROM managed_workers WHERE role='opus-1')"); s.run("DELETE FROM managed_workers WHERE role='opus-1'");
  s.run("UPDATE tasks SET status='done' WHERE id=?", Number(row.id.slice(1)));
  const next = kindTask(s);
  assert.equal(s.tx(() => startNext(s, 'opus-1', checkout, room)).task, next.id);
  const first = openStart(s, 'opus-1').id;
  s.tx(() => as(s, 'human', () => s.event('supervisor-start', 'opus-1', 'refused', { reason: 'test' })));
  assert.equal(s.tx(() => startNext(s, 'opus-1', checkout, room)).task, next.id);
  const second = openStart(s, 'opus-1').id;
  assert.ok(second > first);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='task' AND entity_id=? AND action='reservation-ended'", next.id).n, 1);
  assert.equal(currentReservation(s, s.task(next.id)).request, second);
});

test('kind work a slot already took stays its own through a drop and a reopen, or a blocker resolved: no hold is asked of it (T4155)', t => {
  const { s } = fixture(t);
  live(s, 'opus-1'); live(s, 'opus-2');
  const row = kindTask(s);
  as(s, 'opus-1', () => takeTask(s, row.id));
  as(s, 'opus-1', () => dropTask(s, row.id, 'not needed after all'));
  as(s, 'human', () => reopenTask(s, row.id, 'needed again'));
  let back = s.task(row.id);
  assert.deepEqual([back.owner, back.status, back.for_kind], ['opus-1', 'open', 'opus-*']);
  // Its owner takes it again (not fresh any more); another slot is refused by the owner check.
  code(() => as(s, 'opus-2', () => takeTask(s, row.id)), 4, /assigned to another role/);
  assert.equal(as(s, 'opus-1', () => takeTask(s, row.id)).status, 'doing');
  as(s, 'opus-1', () => blockTask(s, row.id, { kind: 'other', waitingOn: 'human', body: 'Waiting for an answer' }));
  const blocker = s.get('SELECT id FROM blockers WHERE task_id=? ORDER BY id DESC LIMIT 1', Number(row.id.slice(1))).id;
  as(s, 'human', () => resolveBlocker(s, `B${blocker}`, 'answered'));
  back = s.task(row.id);
  if (back.status === 'open') assert.equal(as(s, 'opus-1', () => takeTask(s, row.id)).status, 'doing');
  else assert.equal(back.owner, 'opus-1');
});

test('a launch task handed back to its kind counts as passed on for idle shutdown; a release alone does not (T4155)', t => {
  const { s } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1'])));
  live(s, 'opus-1');
  const row = kindTask(s);
  as(s, 'opus-1', () => takeTask(s, row.id));
  const w = { role: 'opus-1', context: JSON.stringify({ evidence_kind: 'supervised', task_id: row.id }) };
  assert.equal(idleWorkFinished(s, w), false);
  as(s, 'opus-1', () => releaseTask(s, row.id, 'not mine to finish'));
  assert.equal(idleWorkFinished(s, w), false, 'a release keeps the same fields and does not count');
  as(s, 'human', () => takeTask(s, row.id));
  as(s, 'human', () => handoffTask(s, row.id, 'opus-*', 'Any fresh opus slot can finish this'));
  assert.equal(idleWorkFinished(s, w), true);
  // Round 3: another slot claiming the handed-off task keeps the handoff; the role taking it back again does not.
  live(s, 'opus-2');
  assert.equal(as(s, 'opus-2', () => takeTask(s, row.id)).owner, 'opus-2');
  assert.equal(idleWorkFinished(s, w), true, 'another slot claiming it keeps the handoff');
  as(s, 'opus-2', () => handoffTask(s, row.id, 'opus-1', 'Back to you'));
  as(s, 'opus-1', () => takeTask(s, row.id));
  as(s, 'opus-1', () => releaseTask(s, row.id, 'not mine after all'));
  assert.equal(idleWorkFinished(s, w), false, 'taken back after the handoff, then only released');
});

test('the task-ready wake reaches a slot for feedback routed to its kind, and nobody for unrouted feedback (T5053)', async t => {
  const { s, path } = fixture(t);
  live(s, 'opus-1');
  const since = s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n;
  const read = async () => {
    const r = new Store(path, 'opus-1', { readonly: true }); r.use('team');
    try { return await waitForWork(r, { settle: 0, timeout: 1, since, stopFile: join(tmpdir(), 'no-such-stop-file') }); } finally { r.close(); }
  };
  as(s, 'human', () => addTask(s, { title: 'Feedback (tokens): unrouted' }));
  assert.equal((await read()).reason, 'timeout');
  const row = as(s, 'human', () => addTask(s, { title: 'Feedback (workflow): routed', forRole: 'opus-*' }));
  const got = await read();
  assert.deepEqual([got.reason, got.tasks], ['task-ready', [row.id]]);
});

// T4315 (from T4312): a task-ready wake for kind work reaches only a slot that could take it now.
test('the task-ready wake for kind work skips a slot the fresh-session rule would refuse', async t => {
  const { s, path } = fixture(t);
  for (const r of ['opus-1', 'opus-2']) live(s, r);
  const earlier = as(s, 'human', () => addTask(s, { title: 'Earlier work', forRole: 'opus-2' }));
  as(s, 'opus-2', () => takeTask(s, earlier.id));
  const since = s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n;
  const row = kindTask(s);
  for (const [role, expected] of [['opus-1', 'task-ready'], ['opus-2', 'timeout']]) {
    const r = new Store(path, role, { readonly: true }); r.use('team');
    try {
      const got = await waitForWork(r, { settle: 0, timeout: 1, since, stopFile: join(tmpdir(), 'no-such-stop-file') });
      assert.equal(got.reason, expected, `${role}: ${JSON.stringify(got).slice(0, 200)}`);
      if (expected === 'task-ready') assert.deepEqual(got.tasks, [row.id]);
    } finally { r.close(); }
  }
});

test('a staged task-ready entry is judged again at delivery: a slot that took other work since is not told of the kind task (T4315)', async t => {
  const { s, path } = fixture(t);
  const thread = '3f1d2c4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const slot = new Store(path, 'astra-2'); slot.use('team'); t.after(() => { if (slot.db.isOpen) slot.close(); });
  const session = registerSession(slot, { provider: 'codex', external_id: thread });
  s.run('UPDATE sessions SET started_at=? WHERE workspace_id=? AND role=?', iso(Date.now() - 3_600_000), s.ws, 'astra-2');
  const epoch = enrollPendingWake(slot, { session: Number(session.id.slice(1)), thread });
  saveNotificationProgress(slot, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 });
  const progress = getNotificationProgress(slot);
  const row = kindTask(s, 'astra-*');
  const result = await waitForWork(slot, { since: progress.cursor, settle: 0, timeout: 1 });
  assert.equal(result.reason, 'task-ready'); assert.deepEqual(result.tasks, [row.id], 'eligible when staged');
  stagePendingWake(slot, epoch, progress, result);
  // the slot takes work of its own before the digest is read: it is no longer a fresh slot
  const own = as(s, 'human', () => addTask(s, { title: 'Own work', forRole: 'astra-2' }));
  as(s, 'astra-2', () => takeTask(s, own.id));
  const read = readPendingWake(slot, thread);
  const shown = JSON.stringify(read.result);
  assert.ok(!read.result.tasks?.includes(row.id), shown);
  assert.equal(read.result.reason, 'digest'); assert.equal(read.result.digest.entries[0].kind, 'overtaken');
  assert.match(read.result.digest.entries[0].summary, new RegExp(`${row.id} is for a kind`));
  assert.equal(read.commit().saved, true, 'the cursor still advances');
  // and still staged for a slot that stays fresh: nothing is dropped
  code(() => as(s, 'astra-2', () => takeTask(s, row.id)), 3, /wants a fresh session/);
});

test('a staged digest entry for two ready tasks shows only the one still takeable under it (T4315)', async t => {
  const { s, path } = fixture(t);
  const thread = '4a2e3d5f-6b7c-4d8e-9f0a-1b2c3d4e5f60';
  const slot = new Store(path, 'astra-2'); slot.use('team'); t.after(() => { if (slot.db.isOpen) slot.close(); });
  const session = registerSession(slot, { provider: 'codex', external_id: thread });
  s.run('UPDATE sessions SET started_at=? WHERE workspace_id=? AND role=?', iso(Date.now() - 3_600_000), s.ws, 'astra-2');
  const epoch = enrollPendingWake(slot, { session: Number(session.id.slice(1)), thread });
  saveNotificationProgress(slot, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 });
  const progress = getNotificationProgress(slot);
  const first = kindTask(s, 'astra-*'), second = kindTask(s, 'astra-*');
  const staged = await waitForWork(slot, { since: progress.cursor, settle: 0, timeout: 1 });
  // a digest entry naming both tasks, as one parent's completion makes two dependents ready together
  const entry = { id: first.id, from: 'human', kind: 'task-ready', task: first.id, tasks: [first.id, second.id], group: 'other', summary: 'both ready' };
  stagePendingWake(slot, epoch, progress, { ...staged, task: first.id, tasks: [first.id, second.id], digest: { entries: [entry], total: 1, flush: 'immediate', settle: 0, settle_max: 0, has_more: false } });
  // the slot takes work of its own, and the second task is named to it: only the first is refused now
  const own = as(s, 'human', () => addTask(s, { title: 'Own work', forRole: 'astra-2' }));
  as(s, 'astra-2', () => takeTask(s, own.id));
  as(s, 'human', () => updateTask(s, second.id, { version: s.task(second.id).version, forRole: 'astra-2', context: 'astra-2 holds the same files' }));
  process.env.CODEX_THREAD_ID = thread; t.after(() => { delete process.env.CODEX_THREAD_ID; });
  const out = await wake(slot, { pending: true });
  assert.ok(!new RegExp(`${first.id} · from [^\\n]* · task-ready`).test(out.text), out.text);
  assert.match(out.text, new RegExp(`${second.id} · from [^\\n]* · task-ready`), out.text);
  assert.equal(out.commit().saved, true);
});

/**
 * T4554: the check's answer and the take's own at the same state: refused with the take's words, or not refused and taken. The
 * check writes nothing, and is asked by someone else than the taker.
 */
function agree(s, task, role, why, take = () => as(s, role, () => takeTask(s, task))) {
  const state = () => JSON.stringify([s.get('SELECT total_changes() n').n, s.get('SELECT max(id) id FROM events').id, s.task(task)]), before = state();
  const said = as(s, 'human', () => checkCommand(s, task, role, 'take')); assert.equal(state(), before, 'the check writes nothing');
  const refusals = said.findings.filter(f => f.level === 'refuse');
  if (!why) { assert.deepEqual([said.refused, refusals], [false, []]); assert.equal(take().owner, role); return; }
  assert.equal(said.refused, true); const claim = refusals.filter(f => f.rule === 'claim'); assert.equal(claim.length, 1); assert.match(claim[0].text, why);
  assert.throws(take, e => e.message === claim[0].text || assert.fail(e.message)); assert.equal(state(), before, 'the refused take writes nothing');
}

test('placement check --act take says what the take says: kinds, names, state, blockers, STOP (T4554)', t => {
  const { s } = fixture(t), add = (more = {}) => as(s, 'human', () => addTask(s, { title: `Task ${Math.random()}`, ...more })).id;
  for (const r of ['opus-1', 'opus-2', 'opus-3', 'astra-1']) live(s, r);
  // Kept for a kind: another kind's slot, a slot with no session, one that already took work, a fresh one.
  const kind = kindTask(s).id, earlier = add({ forRole: 'opus-2' });
  agree(s, kind, 'astra-1', /not a slot of it/); agree(s, kind, 'opus-9', /not a slot of it/); agree(s, kind, 'sonnet-opus-1', /not a slot of it/);
  agree(s, earlier, 'opus-2'); agree(s, kind, 'opus-2', /wants a fresh session: opus-2's took T/);
  // Rerouted by name, it is that role's, fresh or not, and nobody else's.
  as(s, 'human', () => updateTask(s, kind, { version: s.task(kind).version, forRole: 'opus-2', context: 'opus-2 wrote what this task changes last week' }));
  agree(s, kind, 'opus-1', /is for opus-2/); agree(s, kind, 'opus-2'); agree(s, kind, 'opus-1', /not open for claiming/); agree(s, kind, 'opus-2', /you already hold it/);
  const fresh = kindTask(s).id; agree(s, fresh, 'opus-1');
  // Ordinary work, work of another role, human-only work, and one that waits on another.
  agree(s, add(), 'opus-2'); agree(s, add({ forRole: 'opus-3' }), 'opus-1', /is for opus-3/); agree(s, add({ humanOnly: true }), 'opus-1', /Human-only/);
  const first = add(), next = add(); as(s, 'human', () => addDependency(s, next, first)); agree(s, next, 'opus-3', /unresolved blockers: D/);
  agree(s, kindTask(s).id, 'human');
  // Its own lapsed claim is renewed, not refused.
  s.run('UPDATE tasks SET lease_until=? WHERE id=?', iso(Date.now() - 1000), Number(fresh.slice(1))); agree(s, fresh, 'opus-1');
  // A STOP on the role; the other acts are answered as before.
  const last = add(); as(s, 'human', () => requestStop(s, ['opus-3'])); agree(s, last, 'opus-3', /Stop requested for opus-3/);
  assert.ok(!checkCommand(s, last, 'opus-3', 'route').findings.some(f => f.rule === 'claim')); assert.ok(!checkCommand(s, last, 'opus-3', 'read').findings.some(f => f.rule === 'claim'));
});

test('placement check --act take: a start\'s reservation, a placement refusal beside the claim, and a take that asks again (T4554)', t => {
  const { s, path } = fixture(t);
  as(s, 'human', () => setWorkspaceSettings(s, finishing(['opus-1', 'opus-2'])));
  const id = kindTask(s).id, n = Number(id.slice(1));
  const asked = s.tx(() => as(s, 'human', () => {
    const r = s.event('supervisor-start', 'opus-1', 'requested', { task: id, checkout: 'c', by: 'finish', picked: true, provider: 'claude', model: 'claude-opus-5-5', reserved: { kind: 'opus-*', retired: { worker_id: 'w-old', generation: 1 } } });
    s.run("UPDATE tasks SET owner='opus-1',version=version+1 WHERE id=?", n);
    s.event('task', id, 'assigned', { before: { owner: null }, after: { owner: 'opus-1' }, reservation: { request: r, kind: 'opus-*', slot: 'opus-1' } });
    return r;
  }));
  live(s, 'opus-1'); live(s, 'opus-2'); agree(s, id, 'opus-2', /assigned to another role/); agree(s, id, 'opus-1', /this session of opus-1 is not it/);
  const own = made => () => byGeneration(path, 'opus-1', made, x => takeTask(x, id));
  agree(s, id, 'opus-1', /this session of opus-1 is not it/, own(generation(s, 'opus-1', { key: 'start-99999' })));
  agree(s, id, 'opus-1', undefined, own(generation(s, 'opus-1', { key: `start-${asked}`, generation: 2 })));
  // Both reasons are told; the take stops at the first.
  const tier = as(s, 'human', () => addTask(s, { title: 'Tier', needs: 'tier-1', forRole: 'astra-2' })).id;
  assert.deepEqual(checkCommand(s, tier, 'opus-2', 'take').findings.filter(f => f.level === 'refuse').map(f => f.rule), ['claim', 'model-tier']);
  // An answer binds nothing: what changed since is asked again as the take writes.
  const race = kindTask(s).id; assert.equal(checkCommand(s, race, 'opus-2', 'take').refused, false);
  as(s, 'opus-2', () => takeTask(s, as(s, 'human', () => addTask(s, { title: 'In between', forRole: 'opus-2' })).id)); agree(s, race, 'opus-2', /wants a fresh session/);
});

test('feedback routed to a kind is work for it, unless blocked; unrouted feedback waits for the daily read (T5053)', t => {
  const { s } = fixture(t);
  live(s, 'opus-1'); live(s, 'astra-1');
  const picks = () => pick(s, { slots: 5, load: 0, mem: 9000 }).picked;
  const unrouted = as(s, 'human', () => addTask(s, { title: 'Feedback (tokens): unrouted' }));
  assert.deepEqual(picks(), []);
  assert.equal(offeredTask(s, 'opus-1', { load: 0, mem: 9000 }), undefined);
  const row = as(s, 'human', () => addTask(s, { title: 'Feedback (workflow): routed', forRole: 'opus-*' }));
  assert.deepEqual(picks().map(p => [p.task, p.kind]), [[row.id, 'opus-*']]);
  assert.equal(offeredTask(s, 'opus-1', { load: 0, mem: 9000 }), row.id);
  assert.equal(offeredTask(s, 'astra-1', { load: 0, mem: 9000 }), undefined);
  as(s, 'human', () => blockTask(s, row.id, { kind: 'other', waitingOn: 'human', body: 'Parked' }));
  assert.deepEqual(picks(), []);
  const blocker = s.get('SELECT id FROM blockers WHERE task_id=? ORDER BY id DESC LIMIT 1', Number(row.id.slice(1))).id;
  as(s, 'human', () => resolveBlocker(s, `B${blocker}`, 'Ready'));
  assert.deepEqual(picks().map(p => p.task), [row.id]);
  assert.ok(!picks().some(p => p.task === unrouted.id));
});

test('work in review is submitted again: another reader, a new head; the earlier verdict falls away and the reader left out is told (T6294)', t => {
  const { s } = fixture(t);
  const row = as(s, 'human', () => addTask(s, { title: 'Read me', forRole: 'opus-1' }));
  as(s, 'opus-1', () => takeTask(s, row.id));
  let sub = as(s, 'opus-1', () => submitTask(s, row.id, 'at 1a2b3c4', ['astra-1']));
  assert.equal(as(s, 'astra-1', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: sub.version })).reviewed_by, 'astra-1');
  code(() => as(s, 'opus-2', () => submitTask(s, row.id, 'not mine', ['astra-1'])), 3);
  sub = as(s, 'opus-1', () => submitTask(s, row.id, 'at 5d6e7f8', ['astra-3']));
  assert.deepEqual([sub.status, sub.reviewed_by], ['review', null], 'the approval was of the earlier head');
  const told = s.all("SELECT r.recipient, m.body FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE m.body LIKE '%no longer asked of you%'");
  assert.deepEqual(told.map(m => m.recipient), ['astra-1']);
  // The slot of a kind that gave the read is told when another kind is asked.
  sub = as(s, 'opus-1', () => submitTask(s, row.id, 'to a kind', ['astra-*']));
  as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: sub.version }));
  const running = s.task(row.id).version;
  as(s, 'opus-1', () => submitTask(s, row.id, 'to the same kind', ['astra-*']));
  // A reader still on the earlier version is refused; the new read may be another slot's, and is given once.
  code(() => as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'late', expected_version: running })), 4, /changed/);
  as(s, 'astra-1', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: s.task(row.id).version }));
  code(() => as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'second', expected_version: s.task(row.id).version })), 4, /given by astra-1/);
  as(s, 'opus-1', () => submitTask(s, row.id, 'to the same kind once more', ['astra-*']));
  assert.equal(s.all("SELECT 1 FROM messages WHERE body LIKE '%no longer asked of you%'").length, 1, 'astra-3 and astra-2 are slots of the kind asked');
  as(s, 'astra-2', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: s.task(row.id).version }));
  as(s, 'opus-1', () => submitTask(s, row.id, 'to one of them', ['astra-3']));
  assert.deepEqual(s.all("SELECT r.recipient FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE m.body LIKE '%no longer asked of you%' ORDER BY m.id").map(m => m.recipient), ['astra-1', 'astra-2']);
  // Nobody named: a person made the task, so everyone who may read it is asked and nobody is left out.
  as(s, 'opus-1', () => submitTask(s, row.id, 'to anyone'));
  assert.equal(s.all("SELECT 1 FROM messages WHERE body LIKE '%no longer asked of you%'").length, 2);
  as(s, 'opus-1', () => submitTask(s, row.id, 'to astra-3 again', ['astra-3']));
  // The same reader for a new head: nobody was left out.
  sub = as(s, 'opus-1', () => submitTask(s, row.id, 'at 9a8b7c6', ['astra-3']));
  assert.equal(s.all("SELECT 1 FROM messages WHERE body LIKE '%no longer asked of you%'").length, 2);
  assert.equal(as(s, 'astra-3', () => reviewTask(s, row.id, { approve: true, note: 'fine', expected_version: sub.version })).reviewed_by, 'astra-3');
});

test('a creator who was asked without being named is told when another reader is (T6294)', t => {
  const { s } = fixture(t);
  const row = as(s, 'astra-2', () => addTask(s, { title: 'Made by a worker', forRole: 'opus-1' }));
  as(s, 'opus-1', () => takeTask(s, row.id)); as(s, 'opus-1', () => submitTask(s, row.id, 'first'));
  as(s, 'opus-1', () => submitTask(s, row.id, 'second', ['astra-1']));
  assert.deepEqual(s.all("SELECT r.recipient FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE m.body LIKE '%no longer asked of you%'").map(m => m.recipient), ['astra-2']);
});

test('the CLI sends to a kind alone, about a task and flagged; a review not up for reading is still refused in its words (T6294)', t => {
  const { s, path } = fixture(t);
  const row = as(s, 'human', () => addTask(s, { title: 'Work', forRole: 'opus-1' }));
  as(s, 'opus-1', () => takeTask(s, row.id));
  const run = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'bin/sassato.js'), 'send', ...args, '--db', path, '--workspace', 'team', '--as', 'opus-1'], { encoding: 'utf8' });
  const other = as(s, 'human', () => addTask(s, { title: 'Theirs', forRole: 'opus-2' }));
  for (const args of [['astra-*', 'A new head is up.', '--re', row.id], ['astra-*', 'A new head is up.', '--re', other.id], ['astra-*', 'Is the interface settled?', '--needs-reply']]) {
    const out = run(...args);
    assert.equal(out.status, 0, out.stderr);
  }
  assert.equal(s.all("SELECT 1 FROM kind_mail WHERE kind='astra-*'").length, 3);
  // Work one slot holds is still a clash: another may take the mail.
  as(s, 'human', () => addTask(s, { title: 'Mend src/a.ts', forRole: 'astra-1' }));
  const clash = run('astra-*', 'Look at src/a.ts', '--re', row.id);
  assert.equal(clash.status, 4, clash.stderr); assert.match(clash.stderr, /\(astra-1, open\) names src\/a\.ts/);
  const held = run('astra-*', `Please review ${row.id} at head 1a2b3c4d.`, '--re', row.id, '--needs-reply');
  assert.equal(held.status, 4, held.stderr);
  assert.match(held.stderr, /--reviewer astra-\*/);
});

test('open work is announced to a role only when placement lets it take it (T6294)', async t => {
  const { s, path } = fixture(t);
  setWorkspaceSettings(s, { open_work_roles: ['opus-1', 'astra-1'] });
  for (const r of ['opus-1', 'astra-1']) live(s, r);
  const since = s.get('SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', s.ws).n;
  const row = as(s, 'human', () => addTask(s, { title: 'Open work', needs: 'tier-1' }));
  for (const [role, expected] of [['astra-1', 'task-ready'], ['opus-1', 'timeout']]) {
    const r = new Store(path, role, { readonly: true }); r.use('team');
    try { assert.equal((await waitForWork(r, { settle: 0, timeout: 1, since, stopFile: join(tmpdir(), 'no-such-stop-file') })).reason, expected, role); } finally { r.close(); }
  }
  assert.throws(() => as(s, 'opus-1', () => takeTask(s, row.id)), /Placement refused/);
});
