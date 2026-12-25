import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { initWorkspace } from '../dist/admin.js';
import { DEFAULT_MODELS, classesFor } from '../dist/models.js';
import { processIdentity, setRole } from '../dist/coordination.js';
import { placementCheck, roleClasses, tierMap } from '../dist/placement.js';
import { pickWithAdvice } from '../dist/placement-advice.js';
import { offeredTask, pick } from '../dist/pick.js';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { addTask, takeTask, updateTask } from '../dist/tasks.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig, stripTierNeedsSql } from './fixtures/team.mjs';

const opus = { provider: 'claude', model: 'claude-opus-5-5' };
const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
const astra = { provider: 'codex', model: 'gpt-6.3-astra' };
const fable = { provider: 'claude', model: 'claude-fable-5-2' };
const sonnet = { provider: 'claude', model: 'claude-sonnet-5-5' };
const terra = { provider: 'codex', model: 'gpt-6-terra' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'model-tiers-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, 'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true }); });
  return { s, dir, path, meminfo };
}

test('model tiers require the correct provider and the approved Sonnet advisor, beside the tags', () => {
  for (const [role, tier, legacy, advisor] of [
    [astra, 'tier-1', 'review'], [fable, 'tier-1', undefined], [sol, 'tier-2', 'review'], [opus, 'tier-2', 'core'],
    [terra, 'tier-3', 'review'], [sonnet, 'tier-3', 'light', 'claude-opus-5-5'],
  ]) {
    const classes = classesFor(DEFAULT_MODELS, role.provider, role.model, advisor);
    assert.ok(classes.includes(tier));
    if (legacy) assert.ok(classes.includes(legacy));
  }
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'claude', sonnet.model), ['light']);
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'claude', sonnet.model, 'claude-haiku-5'), ['light']);
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'codex', opus.model), ['review']);
});

test('placements respect explicit tiers and the specialist UI and decision signals', (t) => {
  const { s } = fixture(t);
  setRole(s, 'a', astra);
  setRole(s, 'b', fable);
  setRole(s, 'c', sonnet);
  const draft = addTask(s, { title: 'UI draft', needs: 'tier-1', ui: 'draft' });
  const final = addTask(s, { title: 'UI final', needs: 'tier-1', ui: 'final-look' });
  const look = addTask(s, { title: 'Dedicated final look', needs: 'tier-1', ui: 'final-look', type: 'review' });
  const decision = addTask(s, { title: 'Architecture decision', needs: 'tier-1', scope: 'architecture' });
  const light = addTask(s, { title: 'Advised work', needs: 'tier-3' });
  const refusal = (task, role, act = 'take') =>
    placementCheck(s, { act, role, task: s.task(task.id) }).find(finding => finding.level === 'refuse');
  assert.equal(refusal(draft, 'b').rule, 'tier-ui');
  assert.equal(refusal(draft, 'a'), undefined);
  assert.equal(refusal(final, 'b', 'read').rule, 'tier-ui');
  assert.equal(refusal(look, 'b').rule, 'tier-ui');
  assert.equal(refusal(look, 'b', 'read'), undefined);
  assert.equal(refusal(decision, 'a').rule, 'tier-decision');
  assert.equal(refusal(decision, 'b'), undefined);
  assert.equal(refusal(light, 'c').rule, 'model-tier');
  setWorkspaceSettings(s, { advisor: { c: 'claude-opus-5-5' } });
  assert.ok(roleClasses(s, 'c').includes('tier-3'));
  s.actor = 'c';
  assert.equal(takeTask(s, light.id).owner, 'c');
  s.actor = 'b';
  assert.throws(() => takeTask(s, draft.id), /UI drafts/);
});

test('retagging preview leaves old explicit needs, defaults and named work intact', (t) => {
  const { s } = fixture(t);
  const opusTask = addTask(s, { title: 'Explicit Opus', needs: 'standard' });
  const ordinary = addTask(s, { title: 'Default' });
  const critical = addTask(s, { title: 'Core', needs: 'core' });
  const named = addTask(s, { title: 'Named', forRole: 'a', needs: 'standard' });
  const cnt = s.get('SELECT count(*) n FROM events').n, { tasks } = tierMap(s, 100);
  assert.equal(tasks.find(item => item.task === opusTask.id).proposed, 'tier-2');
  assert.equal(tasks.find(item => item.task === ordinary.id).needs, null);
  assert.equal(tasks.find(item => item.task === critical.id).proposed, null);
  assert.equal(tasks.find(item => item.task === named.id).proposed, null);
  assert.equal(s.task(named.id).for_role, 'a');
  assert.equal(s.get('SELECT count(*) n FROM events').n, cnt);
  assert.equal(updateTask(s, opusTask.id, { version: opusTask.version, needs: 'tier-2' }).needs, 'tier-2');
});

test('kind routes and pick require a slot with the configured provider and advisor', (t) => {
  const { s } = fixture(t);
  setRole(s, 'sonnet-1', { ...sonnet, provider: 'codex' });
  setWorkspaceSettings(s, { advisor: { 'sonnet-1': opus.model } });
  const work = { title: 'Advised slot work', forRole: 'sonnet-*', needs: 'tier-3' };
  s.actor = 'lead';
  assert.throws(() => addTask(s, work), /does not fit tier-3/);
  s.actor = 'human';
  setRole(s, 'sonnet-1', sonnet);
  setWorkspaceSettings(s, { advisor: {} });
  s.actor = 'lead';
  assert.throws(() => addTask(s, work), /does not fit tier-3/);
  s.actor = 'human';
  setWorkspaceSettings(s, { advisor: { 'sonnet-1': opus.model } });
  s.actor = 'lead';
  const task = addTask(s, work);
  const picked = () => pick(s, { load: 0, mem: 8000 }).picked.some(line => line.task === task.id);
  assert.equal(picked(), true);
  s.actor = 'human';
  setWorkspaceSettings(s, { advisor: {} });
  assert.equal(picked(), false);
});

test('pick and offers skip ineligible tier affinity and prefer the next eligible holder', (t) => {
  const { s } = fixture(t);
  setRole(s, 'a', sol);
  setRole(s, 'b', fable);
  setRole(s, 'c', astra);
  const area = 'studio', room = { load: 0, mem: 8000 };
  const work = ['tier-2', 'tier-1', 'tier-1'].map((needs, index) => addTask(s, { title: `Existing work ${index}`, area, needs }));
  for (const [index, role] of ['a', 'b'].entries()) {
    s.actor = role;
    takeTask(s, work[index].id);
  }
  s.actor = 'human';
  const draft = addTask(s, { title: 'UI draft', needs: 'tier-1', ui: 'draft', area, priority: 60 });
  const named = addTask(s, { title: 'Named UI draft', needs: 'tier-1', ui: 'draft', area, forRole: 'a', priority: 70 });
  const destination = () => pick(s, { ...room, slots: 4 }).picked.find(line => line.task === draft.id)?.to;
  assert.equal(destination(), 'new worker');
  assert.equal(offeredTask(s, 'c', room), draft.id);
  assert.notEqual(offeredTask(s, 'b', room), draft.id);
  assert.ok(!pick(s, { ...room, slots: 4 }).picked.some(line => line.task === named.id));
  s.actor = 'c';
  takeTask(s, work[2].id);
  assert.equal(destination(), 'to c');
  assert.equal(offeredTask(s, 'c', room), draft.id);
});

test('schema 50 upgrade retains task identity, links, legacy values and the unset default', (t) => {
  const { s, path } = fixture(t);
  const prior = addTask(s, { title: 'Named legacy work', needs: 'core', forRole: 'a', scope: 'single-file' });
  const unset = addTask(s, { title: 'Unset legacy work' });
  s.run('INSERT INTO dependencies(workspace_id,task_id,depends_on) VALUES(?,?,?)', s.ws, s.task(unset.id).id, s.task(prior.id).id);
  s.db.exec(stripTierNeedsSql + 'PRAGMA user_version=50;');
  s.close();
  const migrated = new Store(path, 'human');
  t.after(() => migrated.close());
  migrated.use('team');
  assert.equal(migrated.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.equal(migrated.task(prior.id).needs, 'core');
  assert.equal(migrated.task(prior.id).scope, 'single-file');
  assert.equal(migrated.task(prior.id).for_role, 'a');
  assert.equal(migrated.task(prior.id).version, prior.version);
  assert.equal(migrated.task(unset.id).needs, null);
  assert.equal(migrated.get('SELECT depends_on FROM dependencies WHERE task_id=?', migrated.task(unset.id).id).depends_on, migrated.task(prior.id).id);
  assert.equal(migrated.get('PRAGMA foreign_key_check'), undefined);
  assert.equal(addTask(migrated, { title: 'New tier', needs: 'tier-2' }).needs, 'tier-2');
});

for (const scarce of ['claude', 'codex']) test(`tier advice moves neither tasks nor workers when ${scarce} is scarce`, (t) => {
  const { s, path, dir, meminfo } = fixture(t);
  const primary = scarce === 'claude' ? opus : sol, alternate = scarce === 'claude' ? sol : opus;
  setRole(s, 'a', primary);
  setRole(s, 'b', alternate);
  setWorkspaceSettings(s, {
    supervised_roles: ['a', 'b'], replace_roles: ['a', 'b'], actuate_roles: ['a', 'b'],
    real_roles: ['a', 'b'], placement_roles: ['a', 'b'],
  });
  const controller = randomUUID(), stamp = Date.now();
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, 'controller.lock'), null, null, new Date(stamp).toISOString());
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
    VALUES(?,?,?,?,1,?,'running',?,?,?,?,?,?)`, randomUUID(), s.ws, 'b', controller, '0'.repeat(64), alternate.provider, process.pid,
  processIdentity(process.pid), '0'.repeat(64), new Date(stamp).toISOString(), '{}');
  const work = addTask(s, { title: 'New tier-2 work', needs: 'tier-2' });
  for (const provider of ['codex', 'claude']) {
    const reading = {
      provider, window: 'fixture', used_percent: provider === scarce ? 97 : 10,
      read_at: new Date(stamp).toISOString(), resets_at: stamp / 1000 + 3600, source: 'fixture',
    };
    keepUsageSample(s, { provider, at: stamp, windows: { short: reading, weekly: reading } }, stamp);
  }
  const before = s.get('SELECT count(*) n FROM events').n;
  const line = pickWithAdvice(s, { load: 0, mem: 8000 }, stamp).picked[0];
  assert.equal(line.to, 'new worker');
  assert.equal(line.usage_advice.alternate?.role, 'b');
  assert.equal(line.usage_advice.alternate?.provider, alternate.provider);
  const env = {
    ...process.env, SASSATO_DB: path, SASSATO_WORKSPACE: 'team', SASSATO_ROLE: 'human',
    SASSATO_JOB_MEMINFO: meminfo, SASSATO_JOB_CORES: '1000',
  };
  const child = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'supervise', 'status', '--json'], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const status = JSON.parse(child.stdout).placement_advice.picked.find(item => item.task === work.id);
  assert.deepEqual(status.usage_advice, line.usage_advice);
  assert.equal(s.get('SELECT count(*) n FROM events').n, before);
  assert.equal(s.task(work.id).owner, null);
});
