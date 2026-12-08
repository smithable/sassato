import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send } from '../dist/coordination.js';
import { confirmUrgent, received } from '../dist/urgent-confirm.js';

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-urgent-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const cli = (a) => spawnSync(process.execPath, [bin, '--db', path, '--workspace', 'team', ...a], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '' } });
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
  const got = await confirmUrgent((f.s.actor = 'a', f.s), m, { seconds: 30, sleep: async () => { if (++looks === 2) f.read(m.id, 'b'); } });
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
  const got = await confirmUrgent(f.s, m, { seconds: 1, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 400)) });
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
  assert.equal(f.cli(['inbox', '--peek', '--as', 'lead', '--json']).stdout.includes('not received'), true);
});

test('a human recipient or sender is never waited on; --no-confirm skips the wait and is recorded', async (t) => {
  const f = fixture(t);
  const toHuman = f.mail('a', 'human'); f.s.actor = 'a';
  assert.equal(await confirmUrgent(f.s, toHuman, { seconds: 30, sleep: async () => assert.fail('waited') }), undefined);
  const fromHuman = f.as('human', () => send(f.s, ['b'], 'Please look', { urgent: true })); f.s.actor = 'human';
  assert.equal(await confirmUrgent(f.s, fromHuman, { seconds: 30, sleep: async () => assert.fail('waited') }), undefined);
  const cli = f.cli(['send', 'b', 'Skip the wait', '--urgent', '--no-confirm', '--as', 'a', '--json']); assert.equal(cli.status, 0, cli.stderr);
  const id = JSON.parse(cli.stdout).id;
  assert.equal(JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='message' AND entity_id=? AND action='sent'", id).detail).no_confirm, true);
  assert.equal(f.cli(['workspace', 'set', '--urgent-confirm-seconds', '0', '--as', 'human']).status, 0);
  const off = f.cli(['send', 'b', 'Wait is off', '--urgent', '--as', 'a']); assert.equal(off.status, 0, off.stderr);
});
