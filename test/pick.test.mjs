import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, updateTask, takeTask, addDependency, blockTask } from '../dist/tasks.js';
import { pick, renderPick } from '../dist/pick.js';
import { fixtureConfig, stripPickSql } from './fixtures/team.mjs';

// T2834: pick proposes; it reads tasks, jobs and the machine and changes nothing.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-pick-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal: ${20_000 * 1024} kB\nMemAvailable: ${16_000 * 1024} kB\n`);
  process.env.SASSATO_JOB_MEMINFO = meminfo; process.env.SASSATO_JOB_CORES = '8';
  const init = new Store(db, 'human', { create: true }); initWorkspace(init, 'team', fixtureConfig); init.close();
  const store = role => { const x = new Store(db, role); x.use('team'); t.after(() => { try { x.close(); } catch {} }); return x; };
  return { db, meminfo, store };
}
const room = { load: 0.5, mem: 8000 };

test('fields: --needs and --heavy on add and update; unset reads as standard', t => {
  const s = fixture(t).store('human');
  const a = addTask(s, { title: 'plain' }), b = addTask(s, { title: 'gate', needs: 'core', heavy: true });
  assert.equal(a.needs, 'standard'); assert.equal(a.heavy, false);
  assert.equal(b.needs, 'core'); assert.equal(b.heavy, true);
  const u = updateTask(s, a.id, { version: a.version, needs: 'light', heavy: true });
  assert.equal(u.needs, 'light'); assert.equal(u.heavy, true);
  assert.equal(updateTask(s, a.id, { version: u.version, needs: null, heavy: false }).needs, 'standard');
  assert.throws(() => addTask(s, { title: 'x', needs: 'haiku' }), /--needs takes/);
});

test('candidates: open, unblocked, not human, dependencies done; priority then age; slots', t => {
  const s = fixture(t).store('human');
  const low = addTask(s, { title: 'low', priority: 10 }), high = addTask(s, { title: 'high', priority: 50 }), high2 = addTask(s, { title: 'high2', priority: 50 });
  addTask(s, { title: 'human', humanOnly: true, priority: 90 });
  addTask(s, { title: 'spare', spare: true, priority: 90 });
  const blocked = addTask(s, { title: 'blocked', priority: 90 }); blockTask(s, blocked.id, { body: 'wait', kind: 'other', waitingOn: 'human' });
  const later = addTask(s, { title: 'later', priority: 90 }); addDependency(s, later.id, low.id);
  assert.deepEqual(pick(s, room).picked.map(p => p.task), [high.id]);
  const two = pick(s, { ...room, slots: 3 });
  assert.deepEqual(two.picked.map(p => p.task), [high.id, high2.id, low.id]);
  assert.equal(two.picked[0].to, 'new worker'); assert.match(two.picked[0].why, /priority 50/);
  assert.match(renderPick(two), /^T\d+ standard new worker: high/);
});

test('affinity: a role holding doing work in the same area gets it, without a slot', t => {
  const f = fixture(t), s = f.store('human'), a = f.store('a');
  const held = addTask(s, { title: 'held', area: 'studio' }); takeTask(a, held.id);
  const near = addTask(s, { title: 'near', area: 'studio,ui', priority: 60 }), other = addTask(s, { title: 'other', priority: 50 });
  const r = pick(s, room);
  assert.deepEqual(r.picked.map(p => [p.task, p.to]), [[near.id, 'to a'], [other.id, 'new worker']]);
  assert.match(r.picked[0].why, /a holds work in studio/);
});

test('heavy: at most one, none while a heavy job runs', t => {
  const s = fixture(t).store('human');
  const h1 = addTask(s, { title: 'h1', heavy: true, priority: 60 }); addTask(s, { title: 'h2', heavy: true, priority: 55 }); const l = addTask(s, { title: 'light' });
  assert.deepEqual(pick(s, { ...room, slots: 3 }).picked.map(p => p.task), [h1.id, l.id]);
  s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", s.ws, 'human', 'gate', '[]', 'running', 1000, 1, 1, 1, new Date().toISOString());
  assert.deepEqual(pick(s, { ...room, slots: 3 }).picked.map(p => p.task), [l.id]);
});

test('room: high load or low memory picks nothing and says why; the CLI prints it', t => {
  const f = fixture(t), s = f.store('human');
  addTask(s, { title: 'work' });
  assert.match(pick(s, { load: 8, mem: 8000 }).reason, /nothing picked: one-minute load 8 is at or above 8 cores, and no eligible task is review, docs, research or design and not heavy/);
  const mem = pick(s, { load: 0, mem: 2999 }); assert.deepEqual(mem.picked, []); assert.match(mem.reason, /2999 MB available, under 3000/);
  const env = { ...process.env, SASSATO_DB: f.db, SASSATO_WORKSPACE: 'team', SASSATO_ROLE: 'human' };
  const out = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'pick', '--load', '9', '--mem', '8000'], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /nothing picked: one-minute load 9/);
  const json = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'pick', '--load', '0', '--mem', '8000', '--json'], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(json.stdout).picked[0].needs, 'standard');
});

test('routing: a task for another role is never proposed to an area holder; it goes to its own role', t => {
  const f = fixture(t), s = f.store('human'), a = f.store('a');
  const held = addTask(s, { title: 'held', area: 'studio' }); takeTask(a, held.id);
  const routed = addTask(s, { title: 'for b', area: 'studio', forRole: 'b', priority: 60 });
  addTask(s, { title: 'for the human', forRole: 'human', priority: 70 });
  const r = pick(s, room);
  assert.deepEqual(r.picked.map(p => [p.task, p.to]), [[routed.id, 'to b']]);
  assert.match(r.picked[0].why, /routed to b/);
});

test('paging: skipped rows never hide eligible work', t => {
  const s = fixture(t).store('human');
  for (let i = 0; i < 520; i++) addTask(s, { title: `heavy ${i}`, heavy: true, priority: 60 });
  const light = addTask(s, { title: 'light', priority: 10 });
  s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", s.ws, 'human', 'gate', '[]', 'running', 1000, 1, 1, 1, new Date().toISOString());
  assert.deepEqual(pick(s, room).picked.map(p => p.task), [light.id]);
});

test('migration 32: a task from a v31 database reads standard and not heavy', t => {
  const f = fixture(t), s = f.store('human');
  const old = addTask(s, { title: 'old' });
  s.db.exec(stripPickSql + 'PRAGMA user_version=31;'); s.close();
  const s2 = f.store('human');
  assert.equal(s2.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  const row = updateTask(s2, old.id, { version: old.version, title: 'old still' });
  assert.equal(row.needs, 'standard'); assert.equal(row.heavy, false);
});

test('affinity: two holders in one area get one candidate each; a third goes to a new worker', t => {
  const f = fixture(t), s = f.store('human');
  for (const role of ['a', 'b']) { const h = addTask(s, { title: `held ${role}`, area: 'studio' }); takeTask(f.store(role), h.id); }
  const one = addTask(s, { title: 'one', area: 'studio', priority: 60 }), two = addTask(s, { title: 'two', area: 'studio', priority: 55 }), three = addTask(s, { title: 'three', area: 'studio', priority: 50 });
  assert.deepEqual(pick(s, room).picked.map(p => [p.task, p.to]), [[one.id, 'to a'], [two.id, 'to b'], [three.id, 'new worker']]);
});

test('high load: a research, review, design or docs task that is not heavy is still given, and says why; engine and heavy work are refused (T3220)', t => {
  const f = fixture(t), s = f.store('human');
  addTask(s, { title: 'engine change', priority: 90, category: 'engine' });
  addTask(s, { title: 'heavy research', priority: 80, category: 'research', heavy: true });
  const research = addTask(s, { title: 'read the load notes', priority: 50, category: 'research' });
  addTask(s, { title: 'uncategorised', priority: 95 });
  const r = pick(s, { load: 12, mem: 8000, slots: 3 });
  assert.deepEqual(r.picked.map(p => p.task), [research.id], 'only the light task');
  assert.match(r.picked[0].why, /given at one-minute load 12 on 8 cores because it is research and not heavy/);
  assert.match(r.reason, /load 12 is at or above 8 cores: only a task that is review, docs, research or design and not heavy is given/);
  assert.match(renderPick(r), /^one-minute load 12 .*\nT\d+ standard new worker: read the load notes/);
  // At a normal load the engine task leads as before, and nothing is said of the load.
  const calm = pick(s, { load: 1, mem: 8000 });
  assert.equal(calm.picked[0].title, 'uncategorised'); assert.equal(calm.reason, null); assert.doesNotMatch(calm.picked[0].why, /load/);
  for (const c of ['review', 'design', 'docs']) {
    const added = addTask(s, { title: c, category: c });
    assert.ok(pick(s, { load: 12, mem: 8000, slots: 9 }).picked.some(p => p.task === added.id), `${c} is given at a high load`);
  }
});

test('pick excludes the configured orchestrator and unowned feedback, including affinity',t=>{
  const f=fixture(t),s=f.store('human');
  setWorkspaceSettings(s,{orchestrator:'a'});
  const held=addTask(s,{title:'Held',owner:'a',area:'studio'});
  takeTask(f.store('a'),held.id);
  addTask(s,{title:'Only for A',forRole:'a'});
  addTask(s,{title:'Feedback (tokens): waiting',forRole:'b'});
  const near=addTask(s,{title:'Ready',area:'studio'});
  assert.deepEqual(pick(s,room).picked.map(p=>[p.task,p.to]),[[near.id,'new worker']]);
});
