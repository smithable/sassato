import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send } from '../dist/coordination.js';
import { waitForWork } from '../dist/mail-wait.js';

// T3107: a waiter reads only the events that can concern it, and reads nothing while nothing was committed.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-quiet-')), path = join(dir, 'state.db');
  const s = new Store(path, 'a', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const reader = new Store(path, 'b', { readonly: true }); reader.use('team');
  t.after(() => { reader.close(); if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const latest = () => s.get('SELECT max(id) n FROM events').n;
  return { s, reader, dir, latest };
}
/** Counts the waiter's event page reads and its relevance probes on its own connection. */
function countPages(store) {
  const all = store.all.bind(store), get = store.get.bind(store), seen = { pages: 0, probes: 0 };
  store.all = (sql, ...params) => { if (/FROM events WHERE workspace_id=\? AND id>\? AND id<=\?/.test(sql)) seen.pages++; return all(sql, ...params); };
  store.get = (sql, ...params) => { if (/^SELECT 1 FROM events WHERE workspace_id=\? AND id>\? AND id<=\?/.test(sql)) seen.probes++; return get(sql, ...params); };
  return seen;
}
/** A virtual clock whose every sleep is one pass; `at[n]` runs before pass n+1. */
function passes(at) {
  let t = 0, n = 0;
  return { now: () => Date.parse('2026-12-12T10:00:00Z') + t, monotonic: () => t, sleep: async (ms) => { t += Math.max(ms, 1); n++; at[n]?.(); await new Promise(setImmediate); } };
}

test('the marks of other sessions are passed over in SQL: the cursor moves past them, and mail among them still wakes', async (t) => {
  const { s, reader, dir, latest } = fixture(t);
  const since = latest();
  s.actor = 'c';
  for (let i = 0; i < 450; i++) s.event('busy', 'c', 'marked', { i }); // more than two pages of events that concern no one else
  const quiet = await waitForWork(reader, { settle: 0, timeout: 1, since, stopFile: join(dir, 'stop') });
  assert.equal(quiet.reason, 'timeout');
  assert.equal(quiet.cursor, latest(), 'every event up to the newest has been looked at');
  send(s, ['c'], 'not for b');
  for (let i = 0; i < 300; i++) s.event('said', 'c', 'recorded', { i });
  const mail = send(s, ['b'], 'Please read.', { needsReply: true });
  const woken = await waitForWork(reader, { settle: 0, timeout: 1, since, stopFile: join(dir, 'stop') });
  assert.equal(woken.reason, 'reply-needed'); assert.equal(woken.message.id, mail.id);
  assert.equal(`E${woken.cursor}`, `E${s.get("SELECT id FROM events WHERE entity='message' AND entity_id=? AND action='sent'", mail.id).id}`);
});

test('a pass reads nothing while nothing is committed, only probes after a mark, and reads the page again for a task event', async (t) => {
  const { s, reader, dir, latest } = fixture(t);
  const seen = countPages(reader);
  const at = {};
  const clock = passes({
    4: () => { at.quiet = { ...seen }; s.actor = 'c'; s.event('busy', 'c', 'marked', {}); },
    6: () => { at.mark = { ...seen }; s.event('task', 'T999', 'note', {}); },
    8: () => { at.task = { ...seen }; send(s, ['b'], 'Wake.', { urgent: true }); },
  });
  const woken = await waitForWork(reader, { settle: 0, since: latest(), clock, stopFile: join(dir, 'stop') });
  assert.equal(woken.reason, 'urgent');
  assert.deepEqual(at.quiet, { pages: 1, probes: 0 }, 'four quiet passes: one read, no probe');
  assert.deepEqual(at.mark, { pages: 1, probes: 1 }, 'a mark by another session: one probe, no page');
  assert.deepEqual(at.task, { pages: 2, probes: 2 }, 'a task event: the page is read again');
  // The waiter's own writes do not move data_version on its own connection; the newest event still brings the probe.
  const own = new Store(join(dir, 'state.db'), 'c'); own.use('team'); t.after(() => own.close());
  const mine = countPages(own), at2 = {};
  const clock2 = passes({
    3: () => { at2.before = { ...mine }; own.event('task', 'T998', 'note', {}); },
    5: () => { at2.after = { ...mine }; s.actor = 'a'; send(s, ['c'], 'Again.', { urgent: true }); },
  });
  assert.equal((await waitForWork(own, { settle: 0, since: latest(), clock: clock2, stopFile: join(dir, 'stop') })).reason, 'urgent');
  assert.deepEqual(at2.before, { pages: 1, probes: 0 }); assert.deepEqual(at2.after, { pages: 2, probes: 1 });
});
