import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import * as review from '../dist/deferred-review.js';
import { recordMerge } from '../dist/merges.js';
import { SCHEMA_VERSION, Store } from '../dist/storage.js';
import { addTask, reviewTask, submitTask, takeTask } from '../dist/tasks.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { stripDeferredReviewSql, stripStandingGrantsSql } from './fixtures/team.mjs';

const BASE = 'a'.repeat(40), HEAD = 'b'.repeat(40), MERGE = 'c'.repeat(40);
const at = value => new Date(`2026-12-20T08:${value}:00Z`);
const expiry = '2026-12-20T08:30:00Z';
const good = (now = at('02')) => ({ version: 1, checked_at: now.toISOString(), classification: 'ordinary', required_read_count: 1,
  reread: false, open_findings: [], eligible_alternatives: [], evidence: 'Independent alternatives and final diff checked in fixture' });
const fails = code => error => error.code === code;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'deferred-review-')), db = join(dir, 'state.db'), config = join(dir, 'roles.json');
  writeFileSync(config, JSON.stringify({ roles: [
    { name: 'human', kind: 'human' }, { name: 'assistant', provider: 'claude', model: 'claude-opus-5-5' },
    { name: 'orchestrator', provider: 'codex', model: 'gpt-6.3-astra' }, { name: 'author', provider: 'codex', model: 'gpt-6.2-sol' },
    { name: 'reviewer', provider: 'claude', model: 'claude-opus-5-5' }, { name: 'other', provider: 'claude', model: 'claude-sonnet-5-5' },
  ] }));
  const s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', config);
  s.use('team');
  setWorkspaceSettings(s, { orchestrator: 'orchestrator', assistant: 'assistant', pull_repositories: { '#': 'example/app', sassato: 'example/sassato' } });
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (actor, run) => { s.actor = actor; return run(); };
  const task = (title, o = {}) => as('author', () => {
    const task = addTask(s, { title, forRole: 'author', ...o }).id;
    takeTask(s, task);
    submitTask(s, task, 'Ready for review', ['reviewer']);
    return task;
  });
  return { s, as, task, dir, db };
}

function setup(f) {
  f.as('human', () => review.recordReviewMode(f.s, { beta: true, fast_mode: true, expires_at: expiry, evidence: 'Recorded beta and fast mode' }, at('00')));
  return f.as('assistant', () => review.recordReviewShortage(f.s, { provider: 'claude', expires_at: '2026-12-20T08:10:00Z', evidence: 'Verified provider usage shortage' }, at('01'))).notice;
}

function reservation(f, task, notice, pull = 12, head = HEAD) {
  const target = { repository: 'example/app', pull, task, base: BASE, head };
  const policy = { provider: 'claude', author_model: 'gpt-6.2-sol', requirement: 'ordinary-independent', eligibility: good() };
  const raw = { ...target, ...policy, notice, responsible: 'author', reason: 'Provider shortage governed by H637' };
  return { target, raw, live: { ...target, ...policy, ci: { state: 'green', head } },
    reserve: () => f.as('orchestrator', () => review.reserveDeferredReview(f.s, raw, at('02'))) };
}

function record(f, target, key, merge = MERGE, time = at('03'), observed = at('12')) {
  return f.as('author', () => {
    recordMerge(f.s, `${target.repository}#${target.pull}`, { commit: merge, tasks: [target.task], mergedAt: time.toISOString() });
    return review.reconcileDeferredMerge(f.s, key, { ...target, merge, evidence: 'Exact GitHub merge verified in fixture' }, observed);
  });
}

test('mode, shortages and reservations require independent authority; the machine check fails closed', t => {
  const f = fixture(t), { s, as } = f, task = f.task('Ordinary change');
  assert.throws(() => as('assistant', () => review.recordReviewShortage(s, {}, at('00'))), /beta and fast mode/);
  assert.throws(() => as('orchestrator', () => review.recordReviewMode(s, {}, at('00'))), fails(3));
  assert.throws(() => as('orchestrator', () => review.recordReviewShortage(s, {}, at('00'))), fails(3));
  const notice = setup(f), { raw, live, reserve } = reservation(f, task, notice);
  assert.throws(() => as('assistant', () => review.reserveDeferredReview(s, raw, at('02'))), fails(3));
  for (const data of [
    { ...raw, repository: 'example/sassato' }, { ...raw, repository: 'example/unmapped' }, { ...raw, notice: 'DS999' },
    { ...raw, author_model: 'gpt-6.3-astra' }, { ...raw, eligibility: { ...good(), classification: 'sensitive' } },
    { ...raw, eligibility: { ...good(), reread: true } }, { ...raw, eligibility: { ...good(), required_read_count: 2 } },
    { ...raw, eligibility: { ...good(), open_findings: ['medium'] } }, { ...raw, eligibility: { ...good(), eligible_alternatives: ['other'] } },
  ]) assert.throws(() => as('orchestrator', () => review.reserveDeferredReview(s, data, at('02'))), fails(4));

  const { id } = reserve();
  assert.throws(reserve, /already has a deferred read/);
  assert.throws(() => as('other', () => review.verifyDeferredReview(s, id, live, at('02'))), fails(3));
  assert.deepEqual(as('other', () => review.listDeferredReviews(s)), { reviews: [] });
  assert.throws(() => as('other', () => review.listDeferredReviews(s, { id })), /unavailable/);
  const checked = as('author', () => review.verifyDeferredReview(s, id, live, at('02')));
  assert.equal(checked.deferred, true);
  assert.equal(checked.head, HEAD);
  assert.equal(Object.hasOwn(checked, 'approved'), false);
  for (const data of [
    { ...live, base: 'd'.repeat(40) }, { ...live, head: 'd'.repeat(40) }, { ...live, provider: 'codex' },
    { ...live, ci: { state: 'red', head: HEAD } }, { ...live, ci: { state: 'green', head: 'd'.repeat(40) } },
    { ...live, eligibility: { ...good(), checked_at: at('00').toISOString() } },
  ]) assert.throws(() => as('author', () => review.verifyDeferredReview(s, id, data, at('08'))), fails(4));
  assert.throws(() => as('author', () => review.recoverReviewProvider(s, notice, 'usage recovered', at('03'))), fails(3));
  as('assistant', () => review.recoverReviewProvider(s, notice, 'usage recovered', at('03')));
  assert.throws(() => as('author', () => review.verifyDeferredReview(s, id, live, at('04'))), /No live matching/);
  assert.equal(as('orchestrator', () => review.listDeferredReviews(s, { id })).item.state, 'reserved');
});

test('workspace criticality and recorded rejection cannot be discarded by the merge snapshot', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f);
  const critical = f.task('Core change', { critical: true });
  assert.throws(reservation(f, critical, notice).reserve, /not eligible ordinary/);
  const rejected = f.task('A requested reread');
  as('reviewer', () => reviewTask(s, rejected, { approve: false, note: 'Changes required', expected_version: s.task(rejected).version }));
  as('author', () => submitTask(s, rejected, 'Requested reread'));
  assert.throws(reservation(f, rejected, notice).reserve, /cannot be deferred/);
  const finding = f.task('An approved change with a medium finding');
  as('reviewer', () => reviewTask(s, finding, { approve: true, severity: 'medium', note: 'Fix before merge', expected_version: s.task(finding).version }));
  assert.throws(reservation(f, finding, notice).reserve, /unresolved finding/);
});

test('expiry and disabled mode block merges, while an exact reconciled merge stays due and catchup is oldest first', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f);
  const first = reservation(f, f.task('First ordinary change'), notice, 20);
  const second = reservation(f, f.task('Second ordinary change'), notice, 21);
  const firstId = first.reserve().id, secondId = second.reserve().id;
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, firstId, { ...first.target, merge: MERGE, evidence: 'No ledger' }, at('12'))),
    /ledger record/);
  assert.throws(() => as('author', () => review.verifyDeferredReview(s, firstId, { ...first.live, eligibility: good(at('11')) }, at('11'))), /No live matching/);
  as('human', () => review.recordReviewMode(s, { beta: false, fast_mode: true, expires_at: null, evidence: 'Beta ended' }, at('12')));
  assert.throws(() => as('author', () => review.verifyDeferredReview(s, firstId, { ...first.live, eligibility: good(at('12')) }, at('12'))), /Verified beta/);

  record(f, second.target, secondId, 'd'.repeat(40), at('05'));
  record(f, first.target, firstId);
  assert.equal(record(f, first.target, firstId).state, 'merged');
  assert.throws(() => as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'author', 'Capacity returned', at('12'))), /not eligible/);
  assert.equal(as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'reviewer', 'Capacity returned', at('12'))).id, firstId);
  assert.equal(as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'other', 'Capacity returned', at('12'))).id, secondId);
  const reading = { base: BASE, head: HEAD, merge: MERGE, verdict: 'low', evidence: 'Reviewed the diff and merge' };
  assert.throws(() => as('other', () => review.recordDeferredVerdict(s, firstId, reading, at('13'))), fails(3));
  assert.throws(() => as('reviewer', () => review.recordDeferredVerdict(s, firstId, { ...reading, merge: HEAD }, at('13'))), /recorded diff/);
  assert.equal(as('reviewer', () => review.recordDeferredVerdict(s, firstId, reading, at('13'))).verdict, 'low');
  assert.ok(s.get("SELECT 1 FROM messages WHERE workspace_id=? AND body LIKE ?", s.ws, `${firstId} has a low finding%`));
  assert.throws(() => as('orchestrator', () => review.closeDeferredReview(s, firstId, { followups: [] }, at('14'))), /linked follow-up/);
  const tracking = as('orchestrator', () => addTask(s, { title: 'Track the deferred low finding' })).id;
  assert.equal(as('orchestrator', () => review.closeDeferredReview(s, firstId, { followups: [tracking] }, at('14'))).state, 'closed');
  const items = as('assistant', () => review.listDeferredReviews(s, { all: true }));
  assert.deepEqual(items.reviews.map(item => [item.id, item.state]), [[firstId, 'closed'], [secondId, 'merged']]);
});

test('medium findings need an independent, task-linked fix before closing', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f);
  const r = reservation(f, f.task('Deferred change with a fix'), notice);
  const { id } = r.reserve();
  record(f, r.target, id);
  as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'reviewer', 'Capacity restored', at('12')));
  as('reviewer', () => review.recordDeferredVerdict(s, id, { base: BASE, head: HEAD, merge: MERGE, verdict: 'medium', evidence: 'Fix required' }, at('13')));
  assert.throws(() => as('orchestrator', () => review.closeDeferredReview(s, id, { followups: [] }, at('14'))), /independently verified fix/);
  const task = f.task('Fix the outstanding finding'), fix = 'f'.repeat(40), evidence = { fixes: [{ task, merge: fix }], evidence: 'Verified fix on merged commit' };
  assert.throws(() => as('reviewer', () => review.verifyDeferredFix(s, id, evidence, at('14'))), /task-linked fix merge/);
  as('author', () => recordMerge(s, 'example/app#32', { commit: fix, tasks: [task], mergedAt: at('14').toISOString() }));
  assert.throws(() => as('author', () => review.verifyDeferredFix(s, id, evidence, at('15'))), fails(3));
  assert.deepEqual(as('reviewer', () => review.verifyDeferredFix(s, id, evidence, at('15'))).verified_fixes, evidence.fixes);
  assert.deepEqual(as('orchestrator', () => review.closeDeferredReview(s, id, { followups: [] }, at('16'))).followups, [task]);
  assert.deepEqual(as('reviewer', () => review.listDeferredReviews(s, { id })).history.map(event => event.action),
    ['reserved', 'merge-recorded', 'assigned', 'verdict', 'fix-verified', 'closed']);
});

test('catchup can use a newly available independent alternative while the missing provider is short', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f);
  const r = reservation(f, f.task('A deferred review with an alternative later'), notice);
  const { id } = r.reserve();
  record(f, r.target, id, MERGE, at('03'), at('04'));
  assert.throws(() => as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'reviewer', 'No recovery yet', at('05'))), /usage restriction/);
  assert.equal(as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'orchestrator', 'Eligible alternative now available', at('05'))).id, id);
});

test('independent database connections cannot duplicate a reservation; cancellation is retained', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), r = reservation(f, f.task('Concurrent reservation'), notice);
  const other = new Store(f.db, 'orchestrator', { busyTimeout: 0 }); other.use('team'); t.after(() => other.close());
  const first = as('orchestrator', () => s.tx(() => {
    const row = review.reserveDeferredReview(s, r.raw, at('02'));
    assert.throws(() => review.reserveDeferredReview(other, r.raw, at('02')), /database is locked/);
    return row;
  }));
  assert.throws(() => review.reserveDeferredReview(other, r.raw, at('02')), /already has a deferred read/);
  as('orchestrator', () => review.cancelDeferredReview(s, first.id, 'Head changed', at('03')));
  assert.throws(() => as('author', () => review.verifyDeferredReview(s, first.id, r.live, at('04'))), /ineligible or changed/);
  assert.equal(as('orchestrator', () => review.listDeferredReviews(s)).reviews.length, 0);
  assert.equal(as('orchestrator', () => review.listDeferredReviews(s, { id: first.id })).history.at(-1).action, 'cancelled');
  assert.throws(() => s.run('DELETE FROM deferred_review_audit WHERE workspace_id=?', s.ws), /append-only/);
});

test('a task-linked merge prevents cancellation across a crash until the merged head is reconciled', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), task = f.task('Recover an interrupted merge');
  const old = reservation(f, task, notice), actual = reservation(f, task, notice, 12, 'd'.repeat(40));
  const oldId = old.reserve().id, actualId = actual.reserve().id;
  const orchestrator = new Store(f.db, 'orchestrator');
  orchestrator.use('team');
  t.after(() => orchestrator.close());
  as('author', () => recordMerge(s, 'example/app#12', { commit: MERGE, tasks: [task], mergedAt: at('03').toISOString() }));

  for (const id of [oldId, actualId]) {
    assert.throws(() => review.cancelDeferredReview(orchestrator, id, 'Assumed abandoned after expiry', at('12')), /pending reconciliation/);
    assert.equal(review.listDeferredReviews(orchestrator, { id }).item.state, 'reserved');
  }
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, actualId, {
    ...old.target, merge: MERGE, evidence: 'Wrong head',
  }, at('12'))), /subject or commit changed/);
  assert.equal(record(f, actual.target, actualId).state, 'merged');
  assert.equal(review.cancelDeferredReview(orchestrator, oldId, 'Reconciled the replacement head', at('12')).state, 'cancelled');
  assert.throws(() => review.cancelDeferredReview(orchestrator, actualId, 'Attempt to cancel the debt', at('12')), /without a recorded merge/);
  assert.deepEqual(review.listDeferredReviews(orchestrator).reviews.map(item => item.id), [actualId]);
  assert.equal(review.assignDeferredReview(orchestrator, 'claude', 'reviewer', 'Capacity returned', at('12')).id, actualId);
});

test('reconciliation restores the debt after a valid cancellation that preceded a late ledger write', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), r = reservation(f, f.task('Ledger write was delayed'), notice);
  const { id } = r.reserve();
  as('orchestrator', () => review.cancelDeferredReview(s, id, 'No merge recorded at cancellation', at('04')));
  assert.deepEqual(as('orchestrator', () => review.listDeferredReviews(s)).reviews, []);
  assert.equal(record(f, r.target, id).state, 'merged');
  assert.deepEqual(as('assistant', () => review.listDeferredReviews(s)).reviews.map(row => row.id), [id]);
});

test('a whole-second merge prevents cancellation and can reconcile a reservation from that second', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), task = f.task('Merge in the reservation second');
  const r = reservation(f, task, notice), reservedAt = new Date('2026-12-20T08:02:00.250Z');
  const { id } = as('orchestrator', () => review.reserveDeferredReview(s, r.raw, reservedAt));
  const pull = 'example/app#12', mergedAt = '2026-12-20T08:02:00Z';
  const reconcile = merge => as('author', () => review.reconcileDeferredMerge(s, id, {
    ...r.target, merge, evidence: 'Exact GitHub merge verified',
  }, at('12')));
  const cancel = () => as('orchestrator', () => review.cancelDeferredReview(s, id, 'Assumed abandoned', at('12')));
  as('author', () => recordMerge(s, pull, { commit: MERGE, mergedAt }));
  assert.throws(cancel, /pending reconciliation/);
  assert.throws(() => reconcile(MERGE), /exact task-linked merge ledger/);
  as('author', () => recordMerge(s, pull, { commit: MERGE, mergedAt, tasks: [task] }));
  assert.throws(cancel, /pending reconciliation/);
  assert.throws(() => reconcile('d'.repeat(40)), /exact task-linked merge ledger/);
  assert.equal(reconcile(MERGE).state, 'merged');
});

test('a merge before the reservation blocks cancellation and cannot be reconciled as that debt', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f);
  const reservedAt = new Date('2026-12-20T08:02:00.250Z');
  for (const [i, mergedAt] of ['2026-12-20T08:01:59Z', '2026-12-20T08:02:00.200Z'].entries()) {
    const task = f.task(`Earlier merge ${i + 1}`), r = reservation(f, task, notice, 20 + i);
    as('author', () => recordMerge(s, `example/app#${r.target.pull}`, { commit: String(i + 1).repeat(40), mergedAt, tasks: [task] }));
    const { id } = as('orchestrator', () => review.reserveDeferredReview(s, r.raw, reservedAt));
    assert.throws(() => as('orchestrator', () => review.cancelDeferredReview(s, id, 'Assumed abandoned', at('12'))),
      /pending reconciliation/);
    assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, id, {
      ...r.target, merge: String(i + 1).repeat(40), evidence: 'Earlier GitHub merge',
    }, at('12'))), /exact task-linked merge ledger/);
  }
});

test('a different merge base becomes outstanding debt and requires review of the actual diff', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), task = f.task('Merge outside the reserved base');
  const r = reservation(f, task, notice), { id } = r.reserve(), actualBase = 'd'.repeat(40);
  const input = {
    ...r.target, merge: MERGE, evidence: 'Exact GitHub merge parents observed', actual_base: actualBase, actual_head: HEAD,
  };
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, id, input, at('12'))), /ledger record/);
  as('author', () => recordMerge(s, 'example/app#12', { commit: MERGE, mergedAt: at('03').toISOString() }));
  assert.throws(() => as('orchestrator', () => review.cancelDeferredReview(s, id, 'Assumed abandoned', at('12'))), /pending reconciliation/);
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, id, input, at('12'))), /ledger record/);
  as('author', () => recordMerge(s, 'example/app#12', { commit: MERGE, tasks: [task], mergedAt: at('03').toISOString() }));
  const reconciled = { id, state: 'merged', merge: MERGE, mismatch: true, base: actualBase, head: HEAD };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(as('author', () => review.reconcileDeferredMerge(s, id, input, at('12'))), reconciled);
  }
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, id, { ...input, actual_base: BASE }, at('12'))),
    /different merge or parent/);
  const { item, history } = as('assistant', () => review.listDeferredReviews(s, { id }));
  assert.equal(item.base_sha, BASE);
  assert.equal(item.merged_base_sha, actualBase);
  assert.deepEqual(history.map(event => event.action), ['reserved', 'merge-mismatch']);
  assert.equal(s.get("SELECT count(*) AS n FROM messages WHERE workspace_id=? AND urgent=1 AND body LIKE ?",
    s.ws, `${id} on example/app#12 merged with a different base%`).n, 1);
  assert.throws(() => as('orchestrator', () => review.cancelDeferredReview(s, id, 'Try to cancel the debt', at('12'))), /without a recorded merge/);
  assert.equal(as('orchestrator', () => review.assignDeferredReview(s, 'claude', 'reviewer', 'Capacity returned', at('12'))).base, actualBase);
  const reading = { base: BASE, head: HEAD, merge: MERGE, verdict: 'none', evidence: 'Independent diff read' };
  assert.throws(() => as('reviewer', () => review.recordDeferredVerdict(s, id, reading, at('13'))), /recorded diff/);
  assert.equal(as('reviewer', () => review.recordDeferredVerdict(s, id, { ...reading, base: actualBase }, at('13'))).state, 'reviewed');
});

test('a replaced head with its own reservation is reconciled there instead of creating duplicate debt', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), task = f.task('A new reserved head');
  const old = reservation(f, task, notice), newHead = 'f'.repeat(40), actual = reservation(f, task, notice, 12, newHead);
  const oldId = old.reserve().id, actualId = actual.reserve().id;
  assert.equal(record(f, actual.target, actualId).state, 'merged');
  const input = { ...old.target, merge: MERGE, evidence: 'The other head merged', actual_base: BASE, actual_head: newHead };
  assert.throws(() => as('author', () => review.reconcileDeferredMerge(s, oldId, input, at('12'))), /different reservation is authoritative/);
  assert.equal(as('orchestrator', () => review.cancelDeferredReview(s, oldId, 'Recorded the replacement head', at('12'))).state, 'cancelled');
});

test('the default queue lists every outstanding entry after expiry, even beyond an explicit limit', t => {
  const f = fixture(t), { s, as } = f, notice = setup(f), task = f.task('Long-running queue');
  const ids = Array.from({ length: 205 }, (_, i) => reservation(f, task, notice, i + 1).reserve().id);
  as('orchestrator', () => review.cancelDeferredReview(s, ids[0], 'Abandoned after expiry', at('12')));
  const list = (role, options) => as(role, () => review.listDeferredReviews(s, options)).reviews.map(row => row.id);
  assert.deepEqual(list('assistant'), ids.slice(1));
  assert.deepEqual(list('orchestrator', { all: true }), ids);
  assert.deepEqual(list('author', { limit: 200 }), ids.slice(1, 201));
  assert.deepEqual(list('other'), []);
});

test('a schema 52 debt keeps its original diff through migration', t => {
  const f = fixture(t), { s, db } = f, notice = setup(f);
  const r = reservation(f, f.task('Debt recorded before actual parents'), notice), { id } = r.reserve();
  record(f, r.target, id);
  s.db.exec(`${stripStandingGrantsSql}ALTER TABLE deferred_reviews DROP COLUMN merged_base_sha;
    ALTER TABLE deferred_reviews DROP COLUMN merged_head_sha;
    DELETE FROM schema_migrations WHERE version=53;
    PRAGMA user_version=52;`);
  const migrated = new Store(db, 'orchestrator');
  migrated.use('team');
  t.after(() => migrated.close());
  const assigned = review.assignDeferredReview(migrated, 'claude', 'reviewer', 'Capacity returned', at('12'));
  assert.deepEqual([assigned.id, assigned.base, assigned.head, assigned.merge], [id, BASE, HEAD, MERGE]);
});

test('the private commands migrate an older workspace and refuse cross-role listing', t => {
  const f = fixture(t), { s, db } = f;
  s.db.exec(`${stripDeferredReviewSql}PRAGMA user_version=51;`);
  const migrated = new Store(db, 'orchestrator'); migrated.use('team'); t.after(() => migrated.close());
  assert.equal(migrated.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.equal(migrated.get('SELECT count(*) AS n FROM deferred_reviews').n, 0);
  const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
  const run = (origin, actor) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', actor, 'deferred-review', 'list', '--json'],
    { env: { ...process.env, SASSATO_ROLE: origin }, encoding: 'utf8' });
  const allowed = run('orchestrator', 'orchestrator');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout).reviews, []);
  assert.equal(run('other', 'assistant').status, 4);
});
