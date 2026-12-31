// T7025: a human's setting gives a category a lowest level, and pick, a supervised start, a reassignment and a take hold to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, moved, NEW, PAIR, ROOM, SOL } from './fixtures/workers.mjs';
import { levelList, withLevel } from '../dist/category-levels.js';
import { setRole } from '../dist/coordination.js';
import { pick } from '../dist/pick.js';
import { placementCheck } from '../dist/placement.js';
import { reassign, reassignRound } from '../dist/reassign.js';
import { installReplayConfiguration } from '../dist/standing-install.js';
import { startEffort } from '../dist/task-effort.js';
import { takeTask, updateTask } from '../dist/tasks.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const LEVELS = { levels: { sassato: 'tier-1/high' }, except: ['lead', 'hassist'] }, WHY = 'Only the web page is changed, so Sol may';
const on = (f, value = LEVELS) => { setRole(f.s, 'hassist', { kind: 'agent', provider: 'claude', model: NEW }); setWorkspaceSettings(f.s, { orchestrator: 'lead', category_levels: value }); return f; };
const give = (f, id, options, as = 'lead') => f.as(as, () => reassign(f.s, id, { version: f.s.task(id).version, reason: WHY, ...options }));
const change = (f, id, options, as) => f.as(as, () => updateTask(f.s, id, { version: f.s.task(id).version, ...options }));
const refused = (f, id, role, more = {}) => placementCheck(f.s, { act: 'take', role, task: f.s.task(id), ...more }).filter((x) => x.level === 'refuse');
const offered = (f, id) => pick(f.s, { ...ROOM, slots: 9 }).picked.find((p) => p.task === id);
const MARKS = [['no MUST', {}], ['a tier below', { needs: 'tier-3' }], ['a lower MUST', { needs: undefined, must: 'tier-2/medium' }]];

for (const [what, marks] of MARKS) test(`take: sassato work with ${what} is taken only at the category's level`, (t) => {
  const f = on(fixture(t)), id = f.as('sol-1', () => f.task('Core work', { category: 'sassato', ...marks })), before = f.s.task(id);
  for (const role of ['sol-1', 'sonnet-opus-1'])
    assert.throws(() => f.as(role, () => takeTask(f.s, id)), new RegExp(`below ${id}'s MUST tier-1/high \\(the workspace's --category-levels asks it of category sassato\\)`), role);
  assert.deepEqual(f.s.task(id), before, 'nothing is written on the task, its own marks among it');
  assert.deepEqual(refused(f, id, 'opus-1', { starting: true }), []);
});

test('take: without the setting, or for another category, everything is as before', (t) => {
  const f = fixture(t), core = f.task('Core work', { category: 'sassato' }), docs = f.task('A page', { category: 'docs' });
  const now = (id) => ['sol-1', 'sonnet-opus-1', 'opus-1'].map((role) => refused(f, id, role, { starting: true }).map((x) => x.rule));
  const was = [now(core), now(docs)], plain = installReplayConfiguration(f.s).configurationFingerprint;
  assert.deepEqual(was[0][0], [], 'Sol fits a tier-2 task');
  on(f); assert.deepEqual(now(docs), was[1]); assert.notDeepEqual(now(core), was[0]);
  assert.notEqual(installReplayConfiguration(f.s).configurationFingerprint, plain, 'an install is rehearsed under the same levels');
  setWorkspaceSettings(f.s, { category_levels: undefined });
  assert.equal(workspaceSettings(f.s).category_levels, undefined); assert.deepEqual(now(core), was[0]);
  assert.equal(withLevel(f.s, f.s.task(core)).needs, 'tier-2');
  // T7082: two more that change who works and who is ended. Unset, they leave the fingerprint of the build before.
  setWorkspaceSettings(f.s, { restart_roles: ['sol-1'] });
  const without = installReplayConfiguration(f.s), print = () => installReplayConfiguration(f.s).configurationFingerprint;
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(without.config))).filter((key) => ['category_signs', 'end_silent_roles'].includes(key)), []);
  setWorkspaceSettings(f.s, { end_silent_roles: ['sol-1'] }); const silent = print(); assert.notEqual(silent, without.configurationFingerprint);
  setWorkspaceSettings(f.s, { category_signs: [{ category: 'docs', title: ['handbook'] }] }); assert.notEqual(print(), silent);
});

for (const [what, marks] of MARKS) test(`pick: sassato work with ${what} is shown as tier-1 and offered to nobody below it`, (t) => {
  const f = fixture(t), id = f.task('Core work', { category: 'sassato', ...marks });
  on(f);
  assert.equal(offered(f, id)?.needs, 'tier-1');
  const asked = (role) => pick(f.s, { ...ROOM, slots: 9, candidate: role, starting: true }).picked.some((p) => p.task === id);
  assert.deepEqual(['sol-1', 'sonnet-opus-1', 'opus-1'].map(asked), [false, false, true]);
});

for (const [what, marks] of MARKS) test(`start: the supervisor starts no worker below the level on sassato work with ${what}, and an Opus at high`, (t) => {
  const f = moved(t, `${SOL}=1,${PAIR}=1`, ['sol-1', 'sonnet-opus-1']), id = f.task('Core work', { category: 'sassato', ...marks });
  on(f);
  assert.deepEqual([...f.round()], [], 'neither Sol nor Sonnet is started');
  assert.match(f.waits().join('\n'), new RegExp(`^${id} tier-1 \\(the workspace's --category-levels asks it of category sassato\\): no model in workers does it`, 'm'));
  assert.equal(startEffort(f.s, 'opus-1', id).effort, 'high');
  const g = moved(t, `${SOL}=1,${NEW}=1`, ['sol-1', 'opus-1']), other = g.task('Core work', { category: 'sassato', ...marks });
  on(g); assert.deepEqual([...g.round()], [`${other} opus-1 ${NEW}`]);
});

test('start: without the setting the same task goes to a worker below the level', (t) => {
  const f = moved(t, `${SOL}=1`, ['sol-1']), id = f.task('Core work', { category: 'sassato' });
  assert.deepEqual([...f.round()], [`${id} sol-1 ${SOL}`]);
});

test('reassign: no MUST below the level, nobody below it, and what is refused writes nothing', (t) => {
  const f = on(fixture(t)), id = f.task('Core work', { category: 'sassato' });
  assert.throws(() => give(f, id, { must: 'tier-2/medium' }), /--must tier-2\/medium is below tier-1\/high, which the workspace's --category-levels asks of category sassato/);
  assert.throws(() => give(f, id, { to: 'sol-1' }), /below T\d+'s MUST tier-1\/high \(the workspace's --category-levels/);
  assert.equal(f.s.task(id).version, 1);
  assert.equal(give(f, id, { to: 'opus-1' }).for_role, 'opus-1');
});

test('the exception: a named role or a human sets a lower MUST on a web task; nobody else does, and a later change by another ends it', (t) => {
  const f = on(fixture(t)), web = f.as('sol-1', () => f.task('The page is slow', { category: 'sassato', area: 'ui', must: 'tier-2/medium', needs: undefined }));
  assert.equal(refused(f, web, 'sol-1').length, 1, 'a worker that made the task does not except it');
  give(f, web, { must: 'tier-2/medium' });
  assert.deepEqual(refused(f, web, 'sol-1', { starting: true }), []); assert.equal(refused(f, web, 'sonnet-opus-1').length, 1);
  assert.deepEqual(levelList(f.s, 10).excepted, [{ task: web, title: 'The page is slow', must: 'tier-2/medium', by: 'lead' }]);
  change(f, web, { area: 'ui,docs' }, 'sol-1');
  assert.equal(refused(f, web, 'sol-1').length, 1, 'its maker changed what the exception rests on');
  const core = f.task('The store', { category: 'sassato' });
  assert.throws(() => give(f, core, { must: 'tier-2/medium' }), /only on a task with area ui/);
  assert.throws(() => give(f, core, { must: 'tier-2/medium' }, 'human'), /only on a task with area ui/);
  assert.equal(refused(f, core, 'sol-1').length, 1);
});

test('a lower MUST from before the level is no exception until somebody who may sets it again (T7082)', (t) => {
  const f = fixture(t), made = ['human', 'lead', 'sol-1'].map((maker) => f.as(maker, () => f.task('The page is slow', { category: 'sassato', area: 'ui', must: 'tier-2/medium', needs: undefined }))), [web] = made;
  on(f); assert.deepEqual(made.map((id) => refused(f, id, 'sol-1', { starting: true }).length), [1, 1, 1], 'whoever set it, it was of no level');
  give(f, web, { must: 'tier-2/medium' }); assert.deepEqual(refused(f, web, 'sol-1', { starting: true }), []);
  setWorkspaceSettings(f.s, { category_levels: { ...LEVELS, levels: { ...LEVELS.levels, docs: 'tier-2/high' } } });
  assert.deepEqual(refused(f, web, 'sol-1', { starting: true }), [], 'another category\'s level changes nothing here');
  setWorkspaceSettings(f.s, { category_levels: { ...LEVELS, levels: { sassato: 'tier-1/xhigh' } } });
  assert.equal(refused(f, web, 'sol-1', { starting: true }).length, 1, 'its own does');
});

test('a lower MUST that waited for the holder counts from when it was asked for (T7082)', (t) => {
  for (const [when, expected] of [['before', 1], ['after', 0]]) {
    const f = on(fixture(t), { levels: { docs: 'tier-1/high' }, except: LEVELS.except }), level = () => setWorkspaceSettings(f.s, { category_levels: LEVELS });
    const web = f.task('The page is slow', { category: 'sassato', area: 'ui', must: 'tier-1/high', needs: undefined });
    f.s.run("UPDATE tasks SET owner='opus-1',status='doing' WHERE id=?", Number(web.slice(1))); f.live('opus-1', { launch: web });
    if (when === 'after') level();
    assert.match(give(f, web, { to: null, must: 'tier-2/medium' }).reassigned, /^waits: /);
    if (when === 'before') level();
    f.s.run('DELETE FROM managed_transitions'); f.s.run('DELETE FROM managed_workers'); f.as('lead', () => reassignRound(f.s, () => {}));
    assert.deepEqual([f.s.task(web).owner, f.s.task(web).must_effort], [null, 'medium'], 'it took effect');
    assert.equal(refused(f, web, 'sol-1', { starting: true }).length, expected, `asked ${when} the level`);
  }
});

test('a worker does not take its task out of the category; those who may except one do', (t) => {
  const f = on(fixture(t)), id = f.as('sol-1', () => f.task('Core work', { category: 'sassato' }));
  for (const out of [{ category: 'docs' }, { category: null }, { type: 'review' }]) assert.throws(() => change(f, id, out, 'sol-1'), /sassato work, which the workspace's --category-levels keeps at tier-1\/high: only a human or lead, hassist/);
  assert.equal(change(f, id, { priority: 60 }, 'sol-1').priority, 60);
  assert.equal(change(f, id, { category: 'docs' }, 'human').category, 'docs');
});

test('category none: a task without a category waits for one, and says how', (t) => {
  const f = on(fixture(t), { levels: { none: 'tier-1/high' } }), id = f.as('sol-1', () => f.task('Unsorted'));
  assert.throws(() => f.as('sol-1', () => takeTask(f.s, id)), new RegExp(`below ${id}'s MUST tier-1/high: it has no category, .* sol-1 or a human gives it one: sassato update ${id} --category NAME --expect 1`));
  const note = f.task('Feedback (issue): a slow page'); assert.deepEqual(refused(f, note, 'sol-1', { starting: true }), [], 'a note is not work yet');
  change(f, id, { category: 'docs' }, 'sol-1');
  assert.deepEqual(refused(f, id, 'sol-1', { starting: true }), []);
});

test('who may read is not changed, and a review builds nothing', (t) => {
  const f = fixture(t), id = f.task('Read it', { category: 'sassato', type: 'review' }), build = f.task('Core work', { category: 'sassato' });
  const read = () => ['sol-1', 'opus-1'].map((role) => placementCheck(f.s, { act: 'read', role, task: f.s.task(build) }).map((x) => x.rule)), was = read(), take = refused(f, id, 'sol-1', { starting: true });
  on(f); assert.deepEqual(read(), was); assert.deepEqual(refused(f, id, 'sol-1', { starting: true }), take);
});

test('the list shows what is plainly of the category and guesses nothing', (t) => {
  const f = on(fixture(t)); setWorkspaceSettings(f.s, { pull_repositories: { sassato: 'example/sassato' } });
  const title = f.task('Sassato: a wait too long'), body = f.task('A wait too long', { body: 'In example/sassato, src/wake.ts' }), other = f.task('A wait too long');
  const list = levelList(f.s, 10);
  assert.deepEqual(list.tasks.map((x) => [x.task, x.looks]), [[title, 'sassato'], [body, 'sassato']]);
  assert.equal(list.no_category, 3); assert.equal(f.s.task(other).category, null); assert.equal(levelList(f.s, 1).omitted, 1);
  const cli = f.run(['placement', 'levels', '--json'], 'lead'); assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout).found, 2);
});

test('the setting is a human\'s, and what it cannot mean is refused', (t) => {
  const f = fixture(t), set = (value, as = 'human') => f.run(['workspace', 'set', '--category-levels', value], as);
  assert.equal(set('{"levels":{"sassato":"tier-1/high"},"except":["lead"]}', 'lead').status, 3);
  for (const bad of ['{"levels":{"kitchen":"tier-1/high"}}', '{"levels":{"sassato":"top"}}', '{"levels":{"sassato":"tier-1/medium"}}', '{"levels":{"sassato":"tier-1/high"},"except":["human"]}', '{"sassato":"tier-1/high"}', '[]', 'x'])
    assert.notEqual(set(bad).status, 0, bad);
  assert.equal(workspaceSettings(f.s).category_levels, undefined);
  assert.equal(set('{"levels":{"sassato":"tier-1/high"},"except":["lead"]}').status, 0);
  assert.deepEqual(workspaceSettings(f.s).category_levels, { levels: { sassato: 'tier-1/high' }, except: ['lead'] });
  assert.equal(set('none').status, 0); assert.equal(workspaceSettings(f.s).category_levels, undefined);
});
