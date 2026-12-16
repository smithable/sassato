import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, processIdentity } from '../dist/coordination.js';
import { frozenWaiter } from '../dist/stalls.js';
import { beatAt, beatFile } from '../dist/waiter-beat.js';

// T2664: a waiter that stopped polling shows as a stale beat while urgent mail waits.
const root = new URL('..', import.meta.url).pathname;
const until = async (ok, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

test('a SIGSTOPped waiter shows as a stale beat, a running one does not, and only with urgent mail waiting (T2664)', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-beat-'));
  const db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { Store } from ${JSON.stringify(root + 'dist/storage.js')};
    import { waitForWork } from ${JSON.stringify(root + 'dist/mail-wait.js')};
    const s = new Store(${JSON.stringify(db)}, 'a'); s.use('team');
    // The waiter has left its database snapshot before it calls sleep. Hold it
    // here so SIGSTOP cannot freeze a transaction while the parent is writing.
    const clock = {
      now: Date.now,
      monotonic: () => performance.now(),
      sleep: () => new Promise(resolve => {
        process.once('message', resolve);
        process.send('waiting outside the database');
      }),
    };
    await waitForWork(s, { since: 0, idleMinutes: 50, nudge: true, timeout: 120, clock });
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
    if (s.db.isOpen) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const [ready] = await once(child, 'message', { signal: t.signal });
  assert.equal(ready, 'waiting outside the database');
  assert.ok(beatAt(s, 'a'), 'the waiter beats before it sleeps');
  const armed = (pid) => s.tx(() => s.event('waiter', 'a', 'armed', { pid, identity: processIdentity(pid), beat: true }));
  armed(child.pid);
  s.tx(() => { s.actor = 'b'; try { send(s, ['a'], 'urgent one', { urgent: true }); } finally { s.actor = 'human'; } });
  const later = Date.now() + 11 * 60_000;
  // Running: its beat is fresh, and the mail has not waited past the settle either.
  assert.equal(frozenWaiter(s, 'a', Date.now()), undefined);
  // Frozen: no loop, no beat. 11 minutes on, the beat is stale and the urgent mail has waited.
  const stopped = beatAt(s, 'a');
  assert.ok(child.kill('SIGSTOP'));
  assert.ok(await until(() => /^State:\s+T/m.test(readFileSync(`/proc/${child.pid}/status`, 'utf8'))), 'the waiter stopped');
  assert.equal(beatAt(s, 'a'), stopped, 'a stopped process beats no more');
  const found = frozenWaiter(s, 'a', later);
  assert.equal(found?.pid, child.pid);
  assert.match(found.mail, /^M\d+$/);
  // Without urgent mail waiting, or once the waiter ended, nothing is said.
  s.run("UPDATE receipts SET state='done' WHERE workspace_id=? AND recipient='a'", s.ws);
  assert.equal(frozenWaiter(s, 'a', later), undefined);
  s.run("UPDATE receipts SET state='unread' WHERE workspace_id=? AND recipient='a'", s.ws);
  assert.ok(frozenWaiter(s, 'a', later));
  s.tx(() => s.event('waiter', 'a', 'ended', { reason: 'timeout' }));
  assert.equal(frozenWaiter(s, 'a', later), undefined);
  // T2669: the looker's own beat is stale too (the machine slept): nobody is judged.
  s.tx(() => s.event('waiter', 'a', 'armed', { pid: child.pid, identity: processIdentity(child.pid), beat: true }));
  assert.ok(frozenWaiter(s, 'a', later), 'a looker with no beat file still judges');
  const ownFile = beatFile(s, 'b'); mkdirSync(dirname(ownFile), { recursive: true }); writeFileSync(ownFile, '{}');
  s.actor = 'b';
  assert.equal(frozenWaiter(s, 'a', later), undefined, 'a stale own beat: no judgement');
  s.actor = 'human';
  child.kill('SIGCONT');
});

test('an armed event without the beat flag, or a process that is not the armed one, is not judged (T2664)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-beat-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.actor = 'b'; send(s, ['a'], 'urgent', { urgent: true }); s.actor = 'human';
  const later = Date.now() + 30 * 60_000;
  s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: processIdentity(process.pid) }));
  assert.equal(frozenWaiter(s, 'a', later), undefined, 'an older armed event never beat');
  s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: 'other:1', beat: true }));
  assert.equal(frozenWaiter(s, 'a', later), undefined, 'another process holds that pid now');
  s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: processIdentity(process.pid), beat: true }));
  assert.ok(frozenWaiter(s, 'a', later), 'the armed process, no beat, urgent mail waiting');
});

test('a look tells the frozen role and the sender of the urgent mail once a day, and finds it as a stall (T2664)', async (t) => {
  const { mock } = await import('node:test');
  const { setWorkspaceSettings } = await import('../dist/workspace-settings.js');
  const { findStalls, tellStalls } = await import('../dist/stalls.js');
  const { inbox } = await import('../dist/coordination.js');
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-beat-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  setWorkspaceSettings(s, { nudge_escalate: 'lead' });
  as('a', () => s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: processIdentity(process.pid), beat: true })));
  as('b', () => send(s, ['a'], 'urgent one', { urgent: true }));
  mock.timers.tick(30 * 60_000);
  assert.ok(findStalls(s, Date.now()).some((x) => x.key === 'frozen:a'));
  as('c', () => tellStalls(s, Date.now()));
  const heard = (role) => as(role, () => inbox(s, { peek: true })).filter((m) => /has not polled|has not been seen/.test(m.body));
  assert.equal(heard('a').length, 1);
  assert.equal(heard('b').length, 1);
  assert.match(heard('b')[0].body, /Your urgent M\d+ to a has not been seen/);
  mock.timers.tick(30 * 60_000);
  as('c', () => tellStalls(s, Date.now()));
  assert.equal(heard('a').length, 1, 'once a day');
});

test('a watcher alert, or mail already read, does not start a frozen report (T2664)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-beat-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: processIdentity(process.pid), beat: true }));
  s.actor = 'b'; send(s, ['a'], 'alert', { urgent: true, watcher: true }); s.actor = 'human';
  const later = Date.now() + 30 * 60_000;
  assert.equal(frozenWaiter(s, 'a', later), undefined, 'a watcher’s own alert does not count');
  s.actor = 'b'; send(s, ['a'], 'real', { urgent: true }); s.actor = 'human';
  assert.ok(frozenWaiter(s, 'a', later));
  s.run("UPDATE receipts SET state='read' WHERE workspace_id=? AND recipient='a'", s.ws);
  assert.equal(frozenWaiter(s, 'a', later), undefined, 'mail already read shows someone is there');
});

test('a role under STOP is not told to restart its waiter (T2664)', async (t) => {
  const { mock } = await import('node:test');
  const { setWorkspaceSettings } = await import('../dist/workspace-settings.js');
  const { tellStalls } = await import('../dist/stalls.js');
  const { inbox } = await import('../dist/coordination.js');
  const { requestStop } = await import('../dist/control.js');
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-beat-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  setWorkspaceSettings(s, { nudge_escalate: 'lead' });
  as('a', () => s.tx(() => s.event('waiter', 'a', 'armed', { pid: process.pid, identity: processIdentity(process.pid), beat: true })));
  as('b', () => send(s, ['a'], 'urgent one', { urgent: true }));
  requestStop(s, ['a']);
  mock.timers.tick(30 * 60_000);
  as('c', () => tellStalls(s, Date.now()));
  assert.equal(as('a', () => inbox(s, { peek: true })).filter((m) => /has not polled/.test(m.body)).length, 0);
});
