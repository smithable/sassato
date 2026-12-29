import { proposeRule } from '../dist/rules.js';
import { preference } from '../dist/model-recommendation.js';
import { keepReading } from '../dist/usage-readings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkspace } from '../dist/admin.js';
import { setRole } from '../dist/coordination.js';
import { pick, renderPick } from '../dist/pick.js';
import { pickWithAdvice, providersAvailable } from '../dist/placement-advice.js';
import { reviewAdvice, scoreReview } from '../dist/review-advice.js';
import { Store } from '../dist/storage.js';
import { addTask, answerQuestion, releaseTask, reviewTask, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { advisoryUsageStatus, keepUsageSample } from '../dist/usage-advisory.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';
import { fixtureConfig } from './fixtures/team.mjs';

const now = Date.parse('2026-12-19T10:00:00Z');
const head = 'a'.repeat(40), stale = 'b'.repeat(40);
const room = { load: 0, mem: 8000, slots: 4 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'routing-advice-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true, managedCredentials: fixtureCredentials });
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  setRole(s, 'a', { provider: 'claude', model: 'claude-opus-5-5', reasoning_effort: 'high' });
  setRole(s, 'b', { provider: 'codex', model: 'gpt-6.2-sol', reasoning_effort: 'high' });
  setRole(s, 'c', { provider: 'claude', model: 'claude-fable-5-2', reasoning_effort: 'medium' });
  setRole(s, 'lead', { provider: 'codex', model: 'gpt-6.3-astra', reasoning_effort: 'medium' });
  t.after(() => { s.close(); rmSync(dir, { recursive: true }); });
  return { s, dir };
}

function quota(s, provider, used, { at = now, weekly = true } = {}) {
  const reading = {
    provider, window: 'fixture', used_percent: used, resets_at: now / 1000 + 3600,
    read_at: new Date(at).toISOString(), source: 'fixture',
  };
  keepUsageSample(s, { provider, at, windows: { short: reading, ...(weekly ? { weekly: reading } : {}) } }, now);
}

test('either provider outage is advisory under the existing disjoint classes', (t) => {
  const { s } = fixture(t);
  const claude = addTask(s, { title: 'Opus work', needs: 'opus' });
  const codex = addTask(s, { title: 'Codex work', needs: 'review' });
  const named = addTask(s, { title: 'Named Opus work', needs: 'opus', forRole: 'a' });
  addTask(s, { title: 'Human work', humanOnly: true });
  quota(s, 'codex', 100);
  quota(s, 'claude', 96);
  const before = s.get('SELECT count(*) n FROM events').n;
  const got = pickWithAdvice(s, room, now).picked;
  assert.deepEqual(got.map(({ usage_advice, ...line }) => line), pick(s, room).picked);
  assert.equal(got.find(line => line.task === claude.id).usage_advice.state, 'reserve');
  assert.match(got.find(line => line.task === claude.id).usage_advice.reason, /reserve for HA.*required reviews/);
  assert.equal(got.find(line => line.task === codex.id).usage_advice.state, 'out');
  assert.equal(got.find(line => line.task === named.id).usage_advice.state, 'preserve');
  assert.ok(got.every(line => !line.usage_advice.alternate));
  assert.equal(s.get('SELECT count(*) n FROM events').n, before);
  assert.equal(s.get('SELECT count(*) n FROM managed_workers').n, 0);
  assert.equal(s.task(claude.id).owner, null);
});

test('fresh headroom is required on both providers used by a primary model and its advisor', (t) => {
  const { s } = fixture(t);
  quota(s, 'codex', 99);
  quota(s, 'claude', 10);
  let usage = advisoryUsageStatus(s, now);
  assert.equal(providersAvailable(usage, 'claude', null), true);
  assert.equal(providersAvailable(usage, 'claude', 'gpt-6.3-astra'), false);
  assert.equal(providersAvailable(usage, 'claude', 'gpt-6.3-astra', true), false);
  assert.equal(providersAvailable(usage, 'claude', 'unidentified-advisor'), false);
  usage = advisoryUsageStatus(s, now + 15 * 60_000 + 1);
  assert.equal(providersAvailable(usage, 'claude', null), false);
  assert.equal(providersAvailable(usage, 'claude', null, true), false);
});

test('a later snapshot sees the named route, STOP and the ordinary capacity limit', (t) => {
  const { s, dir } = fixture(t);
  quota(s, 'claude', 100);
  const work = addTask(s, { title: 'Open Opus work' });
  assert.equal(pickWithAdvice(s, room, now).picked[0].usage_advice.state, 'out');
  updateTask(s, work.id, { version: work.version, forRole: 'a' });
  assert.equal(pickWithAdvice(s, room, now).picked[0].usage_advice.state, 'preserve');
  const stop = join(dir, 'stop');
  setWorkspaceSettings(s, { stop_file: stop });
  writeFileSync(stop, 'STOP');
  assert.match(pickWithAdvice(s, room, now).picked[0].usage_advice.reason, /STOP/);
  assert.equal(pickWithAdvice(s, { ...room, mem: 100 }, now).picked.length, 0);
});

const author = { role: 'writer', session: null, family: 'terra', advisor_family: null, advisor_unknown: false, at: new Date(now).toISOString(), source: 'fixture' };
const read = (role, family, effort, extra = {}) => ({ role, family, effort, commit: head, eligible: true, advisor: null, ...extra });

test('shadow scores multiply only the best exact independent read from each provider', () => {
  const astra = read('stronger', 'astra', 'medium');
  const opus = read('outside', 'opus', 'high', { model: 'claude-opus-5-6', generationEffort: 'high' });
  const sonnet = read('lighter', 'sonnet', 'high'), sol = read('second-codex', 'sol', 'high');
  assert.equal(scoreReview([opus, astra, sol], [author], head, [], true).product, 6);
  assert.equal(scoreReview([opus, astra], [author], head, [], true).meets_shadow_target, true);
  assert.equal(scoreReview([astra, sonnet], [author], head, [], true).product, 4);
  assert.equal(scoreReview([astra, sonnet], [author], head, [], true).meets_shadow_target, false);
  assert.equal(scoreReview([opus, astra], [author], head, [['mandatory']], true).meets_shadow_target, false);
  const withoutTop = scoreReview([sol, read('opus-reader', 'opus', 'high')], [author], head, [['opus-reader']], true);
  assert.equal(withoutTop.product, 6);
  assert.equal(withoutTop.missing_top_reader, true);
  assert.equal(withoutTop.meets_shadow_target, false);
  assert.equal(scoreReview([opus, astra], [author], head, [], true, true).meets_shadow_target, false);
  assert.equal(scoreReview([opus, { ...astra, commit: stale }, { ...sol, effort: null }], [author], head, [], true).product, 3);
  assert.equal(scoreReview([read('barred', 'fable', 'high')], [author], head, [], false).product, 1);
  assert.equal(scoreReview([opus], [{ ...author, family: 'opus' }], head, [], false).product, 1);
  assert.equal(scoreReview([{ ...astra, role: author.role }], [author], head, [], false).product, 1);
  assert.equal(scoreReview([{ ...astra, eligible: false }], [author], head, [], false).product, 1);
  assert.equal(scoreReview([], [author], head, [], false).product, 1);
});

test('a named reader does not also give the read asked of its kind (T6748)', (t) => {
  const { s, dir } = fixture(t);
  for (const role of ['opus-1', 'opus-2']) { setRole(s, role, { kind: 'agent', provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'high' }); managedEffort(s, dir, role, 'high'); }
  const task = addTask(s, { title: 'Two reads asked' });
  s.actor = 'b'; takeTask(s, task.id);
  const submission = submitTask(s, task.id, 'Ready for review', ['opus-1', 'opus-*']);
  s.actor = 'human'; quota(s, 'claude', 90); quota(s, 'codex', 5);
  assert.deepEqual(reviewAdvice(s, task.id, head, now).missing_reviewers, [['opus-1'], ['opus-2']]);
  s.actor = 'opus-1';
  const reviewed = reviewTask(s, task.id, { approve: true, note: 'The named read', expected_version: submission.version, shadowCommit: head, shadowEffort: 'high' });
  assert.deepEqual(reviewAdvice(s, task.id, head, now).missing_reviewers, [['opus-2']]);
  assert.equal(reviewAdvice(s, task.id, head, now).meets_shadow_target, false);
  s.actor = 'opus-2';
  reviewTask(s, task.id, { approve: true, note: 'The read of the kind', expected_version: reviewed.version, shadowCommit: head, shadowEffort: 'high' });
  assert.deepEqual(reviewAdvice(s, task.id, head, now).missing_reviewers, []);
});

test('shadow comparison reads recorded approvals only when a usual provider has 10% left', (t) => {
  const { s, dir } = fixture(t);
  setRole(s, 'c', { provider: 'claude', model: 'claude-opus-5-6', reasoning_effort: 'medium' });
  managedEffort(s, dir, 'c', 'high');
  managedEffort(s, dir, 'lead', 'high');
  const task = addTask(s, { title: 'Critical fixture', critical: true });
  s.actor = 'b';
  takeTask(s, task.id);
  const submission = submitTask(s, task.id, 'Ready for review', ['c']);
  s.actor = 'human';
  quota(s, 'claude', 89, { at: now - 60_000 });
  quota(s, 'codex', 5);
  assert.equal(reviewAdvice(s, task.id, head, now).mode, 'ordinary');
  quota(s, 'claude', 90);
  const before = reviewAdvice(s, task.id, head, now);
  assert.equal(before.product, 1);
  assert.deepEqual(before.missing_reviewers, [['c']]);
  s.actor = 'c';
  const reviewed = reviewTask(s, task.id, { approve: true, note: 'Checked the change', expected_version: submission.version, shadowCommit: head, shadowEffort: 'medium' });
  assert.equal(reviewAdvice(s, task.id, stale, now).product, 1);
  assert.equal(reviewAdvice(s, task.id, head, now).product, 3);
  assert.equal(reviewAdvice(s, task.id, head, now).meets_shadow_target, false);
  s.actor = 'lead';
  reviewTask(s, task.id, { approve: true, note: 'Checked the change independently', expected_version: reviewed.version, shadowCommit: head, shadowEffort: 'medium' });
  const count = s.get('SELECT count(*) n FROM events').n;
  assert.equal(reviewAdvice(s, task.id, head, now).product, 6);
  assert.equal(reviewAdvice(s, task.id, head, now).meets_shadow_target, true);
  assert.equal(s.get('SELECT count(*) n FROM events').n, count);
  assert.equal(s.task(task.id).status, 'review');
});

test('a Sassato submission needs exact-head top evidence even without a named top reader', (t) => {
  const { s, dir } = fixture(t);
  setRole(s, 'a', { provider: 'claude', model: 'claude-opus-5-6' });
  managedEffort(s, dir, 'a', 'high');
  managedEffort(s, dir, 'lead', 'high');
  setRole(s, 'b', { provider: 'codex', model: 'gpt-6.2-terra' });
  setRole(s, 'd', { provider: 'codex', model: 'gpt-6.2-sol', reasoning_effort: 'high' });
  quota(s, 'claude', 90);
  quota(s, 'codex', 5);
  const task = addTask(s, { title: 'Sassato fixture', category: 'sassato' });
  s.actor = 'b';
  takeTask(s, task.id);
  let row = submitTask(s, task.id, 'Ready for review', ['a']);
  function approve(role, commit, effort) {
    s.actor = role;
    row = reviewTask(s, task.id, { approve: true, note: 'Checked the change', expected_version: row.version, shadowCommit: commit, shadowEffort: effort });
  }
  assert.throws(() => approve('d', head, 'high'), /recorded high/);
  approve('lead', stale, 'medium');
  assert.equal(reviewAdvice(s, task.id, head, now).missing_top_reader, true);
  approve('a', head, 'high');
  const score = reviewAdvice(s, task.id, head, now);
  assert.equal(score.product, 3);
  assert.equal(score.missing_top_reader, false);
  assert.equal(score.meets_shadow_target, false);
});

test('v3 model preferences cover every structured category and size', () => {
  const cases = {
    engine: 'opus/sonnet opus/opus+ opus/opus+',
    studio: 'sonnet/opus opus/sonnet opus/opus+',
    service: 'sonnet/opus opus/sonnet opus/opus+',
    scripts: 'sonnet/opus opus/sol opus/sol+',
    sassato: 'sol/opus opus/sol opus/sol+',
    docs: 'sonnet/opus sonnet/opus opus/sonnet',
    'review-claude': 'sol/astra astra/sol astra/sol+',
    diagnosis: 'sol/astra sol/astra astra/sol+',
    research: 'sol/astra astra/sol astra/sol+',
    design: 'astra/opus astra/opus astra/opus+',
  };
  for (const size of ['small', 'medium', 'large']) assert.deepEqual(preference('review-codex', size).models, ['opus']);
  for (const [category, cells] of Object.entries(cases)) {
    for (const [i, size] of ['small', 'medium', 'large'].entries()) {
      const expected = cells.split(' ')[i];
      const { models, effort } = preference(category, size);
      assert.equal(models.join('/'), expected.replace('+', ''), category + size);
      assert.equal(effort, expected.endsWith('+') ? 'high' : 'medium');
    }
  }
});

test('pick explains explicit needs and effort without changing the picks or reserving work', t => {
  const { s } = fixture(t);
  const fields = { category: 'sassato', size: 'small' };
  const ordinary = addTask(s, { ...fields, title: 'Implicit' });
  addTask(s, { ...fields, title: 'Pinned', needs: 'opus', effort: 'high' });
  addTask(s, { ...fields, title: 'Tier', needs: 'tier-2' });
  addTask(s, { title: 'No size', category: 'scripts' });
  const before = s.get('SELECT count(*) n FROM events').n;
  const advised = pickWithAdvice(s, room, now);
  const [plain, pinned, tier, missing] = advised.picked;
  assert.deepEqual(advised.picked.map(({ usage_advice, recommendation, ...line }) => line), pick(s, room).picked);
  assert.equal(plain.needs, 'opus');
  assert.equal(plain.effort, null);
  assert.equal(plain.recommendation.explicit_needs, null);
  assert.equal(plain.recommendation.explicit_effort, null);
  assert.equal(plain.recommendation.first.model, 'sol');
  assert.equal(plain.recommendation.alternate.model, 'opus');
  assert.equal(pinned.recommendation.first.model, 'opus');
  assert.equal(pinned.recommendation.alternate, null);
  assert.equal(pinned.recommendation.explicit_effort, 'high');
  assert.equal(tier.recommendation.explicit_needs, 'tier-2');
  assert.equal(tier.recommendation.first.model, 'sol');
  assert.equal('recommendation' in missing, false);
  assert.match(renderPick(advised), /recommendation v3: first sol \(usage unknown\), alternate opus .*effort medium .*sassato small/);
  assert.match(renderPick(advised), /no eligible alternate, --needs opus, --effort high/);
  assert.equal(s.get('SELECT count(*) n FROM events').n, before);
  assert.equal(s.task(ordinary.id).owner, null);
  assert.deepEqual(pickWithAdvice(s, { ...room, mem: 10 }).picked, []);
  assert.deepEqual(pickWithAdvice(s, { ...room, load: 10000 }).picked, []);
});

test('specialists, advisor, repeated models, and reserved routes', t => {
  const { s } = fixture(t);
  setRole(s, 'a', { model: 'claude-opus-5-6' });
  setRole(s, 'coordinator', { provider: 'claude', model: 'claude-sonnet-5-5' });
  const one = (title, fields) => addTask(s, { title, size: 'small', category: 'studio', ...fields });
  one('UI', { ui: 'draft', needs: 'tier-1' });
  one('Decision', { scope: 'business' });
  one('Own', { forRole: 'a' });
  one('Docs', { category: 'docs' });
  one('Risk', { critical: true });
  const choices = () => pickWithAdvice(s, { ...room, slots: 8 }, now).picked.map(p => p.recommendation);
  const [ui, named, docs, risk] = choices();
  assert.equal(ui.first.model, 'opus');
  assert.equal(ui.effort, 'high');
  assert.equal(named, undefined);
  assert.equal(docs.first.model, 'opus');
  assert.equal(risk.first.model, 'opus');
  assert.equal(risk.alternate, null);
  setWorkspaceSettings(s, { advisor: { coordinator: 'claude-opus-5-5' } });
  assert.deepEqual(choices()[2].first, { model: 'sonnet', advisor: 'opus', usage: 'unknown' });
  setRole(s, 'second', { provider: 'claude', model: 'claude-opus-5-5' });
  assert.equal(choices()[3].alternate.model, 'opus');
  // A final look is work for Opus, whoever wrote what it looks at: no authorship is asked.
  one('Look', { ui: 'final-look', type: 'review', category: 'review', priority: 80 });
  const look = choices()[0];
  assert.deepEqual([look.first?.model, look.effort], ['opus', 'high'], look.reason);
});

test('new work respects provider holds and known headroom, with no route changes', t => {
  const { s } = fixture(t);
  addTask(s, { title: 'Both', category: 'scripts', size: 'medium', needs: 'tier-2' });
  const plan = () => pickWithAdvice(s, room, now).picked[0].recommendation;
  quota(s, 'claude', 90);
  quota(s, 'codex', 20);
  assert.equal(plan().first.model, 'sol');
  assert.equal(plan().alternate.usage, 'prefer-other');
  for (const provider of ['codex', 'claude']) {
    keepReading(s, { provider, out: true, used_percent: 100, resets_at: now / 1000 + 300, read_at: new Date(now).toISOString() });
    assert.equal(plan().alternate, null);
    assert.equal(plan().first?.model, provider === 'codex' ? 'opus' : undefined);
  }
  assert.match(plan().reason, /wait/);
});

test('review advice waits for authorship and excludes weaker readers and authors', t => {
  const { s } = fixture(t);
  const task = addTask(s, { title: 'Review', category: 'review', size: 'small' });
  const plan = () => pickWithAdvice(s, room, now).picked[0].recommendation;
  assert.equal(plan().first, null);
  s.actor = 'lead';
  takeTask(s, task.id);
  submitTask(s, task.id, 'Ready for review');
  releaseTask(s, task.id, 'Return to open work');
  s.actor = 'human';
  assert.equal(plan().first, null);
  assert.equal(plan().alternate, null);
});

test('advice honors placement refusals, effort limits, affinity, heavy slots and STOP', t => {
  const { s, dir } = fixture(t);
  const fields = { category: 'scripts', size: 'medium' };
  const held = addTask(s, { ...fields, area: 'studio', title: 'Held work' });
  s.actor = 'a';
  takeTask(s, held.id);
  s.actor = 'lead';
  const proposal = proposeRule(s, 'placement.no-sol', JSON.stringify({
    act: 'take', level: 'refuse', match: { category: ['scripts'] }, deny: ['sol'],
  }));
  s.actor = 'human';
  answerQuestion(s, proposal.question_id, 'approve');
  addTask(s, { ...fields, area: 'studio', title: 'Same area' });
  addTask(s, { ...fields, needs: 'tier-2', title: 'Filtered' });
  addTask(s, { ...fields, effort: 'low', title: 'Below floor' });
  addTask(s, { ...fields, effort: 'xhigh', title: 'No matching effort' });
  for (const title of ['First heavy', 'Second heavy']) addTask(s, { ...fields, heavy: true, title });
  const result = () => pickWithAdvice(s, { ...room, slots: 8 }, now).picked;
  const [near, filtered, low, high, heavy, extra] = result();
  assert.equal(near.to, 'to a');
  assert.equal(near.recommendation, undefined);
  assert.equal(filtered.recommendation.first.model, 'opus');
  assert.equal(filtered.recommendation.alternate, null);
  assert.equal(low.recommendation.first, null);
  assert.equal(high.recommendation.first, null);
  assert.ok(heavy.heavy);
  assert.equal(extra, undefined);
  const stop = join(dir, 'stop');
  setWorkspaceSettings(s, { stop_file: stop });
  writeFileSync(stop, 'STOP');
  assert.ok(result().every(line => line.recommendation === undefined));
});
