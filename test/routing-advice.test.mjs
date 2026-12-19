import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkspace } from '../dist/admin.js';
import { setRole } from '../dist/coordination.js';
import { pick } from '../dist/pick.js';
import { pickWithAdvice, providersAvailable } from '../dist/placement-advice.js';
import { reviewAdvice, scoreReview } from '../dist/review-advice.js';
import { Store } from '../dist/storage.js';
import { addTask, reviewTask, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { advisoryUsageStatus, keepUsageSample } from '../dist/usage-advisory.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { fixtureConfig } from './fixtures/team.mjs';

const now = Date.parse('2026-12-19T10:00:00Z');
const head = 'a'.repeat(40), stale = 'b'.repeat(40);
const room = { load: 0, mem: 8000, slots: 4 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'routing-advice-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true });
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
  const astra = read('stronger', 'astra', 'medium'), fable = read('outside', 'fable', 'medium');
  const sonnet = read('lighter', 'sonnet', 'high'), sol = read('second-codex', 'sol', 'high');
  assert.equal(scoreReview([fable, astra, sol], [author], head, [], true).product, 6);
  assert.equal(scoreReview([fable, astra], [author], head, [], true).meets_shadow_target, true);
  assert.equal(scoreReview([astra, sonnet], [author], head, [], true).product, 4);
  assert.equal(scoreReview([astra, sonnet], [author], head, [], true).meets_shadow_target, false);
  assert.equal(scoreReview([fable, astra], [author], head, [['mandatory']], true).meets_shadow_target, false);
  const withoutTop = scoreReview([sol, read('opus-reader', 'opus', 'high')], [author], head, [['opus-reader']], true);
  assert.equal(withoutTop.product, 6);
  assert.equal(withoutTop.missing_top_reader, true);
  assert.equal(withoutTop.meets_shadow_target, false);
  assert.equal(scoreReview([fable, astra], [author], head, [], true, true).meets_shadow_target, false);
  assert.equal(scoreReview([fable, { ...astra, commit: stale }, { ...sol, effort: null }], [author], head, [], true).product, 3);
  assert.equal(scoreReview([fable], [{ ...author, advisor_family: 'fable' }], head, [], false).product, 1);
  assert.equal(scoreReview([{ ...astra, role: author.role }], [author], head, [], false).product, 1);
  assert.equal(scoreReview([{ ...astra, eligible: false }], [author], head, [], false).product, 1);
  assert.equal(scoreReview([], [author], head, [], false).product, 1);
});

test('shadow comparison reads recorded approvals only when a usual provider has 10% left', (t) => {
  const { s } = fixture(t);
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
  const { s } = fixture(t);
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
  approve('a', head, 'high');
  approve('d', head, 'high');
  let score = reviewAdvice(s, task.id, head, now);
  assert.equal(score.product, 6);
  assert.equal(score.missing_top_reader, true);
  assert.equal(score.meets_shadow_target, false);
  assert.ok(score.suggested_reviewers.includes('lead'));
  approve('lead', stale, 'medium');
  assert.equal(reviewAdvice(s, task.id, head, now).missing_top_reader, true);
  approve('lead', head, 'medium');
  score = reviewAdvice(s, task.id, head, now);
  assert.equal(score.product, 6);
  assert.equal(score.missing_top_reader, false);
  assert.equal(score.meets_shadow_target, true);
});
