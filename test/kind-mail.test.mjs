import { fixtureConfig, stripKindMailSql } from './fixtures/team.mjs';
import { spawnSync } from 'node:child_process';
import { dryRunArchive } from '../dist/archive.js';
import { received } from '../dist/urgent-confirm.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setRole, send, acknowledgeMany, inbox, inboxDelivery, context, registerSession } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { claimKindMail, sweepClaims, handBack, confirmDelivered, claimsFor, kindMailGate, kindDue, noticeUnclaimed, generationEnded, SHORT_MS, LONG_MS } from '../dist/kind-mail.js';
import { claimOffers, enrollPendingWake, stagePendingWake } from '../dist/pending-wake.js';
import { waitForWork } from '../dist/mail-wait.js';
import { saveNotificationProgress, getNotificationProgress } from '../dist/notification-progress.js';
import { wake } from '../dist/wake.js';

// T4245 (T4155 slice 2): mail to a kind. Each test builds the records it reads; no live role is touched.
const MODELS = { 'opus-1': 'claude-opus-5-5', 'opus-2': 'claude-opus-5-5', 'opus-3': 'claude-opus-5-5', 'astra-1': 'gpt-6.3-astra', 'astra-2': 'gpt-6.3-astra' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-kind-mail-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  for (const [name, model] of Object.entries(MODELS)) setRole(s, name, { provider: /^claude/.test(model) ? 'claude' : 'codex', model });
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, path };
}
const as = (s, role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
const code = (fn, n, pattern) => assert.throws(fn, e => e.code === n && (!pattern || pattern.test(e.message)) || assert.fail(`${e.code}: ${e.message}`));
const iso = ms => new Date(ms).toISOString();
const live = (s, role, at = Date.now() - 60_000) => s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)', s.ws, role, 'claude', iso(at), iso(Date.now()));
const claims = (s, m) => s.all('SELECT * FROM kind_claims WHERE workspace_id=? AND message_id=? ORDER BY id', s.ws, Number(m.slice(1)));
const receipt = (s, m, role) => s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', s.ws, Number(m.slice(1)), role);
const events = (s, m, action) => s.all("SELECT detail FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action=? ORDER BY id", s.ws, m, action).map(e => JSON.parse(e.detail));
function generation(s, role, { g = 1, id = `w-${role}-${g}`, pid = null, start = null } = {}) {
  if (!s.get('SELECT 1 FROM managed_controllers WHERE id=?', 'c1')) s.run('INSERT INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES(?,?,?,?,?)', 'c1', s.ws, 'human', '/tmp/lock', iso(Date.now()));
  const token = `token-${role}-${id}`.padEnd(40, 'x');
  s.run('DELETE FROM managed_workers WHERE role=?', role);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,pid,process_start) VALUES(?,?,?,?,?,?,'running','claude','d',?,?,?)", id, s.ws, role, 'c1', g, workerTokenHash(token), iso(Date.now()), pid, start);
  return { id, generation: g, token };
}
function own(path, role, made, fn) {
  const o = new Store(path, role, { managedCredentials: { generation: String(made.generation), token: made.token } }); o.use('team');
  try { return fn(o); } finally { o.close(); }
}

test('send: one kind beside named roles; the pool leaves out the sender, named recipients, relays and humans', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const m = as(s, 'opus-1', () => send(s, ['astra-1', 'opus-*'], 'Can one of you read this?'));
  assert.equal(m.kind, 'opus-*'); assert.deepEqual(m.recipients, ['astra-1']);
  assert.deepEqual(m.eligible, ['opus-2', 'opus-3']); assert.deepEqual(m.live, ['opus-2']); assert.equal(m.warning, undefined);
  assert.equal(s.get('SELECT kind FROM kind_mail WHERE workspace_id=? AND message_id=?', s.ws, Number(m.id.slice(1))).kind, 'opus-*');
  assert.equal(events(s, m.id, 'sent')[0].kind, 'opus-*');
  assert.ok(receipt(s, m.id, 'astra-1') && !receipt(s, m.id, 'opus-2'), 'only the named recipient has a receipt until a claim');
  // A kind of the sender and a named recipient alone is refused; so is a kind with nothing left after relays.
  code(() => as(s, 'opus-1', () => send(s, ['opus-2', 'opus-3', 'opus-*'], 'x')), 2, /No role can receive mail for opus-\*.*opus-1 \(the sender/);
  as(s, 'human', () => setWorkspaceSettings(s, { guard_relays: ['astra-1'], human_relays: { human: ['astra-2'] } }));
  code(() => as(s, 'opus-1', () => send(s, ['astra-*'], 'x')), 2, /astra-1 \(a guard relay.*astra-2 \(a guard relay/);
  code(() => as(s, 'opus-1', () => send(s, ['astra-*', 'opus-*'], 'x')), 2, /One kind per mail/);
  code(() => as(s, 'opus-1', () => send(s, ['opus-*'], 'x', { handover: true })), 2, /never a kind/);
  // No live slot: accepted with a warning, exit 0.
  const quiet = as(s, 'opus-2', () => send(s, ['opus-*'], 'Anyone?'));
  assert.deepEqual(quiet.live, []); assert.match(quiet.warning, /No live opus-\* slot can take it now/);
});

test('a claim binds one slot: a second claim and a stale read lose without writes, and only the claimer acknowledges', t => {
  const { s, path } = fixture(t);
  for (const r of ['opus-2', 'opus-3']) live(s, r);
  const m = as(s, 'opus-1', () => send(s, ['opus-3', 'opus-*'], 'Read M please', { urgent: true }));
  const got = as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  assert.deepEqual(got.map(c => c.message), [m.id]);
  assert.equal(as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3'))).length, 0, 'a named recipient never claims the kind copy');
  // A slot that read before the claim landed: its insert hits the open-claim index and writes nothing.
  live(s, 'opus-1');
  const other = new Store(path, 'opus-1'); other.use('team'); t.after(() => other.close());
  const stale = [{ message_id: Number(m.id.slice(1)), kind: 'opus-*', sender: 'astra-1', urgent: 1, reply: 0, immediate: 0 }];
  const real = other.all.bind(other);
  other.all = (sql, ...p) => /FROM kind_mail k JOIN messages m/.test(sql) && /NOT EXISTS/.test(sql) ? stale : real(sql, ...p);
  const before = s.get('SELECT max(id) n FROM events').n;
  // opus-1 is the sender here, so a stale read is the only way it could even try: the trigger refuses it.
  assert.throws(() => other.tx(() => claimKindMail(other, 'opus-1')), /does not claim its own mail/);
  const m2 = as(s, 'astra-1', () => send(s, ['opus-*'], 'second'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  stale[0] = { ...stale[0], message_id: Number(m2.id.slice(1)) };
  const lost = other.tx(() => claimKindMail(other, 'opus-1', { only: [Number(m2.id.slice(1))] }));
  assert.deepEqual(lost, []);
  assert.equal(claims(s, m2.id).length, 1); assert.equal(receipt(s, m2.id, 'opus-1'), undefined);
  assert.equal(events(s, m2.id, 'claimed').length, 1);
  assert.ok(s.get('SELECT max(id) n FROM events').n > before);
  // Acknowledgement: the named recipient's own copy goes the ordinary way; the claimer's ends its claim as done.
  as(s, 'opus-3', () => acknowledgeMany(s, [m.id]));
  as(s, 'opus-2', () => acknowledgeMany(s, [m.id]));
  const [c] = claims(s, m.id);
  assert.ok(c.done_at && c.delivered_at && !c.released_at);
  code(() => as(s, 'opus-1', () => acknowledgeMany(s, [m2.id])), 3);
});

test('an undelivered claim expires, its claimer cools down, another slot takes it, and nothing unrelated is written', t => {
  const { s } = fixture(t);
  for (const r of ['opus-2', 'opus-3']) live(s, r);
  const now = Date.now();
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'needs a reader', { needsReply: true }));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2', { now })));
  assert.equal(as(s, 'opus-2', () => kindDue(s, 'opus-2', now)), now + SHORT_MS);
  const later = now + SHORT_MS + 1;
  const released = as(s, 'opus-3', () => s.tx(() => sweepClaims(s, { now: later })));
  assert.deepEqual(released.map(r => r.release_reason), ['not delivered']);
  assert.equal(receipt(s, m.id, 'opus-2'), undefined);
  assert.deepEqual(events(s, m.id, 'offered').map(e => e.kind), ['opus-*']);
  // The claimer in its cooldown: no claim and no write at all.
  const mark = s.get('SELECT max(id) n FROM events').n;
  assert.deepEqual(as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2', { now: later }))), []);
  assert.equal(s.get('SELECT max(id) n FROM events').n, mark, 'a cooldown look writes nothing');
  assert.equal(as(s, 'opus-2', () => kindDue(s, 'opus-2', later)), Date.parse(claims(s, m.id)[0].released_at) + SHORT_MS);
  assert.equal(as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3', { now: later }))).length, 1);
  // Delivered by its exact claim: it no longer expires. A stale confirmation changes nothing and is recorded.
  const c = claims(s, m.id).at(-1);
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => confirmDelivered(s, 'opus-3', { [m.id]: c.id }, later))), []);
  assert.deepEqual(as(s, 'opus-2', () => s.tx(() => confirmDelivered(s, 'opus-2', { [m.id]: c.id - 1 }, later))), [m.id]);
  assert.equal(events(s, m.id, 'delivery-stale').length, 1);
  assert.deepEqual(as(s, 'opus-1', () => s.tx(() => sweepClaims(s, { now: later + LONG_MS * 5 }))), []);
});

test('generations: a reused generation number with another worker id ends the claim; an unknown process does not, a gone one only for the supervisor', t => {
  const { s, path } = fixture(t);
  const g1 = generation(s, 'opus-2', { g: 1 });
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'for a managed slot'));
  // Without its credentials the role cannot claim; with them it binds its worker id and generation.
  assert.throws(() => as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2'))), /generation is missing or stale/);
  own(path, 'opus-2', g1, o => o.tx(() => claimKindMail(o, 'opus-2')));
  const [c] = claims(s, m.id);
  assert.equal(c.worker_id, g1.id); assert.equal(c.generation, 1);
  own(path, 'opus-2', g1, o => o.tx(() => confirmDelivered(o, 'opus-2', claimsFor(o, 'opus-2', [m.id]))));
  // Unknown process identity (no pid): kept, also by the supervisor. A dead pid: kept for others, ended by the supervisor.
  assert.equal(generationEnded(s, g1.id, 1, true), false);
  s.run('UPDATE managed_workers SET pid=?,process_start=? WHERE id=?', 2_147_000_000, '1:1:boot', g1.id);
  assert.equal(generationEnded(s, g1.id, 1, false), false);
  assert.equal(generationEnded(s, g1.id, 1, true), true);
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => sweepClaims(s))), []);
  // The same generation number under another worker id is another generation.
  generation(s, 'opus-2', { g: 1, id: 'w-opus-2-again' });
  const out = as(s, 'opus-3', () => s.tx(() => sweepClaims(s)));
  assert.deepEqual(out.map(r => r.release_reason), ['generation ended']);
  assert.equal(receipt(s, m.id, 'opus-2'), undefined);
});

test('a session that ended gives its claim back; an unmanaged slot binds its session', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'x'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  assert.ok(claims(s, m.id)[0].session_started);
  s.run('UPDATE sessions SET ended_at=? WHERE role=?', iso(Date.now()), 'opus-2');
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => sweepClaims(s))).map(r => r.release_reason), ['session ended']);
});

test('a role change before the first delivery gives the claim back unread; a hand-back is never claimed again by its slot', t => {
  const { s } = fixture(t);
  for (const r of ['opus-2', 'opus-3']) live(s, r);
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'first'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  as(s, 'human', () => setWorkspaceSettings(s, { named_roles: ['opus-2'] }));
  const may = as(s, 'opus-2', () => kindMailGate(s, 'opus-2'));
  assert.equal(may(m.id), false);
  assert.equal(claims(s, m.id)[0].release_reason, 'not eligible');
  as(s, 'human', () => setWorkspaceSettings(s, { named_roles: [] }));
  as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3')));
  const back = as(s, 'opus-3', () => handBack(s, m.id, 'not my area'));
  assert.equal(back.handed_back, true);
  assert.deepEqual(events(s, m.id, 'released').map(e => e.reason), ['not eligible', 'handed back']);
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3', { now: Date.now() + LONG_MS * 2 }))), []);
  code(() => as(s, 'opus-3', () => handBack(s, m.id, 'again')), 3, /no claim of yours/);
  assert.equal(as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2', { now: Date.now() + LONG_MS * 2 }))).length, 1, 'after its cooldown the first slot may take it');
});

test('the waiter claims and wakes its session; the wake confirms delivery by claim; the sender hears of unclaimed mail once', async t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  as(s, 'opus-2', () => saveNotificationProgress(s, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 }));
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'please answer', { needsReply: true }));
  const woke = await as(s, 'opus-2', () => waitForWork(s, { timeout: 2, settle: 0, kindMail: 'claim' }));
  assert.equal(woke.reason, 'reply-needed'); assert.equal(woke.message.id, m.id);
  const map = as(s, 'opus-2', () => claimsFor(s, 'opus-2', [m.id]));
  as(s, 'opus-2', () => saveNotificationProgress(s, { cursor: woke.cursor, expected_version: 1, delivered: [m.id], claims: map }));
  assert.ok(claims(s, m.id)[0].delivered_at);
  // Without kindMail the waiter neither claims nor sees kind mail.
  const n = as(s, 'opus-3', () => send(s, ['opus-*'], 'nobody live', { needsReply: true }));
  const past = Date.now() + SHORT_MS + 1;
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => noticeUnclaimed(s, 'opus-3', past))), [n.id]);
  assert.deepEqual(as(s, 'opus-3', () => s.tx(() => noticeUnclaimed(s, 'opus-3', past))), [], 'said once');
});

test('a pending wake claims only for its enrollment target; a stale enrollment claims nothing and reads no text', t => {
  const { s, path } = fixture(t);
  const g1 = generation(s, 'opus-2', { g: 3 });
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'offered'));
  const offer = () => ({ role: 'opus-2', reason: 'digest', cursor: 0, digest: { entries: [{ id: m.id, from: 'opus-1', kind: 'kind-mail', summary: '', group: 'other' }], total: 1, flush: 'immediate', settle: 0, settle_max: 0, has_more: false } });
  const enroll = target => s.event('wake-enrollment', 'opus-2', 'opened', { session: 1, thread: 't', stopGeneration: 0, target });
  // Enrolled for an earlier generation: nothing claimed, the entry leaves the digest.
  let epoch = as(s, 'human', () => s.tx(() => enroll({ worker_id: g1.id, generation: 2 })));
  let result = offer();
  assert.deepEqual(own(path, 'opus-2', g1, o => o.tx(() => claimOffers(o, epoch, result))), []);
  assert.equal(result.digest.entries.length, 0); assert.equal(claims(s, m.id).length, 0);
  epoch = as(s, 'human', () => s.tx(() => enroll({ worker_id: g1.id, generation: 3 })));
  result = offer();
  assert.deepEqual(own(path, 'opus-2', g1, o => o.tx(() => claimOffers(o, epoch, result))), [m.id]);
  assert.equal(result.digest.entries[0].kind, 'mail');
});

test('migration 48: an older database gains the kind tables with its mail unchanged; only a released claim\'s receipt may leave receipts', t => {
  const { s, path } = fixture(t);
  const m = as(s, 'opus-1', () => send(s, ['opus-2'], 'named, before the migration'));
  s.close();
  const old = new Store(path, 'human'); old.db.exec(stripKindMailSql + 'PRAGMA user_version=47'); old.close();
  const again = new Store(path, 'human'); again.use('team'); t.after(() => again.close());
  assert.equal(Number(again.get('PRAGMA user_version').user_version), SCHEMA_VERSION);
  assert.equal(again.get('SELECT body FROM messages WHERE id=?', Number(m.id.slice(1))).body, 'named, before the migration');
  assert.throws(() => again.run('DELETE FROM receipts WHERE message_id=?', Number(m.id.slice(1))), /moved only by archive/);
  live(again, 'opus-3');
  const k = as(again, 'opus-1', () => send(again, ['opus-*'], 'kind mail'));
  as(again, 'opus-3', () => again.tx(() => claimKindMail(again, 'opus-3')));
  assert.throws(() => again.run('DELETE FROM receipts WHERE message_id=?', Number(k.id.slice(1))), /moved only by archive/, 'an active claim keeps its receipt');
  assert.throws(() => again.run("INSERT INTO kind_mail(workspace_id,message_id,kind) VALUES(?,?,'opus')", again.ws, Number(m.id.slice(1))), /CHECK/);
});

test('archive keeps mail to a kind whose claim is missing, active or done lately; named mail of the same age moves', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const named = as(s, 'opus-1', () => send(s, ['opus-3'], 'named'));
  const kind = as(s, 'opus-1', () => send(s, ['opus-*'], 'kind'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  as(s, 'opus-3', () => acknowledgeMany(s, [named.id])); as(s, 'opus-2', () => acknowledgeMany(s, [kind.id]));
  s.run('UPDATE receipts SET done_at=?', iso(Date.now() - 60 * 86_400_000));
  live(s, 'opus-3');
  const waiting = as(s, 'opus-1', () => send(s, ['opus-*'], 'unclaimed'));
  const held = as(s, 'astra-1', () => send(s, ['opus-*'], 'active'));
  as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3', { only: [Number(held.id.slice(1))] })));
  assert.ok(waiting.id);
  assert.deepEqual(dryRunArchive(s, 1).kind_mail_kept, { unclaimed: 1, active: 1, done: 1 });
  const moving = s.all('SELECT id FROM temp.cand_messages').map(r => `M${r.id}`);
  assert.ok(moving.includes(named.id)); assert.ok(!moving.includes(kind.id));
});

test('an urgent mail to a kind is received when its claim was delivered, not when it was only claimed', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'urgent', { urgent: true, noConfirm: true }));
  assert.equal(received(s, m.id, 'opus-*'), false);
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  assert.equal(received(s, m.id, 'opus-*'), false);
  as(s, 'opus-2', () => s.tx(() => confirmDelivered(s, 'opus-2', claimsFor(s, 'opus-2', [m.id]))));
  assert.equal(received(s, m.id, 'opus-*'), true);
});

test('the CLI: mail release gives a claim back with its reason; sent --claims shows the history', t => {
  const { s, path } = fixture(t);
  live(s, 'opus-2');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'for the cli'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  const run = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'bin/sassato.js'), ...args, '--db', path, '--workspace', 'team'], { encoding: 'utf8' });
  assert.equal(run('mail', 'release', m.id, '--as', 'opus-2').status, 2, 'a reason is required');
  const back = run('mail', 'release', m.id, '--reason', 'not mine', '--as', 'opus-2');
  assert.equal(back.status, 0, back.stderr);
  const sent = run('sent', '--claims', '--as', 'opus-1');
  assert.match(sent.stdout, /opus-\*: unclaimed; given back 1× \(opus-2: handed back\)/);
});

test('inbox claims as the waiter would, shows only its own bound claim, and confirms kind mail only after its output', t => {
  const { s } = fixture(t);
  live(s, 'opus-2', Date.now() - 120_000); live(s, 'opus-3');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'read me in the inbox'));
  const named = as(s, 'opus-1', () => send(s, ['opus-2'], 'named mail'));
  // A filter that cannot show unread mail claims nothing.
  assert.deepEqual(as(s, 'opus-2', () => inboxDelivery(s, { state: 'done' })).rows, []);
  assert.equal(claims(s, m.id).length, 0);
  // Output never written (no commit): the claim stays undelivered and the receipt unread; the named mail is read as before.
  const first = as(s, 'opus-2', () => inboxDelivery(s));
  assert.deepEqual(first.rows.map(r => r.id).sort(), [m.id, named.id].sort());
  assert.equal(receipt(s, m.id, 'opus-2').state, 'unread'); assert.equal(receipt(s, named.id, 'opus-2').state, 'read');
  assert.equal(claims(s, m.id)[0].delivered_at, null);
  // The context preview leaves out a claim not yet delivered.
  assert.ok(!as(s, 'opus-2', () => context(s)).sections.inbox.some(r => r.id === m.id));
  // The session ended and another began: the old session's claim is neither shown nor kept, and the new one claims it.
  s.run('UPDATE sessions SET ended_at=? WHERE role=?', iso(Date.now()), 'opus-2'); live(s, 'opus-2');
  const again = as(s, 'opus-2', () => inboxDelivery(s));
  assert.deepEqual(again.rows.map(r => r.id).sort(), [m.id, named.id].sort());
  assert.deepEqual(claims(s, m.id).map(c => c.release_reason), ['session ended', null]);
  // The late commit of the first read is stale: it confirms and marks nothing.
  assert.deepEqual(as(s, 'opus-2', () => first.commit()), [m.id]);
  assert.equal(receipt(s, m.id, 'opus-2').state, 'unread');
  assert.deepEqual(as(s, 'opus-2', () => again.commit()), []);
  assert.equal(receipt(s, m.id, 'opus-2').state, 'read'); assert.ok(claims(s, m.id)[1].delivered_at);
  assert.ok(as(s, 'opus-2', () => context(s)).sections.inbox.some(r => r.id === m.id));
  // A slot that holds no claim sees nothing of it, peek or not.
  assert.ok(!as(s, 'opus-3', () => inbox(s, { peek: true })).some(r => r.id === m.id));
  assert.ok(!as(s, 'opus-3', () => inbox(s)).some(r => r.id === m.id));
});

test('under STOP an inbox claims nothing; a relay writing as a human claims nothing', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'stopped'));
  s.run('INSERT INTO stop_requests(workspace_id,role,requested_by,requested_at) VALUES(?,?,?,?)', s.ws, 'opus-2', 'human', iso(Date.now()));
  assert.deepEqual(as(s, 'opus-2', () => inbox(s)), []);
  assert.equal(claims(s, m.id).length, 0);
  s.relay = 'opus-2';
  try { assert.deepEqual(as(s, 'human', () => inbox(s)), []); } finally { s.relay = null; }
  assert.equal(claims(s, m.id).length, 0);
});

test('a late progress save for a claim given back marks nothing read, the same role\'s new claim included', t => {
  const { s } = fixture(t);
  live(s, 'opus-2');
  const now = Date.now();
  as(s, 'opus-2', () => saveNotificationProgress(s, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 }));
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'ordinary'));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2', { now })));
  const a = as(s, 'opus-2', () => claimsFor(s, 'opus-2', [m.id]));
  // Not delivered in time, then claimed again by the same role after its cooldown.
  const later = now + LONG_MS * 2 + 2;
  as(s, 'opus-2', () => s.tx(() => sweepClaims(s, { now: now + LONG_MS + 1 })));
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2', { now: later })));
  const saved = as(s, 'opus-2', () => saveNotificationProgress(s, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 1, delivered: [m.id], claims: a }));
  assert.equal(receipt(s, m.id, 'opus-2').state, 'unread');
  const detail = JSON.parse(s.get('SELECT detail FROM events WHERE id=?', Number(saved.id.slice(1))).detail);
  assert.deepEqual(detail.delivered, []);
  assert.equal(claims(s, m.id).at(-1).delivered_at, null);
});

test('the unclaimed notice wakes its sender once, from its own waiter and from a launcher, and then nothing is written', async t => {
  const { s } = fixture(t);
  for (const [sender, mode] of [['opus-1', 'claim'], ['opus-3', 'offer']]) {
    as(s, sender, () => saveNotificationProgress(s, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 }));
    const m = as(s, sender, () => send(s, ['opus-*'], 'nobody takes this', { needsReply: true, noConfirm: true }));
    const late = Date.now() + SHORT_MS + 1_000;
    const clock = { now: () => late, monotonic: () => performance.now(), sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 50))) };
    const woke = await as(s, sender, () => waitForWork(s, { timeout: 1, settle: 0, kindMail: mode, clock }));
    const entry = woke.digest?.entries.find(e => e.kind === 'unclaimed');
    assert.equal(entry?.id, m.id, `${mode}: the notice is in the digest`);
    assert.equal(as(s, sender, () => kindMailGate(s, sender, false))(m.id), false, 'the sender holds no receipt; wake keeps the notice by its kind');
    const mark = s.get('SELECT max(id) n FROM events').n;
    const quiet = await as(s, sender, () => waitForWork(s, { since: woke.cursor, timeout: 1, settle: 0, kindMail: mode, clock }));
    assert.ok(!quiet.digest?.entries.some(e => e.kind === 'unclaimed'), `${mode}: told once`);
    assert.equal(s.get('SELECT max(id) n FROM events').n, mark, `${mode}: nothing written after`);
    assert.equal(s.get('SELECT count(*) n FROM kind_claims').n, 0, 'nobody claimed');
  }
});

const lateClock = late => ({ now: () => late, monotonic: () => performance.now(), sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 50))) });
const progress0 = (s, role) => as(s, role, () => saveNotificationProgress(s, { cursor: s.get('SELECT max(id) n FROM events').n, expected_version: 0 }));

test('scored mode with no settle given: a slot claims, a launcher offers, and the sender is told when nobody took it', async t => {
  const { s } = fixture(t);
  setWorkspaceSettings(s, { wake_mode: 'scored', speed: 'fast' });
  live(s, 'opus-2'); live(s, 'opus-3');
  for (const role of ['opus-1', 'opus-2', 'opus-3']) progress0(s, role);
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'scored kind mail', { urgent: true, noConfirm: true }));
  // The launcher (offer) claims nothing and offers it once per claim cycle.
  const offered = await as(s, 'opus-3', () => waitForWork(s, { timeout: 2, kindMail: 'offer' }));
  assert.equal(offered.mode, 'scored');
  const offer = offered.digest?.entries.find(e => e.id === m.id);
  assert.equal(offer?.kind, 'kind-mail'); assert.equal(offer?.offer, `${m.id}@0`);
  assert.ok(!offered.scored.event_ids.includes(Number(offer.event_id?.slice(1))), 'an offer is not a delivered event');
  assert.equal(claims(s, m.id).length, 0);
  // The slot's own waiter claims it, and the claim wakes it as its mail.
  const woke = await as(s, 'opus-2', () => waitForWork(s, { timeout: 2, kindMail: 'claim' }));
  assert.equal(woke.mode, 'scored');
  assert.equal(woke.digest?.entries.find(e => e.id === m.id)?.kind, 'urgent');
  assert.equal(claims(s, m.id)[0].role, 'opus-2');
  // Unclaimed past its deadline: the sender's scored waiter tells it once.
  const n = as(s, 'opus-1', () => send(s, ['astra-*'], 'nobody of this kind is live', { needsReply: true, noConfirm: true }));
  const clock = lateClock(Date.now() + LONG_MS + 1_000);
  const told = await as(s, 'opus-1', () => waitForWork(s, { timeout: 2, kindMail: 'claim', clock }));
  assert.equal(told.mode, 'scored');
  assert.equal(told.digest?.entries.find(e => e.id === n.id)?.kind, 'unclaimed');
  const mark = s.get('SELECT max(id) n FROM events').n;
  const again = await as(s, 'opus-1', () => waitForWork(s, { since: told.cursor, timeout: 1, kindMail: 'claim', clock }));
  assert.ok(!again.digest?.entries.some(e => e.kind === 'unclaimed'), 'told once');
  assert.equal(s.get('SELECT max(id) n FROM events').n, mark, 'nothing written after');
});

test('a launcher that lost the race offers again after the winner hands the mail back, in the same enrollment', async t => {
  const { s } = fixture(t);
  live(s, 'opus-2'); live(s, 'opus-3');
  progress0(s, 'opus-3');
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'raced', { urgent: true, noConfirm: true }));
  const deliveredMail = new Set(), observer = { inspect() {}, deliveredMail };
  const first = await as(s, 'opus-3', () => waitForWork(s, { timeout: 1, settle: 0, kindMail: 'offer' }, observer));
  const offer = first.digest.entries.find(e => e.id === m.id);
  assert.equal(offer.offer, `${m.id}@0`);
  deliveredMail.add(offer.offer); // what launch-watch keeps after the staged wake was consumed
  // opus-2 claims it first; opus-3's staged wake claimed nothing. Nothing is offered while opus-2 holds it.
  as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
  const held = await as(s, 'opus-3', () => waitForWork(s, { since: first.cursor, timeout: 1, settle: 0, kindMail: 'offer' }, observer));
  assert.ok(!held.digest?.entries.some(e => e.id === m.id));
  // Handed back: opus-3 is the one candidate left and offers it again.
  as(s, 'opus-2', () => s.tx(() => handBack(s, m.id, 'test')));
  const again = await as(s, 'opus-3', () => waitForWork(s, { since: held.cursor, timeout: 1, settle: 0, kindMail: 'offer' }, observer));
  assert.equal(again.digest?.entries.find(e => e.id === m.id)?.offer, `${m.id}@1`);
});

test('context --brief --since shows kind mail only once delivered to this caller', t => {
  const { s } = fixture(t);
  live(s, 'opus-2', Date.now() - 120_000);
  const since = s.get('SELECT max(id) n FROM events').n;
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'brief view'));
  as(s, 'opus-2', () => inboxDelivery(s)); // output failed: never committed
  const brief = () => as(s, 'opus-2', () => context(s, { brief: true, since })).sections.mail ?? [];
  assert.ok(!brief().some(r => r.id === m.id));
  s.run('UPDATE sessions SET ended_at=? WHERE role=?', iso(Date.now()), 'opus-2'); live(s, 'opus-2');
  assert.ok(!brief().some(r => r.id === m.id), 'the previous session\'s claim shows nothing');
  const out = as(s, 'opus-2', () => inboxDelivery(s)); out.commit();
  assert.ok(brief().some(r => r.id === m.id));
});

test('the sender\'s wake prints the unclaimed notice, not the mail, and does not count it as delivered', async t => {
  const { s } = fixture(t);
  progress0(s, 'opus-1');
  const m = as(s, 'opus-1', () => send(s, ['astra-*'], 'SECRET BODY nobody takes', { noConfirm: true }));
  s.actor = 'opus-1'; // wake reads its actor after its first await
  const out = await wake(s, { timeout: 1, settle: 0, clock: lateClock(Date.now() + LONG_MS + 1_000) });
  assert.match(out.text, /still unclaimed/);
  assert.doesNotMatch(out.text, /SECRET BODY/);
  assert.ok(!out.delivered.includes(m.id));
  out.commit();
  const saved = s.get("SELECT detail FROM events WHERE entity='notification-progress' ORDER BY id DESC LIMIT 1");
  assert.ok(!JSON.parse(saved.detail).delivered?.includes(m.id));
});

test('scored at normal speed: an offer carries the mail\'s own urgency, and a claimed mail counts once, by its claim', async t => {
  const { s } = fixture(t);
  setWorkspaceSettings(s, { wake_mode: 'scored' });
  live(s, 'opus-2'); live(s, 'opus-3');
  for (const role of ['opus-2', 'opus-3']) progress0(s, role);
  // An explicit urgency 10 (not marked urgent) reaches the threshold for a launcher's offer at once.
  const loud = as(s, 'opus-1', () => send(s, ['opus-*'], 'urgency ten', { urgency: 10, reason: 'test', noConfirm: true }));
  const offered = await as(s, 'opus-3', () => waitForWork(s, { timeout: 1, kindMail: 'offer' }));
  assert.equal(offered.reason !== 'timeout' && offered.mode, 'scored');
  const offer = offered.digest.entries.find(e => e.id === loud.id);
  assert.equal(offer.weight, 10); assert.equal(offered.digest.score.total, 10);
  as(s, 'opus-3', () => s.tx(() => claimKindMail(s, 'opus-3')));
  // Urgent mail to the kind and to opus-2 by name (mixed): the named copy counts by its sent event once.
  const before = s.get('SELECT max(id) n FROM events').n;
  const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'urgent kind', { urgent: true, noConfirm: true }));
  const named = as(s, 'opus-1', () => send(s, ['opus-2', 'astra-*'], 'urgent mixed', { urgent: true, noConfirm: true }));
  const woke = await as(s, 'opus-2', () => waitForWork(s, { since: before, timeout: 1, kindMail: 'claim' }));
  assert.equal(woke.mode, 'scored');
  const ids = woke.digest.entries.map(e => e.id).sort();
  assert.deepEqual(ids, [m.id, named.id].sort(), 'each mail once');
  assert.equal(woke.digest.score.total, 10);
  // From a cursor after the sending (before the claim) the claim alone counts.
  const fresh = fixture(t).s;
  setWorkspaceSettings(fresh, { wake_mode: 'scored' }); live(fresh, 'opus-2'); progress0(fresh, 'opus-2');
  // Urgency 10, so one mail alone reaches the threshold at normal speed, as the same named mail would.
  const k = as(fresh, 'opus-1', () => send(fresh, ['opus-*'], 'after the send', { urgency: 10, reason: 'test', noConfirm: true }));
  const after = fresh.get('SELECT max(id) n FROM events').n;
  const late = await as(fresh, 'opus-2', () => waitForWork(fresh, { since: after, timeout: 1, kindMail: 'claim' }));
  assert.deepEqual(late.digest.entries.map(e => e.id), [k.id]);
  assert.equal(late.digest.score.total, 10);
});

// Counts rows the store returns that carry a given text, to prove a path never reads a body.
function bodyReads(s, text) {
  let n = 0; const { get, all } = s;
  const seen = row => row && Object.values(row).some(v => typeof v === 'string' && v.includes(text));
  s.get = (...a) => { const r = get.apply(s, a); if (seen(r)) n++; return r; };
  s.all = (...a) => { const r = all.apply(s, a); n += r.filter(seen).length; return r; };
  return { count: () => n, restore: () => { s.get = get; s.all = all; } };
}

test('a launcher scores and offers kind mail without reading its text, in both wake modes', async t => {
  for (const mode of ['legacy', 'scored']) {
    const { s } = fixture(t);
    if (mode === 'scored') setWorkspaceSettings(s, { wake_mode: 'scored' });
    live(s, 'opus-3'); progress0(s, 'opus-3');
    const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'BODY-NEVER-READ', { urgency: 10, reason: 'test', noConfirm: true }));
    const reads = bodyReads(s, 'BODY-NEVER-READ');
    try {
      const offered = await as(s, 'opus-3', () => waitForWork(s, { timeout: 1, kindMail: 'offer', ...(mode === 'legacy' ? { settle: 0 } : {}) }));
      assert.equal(offered.digest?.entries.find(e => e.id === m.id)?.kind, 'kind-mail', mode);
      if (mode === 'scored') assert.equal(offered.digest.score.total, 10);
      assert.equal(reads.count(), 0, `${mode}: no body read`);
    } finally { reads.restore(); }
  }
});

async function launcher(t, mode) {
  const { s } = fixture(t);
  if (mode === 'scored') setWorkspaceSettings(s, { wake_mode: 'scored' });
  const thread = `thread-${mode}-0000-0000-000000000000`;
  const session = as(s, 'opus-3', () => registerSession(s, { provider: 'codex', external_id: thread }));
  const binding = { session: Number(session.id.slice(1)), thread };
  progress0(s, 'opus-3');
  const epoch = as(s, 'opus-3', () => enrollPendingWake(s, binding));
  const progress = as(s, 'opus-3', () => getNotificationProgress(s));
  const wait = (o = {}) => as(s, 'opus-3', () => waitForWork(s, { timeout: 1, kindMail: 'offer', ...(mode === 'legacy' ? { settle: 0 } : {}), ...o }));
  return { s, thread, epoch, progress, wait };
}

test('staging checks offers again: one another slot took is dropped, unrelated work stays, and nothing left stages nothing', async t => {
  for (const mode of ['legacy', 'scored']) {
    const f = await launcher(t, mode), { s } = f;
    live(s, 'opus-2');
    const m = as(s, 'opus-1', () => send(s, ['opus-*'], 'raced at stage', { urgency: 10, reason: 'test', noConfirm: true }));
    const result = await f.wait();
    assert.ok(result.digest.entries.some(e => e.id === m.id && e.kind === "kind-mail"), `${mode}: ${JSON.stringify(result)}`);
    as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2'))); // the race: another slot claims before the stage
    assert.equal(as(s, 'opus-3', () => stagePendingWake(s, f.epoch, f.progress, result)), 0, `${mode}: nothing staged`);
    assert.notEqual(s.get("SELECT action FROM events WHERE entity='wake-delivery' ORDER BY id DESC LIMIT 1")?.action, 'pending');
    // With unrelated named mail beside it, the named mail is staged and the lost offer is not.
    const other = as(s, 'opus-1', () => send(s, ['opus-*'], 'second', { urgency: 10, reason: 'test', noConfirm: true }));
    const named = as(s, 'astra-1', () => send(s, ['opus-3'], 'named to opus-3', { urgency: 10, reason: 'test', noConfirm: true }));
    // The digest a settled wait would bring: the new offer beside the named mail (a settle-0 wait returns on the first).
    const offer = (await f.wait()).digest.entries.find(e => e.id === other.id);
    assert.ok(offer, mode);
    const mixed = { reason: 'digest', role: 'opus-3', cursor: s.get('SELECT max(id) n FROM events').n,
      digest: { entries: [offer, { id: named.id, from: 'astra-1', kind: 'urgent', summary: 'named', group: 'other' }], total: 2, flush: 'quiet', settle: 0, settle_max: 0, has_more: false } };
    as(s, 'opus-2', () => s.tx(() => claimKindMail(s, 'opus-2')));
    const id = as(s, 'opus-3', () => stagePendingWake(s, f.epoch, f.progress, mixed));
    assert.ok(id > 0);
    const staged = JSON.parse(s.get('SELECT detail FROM events WHERE id=?', id).detail).result.digest.entries.map(e => e.id);
    assert.ok(staged.includes(named.id) && !staged.includes(other.id), `${mode}: ${staged}`);
  }
});

test('a staged unclaimed notice is printed in full when the pending wake is read, in both wake modes', async t => {
  for (const mode of ['legacy', 'scored']) {
    const f = await launcher(t, mode), { s } = f;
    const m = as(s, 'opus-3', () => send(s, ['astra-*'], 'NOBODY-TAKES-THIS', { needsReply: true, noConfirm: true }));
    const result = await f.wait({ clock: lateClock(Date.now() + LONG_MS + 1_000) });
    assert.equal(result.digest?.entries.find(e => e.id === m.id)?.kind, 'unclaimed', mode);
    const id = as(s, 'opus-3', () => stagePendingWake(s, f.epoch, f.progress, result));
    assert.ok(id > 0);
    const before = process.env.CODEX_THREAD_ID; process.env.CODEX_THREAD_ID = f.thread; s.actor = 'opus-3';
    try {
      const out = await wake(s, { pending: true });
      assert.match(out.text, /still unclaimed: no slot took it in time\. sassato sent --claims --as opus-3/, mode);
      assert.doesNotMatch(out.text, /NOBODY-TAKES-THIS/);
      assert.ok(!out.delivered.includes(m.id));
      out.commit();
    } finally { s.actor = 'human'; if (before === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = before; }
  }
});
