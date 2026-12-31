import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, processIdentity, setRole } from '../dist/coordination.js';
import { launchLockPath } from '../dist/launch-admission.js';
import { confirmUrgent, received } from '../dist/urgent-confirm.js';
import { timeTable, formatTimeTable } from '../dist/stats-time.js';

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-urgent-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const cli = (a, { env, ...options } = {}) => spawnSync(process.execPath, [bin, '--db', path, '--workspace', 'team', ...a], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_URGENT_SETTLE: '0', ...env }, ...options });
  as('human', () => s.tx(() => s.event('workspace', 'team', 'noop', {})));
  const chain = cli(['workspace', 'set', '--nudge-escalate', 'lead,coordinator', '--as', 'human']); assert.equal(chain.status, 0, chain.stderr);
  const mail = (from, to) => as(from, () => send(s, [to], 'Merge is blocked, look first', { urgent: true }));
  const read = (id, role) => as(role, () => s.tx(() => s.run("UPDATE receipts SET state='read',read_at=? WHERE workspace_id=? AND message_id=? AND recipient=?", new Date().toISOString(), s.ws, Number(id.slice(1)), role)));
  return { s, as, cli, mail, read, path, dir };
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

test('not received: a late event and one escalation to the next of the chain', async (t) => {
  const f = fixture(t), m = f.mail('a', 'lead');
  f.s.actor = 'a';
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.equal(got.received, false); assert.deepEqual(got.waiting, ['lead']);
  assert.equal(got.escalated_to, 'coordinator', 'the recipient lead is skipped, the next role of the chain told');
  assert.equal(got.issue, undefined);
  const late = f.s.get("SELECT entity_id,detail FROM events WHERE entity='urgent-receipt' AND action='late'");
  assert.equal(late.entity_id, 'lead'); assert.equal(JSON.parse(late.detail).message, m.id);
  assert.equal(f.s.get('SELECT count(*) n FROM tasks').n, 0);
  const mails = f.s.all("SELECT body,urgent FROM messages WHERE sender='a' AND id>?", Number(m.id.slice(1)));
  assert.equal(mails.length, 1); assert.equal(mails[0].urgent, 1); assert.match(mails[0].body, new RegExp(m.id));
  assert.equal(f.s.get("SELECT count(*) n FROM receipts WHERE recipient='coordinator' AND state='unread'").n, 1, 'only one escalation mail');

});

async function waitForConfirmation(f, id) {
  const deadline = Date.now() + 10_000;
  do {
    const event = f.s.get("SELECT detail FROM events WHERE entity='message' AND entity_id=? AND action='confirmation-finished'", id);
    if (event) return JSON.parse(event.detail);
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.fail(`no confirmation recorded for ${id}`);
}

function sendBeforeConfirmation(f, afterSend) {
  const release = join(f.dir, 'release-confirmation'), preload = join(f.dir, 'hold-confirmation.mjs');
  // Only the detached confirmation process waits. The send command must return
  // before the test releases it, even when either process starts slowly.
  writeFileSync(preload, `
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[1] === ${JSON.stringify(resolve('dist/urgent-confirm-worker.js'))}) {
  const deadline = Date.now() + 30000;
  while (!existsSync(${JSON.stringify(release)})) {
    if (Date.now() >= deadline) throw new Error('test did not release confirmation');
    await delay(20);
  }
}
`);
  try {
    const sent = f.cli(['send', 'b', 'Look at this now', '--urgent', '--as', 'a', '--json'],
      { timeout: 15000, env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
    assert.ifError(sent.error);
    assert.equal(sent.status, 0, sent.stderr);
    const { id } = JSON.parse(sent.stdout);
    assert.equal(f.s.get("SELECT id FROM events WHERE entity='message' AND entity_id=? AND action='confirmation-finished'", id), undefined);
    afterSend(id);
    return id;
  } finally {
    writeFileSync(release, '');
  }
}

test('urgent send returns with the message unread, then the background check records lateness and sends the escalation (T3056)', async (t) => {
  const f = fixture(t);
  const settings = f.cli(['workspace', 'set', '--urgent-confirm-seconds', '5', '--as', 'human']);
  assert.equal(settings.status, 0, settings.stderr);
  const receipt = id => f.s.get('SELECT state FROM receipts WHERE workspace_id=? AND message_id=? AND recipient=?', f.s.ws, Number(id.slice(1)), 'b').state;
  const id = sendBeforeConfirmation(f, id => assert.equal(receipt(id), 'unread'));
  const result = await waitForConfirmation(f, id);
  assert.deepEqual(result.waiting, ['b']);
  assert.equal(result.escalated_to, 'lead');
  assert.equal(result.issue, undefined);
  assert.equal(receipt(id), 'unread');
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='urgent-receipt' AND entity_id='b' AND action='late'").n, 1);
  const lead = f.cli(['inbox', '--peek', '--as', 'lead', '--json']);
  assert.deepEqual(JSON.parse(lead.stdout).map(row => row.id), [result.escalation]);
  const outbox = f.cli(['sent', '--as', 'a', '--json']);
  const original = JSON.parse(outbox.stdout).find(row => row.id === id);
  assert.equal(original.confirmation.escalation, result.escalation);
});

test('a later read resolves the background receipt check without an issue (T3056)', async (t) => {
  const f = fixture(t);
  assert.equal(f.cli(['workspace', 'set', '--urgent-confirm-seconds', '5', '--as', 'human']).status, 0);
  const id = sendBeforeConfirmation(f, id => f.read(id, 'b'));
  assert.equal((await waitForConfirmation(f, id)).received, true);
  assert.equal(f.s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n, 0);
});

test('sent reports that an interrupted receipt check failed (T3056)', (t) => {
  const f = fixture(t), m = f.mail('a', 'b');
  f.as('a', () => f.s.event('message', m.id, 'confirmation-started', { pid: 2147483646, identity: 'gone', watcher: true }));
  const outbox = f.cli(['sent', '--as', 'a', '--json']);
  assert.equal(outbox.status, 0, outbox.stderr);
  assert.deepEqual(JSON.parse(outbox.stdout)[0].confirmation, { failed: true });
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
  assert.deepEqual(gone.waiting, ['b'], 'an old-build waiter that is no longer running is a real alarm'); assert.equal(gone.issue, undefined); assert.equal(lateCount(f, 'b'), 1);
  const cur = f.mail('a', 'coordinator'); armed(f, 'coordinator', mine);
  const real = await confirmUrgent(f.s, cur, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
  assert.deepEqual(real.waiting, ['coordinator']); assert.equal(lateCount(f, 'coordinator'), 1, 'a waiter on this build that did not deliver is a real alarm');
});

const lateCount = (f, role) => f.s.get("SELECT count(*) n FROM events WHERE entity='urgent-receipt' AND entity_id=? AND action='late'", role).n;

test('late receipts are counted per recipient and raise one issue per local day after three in a rolling hour', async (t) => {
  const f = fixture(t);
  f.as('human', () => setRole(f.s, 'fable', { kind: 'agent' }));
  const time = (day, hour, minute) => new Date(2026, 3, day, hour, minute).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: time(4, 22, 30) });
  const confirm = async (message, seconds) => {
    f.s.actor = 'a';
    return confirmUrgent(f.s, message, {
      seconds, settle: 0,
      sleep: async () => { t.mock.timers.tick(seconds * 1000); },
    });
  };
  const late = (role, seconds) => {
    const message = f.mail('a', role);
    return confirm(message, seconds).then(result => ({ message, result }));
  };
  assert.equal((await late('b', 1)).result.issue, undefined);
  t.mock.timers.setTime(time(4, 23, 40));
  const second = await late('b', 2);
  assert.equal(second.result.issue, undefined);
  const separate = await late('lead', 9);
  assert.equal(separate.result.issue, undefined);
  t.mock.timers.setTime(time(4, 23, 50));
  const third = await late('b', 3);
  assert.equal(third.result.issue, undefined, 'the first mail fell outside the rolling hour');
  t.mock.timers.setTime(time(4, 23, 55));
  const fourth = await late('b', 4);
  assert.match(fourth.result.issue, /^T[1-9]\d*$/);
  assert.equal(fourth.result.escalated_to, 'lead');
  let issues = f.s.all("SELECT title,for_role FROM tasks WHERE title LIKE 'Feedback (issue)%'");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].for_role, 'lead');
  assert.ok(issues[0].title.includes([second.message.id, third.message.id, fourth.message.id].join(', ')));
  t.mock.timers.setTime(time(4, 23, 58));
  assert.equal((await late('b', 5)).result.issue, undefined);
  assert.equal((await confirm(fourth.message, 4)).escalation, undefined, 'replaying the same mail does not record or escalate again');
  assert.equal(lateCount(f, 'b'), 5);
  assert.equal(lateCount(f, 'lead'), 1);

  t.mock.timers.setTime(time(5, 0, 1));
  assert.match((await late('b', 6)).result.issue, /^T[1-9]\d*$/);
  const day = timeTable(f.s, { day: '2026-04-04' });
  assert.deepEqual(day.roles.find(row => row.role === 'b').late_urgent_receipts, { count: 5, longest_wait_seconds: 5 });
  assert.deepEqual(day.roles.find(row => row.role === 'lead').late_urgent_receipts, { count: 1, longest_wait_seconds: 9 });
  assert.match(formatTimeTable(day), /late urgent receipts: 5 · longest wait 5 s/);
  const nextDay = timeTable(f.s, { day: '2026-04-05', role: 'b', now: new Date(time(5, 0, 2)) });
  assert.deepEqual(nextDay.roles[0].late_urgent_receipts, { count: 1, longest_wait_seconds: 6 });
  issues = f.s.all("SELECT title FROM tasks WHERE title LIKE 'Feedback (issue)%'");
  assert.equal(issues.length, 2, 'at most one issue per role per local day');
});

/** The lock b's launcher holds while it watches. */
const locks = (f, pid, identity) => { const path = launchLockPath(f.s, 'b'); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, JSON.stringify({ pid, identity })); };
test('a Codex worker in the middle of a turn is busy, not late; one whose watch is closed or dead or whose turn is past the cap is (T5985, T7083)', async (t) => {
  for (const [label, arrange, late] of [
    ['a staged wake waits for its turn', () => {}, false],
    ['its launcher no longer watches', (f) => f.as('b', () => f.s.event('wake-enrollment', 'b', 'closed', { epoch: 1 })), true],
    ['its launcher died with the watch open', (f) => { const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }); locks(f, Number(gone.stdout), processIdentity(process.pid)); }, true],
    ['no launcher holds its lock', (f) => rmSync(launchLockPath(f.s, 'b')), true],
    ['it waits longer than the cap', (f) => f.as('b', () => f.s.event('wake-delivery', 'b', 'pending', { epoch: 1, result: { reason: 'digest' } }, new Date(Date.now() - 24 * 3_600_000).toISOString())), true],
    ['the wake was picked up', (f) => f.as('b', () => f.s.event('wake-delivery', 'b', 'consumed', { epoch: 1, pending: 1 })), true],
  ]) await t.test(label, async (t) => {
    const f = fixture(t), told = [];
    f.as('b', () => { f.s.event('wake-enrollment', 'b', 'opened', { thread: 'x' }); f.s.event('wake-delivery', 'b', 'pending', { epoch: 1, result: { reason: 'digest' } }); });
    locks(f, process.pid, processIdentity(process.pid)); arrange(f); const m = f.mail('a', 'b');
    const got = await confirmUrgent((f.s.actor = 'a', f.s), m, { seconds: 0.01, everyMs: 1, settle: 0, onBusy: (role) => told.push(role) });
    assert.equal(got.received, false); assert.deepEqual(told, late ? [] : ['b']);
    assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='urgent-receipt' AND action='late'").n, late ? 1 : 0);
  });
});
