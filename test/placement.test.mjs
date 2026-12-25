import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { DEFAULT_MODELS, familyOf, classesFor } from '../dist/models.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, updateTask, takeTask, renewTask, submitTask, reviewTask, handoffTask, answerQuestion, showTask } from '../dist/tasks.js';
import { setRole } from '../dist/coordination.js';
import { setRoleAdvisor, setWorkspaceSettings } from '../dist/workspace-settings.js';
import { proposeRule } from '../dist/rules.js';
import { recordMerge } from '../dist/merges.js';
import { offeredTask, pick } from '../dist/pick.js';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { placementCheck, checkCommand, overrides } from '../dist/placement.js';

// T4154: placement checks. Each test builds the records it reads; nothing is taken from a role's row as it is today.
const MODELS = { op: 'claude-opus-5-5', op2: 'claude-opus-5-5', y: 'claude-opus-5-5', son: 'claude-sonnet-5-5', sop: 'claude-sonnet-5-5', fab: 'claude-fable-5-2',
  sol: 'gpt-6.3-sol', ast: 'gpt-6.3-astra', ter: 'gpt-6.3-terra' };
function fixture(t, { advisor = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-placement-')), path = join(dir, 'state.db'), meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal: ${20_000 * 1024} kB\nMemAvailable: ${16_000 * 1024} kB\n`);
  process.env.SASSATO_JOB_MEMINFO = meminfo; process.env.SASSATO_JOB_CORES = '8';
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  for (const [name, model] of Object.entries(MODELS)) setRole(s, name, { provider: /^claude/.test(model) ? 'claude' : 'codex', model });
  if (advisor) setRoleAdvisor(s, 'sop', 'opus');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, path };
}
const as = (s, role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
const refused = (fn, pattern) => assert.throws(fn, e => e.code === 3 && (!pattern || pattern.test(e.message)));
const day = 86_400_000, iso = ms => new Date(ms).toISOString();
function rule(s, key, clause) {
  const p = as(s, 'lead', () => proposeRule(s, key, JSON.stringify(clause)));
  as(s, 'human', () => answerQuestion(s, p.question_id, 'approve'));
}
/** A task written by the given roles in turn: each takes it, submits it, and a human sends it back to the next. */
function authored(s, authors, fields = {}) {
  let row = as(s, 'human', () => addTask(s, { title: `by ${authors.join('+')}`, forRole: authors[0], ...fields }));
  authors.forEach((a, i) => {
    if (i) { row = as(s, 'human', () => reviewTask(s, row.id, { approve: false, note: 'next', expected_version: row.version })); row = as(s, authors[i - 1], () => handoffTask(s, row.id, a, 'next author')); }
    row = as(s, a, () => takeTask(s, row.id)); row = as(s, a, () => submitTask(s, row.id, 'done'));
  });
  return row;
}
const read = (s, task, role) => placementCheck(s, { act: 'read', role, task: s.task(task.id ?? `T${task}`) });
const verdict = findings => findings.some(f => f.level === 'refuse') ? 'R' : 'A';
const session = (s, role) => Number(s.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)", s.ws, role, 'claude', iso(Date.now()), iso(Date.now())).lastInsertRowid);

test('familyOf reads the family from a model name; anything else is unknown', () => {
  assert.equal(familyOf(DEFAULT_MODELS, 'claude-opus-5-5'), 'opus'); assert.equal(familyOf(DEFAULT_MODELS, 'Claude Sonnet 5.5'), 'sonnet'); assert.equal(familyOf(DEFAULT_MODELS, 'opus'), 'opus');
  assert.equal(familyOf(DEFAULT_MODELS, 'gpt-6.3-astra'), 'astra'); assert.equal(familyOf(DEFAULT_MODELS, 'Sol 6.3'), 'sol'); assert.equal(familyOf(DEFAULT_MODELS, 'fixture-model'), null); assert.equal(familyOf(DEFAULT_MODELS, null), null);
});

test('only Gemini Helium with the Gemini provider fits tier 2', () => {
  assert.equal(familyOf(DEFAULT_MODELS, 'gemini-helium'), 'gemini');
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'gemini', 'gemini-helium'), ['tier-2']);
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'codex', 'gemini-helium'), ['review']);
  assert.equal(familyOf(DEFAULT_MODELS, 'gemini'), 'gemini');
  assert.equal(familyOf(DEFAULT_MODELS, 'gemini-helium-preview'), null);
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'gemini', 'gemini-helium-preview'), []);
  assert.deepEqual(classesFor(DEFAULT_MODELS, 'gemini', 'gpt-6.3-gemini'), []);
});

test('built-ins: the advisor at the submission decides, not the advisor set later', t => {
  const { s } = fixture(t);
  const before = authored(s, ['son']);
  as(s, 'human', () => setRoleAdvisor(s, 'son', 'opus'));
  assert.equal(verdict(read(s, before, 'op')), 'A', 'no Opus in the snapshot of the submission');
  const after = authored(s, ['son']);
  const findings = read(s, after, 'op'); assert.equal(verdict(findings), 'R'); assert.match(findings[0].text, /opus/);
  const version = s.task(after.id).version;
  refused(() => as(s, 'op', () => reviewTask(s, after.id, { approve: true, note: 'ok', expected_version: version })), /own work/);
  assert.equal(s.task(after.id).version, version, 'a refusal writes nothing');
  refused(() => as(s, 'op', () => reviewTask(s, after.id, { approve: true, note: 'ok', expected_version: version, placementReason: 'I really think this is fine to read' })), /no override/);
});

test('built-ins: the contributing session is refused; a later session of the slot is judged by its model now', t => {
  const { s } = fixture(t);
  const s1 = session(s, 'op');
  let row = authored(s, ['op']);
  row = as(s, 'human', () => reviewTask(s, row.id, { approve: false, note: 'more', expected_version: row.version }));
  row = as(s, 'op', () => handoffTask(s, row.id, 'op2', 'yours')); row = as(s, 'op2', () => takeTask(s, row.id)); row = as(s, 'op2', () => submitTask(s, row.id, 'done'));
  as(s, 'human', () => setRole(s, 'op', { model: 'gpt-6.3-sol' }));
  const same = read(s, row, 'op'); assert.equal(verdict(same), 'R'); assert.match(same.find(f => f.level === 'refuse').text, new RegExp(`S${s1} contributed`));
  s.run('UPDATE sessions SET ended_at=? WHERE id=?', iso(Date.now()), s1); session(s, 'op');
  assert.equal(verdict(read(s, row, 'op')), 'A', 'a new session running Sol reads Opus work');
});

test('built-ins: a reader\'s own model changes count, from the state before them; a human\'s change replaces', t => {
  const { s } = fixture(t);
  const work = authored(s, ['op']);
  as(s, 'y', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(verdict(read(s, work, 'y')), 'R', 'Opus at the start of the span, changed by itself');
  as(s, 'human', () => setRole(s, 'y', { model: 'claude-opus-5-5' }));
  const fresh = authored(s, ['op']);
  as(s, 'human', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(verdict(read(s, fresh, 'y')), 'A', 'a human set it to Sol');
  const third = authored(s, ['op']);
  as(s, 'y', () => setRole(s, 'y', { model: 'claude-opus-5-5' })); as(s, 'y', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(verdict(read(s, third, 'y')), 'R', 'Sol at the start, Opus and back by itself');
});

test('built-ins: the owner check stays first; unknown authors warn and never refuse', t => {
  const { s } = fixture(t);
  let row = as(s, 'human', () => addTask(s, { title: 'mine', forRole: 'op' })); row = as(s, 'op', () => takeTask(s, row.id));
  refused(() => as(s, 'op', () => submitTask(s, row.id, 'done', ['op'])), /owns/);
  const never = as(s, 'human', () => addTask(s, { title: 'never submitted' }));
  const findings = read(s, never, 'sol'); assert.equal(verdict(findings), 'A'); assert.ok(findings.some(f => f.rule === 'authors-unknown'));
});

test('the pending submitter is an author at its first submit', t => {
  const { s } = fixture(t);
  let row = as(s, 'human', () => addTask(s, { title: 'x', forRole: 'op' })); row = as(s, 'op', () => takeTask(s, row.id));
  refused(() => as(s, 'op', () => submitTask(s, row.id, 'done', ['op2'])), /own work/);
  assert.equal(s.task(row.id).status, 'doing');
  assert.equal(as(s, 'op', () => submitTask(s, row.id, 'done', ['sol'])).status, 'review');
});

const F655 = {
  'placement.review-a': { act: 'read', level: 'refuse', match: { critical: false, author_family: ['opus', 'sonnet'], author_mixed: false }, allow: ['sol'] },
  'placement.review-b': { act: 'read', level: 'refuse', match: { critical: false, author_family: ['sol', 'terra'], author_mixed: false }, allow: ['opus'] },
  'placement.review-e': { act: 'read', level: 'refuse', match: { critical: false, ui: ['complex-change', 'final-look'] }, allow: ['astra'], supersedes: ['placement.review-a', 'placement.review-b'] },
  'placement.review-f': { act: 'read', level: 'refuse', match: { critical: false, scope: ['single-file'], not_ui: ['complex-change', 'final-look'], author_mixed: false },
    allow: ['sol', 'opus', { family: 'sonnet', advisor: 'opus' }], supersedes: ['placement.review-a', 'placement.review-b'] },
  'placement.review-m': { act: 'read', level: 'refuse', match: { critical: false, author_mixed: true }, allow: ['astra', 'fable'], supersedes: ['placement.review-a', 'placement.review-b'] },
  'placement.review-c': { act: 'read', level: 'refuse', match: { critical: true }, allow: ['astra', 'fable'],
    supersedes: ['placement.review-a', 'placement.review-b', 'placement.review-e', 'placement.review-f', 'placement.review-m'] },
};
test('review pairs both ways (F655 rows as a workspace would propose them)', t => {
  const { s } = fixture(t);
  for (const [key, clause] of Object.entries(F655)) rule(s, key, clause);
  const rows = [
    [['sol'], { needs: 'light' }, 'op', 'A'], [['ter'], {}, 'son', 'R'], [['op'], {}, 'sol', 'A'], [['sop'], {}, 'sol', 'A'], [['sop'], {}, 'op', 'R'],
    [['sol'], { scope: 'single-file' }, 'sop', 'A'], [['op'], { scope: 'single-file' }, 'sop', 'R'],
    [['op'], { ui: 'final-look' }, 'ast', 'A'], [['op'], { ui: 'change' }, 'ast', 'R'],
    [['sol', 'op'], {}, 'ast', 'A'], [['sol', 'op'], {}, 'op2', 'R'], [['sol', 'op'], {}, 'son', 'R'],
    [['ast'], { critical: true }, 'fab', 'A'], [['ast'], { critical: true }, 'ast', 'R'], [['op'], { critical: true, scope: 'single-file' }, 'sop', 'R'],
  ];
  for (const [authors, fields, reader, want] of rows) {
    const task = authored(s, authors, fields);
    assert.equal(verdict(read(s, task, reader)), want, `${authors.join('+')} ${JSON.stringify(fields)} read by ${reader}`);
  }
  // A Sonnet with the Opus advisor counts as a primary Sonnet author: the pair is not mixed, and the advisor still counts for own work.
  const advised = authored(s, ['sop', 'son']);
  assert.equal(verdict(read(s, advised, 'sol')), 'A'); assert.equal(verdict(read(s, advised, 'op')), 'R');
});

test('rules: report mode warns and never sets aside an enforced rule; cycles; ends; bad clauses', t => {
  const { s } = fixture(t);
  rule(s, 'placement.only-sol', { act: 'read', level: 'refuse', match: {}, allow: ['sol'] });
  rule(s, 'placement.soft', { act: 'read', level: 'refuse', mode: 'report', match: {}, allow: ['astra'], supersedes: ['placement.only-sol'] });
  const work = authored(s, ['op']);
  const findings = read(s, work, 'ast');
  assert.ok(findings.some(f => f.rule === 'placement.only-sol' && f.level === 'refuse'), 'the enforced rule still applies');
  assert.ok(read(s, work, 'sol').some(f => f.rule === 'placement.soft' && f.level === 'warn' && /would refuse/.test(f.text)));
  // A cycle is refused when proposed.
  rule(s, 'placement.x', { act: 'route', level: 'warn', match: {}, allow: ['sol'], supersedes: ['placement.y'] });
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.y', JSON.stringify({ act: 'route', level: 'warn', match: {}, allow: ['sol'], supersedes: ['placement.x'] }))), /cycle/);
  // Two proposals that are each fine make a cycle once both are approved: neither sets the other aside.
  const p1 = as(s, 'lead', () => proposeRule(s, 'placement.p', JSON.stringify({ act: 'route', level: 'refuse', match: {}, allow: ['sol'], supersedes: ['placement.q'] })));
  const p2 = as(s, 'lead', () => proposeRule(s, 'placement.q', JSON.stringify({ act: 'route', level: 'refuse', match: {}, allow: ['astra'], supersedes: ['placement.p'] })));
  as(s, 'human', () => answerQuestion(s, p1.question_id, 'approve')); as(s, 'human', () => answerQuestion(s, p2.question_id, 'approve'));
  const routed = as(s, 'human', () => addTask(s, { title: 'r' }));
  const both = placementCheck(s, { act: 'route', role: 'sol', task: s.task(routed.id) });
  assert.ok(both.some(f => f.rule === 'placement.q' && f.level === 'refuse'), 'q is not set aside by p');
  // Ended rules find nothing; bad clauses and kinds are refused at proposal.
  rule(s, 'placement.ended', { act: 'take', level: 'refuse', match: {}, deny: ['opus'], until: iso(Date.now() - day) });
  assert.ok(!placementCheck(s, { act: 'take', role: 'op', task: s.task(routed.id) }).some(f => f.rule === 'placement.ended'));
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', '{"act":"route","level":"forbid","match":{}}')), /level is warn or refuse/);
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', '{"act":"route","level":"refuse","overridable":true,"match":{}}')), /Unknown placement key overridable/);
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', 'not json')), /JSON clause/);
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', '{"act":"route","level":"refuse","match":{}}', { kind: 'always' })), /step rule for all roles/);
  assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', '{"act":"route","level":"refuse","match":{},"until":"2026-12-23"}')), /exact UTC instant/);
});

const trial = (from, until) => ({ act: ['route', 'take'], level: 'refuse', match: { build: true }, held_before: 'keep', from: iso(from), until: iso(until), source: 'a written decision',
  allow: ['sol', { family: 'sonnet', advisor: 'opus' }, { family: 'terra', when: { work_type: ['bug'], scope: ['single-file'] } }] });

test('trial: building is refused for Opus with nothing written; who fits, what is not building, and its end', t => {
  const { s } = fixture(t);
  rule(s, 'placement.trial', trial(Date.now() - day, Date.now() + day));
  const task = as(s, 'lead', () => addTask(s, { title: 'studio work', category: 'studio', type: 'feature', needs: 'light' }));
  const version = s.task(task.id).version;
  refused(() => as(s, 'lead', () => updateTask(s, task.id, { version, forRole: 'op', title: 'renamed' })), /placement\.trial/);
  refused(() => as(s, 'lead', () => updateTask(s, task.id, { version, forRole: 'op', placementReason: 'the orchestrator wants this anyway' })), /no override/);
  assert.equal(s.task(task.id).version, version); assert.equal(s.task(task.id).title, 'studio work');
  for (const role of ['sol', 'sop']) assert.ok(!checkCommand(s, task.id, role, 'route').findings.some(f => f.rule === 'placement.trial'), role);
  const bug = as(s, 'human', () => addTask(s, { title: 'one-file bug', category: 'engine', type: 'bug', scope: 'single-file' }));
  assert.equal(checkCommand(s, bug.id, 'ter').refused, false);
  const feature = as(s, 'human', () => addTask(s, { title: 'feature', category: 'engine', type: 'feature' }));
  assert.equal(checkCommand(s, feature.id, 'ter').refused, true);
  const scripts = as(s, 'human', () => addTask(s, { title: 'a script', category: 'scripts', type: 'feature' }));
  assert.equal(checkCommand(s, scripts.id, 'op').refused, false, 'scripts are not in the trial');
  const diagnosis = as(s, 'human', () => addTask(s, { title: 'why', category: 'diagnosis' }));
  assert.deepEqual(checkCommand(s, diagnosis.id, 'op').findings.filter(f => f.level === 'refuse'), []);
  const unsaid = as(s, 'human', () => addTask(s, { title: 'unsaid', category: 'studio' }));
  const said = checkCommand(s, unsaid.id, 'op'); assert.equal(said.refused, false); assert.ok(said.findings.some(f => f.rule === 'build-unsaid'));
  // A human's write goes through, with the findings recorded.
  const done = as(s, 'human', () => updateTask(s, task.id, { version, forRole: 'op' })); assert.equal(done.for_role, 'op');
  const event = showTask(s, task.id).history.find(h => h.action === 'updated');
  assert.match(JSON.stringify(event.detail.placement), /refuse \(human\)/);
});

test('trial: work held before it began is kept; a new take is refused', async t => {
  const { s } = fixture(t);
  const held = as(s, 'human', () => addTask(s, { title: 'held', category: 'engine', type: 'feature', forRole: 'op' }));
  as(s, 'op', () => takeTask(s, held.id));
  await new Promise(r => setTimeout(r, 30));
  rule(s, 'placement.trial', trial(Date.now() - 10, Date.now() + day));
  assert.ok(as(s, 'op', () => renewTask(s, held.id)).lease_until);
  const fresh = as(s, 'human', () => addTask(s, { title: 'new', category: 'engine', type: 'feature' }));
  refused(() => as(s, 'op2', () => takeTask(s, fresh.id)), /placement\.trial/);
});

test('pick: placement only removes an offer; trial and pick availability are apart', t => {
  const { s } = fixture(t);
  rule(s, 'placement.trial', trial(Date.now() - day, Date.now() + day));
  const task = as(s, 'human', () => addTask(s, { title: 'like T4163', category: 'design', needs: 'standard', priority: 50 }));
  const room = { load: 0.5, mem: 8000 };
  assert.equal(offeredTask(s, 'op', room), task.id, 'design work needing opus is offered to an Opus');
  as(s, 'human', () => updateTask(s, task.id, { version: s.task(task.id).version, category: 'studio', type: 'feature' }));
  assert.equal(offeredTask(s, 'op', room), undefined, 'a studio feature is not offered to an Opus in the trial');
  assert.equal(offeredTask(s, 'sol', room), undefined, 'and not to Sol either: Codex roles are offered review only');
});

test('pick: after the trial ends the same task is offered again', t => {
  const { s } = fixture(t);
  rule(s, 'placement.trial', trial(Date.now() - 2 * day, Date.now() - day));
  const task = as(s, 'human', () => addTask(s, { title: 'studio', category: 'studio', type: 'feature', needs: 'standard', priority: 50 }));
  assert.equal(offeredTask(s, 'op', { load: 0.5, mem: 8000 }), task.id);
});

test('role state warns; a rule naming a role refuses; a human target gets no findings; reasons are kept', t => {
  const { s } = fixture(t);
  const task = as(s, 'lead', () => addTask(s, { title: 'x' }));
  const idle = checkCommand(s, task.id, 'op'); assert.equal(idle.refused, false); assert.ok(idle.findings.some(f => f.rule === 'not-running'));
  const id = session(s, 'op'); s.run('UPDATE sessions SET last_seen_at=? WHERE id=?', iso(Date.now() - 3_600_000), id);
  for (const n of [1, 2]) { const h = as(s, 'human', () => addTask(s, { title: `held ${n}`, forRole: 'op' })); as(s, 'op', () => takeTask(s, h.id)); }
  const rules = checkCommand(s, task.id, 'op').findings.map(f => f.rule);
  assert.ok(rules.includes('stale') && rules.includes('busy'), rules.join(','));
  assert.deepEqual(checkCommand(s, task.id, 'human').findings, []);
  const routed = as(s, 'lead', () => updateTask(s, task.id, { version: s.task(task.id).version, forRole: 'op', placementReason: 'op holds the context for this work' }));
  assert.equal(routed.for_role, 'op');
  const listed = overrides(s); assert.equal(listed[0].task, task.id); assert.equal(listed[0].reason, 'op holds the context for this work');
  assert.throws(() => as(s, 'lead', () => updateTask(s, task.id, { version: s.task(task.id).version, forRole: 'op2', placementReason: 'short' })), /15 characters/);
  rule(s, 'placement.no-op2', { act: ['route', 'take'], level: 'refuse', match: { role: ['op2'] }, deny: [{ role: 'op2' }], text: 'op2 is not used' });
  refused(() => as(s, 'lead', () => updateTask(s, task.id, { version: s.task(task.id).version, forRole: 'op2' })), /op2 is not used/);
});

test('a merge keeps its author role\'s advisor beside the trailer', t => {
  const { s } = fixture(t);
  let row = as(s, 'human', () => addTask(s, { title: 'merged', forRole: 'sop' })); row = as(s, 'sop', () => takeTask(s, row.id));
  as(s, 'human', () => recordMerge(s, 'example/repo#12', { commit: 'a'.repeat(40), tasks: [row.id], models: ['Claude Sonnet 5.5'] }));
  as(s, 'human', () => setRoleAdvisor(s, 'sop', 'off'));
  const findings = read(s, row, 'op'); assert.equal(verdict(findings), 'R', 'the advisor at the merge counts');
  assert.equal(verdict(read(s, row, 'sol')), 'A');
});

// Regressions from the first code read of #358.

test('the command line says the findings of a write that went ahead, and keeps its JSON', t => {
  const { s, path } = fixture(t); s.close();
  const r = spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', path, '--workspace', 'team', '--as', 'human', '--json', 'add', 'routed work', '--for', 'op'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: placement route T\d+ for op: warn: op has no live session/);
  const out = JSON.parse(r.stdout); assert.ok(out.warnings.some(w => /not-running|no live session/.test(w))); assert.equal(out.for_role, 'op');
});

test('both targets are checked when owner and target differ, all or nothing', t => {
  const { s } = fixture(t);
  rule(s, 'placement.build-sol', { act: ['route', 'take'], level: 'refuse', match: { build: true }, allow: ['sol'] });
  const before = s.get('SELECT count(*) AS n FROM tasks').n;
  refused(() => as(s, 'lead', () => addTask(s, { title: 'x', category: 'engine', type: 'feature', owner: 'op', forRole: 'sol' })), /for op/);
  assert.equal(s.get('SELECT count(*) AS n FROM tasks').n, before, 'nothing written');
  let row = as(s, 'human', () => addTask(s, { title: 'held', forRole: 'sol' })); row = as(s, 'sol', () => takeTask(s, row.id));
  refused(() => as(s, 'sol', () => updateTask(s, row.id, { version: row.version, forRole: 'op', category: 'engine', type: 'feature' })), /for op/);
  assert.equal(s.task(row.id).category, null);
});

test('a clause is checked key by key at proposal, nested ones too', t => {
  const { s } = fixture(t);
  const bad = clause => assert.throws(() => as(s, 'lead', () => proposeRule(s, 'placement.bad', JSON.stringify(clause))), e => e.code === 2);
  bad({ act: 'read', level: 'refuse', match: { author_family: true } });
  bad({ act: 'read', level: 'refuse', match: { build: ['yes'] } });
  bad({ act: 'read', level: 'refuse', match: { category: ['kitchen'] } });
  bad({ act: 'read', level: 'refuse', match: {}, allow: [{ family: 'sol', when: { scope: true } }] });
  bad({ act: 'read', level: 'refuse', match: {}, allow: [{ role: 7 }] });
  bad({ act: 'read', level: 'refuse', match: {}, allow: [{ family: 'sol', advisor: ['opus'] }] });
  bad({ act: 'read', level: 'refuse', match: { not_role: 'op' } });
});

test('pick: a refused task takes no slot; a new worker is offered only when some worker of the class fits', t => {
  const { s } = fixture(t);
  rule(s, 'placement.build-sonnet-opus', { act: ['route', 'take'], level: 'refuse', match: { build: true }, allow: [{ family: 'sonnet', advisor: 'opus' }] });
  const head = as(s, 'human', () => addTask(s, { title: 'studio feature', category: 'studio', type: 'feature', needs: 'standard', priority: 80, heavy: true }));
  const next = as(s, 'human', () => addTask(s, { title: 'heavy diagnosis', category: 'diagnosis', needs: 'standard', priority: 50, heavy: true }));
  const room = { load: 0.5, mem: 8000 };
  assert.deepEqual(pick(s, room).picked.map(p => p.task), [next.id], 'the refused head takes neither the slot nor the heavy place');
  assert.equal(offeredTask(s, 'op', room), next.id);
  const sonnet = as(s, 'human', () => addTask(s, { title: 'sonnet build', category: 'studio', type: 'feature', needs: 'light', priority: 90 }));
  assert.equal(pick(s, room).picked[0].task, sonnet.id, 'a Sonnet with the Opus advisor exists, so a new worker may fit');
  assert.equal(offeredTask(s, 'son', room), undefined, 'but not the plain Sonnet that asks');
  assert.equal(offeredTask(s, 'sop', room), sonnet.id);
});

test('history: what no record says is unknown, never today\'s row; a human reset or a new session ends counted self-edits', t => {
  const { s } = fixture(t);
  s.run("INSERT INTO roles(workspace_id,name,kind,provider,model) VALUES(?,?,?,?,?)", s.ws, 'ghost', 'agent', 'claude', 'claude-opus-5-5');
  const task = as(s, 'human', () => addTask(s, { title: 'old work' }));
  as(s, 'ghost', () => s.event('task', task.id, 'submitted', { note: 'from before snapshots' }));
  const findings = read(s, task, 'op');
  assert.equal(verdict(findings), 'A'); assert.ok(findings.some(f => f.rule === 'authors-unknown'), 'unknown, not borrowed from the row');
  // From here every write has the same millisecond: order is the events' own, never their times.
  const frozen = Date.now() + 1000; t.mock.timers.enable({ apis: ['Date'], now: frozen });
  const work = authored(s, ['op']);
  as(s, 'y', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(new Set(s.all("SELECT created_at FROM events_all WHERE entity='role' AND entity_id='y' AND created_at>=?", iso(frozen)).map(e => e.created_at)).size, 1, 'the clock stood still');
  assert.equal(verdict(read(s, work, 'y')), 'R');
  as(s, 'human', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(verdict(read(s, work, 'y')), 'A', 'a human reset ends the earlier self-edits');
  const later = authored(s, ['op']);
  as(s, 'y', () => setRole(s, 'y', { model: 'claude-opus-5-5' })); as(s, 'y', () => setRole(s, 'y', { model: 'gpt-6.3-sol' }));
  assert.equal(verdict(read(s, later, 'y')), 'R');
  s.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,?,?,?,?)", s.ws, 'y', 'claude', iso(frozen + 1), iso(frozen + 1));
  assert.equal(verdict(read(s, later, 'y')), 'A', 'a new session starts from its model now');
});

test('model and advisor history are known each on its own: what is known still refuses', t => {
  // A legacy submission with no snapshot, in a workspace whose settings never changed: the model is known, the advisor is not.
  { const { s } = fixture(t, { advisor: false });
    assert.equal(s.get("SELECT count(*) AS n FROM events_all WHERE entity='workspace' AND action='settings-updated'").n, 0);
    const task = as(s, 'human', () => addTask(s, { title: 'legacy work' }));
    as(s, 'op', () => s.event('task', task.id, 'submitted', { note: 'no snapshot' }));
    const findings = read(s, task, 'op2');
    assert.equal(verdict(findings), 'R', 'the known Opus model refuses another Opus');
    assert.ok(findings.some(f => f.rule === 'authors-unknown'), 'the unknown advisor still warns');
    assert.equal(verdict(read(s, task, 'sol')), 'A'); }
  // The converse: the advisor is on record, the model has no history.
  { const { s } = fixture(t);
    s.run("INSERT INTO roles(workspace_id,name,kind,provider,model) VALUES(?,?,?,?,?)", s.ws, 'ghost', 'agent', 'claude', 'claude-sonnet-5-5');
    as(s, 'human', () => setRoleAdvisor(s, 'ghost', 'opus'));
    const task = as(s, 'human', () => addTask(s, { title: 'advised work' }));
    as(s, 'ghost', () => s.event('task', task.id, 'submitted', { note: 'no snapshot' }));
    const findings = read(s, task, 'op');
    assert.equal(verdict(findings), 'R', 'the known Opus advisor refuses an Opus reader');
    assert.ok(findings.some(f => f.rule === 'authors-unknown'), 'the unknown model still warns');
    assert.equal(verdict(read(s, task, 'son')), 'A', 'an unknown model is not borrowed from the row (sonnet today)'); }
});

test('the needs warning is not shown when the task body names the role or its kind (T4315, from T4280)', t => {
  const { s } = fixture(t);
  const warned = (body, role) => placementCheck(s, { act: 'take', role, task: s.task(as(s, 'human', () => addTask(s, { title: 'Images', needs: 'standard', body, forRole: role })).id) }).some(f => f.rule === 'needs');
  assert.equal(warned('Make the pictures.', 'sol'), true, 'a codex role is not an opus-class one, and nothing names it');
  assert.equal(warned('Sol makes the images, Astra takes the final look.', 'sol'), false, 'the body names the role');
  assert.equal(warned('sol-* does the images', 'sol'), false, 'the body names its kind');
  assert.equal(warned('Make the pictures.', 'son'), true);
  // a role name that is a common short word is never read from prose
  assert.equal(warned('We take a look and go on.', 'son'), true);
});
