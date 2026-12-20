import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initWorkspace } from '../dist/admin.js';
import { acknowledge, registerSession, send, setRole } from '../dist/coordination.js';
import { requestStop } from '../dist/control.js';
import { bootstrapPrompt } from '../dist/launch.js';
import { waitForWork } from '../dist/mail-wait.js';
import { getNotificationProgress, parseScoredReceipt, saveNotificationProgress } from '../dist/notification-progress.js';
import { enrollPendingWake, stagePendingWake } from '../dist/pending-wake.js';
import { addReminder, cancelReminder, listReminders, readReminder } from '../dist/reminders.js';
import { readRoleNotes, saveRoleNotes } from '../dist/role-notes.js';
import { tickIfDue, tickSchedules } from '../dist/schedules.js';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { wake } from '../dist/wake.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig, stripRemindersSql } from './fixtures/team.mjs';

const cli = fileURLToPath(new URL('../bin/sassato.js', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-reminders-'));
  const db = join(dir, 'state.db'), stores = new Set();
  t.after(() => {
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const human = new Store(db, 'human', { create: true });
  stores.add(human);
  initWorkspace(human, 'team', fixtureConfig);
  human.use('team');
  function open(role) {
    const s = new Store(db, role);
    stores.add(s);
    s.use('team');
    return s;
  }
  function close(s) {
    s.close();
    stores.delete(s);
  }
  function run(own, actor, args, additions = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_')));
    return spawnSync(process.execPath, [cli, ...args, '--as', actor, '--workspace', 'team', '--db', db, '--json'],
      { env: { ...env, SASSATO_ROLE: own, ...additions }, encoding: 'utf8' });
  }
  return { dir, human, open, close, run };
}

const start = Date.parse('2029-01-03T08:00:00Z');
const due = '2029-01-03T10:01:00+02:00';
const wall = Date.parse(due);

function fakeClock(begin) {
  let passed = 0;
  return { now: () => begin + passed, monotonic: () => passed, sleep: async ms => { passed += ms; } };
}

test('reminders accept future ISO instants, survive reopen, and issue once in only the owning role\'s tick', t => {
  const { dir, human, open, close } = fixture(t);
  const a = open('a'), b = open('b');
  assert.match(bootstrapPrompt(a, 'a', 'claude'), /reminder add TEXT --at INSTANT/);
  assert.match(bootstrapPrompt(b, 'b', 'codex'), /human-managed schedules/);
  assert.throws(() => addReminder(a, '2029-01-03T08:01:00', 'No offset', () => start), /ISO instant/);
  assert.throws(() => addReminder(a, '2029-01-03T08:00:00Z', 'At the current instant', () => start), /future/);
  assert.throws(() => addReminder(a, '2029-02-31T08:01:00Z', 'Impossible date', () => start), /ISO instant/);
  const file = join(dir, 'never-written');
  const inert = `touch ${file}`;
  const r = addReminder(a, due, inert, () => start);
  assert.equal(r.due_at, '2029-01-03T08:01:00.000Z');
  close(a);
  const reopened = open('a');
  assert.deepEqual(listReminders(reopened).map(row => row.id), [r.id]);
  assert.deepEqual(listReminders(b), []);
  tickIfDue(reopened, wall - 1);
  tickIfDue(b, wall);
  tickSchedules(human);
  assert.equal(readReminder(reopened, r.id).state, 'pending');

  tickIfDue(reopened, wall);
  tickIfDue(reopened, wall + 100);
  tickIfDue(reopened, wall - 1);
  assert.deepEqual(listReminders(reopened), []);
  assert.equal(readReminder(reopened, r.id).state, 'issued');
  const events = reopened.all("SELECT entity_id,detail FROM events WHERE entity='reminder' AND action='due'");
  assert.equal(events.length, 1);
  assert.equal(events[0].entity_id, 'a');
  assert.ok(!events[0].detail.includes(inert));
  assert.equal(reopened.get('SELECT count(*) n FROM tasks').n, 0);
  assert.equal(reopened.get('SELECT count(*) n FROM messages').n, 0);
  assert.equal(existsSync(file), false);
});

test('read and cancel stay with the owner, and cancellation or STOP before due prevents issue', t => {
  const { human, open, run } = fixture(t);
  setRole(human, 'viewer', { kind: 'agent', viewer: true });
  const a = open('a');
  const added = run('a', 'a', ['reminder', 'add', 'Fixture reminder', '--at', '2099-12-31T12:00:00Z']);
  assert.equal(added.status, 0, added.stderr);
  const r = JSON.parse(added.stdout);
  assert.equal(JSON.parse(run('a', 'a', ['reminder', 'show', r.id]).stdout).body, 'Fixture reminder');
  assert.deepEqual(JSON.parse(run('b', 'b', ['reminder', 'list']).stdout), []);
  assert.equal(run('b', 'b', ['reminder', 'show', r.id]).status, 3);
  assert.equal(run('b', 'b', ['reminder', 'cancel', r.id]).status, 3);
  assert.equal(run('b', 'a', ['reminder', 'cancel', r.id]).status, 4);
  assert.equal(run('viewer', 'viewer', ['reminder', 'list']).status, 3);
  assert.equal(run('a', 'a', ['reminder', 'add', 'Another role', '--at', due, '--for', 'b']).status, 2);
  assert.equal(run('a', 'a', ['reminder', 'add', 'Every day', '--every', '5']).status, 2);
  assert.equal(run('a', 'a', ['reminder', 'add', 'Using relay', '--at', due, '--approved-by-human', 'H1']).status, 3);
  assert.equal(cancelReminder(a, r.id).state, 'cancelled');
  assert.throws(() => cancelReminder(a, r.id), /already cancelled/);
  const stopped = addReminder(a, due, 'Wait for resume', () => start);
  requestStop(human, ['a']);
  tickIfDue(a, Date.parse('2099-12-31T12:00:00Z'));
  assert.equal(readReminder(a, r.id).state, 'cancelled');
  assert.equal(readReminder(a, stopped.id).state, 'pending');
  assert.throws(() => addReminder(a, due, 'Stopped writer', () => start), /Stop requested/);
});

for (const mode of ['legacy', 'scored']) {
  test(`${mode} human relay wakes handle mail without issuing or consuming owner reminders (T3882)`, async t => {
    const { human, open } = fixture(t);
    setWorkspaceSettings(human, { wake_mode: mode });
    const relay = open('human');
    relay.relay = 'a';
    relay.relayApproval = { workspace: human.ws, human: 'human', relay: 'a', entry: 1, words: 'fixture' };
    const r = addReminder(human, due, 'Owner only', () => start);
    const cursor = human.get('SELECT max(id) AS n FROM events').n;
    saveNotificationProgress(human, { cursor, expected_version: 0 });
    for (const op of [() => listReminders(relay), () => readReminder(relay, r.id),
      () => addReminder(relay, due, 'Denied', () => start), () => cancelReminder(relay, r.id)]) {
      assert.throws(op, /Reminders belong to the requesting role/);
    }
    const wait = store => wake(store, { timeout: 1, clock: fakeClock(wall) });
    const sender = open('b');
    const first = send(sender, ['human'], 'Ordinary relay work', { now: true });
    const mail = await wait(relay);
    assert.match(mail.text, /Ordinary relay work/);
    assert.ok(mail.commit().saved);
    assert.equal(readReminder(human, r.id).state, 'pending');
    acknowledge(human, first.id);
    // Simulate the owner losing its printed wake before saving the cursor.
    const lost = await wait(human);
    assert.match(lost.text, /Owner only/);
    assert.equal(readReminder(human, r.id).state, 'issued');
    const second = send(sender, ['human'], 'Another message', { now: true });
    const again = await wait(relay);
    assert.match(again.text, /Another message/);
    assert.doesNotMatch(JSON.stringify(again), /Owner only|self-reminder|reminder/i);
    assert.ok(again.commit().saved);
    acknowledge(human, second.id);
    const replay = await wait(human);
    assert.match(replay.text, /Owner only/);
    assert.ok(replay.commit().saved);
    assert.equal(human.get("SELECT count(*) n FROM events WHERE entity='reminder' AND action='due'").n, 1);
  });

  test(`${mode} wake delivers the text once using the saved cursor`, async t => {
    const { human, open, close } = fixture(t);
    setWorkspaceSettings(human, { wake_mode: mode });
    const actor = open('a');
    const r = addReminder(actor, due, 'Return to the plain reminder fixture.', () => start);
    const cursor = actor.get('SELECT max(id) AS n FROM events').n;
    saveNotificationProgress(actor, { cursor, expected_version: 0 });
    close(actor);
    const a = open('a'), b = open('b');
    const opts = { timeout: 2, clock: fakeClock(wall), ...(mode === 'legacy' ? { settle: 1 } : {}) };
    const outcome = await wake(a, opts);
    assert.equal(outcome.result.reason, 'reminder');
    assert.match(outcome.text, /Return to the plain reminder fixture\./);
    assert.equal(outcome.result.digest.entries.filter(entry => entry.kind === 'reminder').length, 1);
    assert.ok(!JSON.stringify(outcome.result).includes('Return to the plain'));
    if (mode === 'scored') assert.equal(parseScoredReceipt(JSON.stringify(outcome.result.scored)).score.immediate_cause, 'reminder');
    assert.equal(outcome.commit().saved, true);
    assert.equal(readReminder(a, r.id).state, 'issued');
    assert.throws(() => cancelReminder(a, r.id), /already issued/);

    close(a);
    const restarted = open('a');
    const again = await waitForWork(restarted, { since: getNotificationProgress(restarted).cursor, timeout: 1, clock: fakeClock(wall + 300) });
    assert.equal(again.reason, 'timeout');
    const wrongRole = await waitForWork(b, { since: cursor, timeout: 1, clock: fakeClock(wall + 300) });
    assert.equal(wrongRole.reason, 'timeout');
  });
}

test('a queued Codex wake stores a reference and reads the text only for its bound consumer', async t => {
  const { human, open, run } = fixture(t);
  setWorkspaceSettings(human, { wake_mode: 'scored' });
  setRole(human, 'b', { provider: 'codex' });
  const a = open('b'), thread = '1c6de3f7-a878-4e16-a876-9c0815872c52';
  const session = registerSession(a, { provider: 'codex', external_id: thread });
  const content = 'Use the queued fixture with private reminder text.';
  const stored = addReminder(a, due, content, () => start);
  const progress = saveNotificationProgress(a, {
    cursor: a.get('SELECT max(id) AS n FROM events').n,
    expected_version: 0,
  });
  const epoch = enrollPendingWake(a, { session: Number(session.id.slice(1)), thread });
  const result = await waitForWork(a, { since: progress.cursor, nudge: true, timeout: 1, clock: fakeClock(wall) });
  stagePendingWake(a, epoch, progress, result);
  const pending = a.get("SELECT detail FROM events WHERE entity='wake-delivery' AND action='pending'");
  assert.ok(!pending.detail.includes(content));
  assert.equal(getNotificationProgress(a).cursor, progress.cursor);

  const read = run('b', 'b', ['wake', '--pending'], { CODEX_THREAD_ID: thread });
  assert.equal(read.status, 0, read.stderr);
  assert.match(JSON.parse(read.stdout).text, /Use the queued fixture with private reminder text/);
  assert.equal(run('b', 'b', ['wake', '--pending'], { CODEX_THREAD_ID: thread }).status, 4);
  assert.equal(readReminder(a, stored.id).state, 'issued');
});

test('the reminder migration leaves existing standing notes and notification progress in place', t => {
  const { human, open } = fixture(t);
  const a = open('a');
  const progress = saveNotificationProgress(a, { cursor: 0, expected_version: 0 });
  saveRoleNotes(a, 'A saved fixture page', 0);
  human.db.exec(stripRemindersSql + 'PRAGMA user_version=42');
  const migrated = open('a');
  assert.equal(migrated.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.deepEqual(getNotificationProgress(migrated), progress);
  assert.equal(readRoleNotes(migrated, 'a').body, 'A saved fixture page');
  assert.deepEqual(listReminders(migrated), []);
});
