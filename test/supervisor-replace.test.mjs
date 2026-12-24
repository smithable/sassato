import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, noteTask } from '../dist/tasks.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { allowedKind } from '../dist/supervisor-kind.js';
import { runRound } from '../dist/supervisor-service.js';
import { heldLocks } from '../dist/supervisor-service.js';
import { decideReplacement } from '../dist/supervisor-replace.js';
import { processIdentity } from '../dist/coordination.js';

// T2228 step 2a: the replacement reads are logged, never acted on.
const ok = { owner: true, checkout: true, dirty: true, configuration: true, cursor: true };
const reads = (over) => ({ role: 'b', launched: { generation: 1, state: 'ready', external_id: 'x' }, boundary: 'acknowledged with a saved checkpoint', descendants: 0, jobs: 0, locks: [], stop: false, matches: ok, ...over });

test('decideReplacement: only every read in order says would replace; anything unreadable, held or different stands down', () => {
  assert.deepEqual(decideReplacement(reads()), { verdict: 'would replace', because: [], planned: true });
  const cases = [
    [{ stop: true }, /STOP/], [{ launched: 'not launched by the supervisor' }, /not launched/], [{ launched: 'unreadable' }, /launch record/],
    [{ boundary: 'not at a boundary' }, /boundary/], [{ boundary: 'unreadable' }, /boundary/], [{ descendants: 2 }, /2 live descendant/],
    [{ descendants: 'unreadable' }, /process group/], [{ jobs: 1 }, /job/], [{ locks: ['/x/.merge-lock'] }, /lock\(s\) held/],
    [{ locks: 'unreadable' }, /no lock file is named/], [{ matches: 'unreadable' }, /cannot be read/], [{ matches: { ...ok, dirty: false } }, /dirty differs/],
    [{ matches: { ...ok, cursor: false } }, /cursor differs/], [{ matches: { ...ok, cursor: undefined } }, /cursor differs/],
    [{ jobs: undefined }, /job/], [{ launched: undefined }, /launch record or boundary/], [{ boundary: undefined }, /launch record or boundary/], [{ descendants: NaN }, /descendant/], [{ descendants: -1 }, /descendant/], [{ matches: undefined }, /cannot be read/], [{ stop: undefined }, /STOP/], [{ descendants: undefined }, /process group|descendant/], [{ locks: undefined }, /lock/],
  ];
  for (const [over, re] of cases) {
    const d = decideReplacement(reads(over));
    assert.equal(d.verdict, 'stands down', JSON.stringify(over));
    assert.match(d.because.join(' '), re);
  }
  assert.equal(decideReplacement(reads({ boundary: 'proven gone' })).planned, false);
});

// T5100: a round costs no process for a worker that is at work.
test('git and python are not started for a live generation that has not written ready, and such a read passes nowhere else', async (t) => {
  const { readReplacement } = await import('../dist/supervisor-replace.js');
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-')), started = join(dir, 'started'), path = process.env.PATH;
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { process.env.PATH = path; s.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const name of ['git', 'python3']) writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} >> '${started}'\nexit 1\n`, { mode: 0o700 });
  process.env.PATH = `${dir}:${path}`;
  const cid = '44444444-4444-4444-8444-444444444444', at = new Date().toISOString(), checkout = '55555555-5555-4555-8555-555555555555';
  s.event('supervisor-policy', cid, 'configured', { policy: { controller_id: cid } });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', cid, s.ws, 'c', join(dir, 'lock'), process.pid, processIdentity(process.pid), at);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,pid,process_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'w4', s.ws, 'b', cid, 1, 'h', 'running', 'claude', 'd', at, JSON.stringify({ checkout_id: checkout, working_dir: dir, identity: {}, manifest: [], task_versions: [], notification_progress: {}, configuration: {}, configuration_digest: 'd' }), process.pid, processIdentity(process.pid));
  const read = () => readReplacement(s, 'b', { waiter: 'armed', jobs: 0, stop: false }, [], true);
  const running = read();
  assert.equal(existsSync(started), false, 'no process for a worker at work');
  assert.equal(running.boundary, 'not at a boundary');
  assert.match(running.descendants, /^not read/); assert.match(running.matches, /^not read/);
  assert.deepEqual(decideReplacement(running), { verdict: 'stands down', because: ['the worker has not acknowledged a boundary with a saved checkpoint'], planned: false });
  // The same words with any other boundary are a missing read.
  for (const boundary of ['acknowledged with a saved checkpoint', 'proven gone'])
    for (const over of [{ descendants: running.descendants }, { matches: running.matches }]) {
      const d = decideReplacement(reads({ boundary, ...over }));
      assert.equal(d.verdict, 'stands down'); assert.match(d.because.join(' '), /cannot be read/);
    }
  // Ready is written: every read is made, though the worker's waiter is still open.
  s.run("UPDATE managed_workers SET state='ready' WHERE id='w4'");
  const ready = read();
  assert.match(readFileSync(started, 'utf8'), /python3/);
  assert.equal(ready.boundary, 'not at a boundary'); assert.equal(ready.descendants, 'unreadable'); assert.equal(ready.matches, 'unreadable');
  assert.match(decideReplacement(ready).because.join(' '), /process group cannot be read.*cursor cannot be read/);
});

test('replace_roles is a human setting beside supervision and never implied by it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  setWorkspaceSettings(s, { supervised_roles: ['b'] });
  assert.equal('replace_roles' in workspaceSettings(s), false);
  assert.throws(() => setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['a'] }), /only supervised/);
  assert.deepEqual(setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['b'] }).replace_roles, ['b']);
});

test('actuate_roles is a further human switch inside replace_roles, and the command line sets both', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  const set = (...args) => execFileSync(process.execPath, ['bin/sassato.js', 'workspace', 'set', ...args, '--db', db, '--workspace', 'team', '--as', 'human'], { stdio: 'pipe' });
  assert.throws(() => setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: [], actuate_roles: ['b'] }), /only roles in replace_roles/);
  set('--supervised', 'a,b'); set('--replace-roles', 'b');
  assert.equal('actuate_roles' in workspaceSettings(s), false);
  assert.throws(() => set('--actuate-roles', 'a'));
  set('--actuate-roles', 'b');
  assert.deepEqual(workspaceSettings(s).actuate_roles, ['b']);
  s.actor = 'a';
  assert.throws(() => setWorkspaceSettings(s, { ...workspaceSettings(s), actuate_roles: [] }), /human/i);
  s.actor = 'human';
  set('--replace-roles', 'none');
  assert.equal('actuate_roles' in workspaceSettings(s), false);
  set('--replace-roles', 'b'); set('--actuate-roles', 'b'); set('--supervised', 'a');
  assert.equal('actuate_roles' in workspaceSettings(s), false);
  assert.equal('replace_roles' in workspaceSettings(s), false);
});

test('real_roles is the last human switch, empty by default, and only it opens a supervised generation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  const set = (...args) => execFileSync(process.execPath, ['bin/sassato.js', 'workspace', 'set', ...args, '--db', db, '--workspace', 'team', '--as', 'human'], { stdio: 'pipe' });
  const of = (kind, inner = kind) => ({ evidence_kind: kind, configuration: { evidence_kind: inner } });
  set('--supervised', 'a,b'); set('--replace-roles', 'a,b'); set('--actuate-roles', 'b');
  assert.equal('real_roles' in workspaceSettings(s), false);
  assert.equal(allowedKind(s, 'b', of('fixture-only')), true);
  assert.equal(allowedKind(s, 'b', of('supervised')), false);
  assert.throws(() => set('--real-roles', 'a'), /actuate_roles/);
  set('--real-roles', 'b');
  assert.equal(allowedKind(s, 'b', of('supervised')), true);
  assert.equal(allowedKind(s, 'a', of('supervised')), false);
  for (const record of [of('supervised', 'fixture-only'), of('fixture-only', 'supervised'), of('cooperative-attended'), of('provider'), { evidence_kind: 'supervised' }, {}, undefined])
    assert.equal(allowedKind(s, 'b', record), false, JSON.stringify(record));
  s.actor = 'b';
  assert.throws(() => setWorkspaceSettings(s, { ...workspaceSettings(s), real_roles: [] }), /human/i);
  s.actor = 'human';
  // Narrowing any switch above it takes the role out of this one too.
  for (const narrow of [['--actuate-roles', 'none'], ['--replace-roles', 'a'], ['--supervised', 'a']]) {
    set('--supervised', 'a,b'); set('--replace-roles', 'a,b'); set('--actuate-roles', 'b'); set('--real-roles', 'b');
    set(...narrow);
    assert.equal('real_roles' in workspaceSettings(s), false, narrow.join(' '));
    assert.equal(allowedKind(s, 'b', of('supervised')), false);
  }
});

test('a round logs a replacement line for an enrolled role: today it stands down as not launched, and nothing is acted on', (t) => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['b'] });
  s.actor = 'b'; takeTask(s, addTask(s, { title: 'work' }).id); s.actor = 'c';
  const entries = [];
  const before = s.get('SELECT COUNT(*) n FROM events WHERE workspace_id=?', s.ws).n;
  runRound(s, Date.now(), { log: (e) => entries.push(e), locks: [] });
  const line = entries.find((e) => e.event === 'replacement');
  assert.equal(line.verdict, 'stands down'); assert.equal(line.acted, false);
  assert.match(line.because.join(' '), /not launched by the supervisor/);
  assert.equal(s.get("SELECT COUNT(*) n FROM managed_workers").n, 0);
  assert.equal(entries.filter((e) => e.event === 'replacement').length, 1);
  assert.ok(s.get('SELECT COUNT(*) n FROM events WHERE workspace_id=?', s.ws).n >= before);
});

test('a launched worker with an incomplete launch record fails closed, and the reads write nothing', (t) => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cid = '11111111-1111-4111-8111-111111111111';
  s.event('supervisor-policy', cid, 'configured', { policy: { controller_id: cid } });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', cid, s.ws, 'c', join(dir, 'lock'), process.pid, processIdentity(process.pid), new Date().toISOString());
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,pid,process_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'w1', s.ws, 'b', cid, 1, 'h', 'ready', 'claude', 'd', new Date().toISOString(), '{}', process.pid, processIdentity(process.pid));
  setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['b'] });
  s.actor = 'c';
  const entries = [], count = () => ['events', 'managed_workers', 'managed_transitions', 'wip', 'sessions'].map((n) => s.get(`SELECT COUNT(*) n FROM ${n}`).n);
  const before = count();
  runRound(s, Date.now(), { log: (e) => entries.push(e), locks: ['/nonexistent/lock'] });
  const line = entries.find((e) => e.event === 'replacement');
  assert.equal(line.verdict, 'stands down'); assert.equal(line.launched.state, 'ready');
  assert.equal(line.matches, 'unreadable'); assert.equal(line.boundary, 'not at a boundary');
  assert.equal(line.checkpoint, 'unreadable'); assert.equal(line.waiter, 'unreadable'); // no launch transition on record: unknown, never "saved"
  assert.equal(line.acted, false);
  assert.deepEqual(count().slice(1), before.slice(1));
  // No lock file named at all is not "nothing held": it stands down.
  entries.length = 0; runRound(s, Date.now(), { log: (e) => entries.push(e), locks: [] });
  assert.match(entries.find((e) => e.event === 'replacement').because.join(' '), /no lock file is named/);
});

test('the lock read for a replacement is strict: an unreadable lock table or an unstattable path is unknown, not "not held"', () => {
  assert.deepEqual(heldLocks(['/nonexistent/lock'], '/proc/locks', true), []); // no such file: not held
  assert.throws(() => heldLocks(['/x'], '/nonexistent/proc-locks', true));
  assert.throws(() => heldLocks(['/dev/null/x'], '/proc/locks', true)); // ENOTDIR: cannot say
  assert.deepEqual(heldLocks(['/dev/null/x'], '/proc/locks'), []); // the plain read stays informational
});

// T2228 2b-i: a checkpoint or waiter end counts for a generation only when its event id is above the generation's launch-intent event.
test('checkpoint and waiter reads bind to the generation by event id, not by time', async (t) => {
  const { readReplacement } = await import('../dist/supervisor-replace.js');
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cid = '22222222-2222-4222-8222-222222222222', at = new Date().toISOString();
  s.event('supervisor-policy', cid, 'configured', { policy: { controller_id: cid } });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', cid, s.ws, 'c', join(dir, 'lock'), process.pid, processIdentity(process.pid), at);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,pid,process_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'w2', s.ws, 'b', cid, 2, 'h', 'ready', 'claude', 'd', at, '{}', process.pid, processIdentity(process.pid));
  const look = { waiter: 'ended', jobs: 0, stop: false };
  const read = () => readReplacement(s, 'b', look, [], true);
  s.event('checkpoint', 'b', 'saved', {}); s.event('waiter', 'b', 'ended', { reason: 'mail' }); // the previous generation's, before the launch
  s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,launch_token_hash,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)', 't2', 'w2', 2, 'k', 'ready', '[]', 'h', at, at, '{}');
  s.event('managed-transition', 't2', 'attended-launch-planned', {}); s.event('checkpoint', 'b', 'saved', {}); // an earlier event on the transition is not the anchor
  assert.equal(read().checkpoint, 'unreadable');
  s.event('managed-transition', 't2', 'attended-launch-intent', { generation: 2 });
  assert.equal(read().checkpoint, 'none this generation');
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('waiter', 'b', 'ended', { reason: 'late end of the predecessor' }); // after the launch but no waiter armed by this generation yet
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('waiter', 'b', 'armed', { pid: 1 });
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('checkpoint', 'b', 'saved', {}); s.event('waiter', 'b', 'ended', { reason: 'mail' });
  assert.equal(read().checkpoint, 'saved this generation');
  assert.equal(read().waiter, 'ended this generation, none open');
});

// T3136: a Codex generation arms no waiter; its watch's own end on handover, for this generation, is the boundary's waiter read.
test('a ready Codex generation is at its boundary once its watch ended on handover for this generation', async (t) => {
  const { readReplacement } = await import('../dist/supervisor-replace.js');
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cid = '33333333-3333-4333-8333-333333333333', at = new Date().toISOString();
  s.event('supervisor-policy', cid, 'configured', { policy: { controller_id: cid } });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', cid, s.ws, 'c', join(dir, 'lock'), process.pid, processIdentity(process.pid), at);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,pid,process_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'w3', s.ws, 'b', cid, 2, 'h', 'ready', 'codex', 'd', at, '{}', process.pid, processIdentity(process.pid));
  s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,launch_token_hash,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)', 't3', 'w3', 2, 'k', 'ready', '[]', 'h', at, at, '{}');
  // The look's waiter is a Claude session's; for Codex it is never read.
  const read = () => readReplacement(s, 'b', { waiter: 'none', jobs: 0, stop: false }, [], true);
  s.event('watch-dispatch', 'b', 'ended', { epoch: 1, reason: 'handover', generation: 2 }); // before the launch: not this generation's
  s.event('managed-transition', 't3', 'attended-launch-intent', { generation: 2 });
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('checkpoint', 'b', 'saved', {});
  s.event('watch-dispatch', 'b', 'ended', { epoch: 2, reason: 'handover', generation: 1 }); // a predecessor's generation
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('watch-dispatch', 'b', 'ended', { epoch: 3, reason: 'stopped' });
  assert.equal(read().waiter, 'armed, open or unknown');
  s.event('watch-dispatch', 'b', 'ended', { epoch: 4, reason: 'handover', generation: 2 });
  assert.equal(read().waiter, 'ended this generation, none open');
  assert.equal(read().boundary, 'acknowledged with a saved checkpoint');
  s.event('wake-enrollment', 'b', 'opened', { epoch: 5 }); // a watch opened again after it: no longer ended
  assert.equal(read().waiter, 'armed, open or unknown');
  assert.equal(read().boundary, 'not at a boundary');
});

// T2228 2b-i: look.jobs counts a finished job that left orphans, as attended.ts's settled() does; this also makes a nudge 'busy'.
test('the supervisor clears proven-gone job orphans before the look and still counts unknown ones', { skip: process.platform !== 'linux' }, async (t) => {
  const { lookAt } = await import('../dist/supervisor-service.js');
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const at = new Date().toISOString(), job = (orphans) => s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,orphans,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", s.ws, 'b', 'gate', 'x', 'done', 1, 1, 1, 1, orphans, at).lastInsertRowid;
  setWorkspaceSettings(s, { supervised_roles: ['b'] });
  s.actor = 'c';
  assert.equal(lookAt(s, 'b', Date.now(), []).jobs, 0);
  job('[]'); assert.equal(lookAt(s, 'b', Date.now(), []).jobs, 0);
  const unknown = job('[{"pid":5}]');
  const gone = job('[{"pid":5,"start":"00000000-0000-0000-0000-000000000000:1"}]');
  assert.equal(lookAt(s, 'b', Date.now(), []).jobs, 2);
  const log = [];
  runRound(s, Date.now(), { locks: [], log: entry => log.push(entry) });
  assert.equal(log.find(entry => entry.event === 'look').jobs, 1);
  assert.equal(s.get('SELECT orphans FROM jobs WHERE id=?', gone).orphans, '[]');
  assert.equal(s.get('SELECT orphans FROM jobs WHERE id=?', unknown).orphans, '[{"pid":5}]');
  runRound(s, Date.now(), { locks: [], log: () => {} });
  const events = s.all("SELECT entity_id,detail FROM events WHERE entity='job' AND action='orphans-settled'");
  assert.deepEqual(events.map(row => [row.entity_id, JSON.parse(row.detail).watcher]), [[`J${gone}`, true]]);
});
