import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, processIdentity } from '../dist/coordination.js';
import { confirmUrgent, received } from '../dist/urgent-confirm.js';

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-urgent-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const cli = (a) => spawnSync(process.execPath, [bin, '--db', path, '--workspace', 'team', ...a], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_URGENT_SETTLE: '0' } });
  as('human', () => s.tx(() => s.event('workspace', 'team', 'noop', {})));
  const chain = cli(['workspace', 'set', '--nudge-escalate', 'lead,coordinator', '--as', 'human']); assert.equal(chain.status, 0, chain.stderr);
  const mail = (from, to) => as(from, () => send(s, [to], 'Merge is blocked, look first', { urgent: true }));
  const read = (id, role) => as(role, () => s.tx(() => s.run("UPDATE receipts SET state='read',read_at=? WHERE workspace_id=? AND message_id=? AND recipient=?", new Date().toISOString(), s.ws, Number(id.slice(1)), role)));
  return { s, as, cli, mail, read, path };
}
const nosleep = async () => {};

test('received by a read receipt: the wait ends at once', async (t) => {
  const f = fixture(t), m = f.mail('a', 'b');
  let looks = 0;
  const got = await confirmUrgent((f.s.actor = 'a', f.s), m, { seconds: 30, settle: 0, sleep: async () => { if (++looks === 2) f.read(m.id, 'b'); } });
  assert.equal(got.received, true); assert.ok(looks >= 2);
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n, 0);
});

test('received by a wake delivery: a wake result naming the mail counts without a read', async (t) => {
  const f = fixture(t), m = f.mail('a', 'b');
  assert.equal(received(f.s, m.id, 'b'), false);
  f.as('b', () => f.s.tx(() => f.s.event('wake-delivery', 'b', 'pending', { epoch: 1, result: { reason: 'urgent', message: { id: m.id } } })));
  assert.equal(received(f.s, m.id, 'b'), true);
  const other = f.mail('a', 'b');
  const sentEvent = f.s.get("SELECT id FROM events WHERE entity='message' AND entity_id=? AND action='sent'", other.id).id;
  assert.equal(received(f.s, other.id, 'b'), false);
  f.as('b', () => f.s.tx(() => f.s.run('INSERT INTO scored_wake_delivery(workspace_id,role,event_id) VALUES(?,?,?)', f.s.ws, 'b', sentEvent)));
  assert.equal(received(f.s, other.id, 'b'), true);
});

test('not received: an issue and one escalation to the next of the chain, exit 5 on the command line, no second escalation', async (t) => {
  const f = fixture(t), m = f.mail('a', 'lead');
  f.s.actor = 'a';
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.equal(got.received, false); assert.deepEqual(got.waiting, ['lead']);
  assert.equal(got.escalated_to, 'coordinator', 'the recipient lead is skipped, the next role of the chain told');
  const issue = f.s.get('SELECT title,for_role,creator FROM tasks WHERE id=?', Number(String(got.issue).replace(/^T/, '')));
  assert.match(issue.title, /^Feedback \(issue\): urgent M\d+ to lead not received in \d+ s$/); assert.equal(issue.creator, 'a');
  const mails = f.s.all("SELECT body,urgent FROM messages WHERE sender='a' AND id>?", Number(m.id.slice(1)));
  assert.equal(mails.length, 1); assert.equal(mails[0].urgent, 1); assert.match(mails[0].body, new RegExp(m.id));
  assert.equal(f.s.get("SELECT count(*) n FROM receipts WHERE recipient='coordinator' AND state='unread'").n, 1, 'only one escalation mail');

  const cli = f.cli(['workspace', 'set', '--urgent-confirm-seconds', '1', '--as', 'human']); assert.equal(cli.status, 0, cli.stderr);
  const sent = f.cli(['send', 'b', 'Look at this now', '--urgent', '--as', 'a']);
  assert.equal(sent.status, 5, sent.stderr); assert.match(sent.stderr, /NOT received by b; issue T\d+ and M\d+ sent to lead/);
  const told = /and (M\d+) sent to lead/.exec(sent.stderr)[1];
  assert.match(f.s.get('SELECT body FROM messages WHERE id=?', Number(told.slice(1))).body, /was not received/, 'the line names the escalation mail, not the original');
  assert.equal(f.cli(['inbox', '--peek', '--as', 'lead', '--json']).stdout.includes('not received'), true);
});

test('a send cut mid-wait (SIGTERM) says so and exits 5, with no issue and no escalation', async (t) => {
  const f = fixture(t);
  assert.equal(f.cli(['workspace', 'set', '--urgent-confirm-seconds', '60', '--as', 'human']).status, 0);
  const child = spawn(process.execPath, [bin, '--db', f.path, '--workspace', 'team', 'send', 'b', 'Look at this now', '--urgent', '--as', 'a'], { env: { ...process.env, SASSATO_ROLE: '', SASSATO_URGENT_SETTLE: '0' } });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  const ended = new Promise((done) => child.on('close', (code) => done(code)));
  for (let i = 0; i < 100 && !f.s.get("SELECT 1 FROM messages WHERE sender='a' AND urgent=1"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(f.s.get("SELECT 1 FROM messages WHERE sender='a' AND urgent=1"), 'the mail was written before the wait');
  await new Promise((r) => setTimeout(r, 300)); child.kill('SIGTERM');
  assert.equal(await ended, 5); assert.match(err, /confirmation cut after \d+ s: M\d+ not yet received by b; look with sassato sent/);
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM messages WHERE sender='a'").n, 1, 'no escalation mail');
});

test('a human recipient or sender is never waited on; --no-confirm skips the wait and is recorded', async (t) => {
  const f = fixture(t);
  const toHuman = f.mail('a', 'human'); f.s.actor = 'a';
  assert.equal(await confirmUrgent(f.s, toHuman, { seconds: 30, settle: 0, sleep: async () => assert.fail('waited') }), undefined);
  const fromHuman = f.as('human', () => send(f.s, ['b'], 'Please look', { urgent: true })); f.s.actor = 'human';
  assert.equal(await confirmUrgent(f.s, fromHuman, { seconds: 30, settle: 0, sleep: async () => assert.fail('waited') }), undefined);
  const cli = f.cli(['send', 'b', 'Skip the wait', '--urgent', '--no-confirm', '--as', 'a', '--json']); assert.equal(cli.status, 0, cli.stderr);
  const id = JSON.parse(cli.stdout).id;
  assert.equal(JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='message' AND entity_id=? AND action='sent'", id).detail).no_confirm, true);
  assert.equal(f.cli(['workspace', 'set', '--urgent-confirm-seconds', '0', '--as', 'human']).status, 0);
  const off = f.cli(['send', 'b', 'Wait is off', '--urgent', '--as', 'a']); assert.equal(off.status, 0, off.stderr);
});

function armed(f, role, build, live = true) { const pid = live ? process.pid : 2147483646; f.as(role, () => f.s.tx(() => f.s.event('waiter', role, 'armed', { since: 0, pid, identity: live ? processIdentity(pid) : 'gone', ...(build ? { build } : {}) }))); }

test('T2619: the wake own progress save, naming the mail it printed, is the receipt, without any ack', async (t) => {
  const f = fixture(t), m = f.mail('a', 'b'), other = f.mail('a', 'b');
  assert.equal(received(f.s, m.id, 'b'), false);
  f.as('b', () => f.s.tx(() => f.s.event('notification-progress', 'b', 'saved', { format: 1, cursor: 1, version: 1, delivered: [m.id] })));
  assert.equal(received(f.s, m.id, 'b'), true);
  assert.equal(received(f.s, other.id, 'b'), false, 'a mail the wake did not list is not received');
  assert.equal(received(f.s, m.id, 'lead'), false, 'another role progress does not count');
});

test('T2619: the wait is the digest settle plus the setting, counted from the send', async (t) => {
  const f = fixture(t), m = f.mail('a', 'b'); f.s.actor = 'a';
  const began = Date.now();
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 1, everyMs: 100, sleep: (ms) => new Promise(r => setTimeout(r, ms)) });
  const took = Date.now() - began;
  assert.equal(got.received, false); assert.ok(took >= 1900 && took < 3000, `waited ${took} ms: 1 s setting + 1 s settle`);
});

test('T2619: a recipient whose armed waiter is from another build gets no issue and no escalation; one on this build does', async (t) => {
  const f = fixture(t), mine = JSON.parse((await import('node:fs')).readFileSync(new URL('../dist/build-info.json', import.meta.url), 'utf8')).build;
  const m = f.mail('a', 'b'); armed(f, 'b', 'old-build-id'); f.s.actor = 'a';
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.equal(got.received, false); assert.deepEqual(got.stale_build, ['b']); assert.deepEqual(got.waiting, []); assert.equal(got.issue, undefined);
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM messages WHERE sender='a'").n, 1, 'no escalation mail');
  const none = f.mail('a', 'lead'); armed(f, 'lead', undefined);
  assert.deepEqual((await confirmUrgent(f.s, none, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) })).stale_build, ['lead'], 'an armed waiter that recorded no build is older');
  const dead = f.mail('a', 'b'); armed(f, 'b', 'old-build-id', false);
  const gone = await confirmUrgent(f.s, dead, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.deepEqual(gone.waiting, ['b'], 'an old-build waiter that is no longer running is a real alarm'); assert.ok(gone.issue);
  const cur = f.mail('a', 'coordinator'); armed(f, 'coordinator', mine);
  const real = await confirmUrgent(f.s, cur, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.deepEqual(real.waiting, ['coordinator']); assert.ok(real.issue, 'a waiter on this build that did not deliver is a real alarm');
});
