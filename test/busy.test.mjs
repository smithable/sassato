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
import { confirmUrgent } from '../dist/urgent-confirm.js';
import { markBusy, busyOf } from '../dist/busy.js';

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-busy-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const cli = (a) => spawnSync(process.execPath, [bin, '--db', path, '--workspace', 'team', ...a], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_URGENT_SETTLE: '0' } });
  as('human', () => s.tx(() => s.event('workspace', 'team', 'noop', {})));
  const chain = cli(['workspace', 'set', '--nudge-escalate', 'lead,coordinator', '--as', 'human']); assert.equal(chain.status, 0, chain.stderr);
  const mail = (from, to) => as(from, () => send(s, [to], 'Merge is blocked, look first', { urgent: true }));
  const mark = (role, state) => as(role, () => s.tx(() => markBusy(s, state)));
  /** A busy mark as it would have been written `minutes` ago (events are append-only, so it is inserted). */
  const oldMark = (role, state, minutes) => s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)", s.ws, 'session', role, role, state, '{}', new Date(Date.now() - minutes * 60_000).toISOString());
  const read = (id, role) => as(role, () => s.tx(() => s.run("UPDATE receipts SET state='read',read_at=? WHERE workspace_id=? AND message_id=? AND recipient=?", new Date().toISOString(), s.ws, Number(id.slice(1)), role)));
  const mailTo = (from, to) => as(from, () => send(s, to, 'Merge is blocked, look first', { urgent: true }));
  const confirm = (m) => { s.actor = 'a'; return confirmUrgent(s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 30)) }); };
  const issues = () => Number(s.get("SELECT count(*) n FROM tasks WHERE title LIKE 'Feedback (issue)%'").n);
  return { s, as, cli, mail, mailTo, read, mark, oldMark, confirm, issues, path };
}

test('busy at the end of the window: the sender is told the mail waits, and carries on: no issue, no escalation', async (t) => {
  const f = fixture(t); f.mark('lead', 'busy');
  const m = f.mail('a', 'lead'), told = []; f.s.actor = 'a';
  const began = Date.now(), got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, onBusy: (r, min) => told.push([r, min]), sleep: async () => new Promise(r => setTimeout(r, 30)) });
  assert.equal(got.received, false); assert.deepEqual(got.waiting, []); assert.deepEqual(got.busy, [{ role: 'lead', minutes: 0 }]); assert.deepEqual(told, [['lead', 0]]);
  assert.equal(got.issue, undefined); assert.ok(Date.now() - began < 3000, 'no waiting to the cap');
  assert.equal(f.issues(), 0);
  assert.equal(f.s.get("SELECT count(*) n FROM messages WHERE sender='a' AND id>?", Number(m.id.slice(1))).n, 0, 'no escalation mail');
});

test('busy, then free during the window and still unread: the window counts from when it became free, one extra window at most', async (t) => {
  const f = fixture(t); f.mark('lead', 'busy');
  const m = f.mail('a', 'lead'); let looks = 0; f.s.actor = 'a'; const began = Date.now();
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => { await new Promise(r => setTimeout(r, 30)); if (++looks === 15) f.mark('lead', 'free'); } });
  assert.deepEqual(got.waiting, ['lead']); assert.equal(got.issue, undefined);
  const took = Date.now() - began; assert.ok(took >= 1300 && took < 2600, 'took ' + took);
});

test('each recipient is judged on its own: the busy one is told, the free one is alarmed', async (t) => {
  const f = fixture(t); f.mark('coordinator', 'busy');
  const m = f.mailTo('a', ['lead', 'coordinator']); f.s.actor = 'a';
  const got = await confirmUrgent(f.s, m, { seconds: 1, settle: 0, everyMs: 10, sleep: async () => new Promise(r => setTimeout(r, 30)) });
  assert.deepEqual(got.waiting, ['lead']); assert.deepEqual(got.busy.map(x => x.role), ['coordinator']); assert.equal(f.issues(), 0);
});

test('free and unread: the alarm is raised as before', async (t) => {
  const f = fixture(t); f.mark('lead', 'busy'); f.mark('lead', 'free');
  const got = await f.confirm(f.mail('a', 'lead'));
  assert.deepEqual(got.waiting, ['lead']); assert.equal(got.issue, undefined); assert.equal(got.busy, undefined);
  assert.equal(f.issues(), 0);
});

test('no mark at all: the alarm is raised as before', async (t) => {
  const f = fixture(t), got = await f.confirm(f.mail('a', 'lead'));
  assert.deepEqual(got.waiting, ['lead']); assert.equal(got.issue, undefined);
});

test('a stale busy mark (older than the cap) is never an excuse; the cap is a workspace setting', async (t) => {
  const f = fixture(t); f.oldMark('lead', 'busy', 50);
  assert.equal(busyOf(f.s, 'lead', 45).stale, true);
  let got = await f.confirm(f.mail('a', 'lead'));
  assert.deepEqual(got.waiting, ['lead']); assert.deepEqual(got.waiting, ['lead'], 'busy for 50 min with the default cap of 45');
  assert.equal(got.issue, undefined);
  const f2 = fixture(t); f2.oldMark('lead', 'busy', 50);
  const set = f2.cli(['workspace', 'set', '--busy-cap-minutes', '90', '--as', 'human']); assert.equal(set.status, 0, set.stderr);
  got = await f2.confirm(f2.mail('a', 'lead'));
  assert.equal(got.busy[0].role, 'lead'); assert.equal(got.issue, undefined); assert.equal(f2.issues(), 0);
  assert.notEqual(f2.cli(['workspace', 'set', '--busy-cap-minutes', '0', '--as', 'human']).status, 0);
});

test('marks: the same mark twice changes nothing, so one busy period cannot renew its own excuse', async (t) => {
  const f = fixture(t);
  assert.equal(f.mark('lead', 'free').changed, true);
  assert.equal(f.mark('lead', 'free').changed, false);
  assert.equal(f.mark('lead', 'busy').changed, true);
  assert.equal(f.mark('lead', 'busy').changed, false, 'the turn keeps its start time');
  const f2 = fixture(t); f2.oldMark('lead', 'busy', 60);
  assert.equal(f2.mark('lead', 'busy').changed, false, 'a stale busy stays stale until a free');
  assert.equal(busyOf(f2.s, 'lead', 45).stale, true);
  assert.equal(f2.mark('lead', 'free').changed, true); assert.equal(f2.mark('lead', 'busy').changed, true); assert.equal(busyOf(f2.s, 'lead', 45).stale, false);
});

test('the commands: busy and free write a mark with no text, take no argument, and add nothing to search', t => {
  const f = fixture(t);
  const b = f.cli(['busy', '--as', 'lead', '--json']); assert.equal(b.status, 0, b.stderr); assert.equal(JSON.parse(b.stdout).state, 'busy');
  assert.equal(busyOf(f.s, 'lead', 45).state, 'busy');
  const e = f.s.get("SELECT detail FROM events WHERE entity='session' AND action='busy'"); assert.deepEqual(JSON.parse(e.detail), { role: 'lead' });
  assert.equal(f.s.get("SELECT count(*) n FROM documents WHERE type='event' AND title LIKE '%busy%'").n, 0);
  assert.equal(f.cli(['free', '--as', 'lead']).status, 0); assert.equal(busyOf(f.s, 'lead', 45).state, 'free');
  assert.notEqual(f.cli(['busy', 'now', '--as', 'lead']).status, 0);
});

test('a recipient armed with a custom --settle is waited on for the setting plus that settle, not the fixed digest settle (T2620)', async (t) => {
  const f = fixture(t), { armedSettle } = await import('../dist/urgent-confirm.js');
  assert.equal(armedSettle(f.s, 'lead'), undefined, 'no waiter, no armed settle');
  f.as('lead', () => f.s.tx(() => f.s.event('waiter', 'lead', 'armed', { settle: 2 })));
  assert.equal(armedSettle(f.s, 'lead'), 2);
  const m = f.mail('a', 'lead'); f.s.actor = 'a';
  let ended = false;   // the waiter ends during the wait: its window was read at the start and stays 3 s
  const got = await confirmUrgent(f.s, m, { seconds: 1, everyMs: 10, sleep: async () => { if (!ended) { ended = true; f.as('lead', () => f.s.tx(() => f.s.event('waiter', 'lead', 'ended', {}))); } await new Promise(r => setTimeout(r, 30)); } });   // no options.settle: the armed 2 s counts, so 3 s, not 1 + 120
  assert.equal(got.received, false); assert.deepEqual(got.waiting, ['lead']);
  assert.ok(got.waited >= 3 && got.waited < 10, `waited ${got.waited} s`);
  assert.equal(armedSettle(f.s, 'lead'), undefined, 'an ended waiter records no settle');
});
