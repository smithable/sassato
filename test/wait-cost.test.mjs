import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setRole, send } from '../dist/coordination.js';
import { waitForWork } from '../dist/mail-wait.js';

// T5100: twenty waiters each run their pass after every write on the machine, so no read of an idle pass may grow with
// the workspace's whole mail or log. SQLite's plan says so without a large database: it is chosen from the schema alone.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-cost-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  setRole(s, 'opus-2', { provider: 'claude', model: 'claude-opus-5-5' });
  const waiter = new Store(path, 'opus-2'); waiter.use('team');
  t.after(() => { waiter.close(); s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, waiter, dir, latest: () => s.get('SELECT max(id) n FROM events').n };
}
/** Each statement the store runs, by its text, with how often. */
function record(store) {
  const seen = new Map();
  for (const name of ['get', 'all']) {
    const read = store[name].bind(store);
    store[name] = (sql, ...params) => { seen.set(sql, (seen.get(sql) ?? 0) + 1); return read(sql, ...params); };
  }
  return seen;
}
function passes(at) {
  let t = 0, n = 0;
  return { now: () => Date.parse('2026-12-12T10:00:00Z') + t, monotonic: () => t, sleep: async (ms) => { t += Math.max(ms, 1); n++; at[n]?.(); await new Promise(setImmediate); } };
}
/** A step that reads all of a workspace's messages: a scan, or an index searched by the workspace alone. */
const readsAllMail = (store, sql) => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(1))
  .map((step) => step.detail).filter((detail) => /^SCAN (m|messages)\b/.test(detail) || /^SEARCH (m|messages) USING .*\(workspace_id=\?\)$/.test(detail));

test('after a write that concerns nobody, an idle waiter reads no message', async (t) => {
  const { s, waiter, dir, latest } = fixture(t);
  const seen = record(waiter);
  const at = {
    3: () => { seen.clear(); s.event('busy', 'human', 'marked', {}); },
    5: () => { at.reads = [...seen.keys()]; send(s, ['opus-2'], 'Wake.', { urgent: true }); },
  };
  const woken = await waitForWork(waiter, { settle: 0, since: latest(), clock: passes(at), nudge: true, kindMail: 'claim', stopFile: join(dir, 'stop') });
  assert.equal(woken.reason, 'urgent');
  assert.ok(at.reads.some((sql) => /FROM kind_mail/.test(sql)), 'the look for unclaimed kind mail ran');
  for (const sql of at.reads) assert.deepEqual(readsAllMail(waiter, sql), [], sql);
});

test('while nothing is committed, a pass asks only whether anything was', async (t) => {
  const { s, waiter, dir, latest } = fixture(t);
  const seen = record(waiter);
  const at = {
    3: () => seen.clear(),
    8: () => { at.reads = new Map(seen); send(s, ['opus-2'], 'Wake.', { urgent: true }); },
  };
  await waitForWork(waiter, { settle: 0, since: latest(), clock: passes(at), nudge: true, kindMail: 'claim', stopFile: join(dir, 'stop') });
  assert.deepEqual([...at.reads], [['PRAGMA data_version', 5], ['SELECT coalesce(max(id),0) n FROM events WHERE workspace_id=?', 5]]);
});

// A write between the look for kind mail and the rest of the pass must not count as looked at: the mark is read before both.
for (const [mode, after] of [['claim', 1], ['offer', 1], ['offer', 2]])
  test(`urgent mail to a kind sent just after look ${after} for it wakes the slot at the next pass (${mode})`, async (t) => {
    const { s, waiter, dir, latest } = fixture(t);
    const at = new Date().toISOString();
    s.run('INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)', s.ws, 'opus-2', 'claude', at, at);
    const seen = record(waiter), snapshot = waiter.snapshot.bind(waiter);
    let looks = 0, sent;
    waiter.snapshot = (fn) => {
      seen.clear();
      const result = snapshot(fn);
      if (!sent && [...seen.keys()].some((sql) => /FROM kind_mail/.test(sql)) && ++looks === after) sent = send(s, ['opus-*'], 'Wake.', { urgent: true });
      return result;
    };
    let n = 0;
    const clock = { ...passes({}) }, sleep = clock.sleep;
    clock.sleep = async (ms) => { n++; await sleep(ms); };
    const woken = await waitForWork(waiter, { settle: 0, since: latest(), timeout: 10, clock, kindMail: mode, stopFile: join(dir, 'stop') });
    assert.ok(sent, 'the mail was sent inside the pass');
    assert.notEqual(woken.reason, 'timeout');
    assert.ok(n <= 2, `woken after ${n} sleeps`);
  });
