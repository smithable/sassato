import { fixtureConfig, stripStandingGrantsSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setRole } from '../dist/coordination.js';
import { classesFor, DEFAULT_MODELS, familyOf, mergeModels, modelTier, parseModels } from '../dist/models.js';
import { parseClause, placementCheck, roleClasses } from '../dist/placement.js';
import { offeredTask } from '../dist/pick.js';
import { addTask } from '../dist/tasks.js';
import { parseModel } from '../dist/workers.js';
import { modelsOf, setWorkspaceSettings } from '../dist/workspace-settings.js';

const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-models-')), db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true, managedCredentials: {} });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'team', JSON.parse(readFileSync(fixtureConfig, 'utf8'))); s.use('team');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--workspace', 'team', '--db', db, '--json'], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: args.includes('human') ? 'human' : '' } });
  return { s, db, run };
}
const room = { load: 0, mem: 16_000 };
// Two made-up makers, one of them with no program sassato knows.
const own = {
  families: {
    ...Object.fromEntries(Object.keys(DEFAULT_MODELS.families).map(name => [name, null])),
    oak: { provider: 'forest', models: ['oak-*'], does: ['standard', 'core'], tier: 'tier-1' },
    reed: { provider: 'pond', models: ['reed-*'], does: ['light', 'review', 'ui-review'], tier: 'tier-3' },
    moss: { provider: 'forest', models: ['moss-*'], named_only: true },
  },
  reserved: { ui: ['reed'], decisions: [] },
  preferences: { docs: [['reed', 'oak'], ['reed', 'oak'], ['oak', 'oak']] },
};

test("a workspace's own families decide classes, tiers and what is reserved, whoever makes them", t => {
  const { s } = fixture(t);
  setWorkspaceSettings(s, { models: own });
  setRole(s, 'oak-1', { kind: 'agent', provider: 'forest', model: 'oak-7' });
  setRole(s, 'reed-1', { kind: 'agent', provider: 'pond', model: 'reed-2' });
  setRole(s, 'moss-1', { kind: 'agent', provider: 'forest', model: 'moss-3' });
  assert.deepEqual([roleClasses(s, 'oak-1'), roleClasses(s, 'reed-1'), roleClasses(s, 'moss-1')], [['standard', 'core', 'tier-1'], ['light', 'review', 'ui-review', 'tier-3'], []]);
  assert.equal(familyOf(modelsOf(s), 'claude-opus-5-6'), null, 'a family taken away is unknown');
  const refusals = (role, task) => placementCheck(s, { act: 'take', role, task: s.task(task.id) }).filter(f => f.level === 'refuse').map(f => f.text);
  const usual = addTask(s, { title: 'Usual' });
  assert.equal(offeredTask(s, 'oak-1', room), usual.id); assert.equal(offeredTask(s, 'reed-1', room), undefined);
  assert.match(refusals('moss-1', usual)[0], /moss requires a named assignment/);
  const look = addTask(s, { title: 'Look at the page', needs: 'ui-review' });
  assert.equal(offeredTask(s, 'reed-1', room), look.id, 'a tag of its own goes to the family that has it');
  assert.match(placementCheck(s, { act: 'take', role: 'oak-1', task: s.task(look.id) })[0].text, /needs ui-review; oak-1 is standard\/core\/tier-1/);
  assert.throws(() => addTask(s, { title: 'Unknown', needs: 'sculpture' }), /--needs takes standard, core, light, review, ui-review, tier-1/);
  assert.throws(() => addTask(s, { title: 'Earlier', needs: 'opus' }), /--needs opus is now --needs standard/);
  const draft = addTask(s, { title: 'Draft', needs: 'tier-1', ui: 'draft' });
  assert.match(refusals('oak-1', draft)[0], /reserved for reed/);
  assert.deepEqual(refusals('oak-1', addTask(s, { title: 'Decide', scope: 'architecture' })), [], 'an empty list reserves nothing');
});

test('one family added to the usual ones leaves the others, and default brings back the usual', t => {
  const { s, run } = fixture(t), added = { families: { oak: { provider: 'forest', models: ['oak-*'], tier: 'tier-2' } } };
  const set = run('workspace', 'set', '--models', JSON.stringify(added), '--as', 'human'); assert.equal(set.status, 0, set.stderr);
  const shown = JSON.parse(run('placement', 'models').stdout);
  assert.deepEqual(Object.keys(shown.families).sort(), [...Object.keys(DEFAULT_MODELS.families), 'oak'].sort());
  assert.deepEqual(shown.reserved, DEFAULT_MODELS.reserved);
  assert.notEqual(run('workspace', 'set', '--models', JSON.stringify(added), '--as', 'a').status, 0, 'only a human');
  assert.equal(run('workspace', 'set', '--models', 'default', '--as', 'human').status, 0);
  assert.deepEqual(modelsOf(s), DEFAULT_MODELS);
  // Taking a family away also ends what was reserved for it and the choices that name it.
  const less = mergeModels({ families: { astra: null } });
  assert.deepEqual(less.reserved, { ui: [], decisions: ['fable'] }); assert.ok(!less.preferences.design && less.preferences.engine);
});

test('a setting that names no family, tag or tier is refused whole', () => {
  const family = (fields) => JSON.stringify({ families: { oak: { provider: 'forest', models: ['oak-*'], ...fields } } });
  assert.ok(parseModels(family({})));
  for (const wrong of ['{', '[]', '{"other":1}', family({ provider: '' }), family({ models: [] }), family({ models: ['*'] }), family({ does: ['tier-1'] }), family({ does: ['Two words'] }), family({ does: ['opus'] }), family({ tier: 'tier-9' }), family({ tier_with: { elm: 'tier-1' } }), family({ extra: 1 }),
    '{"families":{"Oak-1":null}}', '{"reserved":{"ui":["elm"]}}', '{"families":{"astra":null},"reserved":{"ui":["astra"]}}', '{"preferences":{"docs":[["opus","sol"]]}}', '{"preferences":{"docs":[["opus","elm"],["opus","sol"],["opus","sol"]]}}'])
    assert.throws(() => parseModels(wrong), error => error.code === 2, wrong);
});

test('the usual families, an unknown model, and the providers that run under the supervisor', () => {
  const M = DEFAULT_MODELS;
  assert.deepEqual(['claude-opus-5-5', 'gpt-6.3-astra', 'gemini-helium', 'sonnet', 'gpt-5.3-other', 'gpt-5-opus', 'nothing', null].map(name => familyOf(M, name)), ['opus', 'astra', 'gemini', 'sonnet', 'other', null, null, null]);
  assert.deepEqual([classesFor(M, 'codex', null), classesFor(M, 'claude', null), classesFor(M, 'forest', 'oak-1'), classesFor(M, 'codex', 'claude-opus-5-5')], [['review'], [], [], ['review']]);
  assert.deepEqual([modelTier(M, 'claude', 'sonnet'), modelTier(M, 'claude', 'sonnet', 'opus'), modelTier(M, 'codex', 'opus')], [undefined, 'tier-3', undefined]);
  const oak = mergeModels(own);
  assert.throws(() => parseModel(oak, 'oak-7'), /only Claude and Codex workers run under the supervisor/);
  assert.throws(() => parseModel(M, 'opus'), /not an exact model/);
  assert.throws(() => parseModel(M, 'gpt-6.3-astra+claude-opus-5-6'), /has an advisor/);
});

test('the migration names the classes anew, and a rule approved with the earlier words still holds', t => {
  const { s, db } = fixture(t), ids = ['light', 'standard', 'core', 'tier-2', undefined].map(needs => addTask(s, { title: `Needs ${needs}`, needs }).id);
  const words = store => ids.map(id => store.task(id).needs), versions = ids.map(id => s.task(id).version);
  s.db.exec(`${stripStandingGrantsSql}PRAGMA user_version=53;`);
  assert.deepEqual(words(s), ['sonnet', 'opus', 'core', 'tier-2', null]);
  const again = new Store(db, 'human'); again.use('team'); t.after(() => again.close());
  assert.equal(again.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.deepEqual(words(again), ['light', 'standard', 'core', 'tier-2', null]); assert.deepEqual(ids.map(id => again.task(id).version), versions);
  assert.deepEqual(parseClause(JSON.stringify({ act: 'take', level: 'refuse', match: { needs: ['opus', 'sonnet', 'core'] }, deny: ['reed'] })).match.needs, ['standard', 'light', 'core']);
});

test('only the usual families know a model by name', () => {
  const src = new URL('../src/', import.meta.url), name = /['"`](astra|fable|opus|sonnet|haiku|sol|terra)['"`]/;
  // storage.ts has the words in the migrations that made and then renamed them.
  assert.deepEqual(readdirSync(src).filter(file => !['models.ts', 'storage.ts'].includes(file) && readFileSync(new URL(file, src), 'utf8').split('\n').some(line => !/^\s*(\/\/|\*|\/\*)/.test(line) && name.test(line))), []);
});
