import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { initWorkspace } from '../dist/admin.js';
import { processIdentity, setRole } from '../dist/coordination.js';
import { classesFor, familyOf, placementCheck, roleClasses, tierMap } from '../dist/placement.js';
import { pickWithAdvice } from '../dist/placement-advice.js';
import { offeredTask, pick } from '../dist/pick.js';
import { installReplayConfiguration, recordInstallReview } from '../dist/standing-install.js';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { addTask, releaseTask, reviewTask, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { geminiModelRefusal } from '../dist/model-needs.js';
import { startable } from '../dist/supervisor-start.js';
import { parseModel } from '../dist/workers.js';
import { assertFinishStart } from '../dist/supervisor-next.js';
import { readRefused } from '../dist/supervisor-reads.js';
import { recordMerge } from '../dist/merges.js';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';
import { recordEffort, startEffort } from '../dist/task-effort.js';
import { fixtureConfig, stripTierNeedsSql } from './fixtures/team.mjs';

const opus = { provider: 'claude', model: 'claude-opus-5-5' };
const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
const astra = { provider: 'codex', model: 'gpt-6.3-astra' };
const fable = { provider: 'claude', model: 'claude-fable-5-2' };
const sonnet = { provider: 'claude', model: 'claude-sonnet-5-5' };
const terra = { provider: 'codex', model: 'gpt-6-terra' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'model-tiers-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true, managedCredentials: fixtureCredentials });
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, 'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true }); });
  return { s, dir, path, meminfo };
}

test('model tiers require the correct provider and the approved Sonnet advisor, preserving legacy classes', () => {
  for (const [role, tier, legacy, advisor] of [
    [astra, 'tier-1', 'review'], [sol, 'tier-2', 'review'], [opus, 'tier-2', 'core'],
    [terra, 'tier-3', 'review'], [sonnet, 'tier-3', 'sonnet', 'claude-opus-5-5'],
  ]) {
    const classes = classesFor(role.provider, role.model, advisor);
    assert.ok(classes.includes(tier));
    if (legacy) assert.ok(classes.includes(legacy));
  }
  assert.deepEqual(classesFor('claude', sonnet.model), ['sonnet']);
  assert.deepEqual(classesFor('claude', sonnet.model, 'claude-haiku-5'), ['sonnet']);
  assert.deepEqual(classesFor('codex', opus.model), ['review']);
  assert.deepEqual(classesFor('claude', fable.model), []);
  assert.deepEqual(classesFor('claude', 'claude-opus-5-6', fable.model, 'high'), ['opus', 'core']);
});

const gemini = [
  ['gemini-4-argon', 'tier-1'], ['gemini-4-neon', 'tier-2'], ['gemini-helium', 'tier-3'],
];

test('Gemini model and backend eligibility use exact versions while preserving family independence', () => {
  for (const [model, tier] of gemini) {
    assert.equal(familyOf(model), 'gemini');
    assert.deepEqual(classesFor('gemini', model), [tier]);
    assert.equal(geminiModelRefusal(model, true), undefined);
  }
  assert.match(geminiModelRefusal('gemini-4-argon', false), /Vertex AI/);
  assert.equal(geminiModelRefusal('gemini-4-argon'), undefined);
  assert.equal(geminiModelRefusal('gemini-4-neon', false), undefined);
  for (const model of ['gemini', 'gemini-helium-preview', 'gemini-4-carbon', 'gpt-6.3-astra', null]) {
    assert.match(geminiModelRefusal(model, true), /not eligible/);
    assert.deepEqual(classesFor('gemini', model), []);
  }
  assert.equal(familyOf('gemini-4-carbon'), 'gemini');
});

test('named Gemini pick, take, start and resume agree on the exact tier', (t) => {
  const { s } = fixture(t);
  const room = { load: 0, mem: 8192, slots: 30 };
  for (const [i, [model, tier]] of gemini.entries()) {
    const role = `gemini-${i + 1}`;
    setRole(s, role, { provider: 'gemini', model });
    const good = addTask(s, { title: `Named ${model}`, forRole: role, needs: tier });
    const wrongTier = gemini[(i + 1) % gemini.length][1];
    const wrong = addTask(s, { title: `Wrong tier for ${model}`, forRole: role, needs: wrongTier });
    assert.ok(pick(s, room).picked.some(line => line.task === good.id && line.to === `to ${role}`));
    assert.ok(!pick(s, room).picked.some(line => line.task === wrong.id));
    s.actor = role;
    assert.throws(() => takeTask(s, wrong.id), new RegExp(`${model}.*does not fit ${wrongTier}`));
    assert.equal(takeTask(s, good.id).owner, role);
    s.actor = 'human';
    const denied = placementCheck(s, { act: 'route', role, task: s.task(wrong.id) });
    assert.ok(denied.some(finding => finding.rule === 'model-tier' && finding.level === 'refuse'));
    const start = () => {
      const checks = new Map();
      startable(s, role, good.id, undefined, true, (condition, verify) => {
        try { verify(); checks.set(condition, null); }
        catch (error) { checks.set(condition, error.message); }
      });
      return checks;
    };
    assert.equal(start().get('task'), null);
    assert.match(start().get('provider'), /Only a claude or a codex role/);
    const resume = (resumeModel) => assertFinishStart(s, role, {
      by: 'workers', task: good.id, picked: true, provider: 'gemini', model: resumeModel,
    });
    assert.doesNotThrow(() => resume(model));
    const replacement = gemini[(i + 1) % gemini.length][0];
    setRole(s, role, { model: replacement });
    assert.match(start().get('task'), new RegExp(`${replacement}.*does not fit ${tier}`));
    assert.throws(() => resume(replacement), new RegExp(`now needs ${tier}.*${replacement}`));
  }
});

test('Gemini role IDs must be literal while historical author annotations still count', (t) => {
  const { s } = fixture(t);
  const room = { load: 0, mem: 8192, slots: 30 };
  const reviewer = 'gemini-1';
  setRole(s, reviewer, { provider: 'gemini', model: 'gemini-helium' });
  for (const [i, [raw, model, tier]] of [
    ['GEMINI-4-ARGON', 'gemini-4-argon', 'tier-1'],
    ['gemini-4-neon <fixture@example.invalid>', 'gemini-4-neon', 'tier-2'],
  ].entries()) {
    const role = `gemini-${i + 2}`;
    setRole(s, role, { provider: 'gemini', model });
    const task = addTask(s, { title: `Named ${model}`, forRole: role, needs: tier });
    assert.ok(pick(s, room).picked.some(line => line.task === task.id));
    const read = { task: task.id, row: s.task(task.id) };
    assert.equal(readRefused(s, read, role, { model, advisor: null }), undefined);

    setRole(s, role, { model: raw });
    assert.equal(s.role(role).model, raw);
    assert.deepEqual(roleClasses(s, role), []);
    assert.ok(!pick(s, room).picked.some(line => line.task === task.id));
    const route = placementCheck(s, { act: 'route', role, task: s.task(task.id) });
    assert.ok(route.some(finding => finding.rule === 'gemini-model' && finding.level === 'refuse'));
    assert.match(readRefused(s, read, role, { model: raw, advisor: null }), /not eligible/);
    s.actor = role;
    assert.throws(() => takeTask(s, task.id), /not eligible/);
    s.actor = 'human';

    recordMerge(s, `example/repo#${i + 1}`, { commit: String(i + 1).repeat(40), tasks: [task.id], models: [raw] });
    assert.match(readRefused(s, read, reviewer, { model: 'gemini-helium', advisor: null }), /counts gemini as its own/);
  }
});

test('Gemini reviews apply model eligibility without counting another Gemini model as independent', (t) => {
  const { s } = fixture(t);
  setRole(s, 'g-argon', { provider: 'gemini', model: 'gemini-4-argon' });
  setRole(s, 'g-neon', { provider: 'gemini', model: 'gemini-4-neon' });
  setRole(s, 'g-carbon', { provider: 'gemini', model: 'gemini-4-carbon' });
  setRole(s, 'a', astra);
  const authored = addTask(s, { title: 'Gemini work', forRole: 'g-argon', needs: 'tier-1' });
  s.actor = 'g-argon';
  takeTask(s, authored.id);
  submitTask(s, authored.id, 'Ready for read');
  s.actor = 'human';
  const reason = (task, role, model) => readRefused(s, { task: task.id, row: s.task(task.id) }, role, { model, advisor: null });
  assert.match(reason(authored, 'g-neon', 'gemini-4-neon'), /counts gemini as its own/);
  assert.equal(reason(authored, 'a', astra.model), undefined);
  const ordinary = addTask(s, { title: 'Ordinary human fixture' });
  assert.match(reason(ordinary, 'g-carbon', 'gemini-4-carbon'), /not eligible/);
  assert.match(reason(ordinary, 'g-neon', 'gemini-helium-preview'), /no known family/);
  const critical = addTask(s, { title: 'Core fixture', needs: 'core' });
  assert.match(reason(critical, 'g-argon', 'gemini-4-argon'), /critical or core/);
  assert.equal(reason(ordinary, 'g-neon', 'gemini-4-neon'), undefined);
});

test('placements respect explicit tiers and the specialist UI and decision signals', (t) => {
  const { s, dir } = fixture(t);
  setRole(s, 'a', astra);
  setRole(s, 'b', fable);
  setRole(s, 'c', sonnet);
  setRole(s, 'opus-1', { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'medium' });
  const uiWorker = managedEffort(s, dir, 'opus-1', 'medium');
  const draft = addTask(s, { title: 'UI draft', needs: 'tier-1', ui: 'draft' });
  const final = addTask(s, { title: 'UI final', needs: 'tier-1', ui: 'final-look' });
  const look = addTask(s, { title: 'Dedicated final look', needs: 'tier-1', ui: 'final-look', type: 'review' });
  const decision = addTask(s, { title: 'Architecture decision', forRole: 'b', scope: 'architecture' });
  const light = addTask(s, { title: 'Advised work', needs: 'tier-3' });
  const refusal = (task, role, act = 'take') =>
    placementCheck(s, { act, role, task: s.task(task.id) }).find(finding => finding.level === 'refuse');
  assert.equal(refusal(draft, 'b').rule, 'fable-scope');
  assert.equal(refusal(draft, 'a').rule, 'tier-ui');
  assert.equal(startEffort(s, 'opus-1', draft.id).effort, 'high');
  assert.equal(refusal(look, 'opus-1').rule, 'model-tier');
  recordEffort(s, 'opus-1', uiWorker, { effort: 'high', source: 'fixture' });
  assert.equal(refusal(draft, 'opus-1'), undefined);
  assert.equal(refusal(look, 'opus-1'), undefined);
  assert.equal(refusal(look, 'a').rule, 'tier-ui');
  assert.equal(refusal(final, 'b', 'read').rule, 'fable-review');
  assert.equal(refusal(look, 'b').rule, 'fable-review');
  assert.equal(refusal(look, 'b', 'read').rule, 'fable-review');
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

test('work marked final-look gets an ordinary read, never by Opus when Opus wrote it, and a warning that the look is its own task', (t) => {
  const { s, dir } = fixture(t);
  setRole(s, 'a', astra);
  setRole(s, 'c', { provider: 'codex', model: 'gpt-6.2-sol' });
  for (const role of ['opus-1', 'opus-2']) setRole(s, role, { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' });
  managedEffort(s, dir, 'opus-2', 'high');
  const built = more => {
    s.actor = 'human';
    const task = addTask(s, { title: 'Built by Opus', forRole: 'opus-1', ui: 'final-look', ...more });
    s.actor = 'opus-1';
    takeTask(s, task.id);
    submitTask(s, task.id, 'Ready for review');
    s.actor = 'human';
    return (role) => placementCheck(s, { act: 'read', role, task: s.task(task.id) });
  };
  const refused = findings => findings.filter(row => row.level === 'refuse').map(row => row.rule);
  const ordinary = built({}), critical = built({ category: 'sassato' });
  assert.deepEqual(refused(ordinary('c')), []);
  assert.ok(ordinary('c').some(row => row.rule === 'final-look' && row.level === 'warn'));
  assert.deepEqual(refused(ordinary('opus-2')), ['own-work']);
  assert.deepEqual(refused(critical('c')), ['critical-reader']);
  assert.deepEqual(refused(critical('opus-2')), ['own-work']);
  managedEffort(s, dir, 'a', 'high');
  assert.deepEqual(refused(critical('a')), []);
  // The look itself: a task of its own, for Opus at high though Opus built the change, and for no other model.
  const look = addTask(s, { title: 'Look at it', ui: 'final-look', type: 'review' }), take = role => placementCheck(s, { act: 'take', role, task: s.task(look.id) });
  assert.deepEqual([refused(take('opus-2')), refused(take('a')), refused(take('c'))], [[], ['tier-ui'], ['tier-ui']]);
  assert.ok(!take('opus-2').some(row => row.rule === 'final-look'));
});

test('retagging preview leaves old explicit needs, defaults and named work intact', (t) => {
  const { s } = fixture(t);
  const opusTask = addTask(s, { title: 'Explicit Opus', needs: 'opus' });
  const ordinary = addTask(s, { title: 'Default' });
  const critical = addTask(s, { title: 'Core', needs: 'core' });
  const named = addTask(s, { title: 'Named', forRole: 'a', needs: 'opus' });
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
  const { s, dir } = fixture(t);
  setRole(s, 'a', sol);
  setRole(s, 'b', { provider: 'gemini', model: 'gemini-4-argon' });
  setRole(s, 'c', { provider: 'claude', model: 'claude-opus-5-6' });
  managedEffort(s, dir, 'c', 'high');
  const area = 'studio', room = { load: 0, mem: 8000 };
  const work = ['tier-2', 'tier-1', 'tier-1'].map((needs, index) => addTask(s, { title: `Existing work ${index}`, area, needs, ...(index === 1 ? { forRole: 'b' } : {}) }));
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

test('Opus planning uses the selected tier while live admission uses only the generation effort', t => {
  const { s, dir } = fixture(t);
  const role = 'opus-1';
  setRole(s, role, { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' });
  const high = addTask(s, { title: 'Tier-one candidate', needs: 'tier-1', effort: 'medium' });
  const middle = addTask(s, { title: 'Tier-two candidate', needs: 'tier-2' });
  const override = addTask(s, { title: 'Tier-two explicit effort', needs: 'tier-2', effort: 'low' });
  const room = { load: 0, mem: 8192, slots: 10 };
  assert.equal(startEffort(s, role, high.id).effort, 'high');
  assert.equal(startEffort(s, role, middle.id).effort, 'medium');
  assert.equal(startEffort(s, role, override.id).effort, 'low');
  assert.ok(pick(s, room).picked.some(row => row.task === high.id));
  const live = managedEffort(s, dir, role, undefined);
  assert.ok(!roleClasses(s, role).includes('tier-1'));
  recordEffort(s, role, live, { effort: 'medium', source: 'fixture' });
  s.actor = role;
  assert.throws(() => takeTask(s, high.id), /does not fit tier-1/);
  assert.equal(takeTask(s, middle.id).owner, role);
  releaseTask(s, middle.id, 'Return fixture task to the queue');
  s.actor = 'human';
  setRole(s, role, { reasoning_effort: 'medium' });
  recordEffort(s, role, live, { effort: 'high', source: 'fixture' });
  s.actor = role;
  assert.throws(() => takeTask(s, middle.id), /Tier-1 task .* is ready/);
  assert.equal(takeTask(s, high.id).owner, role);
  assert.equal(takeTask(s, middle.id).owner, role);
});

test('a tier-two task that is already the role\'s is taken while tier-one work is ready', t => {
  const { s, dir } = fixture(t), role = 'opus-1';
  setRole(s, role, { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' });
  managedEffort(s, dir, role, 'high');
  const given = addTask(s, { title: 'Given with its start', needs: 'tier-2' }), other = addTask(s, { title: 'Open to all', needs: 'tier-2' });
  s.run('UPDATE tasks SET owner=? WHERE workspace_id=? AND id=?', role, s.ws, s.task(given.id).id);
  const high = addTask(s, { title: 'Came later', needs: 'tier-1' });
  s.actor = role;
  assert.throws(() => takeTask(s, other.id), new RegExp('Tier-1 task ' + high.id + ' is ready'));
  assert.equal(takeTask(s, given.id).status, 'doing');
  // The kept answer does not outlive a write: once the tier-1 task is taken, the open one is free.
  s.actor = 'human'; updateTask(s, high.id, { version: s.task(high.id).version, forRole: 'human' });
  s.actor = role;
  assert.equal(takeTask(s, other.id).owner, role);
});

test('Fable advises no other model, whatever the task', t => {
  const { s } = fixture(t);
  setRole(s, 'opus-1', { provider: 'claude', model: 'claude-opus-5-6' });
  for (const more of [{}, { needs: 'opus' }, { needs: 'tier-2' }, { category: 'docs' }]) {
    const task = addTask(s, { title: 'Advised work', ...more }), subject = { ...opus, family: 'opus', model: 'claude-opus-5-6', advisor_family: 'fable', effort: 'high' };
    assert.ok(placementCheck(s, { act: 'take', role: 'opus-1', task: s.task(task.id), subject }).some(row => row.rule === 'fable-advisor' && row.level === 'refuse'), JSON.stringify(more));
  }
  for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6']) assert.throws(() => parseModel(model + '+claude-fable-5-2'), /Fable does not advise/);
  assert.equal(parseModel('claude-sonnet-5-6+claude-opus-5-6').advisor, 'claude-opus-5-6');
});

test('critical reviews require recorded high Opus effort and family independence', t => {
  const { s, dir } = fixture(t);
  const opus56 = { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' };
  setRole(s, 'opus-1', opus56);
  setRole(s, 'opus-2', opus56);
  setRole(s, 'astra-1', astra);
  const medium = managedEffort(s, dir, 'opus-1', undefined);
  const authored = addTask(s, { title: 'Astra critical work', category: 'sassato' });
  s.actor = 'astra-1';
  takeTask(s, authored.id);
  const submission = submitTask(s, authored.id, 'Ready for review');
  const approve = task => reviewTask(s, task.id, { approve: true, note: 'Checked it', expected_version: task.version,
    shadowCommit: 'a'.repeat(40), shadowEffort: 'high' });
  s.actor = 'opus-1';
  assert.throws(() => approve(submission), /recorded high/);
  s.actor = 'human';
  recordEffort(s, 'opus-1', medium, { effort: 'medium', source: 'fixture' });
  s.actor = 'opus-1';
  assert.throws(() => approve(submission), /recorded high/);
  s.actor = 'human';
  recordEffort(s, 'opus-1', medium, { effort: 'high', source: 'fixture' });
  s.actor = 'opus-1';
  assert.equal(approve(submission).reviewed_by, 'opus-1');
  s.actor = 'human';
  const authoredByOpus = addTask(s, { title: 'Opus critical work', category: 'sassato' });
  s.actor = 'opus-2';
  takeTask(s, authoredByOpus.id);
  const ownFamily = submitTask(s, authoredByOpus.id, 'Ready for review');
  s.actor = 'opus-1';
  assert.throws(() => approve(ownFamily), /does not read its own work/);
  s.actor = 'human';
  managedEffort(s, dir, 'astra-1', 'high');
  s.actor = 'astra-1';
  assert.equal(approve(ownFamily).reviewed_by, 'astra-1');
});

test('Astra critical approval and its install receipt require high in the current generation', t => {
  const { s, dir } = fixture(t);
  setRole(s, 'astra-1', { ...astra, reasoning_effort: 'high' });
  setRole(s, 'opus-1', opus);
  const worker = managedEffort(s, dir, 'astra-1', undefined);
  const task = addTask(s, { title: 'Reviewed fixture candidate', forRole: 'opus-1', category: 'sassato' });
  s.actor = 'opus-1';
  takeTask(s, task.id);
  const review = submitTask(s, task.id, 'Ready for review');
  const baseline = { root: '/fixture/installed', commit: 'a'.repeat(40), build: 'b'.repeat(16) };
  const evidence = { pull: 1, head: 'c'.repeat(40), tree: 'd'.repeat(40), baselineCommit: baseline.commit,
    baselineBuild: baseline.build, replayBuild: 'e'.repeat(16), replayConfig: installReplayConfiguration(s).configurationFingerprint };
  const approve = () => s.tx(() => {
    reviewTask(s, task.id, { approve: true, note: 'Checked the candidate', expected_version: review.version });
    return recordInstallReview(s, task.id, evidence, baseline);
  });
  s.actor = 'human';
  recordEffort(s, 'astra-1', { ...worker, generation: worker.generation + 1 }, { effort: 'high', source: 'other generation' });
  for (const effort of [undefined, 'medium', 'xhigh']) {
    s.actor = 'human';
    if (effort) recordEffort(s, 'astra-1', worker, { effort, source: 'fixture' });
    const before = s.get('SELECT count(*) n FROM events').n;
    s.actor = 'astra-1';
    assert.throws(approve, /recorded high effort for Astra/);
    assert.equal(s.task(task.id).version, review.version);
    assert.equal(s.task(task.id).reviewed_by, null);
    assert.equal(s.get('SELECT count(*) n FROM standing_install_reviews').n, 0);
    assert.equal(s.get('SELECT count(*) n FROM events').n, before);
  }
  s.actor = 'human';
  recordEffort(s, 'astra-1', worker, { effort: 'high', source: 'fixture' });
  s.actor = 'astra-1';
  assert.equal(approve().receipt, 'IR1');
  // The receipt asks for the effort itself, not only through the verdict it stands on.
  s.actor = 'human';
  recordEffort(s, 'astra-1', worker, { effort: 'medium', source: 'fixture' });
  s.actor = 'astra-1';
  assert.throws(() => recordInstallReview(s, task.id, evidence, baseline), /eligible independent top-model reviewer/);
  assert.equal(s.get('SELECT count(*) n FROM standing_install_reviews').n, 1);
});

test('Fable needs a human or orchestrator to name it on untiered scoped work', t => {
  const { s } = fixture(t);
  setRole(s, 'fable-1', fable);
  setWorkspaceSettings(s, { orchestrator: 'lead' });
  const named = { forRole: 'fable-1', scope: 'business' };
  const open = addTask(s, { title: 'Unassigned business work', scope: 'business' });
  assert.throws(() => addTask(s, { title: 'Tiered Fable work', ...named, needs: 'tier-1' }), /named assignment/);
  assert.throws(() => addTask(s, { title: 'Unscoped Fable work', forRole: 'fable-1' }), /named assignment/);
  assert.throws(() => addTask(s, { title: 'Review as a Fable task', ...named, type: 'review' }), /does not review/);
  s.actor = 'a';
  assert.throws(() => addTask(s, { title: 'Unofficial Fable route', ...named }), /human or the orchestrator/);
  s.actor = 'lead';
  const valid = addTask(s, { title: 'Named Fable route', ...named });
  s.actor = 'fable-1';
  assert.throws(() => takeTask(s, open.id), /named assignment/);
  assert.equal(takeTask(s, valid.id).owner, 'fable-1');
});

test('standing install receipts use recorded top-reader effort and roll back ineligible approvals', t => {
  const { s, dir } = fixture(t);
  setRole(s, 'astra-1', astra);
  setRole(s, 'opus-1', { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' });
  const worker = managedEffort(s, dir, 'opus-1', 'medium');
  const task = addTask(s, { title: 'Reviewed fixture candidate', forRole: 'astra-1' });
  s.actor = 'astra-1';
  takeTask(s, task.id);
  const review = submitTask(s, task.id, 'Ready for review');
  const baseline = { root: '/fixture/installed', commit: 'a'.repeat(40), build: 'b'.repeat(16) };
  const evidence = { pull: 1, head: 'c'.repeat(40), tree: 'd'.repeat(40), baselineCommit: baseline.commit,
    baselineBuild: baseline.build, replayBuild: 'e'.repeat(16), replayConfig: installReplayConfiguration(s).configurationFingerprint };
  const approve = () => s.tx(() => {
    reviewTask(s, task.id, { approve: true, note: 'Checked the candidate', expected_version: review.version });
    return recordInstallReview(s, task.id, evidence, baseline);
  });
  s.actor = 'opus-1';
  assert.throws(approve, /eligible independent top-model reviewer/);
  assert.equal(s.task(task.id).reviewed_by, null);
  s.actor = 'human';
  recordEffort(s, 'opus-1', worker, { effort: 'xhigh', source: 'fixture' });
  assert.ok(!roleClasses(s, 'opus-1').includes('tier-1'));
  s.actor = 'opus-1';
  assert.equal(approve().receipt, 'IR1');
});
