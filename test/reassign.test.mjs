// T6781: the orchestrator reassigns any task with a reason, and a task's MUST and SHOULD decide what the supervisor starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, moved, NEW, PAIR, SOL } from './fixtures/workers.mjs';
import { recordEffort, effortForTask, effortRange } from '../dist/task-effort.js';
import { levelOf, meets, parseMust, taskLevels } from '../dist/task-levels.js';
import { placementCheck } from '../dist/placement.js';
import { assertStays, pendingReassign, reassign, reassignRound } from '../dist/reassign.js';
import { addTask, handoffTask, releaseTask, reviewTask, showTask, submitTask, takeTask, updateTask } from '../dist/tasks.js';
import { setRole } from '../dist/coordination.js';
import { workerTokenHash } from '../dist/managed-generation.js';
import { requestStop } from '../dist/control.js';
import { clearHold, setHold } from '../dist/install-hold.js';
import { returnPicked } from '../dist/supervisor-next.js';
import { openStart } from '../dist/supervisor-start.js';
import { assertBySetting } from '../dist/supervisor-workers.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const ASTRA = 'gpt-6.3-astra', FABLE = 'claude-fable-5-2', WHY = 'Astra is kept for reads until 5 January';
const at = (family, provider, model, effort, advisor = null) => levelOf({ family, provider, model, effort, advisor });
const last = (f, id, action = 'reassigned') => { const e = f.s.get("SELECT actor,detail FROM events WHERE entity='task' AND entity_id=? AND action=? ORDER BY id DESC LIMIT 1", id, action); return e && { actor: e.actor, ...JSON.parse(e.detail) }; };
const give = (f, id, options, as = 'lead') => f.as(as, () => reassign(f.s, id, { version: f.s.task(id).version, reason: WHY, ...options }));
/** What a live worker writes itself, with its generation's own token. */
const works = (f, role, fn) => {
  const token = 'synthetic-reassign-fixture-token-00000';
  f.s.run('UPDATE managed_workers SET token_hash=? WHERE role=?', workerTokenHash(token), role);
  const own = f.s.credentials; f.s.credentials = { generation: '1', token };
  try { return f.as(role, fn); } finally { f.s.credentials = own; }
};
const lead = (f) => { setWorkspaceSettings(f.s, { orchestrator: 'lead', handover_askers: ['lead'] }); setRole(f.s, 'hassist', { kind: 'agent', provider: 'claude', model: NEW }); return f; };
const refusals = (f, id, role) => placementCheck(f.s, { act: 'take', role, task: f.s.task(id) }).filter((x) => x.level === 'refuse').map((x) => x.rule);

test('a level is the tier first and the effort within it; Fable at high stands level with Opus at high, and nothing is tier-1 below high', () => {
  const opus = at('opus', 'claude', NEW, 'high'), fable = at('fable', 'claude', FABLE, 'high');
  assert.deepEqual(fable, opus); assert.deepEqual(opus, { tier: 'tier-1', effort: 'high' });
  assert.deepEqual(at('astra', 'codex', ASTRA, 'high'), opus);
  for (const [family, provider, model] of [['opus', 'claude', NEW], ['fable', 'claude', FABLE], ['astra', 'codex', ASTRA]]) {
    assert.deepEqual(at(family, provider, model, 'medium'), { tier: 'tier-2', effort: 'medium' }, model);
    assert.deepEqual(at(family, provider, model, 'xhigh'), { tier: 'tier-1', effort: 'xhigh' }, model);
    assert.equal(at(family, provider, model, null), undefined, 'an effort nobody recorded gives no level');
  }
  assert.equal(at('opus', 'claude', 'claude-opus-5-5', 'high').tier, 'tier-2', 'an older Opus is not tier-1');
  assert.equal(at('sonnet', 'claude', 'claude-sonnet-5-6', 'max', 'opus').tier, 'tier-3');
  const must = { tier: 'tier-2', effort: 'high' };
  assert.deepEqual([opus, at('opus', 'claude', NEW, 'medium'), at('sol', 'codex', SOL, 'xhigh'), at('sonnet', 'claude', 'claude-sonnet-5-6', 'max', 'opus'), undefined].map((x) => meets(x, must)), [true, false, true, false, false]);
  assert.deepEqual([parseMust('tier-1'), parseMust('tier-3'), parseMust('tier-2/xhigh')], [{ tier: 'tier-1', effort: 'high' }, { tier: 'tier-3', effort: 'medium' }, { tier: 'tier-2', effort: 'xhigh' }]);
  for (const bad of ['tier-1/medium', 'tier-2/low', 'opus/high', 'tier-2/high/x', '']) assert.throws(() => parseMust(bad), /tier-1\/high/, bad);
});

test('the effort range is one answer: the SHOULD down to the MUST, and for an unmarked task what a start uses today', () => {
  const opus = { provider: 'claude', model: NEW }, sol = { provider: 'codex', model: SOL }, row = (more) => ({ id: 1, ...more });
  const marked = row({ needs: 'tier-2', must_effort: 'medium', should_model: NEW, effort: 'high' });
  assert.deepEqual(effortRange(marked, opus), { preferred: 'high', lowest: 'medium' });
  assert.deepEqual(effortRange(marked, sol), { preferred: 'high', lowest: 'medium' });
  assert.equal(effortRange(marked, { provider: 'codex', model: 'gpt-6-terra' }), undefined, 'below the MUST at any effort');
  assert.deepEqual(effortRange(row({ needs: 'tier-1', must_effort: 'high' }), { ...opus, reasoning_effort: 'medium' }), { preferred: 'high', lowest: 'high' });
  assert.deepEqual(effortRange(row({ needs: 'tier-1', must_effort: 'high', effort: 'xhigh' }), opus), { preferred: 'xhigh', lowest: 'high' });
  assert.deepEqual(effortRange(row({ needs: 'tier-3', must_effort: 'medium' }), { provider: 'claude', model: 'claude-sonnet-5-6', advisor: NEW }), { preferred: 'medium', lowest: 'medium' });
  // Unmarked: a task's own effort and tier-1 are never lowered, an effort that comes from the role alone goes down to medium.
  assert.deepEqual(effortRange(row({ needs: 'tier-1' }), opus), { preferred: 'high', lowest: 'high' });
  assert.deepEqual(effortRange(row({ needs: 'tier-1' }), { provider: 'codex', model: ASTRA, reasoning_effort: 'high' }), { preferred: 'high', lowest: 'high' });
  assert.deepEqual(effortRange(row({ needs: 'tier-2' }), opus), { preferred: 'medium', lowest: 'medium' });
  assert.deepEqual(effortRange(row({ effort: 'high' }), sol), { preferred: 'high', lowest: 'high' });
  assert.deepEqual(effortRange(row({}), { ...sol, reasoning_effort: 'xhigh' }), { preferred: 'xhigh', lowest: 'medium' });
  assert.deepEqual(taskLevels(row({ needs: 'tier-2', effort: 'high' })), { must: { tier: 'tier-2', effort: null }, should: { model: null, effort: 'high' }, marked: false });
  assert.equal(effortForTask(marked, opus, true).effort, effortForTask({ ...marked, must_effort: null }, opus, true).effort, 'a read is not ruled by the marks');
});

test('the orchestrator moves a waiting task with a reason that is kept, and without one nothing is written', (t) => {
  const f = lead(fixture(t)), id = f.as('opus-1', () => addTask(f.s, { title: 'Made by a worker', forRole: 'opus-1', needs: 'tier-2' })).id;
  for (const [reason, why] of [[undefined, /reason/], ['too short', /15 characters/]]) assert.throws(() => give(f, id, { reason, to: 'opus-2' }), why);
  assert.equal(f.s.task(id).version, 1);
  const now = give(f, id, { to: 'sol-1', must: 'tier-2/medium', should: `${NEW}/high`, priority: 70 });
  assert.deepEqual([now.for_role, now.owner, now.must, now.should, now.priority, now.reassigned], ['sol-1', null, 'tier-2/medium', `${NEW}/high`, 70, 'now']);
  assert.deepEqual([last(f, id).actor, last(f, id).reason], ['lead', WHY]);
  assert.equal(f.s.get("SELECT count(*) n FROM receipts WHERE recipient='sol-1'").n, 1, 'whom it is given to is told');
  // The maker may not undo the marks without a reason, and moving another's task by update needs one too.
  assert.throws(() => f.as('opus-1', () => updateTask(f.s, id, { version: now.version, needs: 'tier-3' })), /sassato reassign/);
  assert.throws(() => f.as('lead', () => updateTask(f.s, id, { version: now.version, forRole: 'opus-2' })), /Say why/);
  assert.equal(give(f, id, { to: "opus-*" }).for_kind, 'opus-*');
  assert.deepEqual([give(f, id, { to: null }).for_kind, f.s.task(id).for_role], [null, null]);
  assert.throws(() => give(f, id, {}), /Nothing to change/);
  assert.throws(() => f.as('lead', () => reassign(f.s, id, { version: 1, reason: WHY, to: 'opus-2' })), /Task changed/);
  // Cleared, a task means what its needs and effort say, as before.
  assert.deepEqual((({ must, should, needs, effort }) => ({ must, should, needs, effort }))(give(f, id, { must: null, should: null })), { must: null, should: null, needs: 'tier-2', effort: null });
});

test('who may: any task for the orchestrator, a waiting one nobody holds for the human assistant, none for another; 90 and above is a human\'s', (t) => {
  const f = lead(fixture(t)), id = f.task('Waits', { priority: 40 }), held = f.task('Held'), top = f.task('Now', { priority: 95 });
  f.as('opus-1', () => takeTask(f.s, held));
  for (const role of ['opus-1', 'opus-2']) assert.throws(() => give(f, id, { to: 'opus-2' }, role), /Only the orchestrator, hassist or a human/);
  assert.equal(give(f, id, { to: 'opus-2', priority: 60 }, 'hassist').priority, 60);
  assert.throws(() => give(f, held, { to: 'opus-2' }, 'hassist'), /only the orchestrator or a human reassigns it/);
  assert.throws(() => give(f, held, { priority: 60 }), /only while it waits/);
  for (const [task, priority] of [[id, 90], [top, 50]]) for (const role of ['lead', 'hassist']) assert.throws(() => give(f, task, { priority }, role), /Only a human sets or lowers priority 90/);
  assert.equal(give(f, top, { to: 'opus-2' }).for_role, 'opus-2', 'who does it is the orchestrator\'s, at any priority');
  const own = addTask(f.s, { title: 'For a human', humanOnly: true, forRole: 'human' }).id;
  assert.throws(() => give(f, own, { to: 'opus-1' }), /a human's own/);
});

test('a reason passes no refusal: a model below the MUST, a SHOULD below it, the core to Sol, a role that is stopped, a STOP, an approved change', (t) => {
  const f = lead(fixture(t)), id = f.task('Plain'), core = f.task('Core', { needs: 'opus', category: 'sassato', type: 'feature' }), web = f.task('Web page', { category: 'sassato', type: 'feature', area: 'ui' });
  assert.throws(() => give(f, id, { must: 'tier-1/high', to: 'sol-1' }), /below T\d+'s MUST tier-1\/high/);
  assert.throws(() => give(f, id, { must: 'tier-1/high', should: `${SOL}/high` }), /does not meet the MUST/);
  assert.throws(() => give(f, id, { should: 'opus/high' }), /exact model/);
  assert.throws(() => give(f, id, { should: `${NEW}/low` }), /--should takes/);
  assert.throws(() => give(f, core, { to: 'sol-1' }), /MUST is tier-1\/high at least/);
  assert.throws(() => give(f, core, { must: 'tier-2/high', to: 'sol-1' }), /MUST is tier-1\/high at least/);
  assert.throws(() => give(f, core, { must: 'tier-1/high', to: 'sol-1' }), /below/);
  assert.equal(give(f, core, { must: 'tier-1/high', to: 'opus-1' }).for_role, 'opus-1');
  assert.equal(give(f, web, { must: 'tier-2/medium', to: 'sol-1' }).for_role, 'sol-1', 'sassato\'s web pages are open to Sol');
  const read = f.task('Read'); f.as('opus-1', () => { takeTask(f.s, read); submitTask(f.s, read, 'Ready', ['sol-1']); });
  f.as('sol-1', () => reviewTask(f.s, read, { approve: true, note: 'Read', expected_version: f.s.task(read).version }));
  assert.throws(() => give(f, read, { to: 'opus-2' }), /is approved/);
  assert.equal(give(f, read, { should: `${NEW}/high` }).reviewed_by, 'sol-1', 'and a new SHOULD leaves the verdict');
  const draft = f.task('Draft', { ui: 'draft' });
  for (const marks of [{ must: 'tier-1/xhigh' }, { must: 'tier-1/high', should: `${NEW}/xhigh` }]) assert.throws(() => give(f, draft, marks), /UI drafts and the final look are done by Opus 5.6 at high/);
  assert.equal(give(f, draft, { must: 'tier-1/high', should: `${NEW}/high` }).must, 'tier-1/high');
  requestStop(f.s, ['opus-2']);
  assert.throws(() => give(f, id, { to: 'opus-2' }), /STOP/);
  requestStop(f.s, ['lead']);
  assert.throws(() => give(f, id, { to: 'opus-1' }), /STOP/);
});

test('the supervisor starts the SHOULD, leaves it when its places or its usage are short and says why, and never goes below the MUST', (t) => {
  const f = lead(moved(t, `${SOL}=1,${PAIR}=2,${NEW}=1`, ['sol-1', 'opus-1', 'opus-2', 'sonnet-opus-1']));
  const mark = (id, more) => { give(f, id, { must: 'tier-2/medium', should: `${NEW}/high`, ...more }); return id; };
  const [a, b, c] = ['A', 'B', 'C'].map((x) => mark(f.task(x)));
  assert.deepEqual([...f.round()], [`${a} opus-1 ${NEW}`, `${b} sol-1 ${SOL}`], 'the SHOULD first, though Sol stands first in the setting');
  assert.equal(last(f, a, 'should-left'), undefined);
  const left = last(f, b, 'should-left');
  assert.deepEqual([left.role, left.should, left.runs, left.reason], ['sol-1', { model: NEW, effort: 'high' }, { model: SOL, effort: 'high' }, `${NEW} 1 of 1`]);
  assert.equal(openStart(f.s, 'opus-1').effort, 'high');
  // Sonnet with Opus has two free places and is tier-3: the third waits.
  assert.equal(f.s.task(c).owner, null);
  assert.match(f.waits().find((x) => x.startsWith(c)), new RegExp(`${NEW} 1 of 1, ${SOL} 1 of 1`));
  // The marks changed after the start was asked for are asked again at the claim.
  f.s.run("UPDATE tasks SET needs='tier-1',must_effort='high' WHERE id=?", Number(b.slice(1)));
  assert.throws(() => f.as('lead', () => assertBySetting(f.s, 'sol-1', openStart(f.s, 'sol-1'))), /does not do tier-1\/high/);
  // At the provider's usage limit the SHOULD is left for a model of another provider that meets the MUST, and a MUST only
  // the held provider meets waits, though Sol has room.
  const g = lead(moved(t, `${NEW}=2,${SOL}=2`, ['sol-1', 'sol-2', 'opus-1'])), [d, top] = [g.task('D'), g.task('Top')], soon = Date.now();
  give(g, d, { must: 'tier-2/medium', should: `${NEW}/high` }); give(g, top, { must: 'tier-1/high', should: `${NEW}/high` });
  g.s.event('usage-reading', 'claude', 'read', { provider: 'claude', window: 'weekly', used_percent: 100, out: true, resets_at: Math.floor(soon / 1000) + 3600, read_at: new Date(soon).toISOString(), source: 'test' });
  assert.deepEqual([...g.round()], [`${d} sol-1 ${SOL}`]);
  assert.match(last(g, d, 'should-left').reason, /claude is out of its limit/);
  assert.equal(g.s.task(top).owner, null); assert.match(g.waits().find((x) => x.startsWith(top)), /claude is out of its limit/);
  // Tier-1 work goes first, but it takes the SHOULD's place only when there is not one for both.
  for (const [places, want] of [[2, NEW], [1, SOL]]) {
    const j = lead(moved(t, `${SOL}=1,${NEW}=${places}`, ['sol-1', 'opus-1', 'opus-2'])), first = j.task('First', { priority: 80 }), high = j.task('Tier one', { needs: 'tier-1' });
    give(j, first, { must: 'tier-2/medium', should: `${NEW}/high` });
    const starts = [...j.round()]; assert.equal(starts[0], `${high} opus-1 ${NEW}`); assert.equal(starts[1], `${first} ${want === NEW ? 'opus-2' : 'sol-1'} ${want}`);
    assert.equal(last(j, first, 'should-left')?.reason, want === NEW ? undefined : `${NEW} 1 of 1`);
  }
  // An unmarked task is decided as before.
  const h = moved(t, `${SOL}=1,${NEW}=1`, ['sol-1', 'opus-1']), e = h.task('E');
  assert.deepEqual([...h.round()], [`${e} sol-1 ${SOL}`]);
});

test('a running worker takes a marked task only at a level that meets the MUST; Fable at high is let in by one, for its own kind of work', (t) => {
  const f = lead(fixture(t)), id = f.task('Marked'); give(f, id, { must: 'tier-1/high', should: `${NEW}/high` });
  f.live('opus-1', { model: NEW });
  const run = (effort) => recordEffort(f.s, 'opus-1', { worker_id: 'w-opus-1', generation: 1 }, { effort, source: 'test' });
  assert.deepEqual(refusals(f, id, 'opus-1'), ['must'], 'no effort is recorded');
  run('medium'); assert.deepEqual(refusals(f, id, 'opus-1'), ['must']);
  assert.throws(() => works(f, 'opus-1', () => takeTask(f.s, id)), /below/);
  for (const effort of ['high', 'xhigh']) { run(effort); assert.deepEqual(refusals(f, id, 'opus-1'), [], effort); }
  setRole(f.s, 'fable-1', { kind: 'agent', provider: 'claude', model: FABLE, reasoning_effort: 'high' });
  const whole = addTask(f.s, { title: 'What is free and what is paid', scope: 'business' }).id;
  assert.equal(give(f, whole, { must: 'tier-1/high', should: `${FABLE}/high`, to: 'fable-1' }).for_role, 'fable-1');
  f.live('fable-1', { model: FABLE }); recordEffort(f.s, 'fable-1', { worker_id: 'w-fable-1', generation: 1 }, { effort: 'high', source: 'test' });
  assert.deepEqual(refusals(f, whole, 'fable-1'), []);
  recordEffort(f.s, 'fable-1', { worker_id: 'w-fable-1', generation: 1 }, { effort: 'medium', source: 'test' });
  assert.deepEqual(refusals(f, whole, 'fable-1'), ['fable-scope', 'must']);
  assert.throws(() => give(f, id, { to: 'fable-1' }), /Fable/, 'Fable\'s place is not widened');
});

test('a task in a session\'s hands goes over when the session gives it up: one holder throughout, no new version before, its note kept', (t) => {
  const f = lead(fixture(t)), id = f.task('In progress'); f.live('opus-1', { model: NEW, launch: 'T999' });
  works(f, 'opus-1', () => takeTask(f.s, id));
  const before = f.s.task(id).version, asked = give(f, id, { to: 'opus-2', must: 'tier-2/high', should: `${NEW}/high` });
  assert.match(asked.reassigned, /^waits: opus-1 holds it/);
  assert.deepEqual([asked.owner, asked.status, asked.version, asked.must], ['opus-1', 'doing', before, null]);
  assert.equal(showTask(f.s, id).reassigning.to, 'opus-2');
  const mail = f.s.get("SELECT m.body,m.urgent,m.handover FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='opus-1' ORDER BY m.id DESC LIMIT 1");
  assert.match(mail.body, /sassato release/); assert.deepEqual([mail.urgent, mail.handover], [1, 0]);
  assert.throws(() => f.as('opus-2', () => takeTask(f.s, id)), /not open for claiming/);
  f.as('lead', () => reassignRound(f.s, () => {})); assert.equal(f.s.task(id).owner, 'opus-1', 'a live session keeps it');
  assert.throws(() => works(f, 'opus-1', () => handoffTask(f.s, id, 'opus-3', 'Elsewhere')), /is reassigned already/);
  const now = works(f, 'opus-1', () => releaseTask(f.s, id, 'Pushed at abc123; the tests are left'));
  assert.deepEqual([now.owner, now.for_role, now.status, now.must, now.should], [null, 'opus-2', 'open', 'tier-2/high', `${NEW}/high`]);
  assert.deepEqual((({ reason, from, asked_by, note, actor }) => ({ reason, from, asked_by, note, actor }))(last(f, id)), { reason: WHY, from: 'opus-1', asked_by: 'lead', note: 'Pushed at abc123; the tests are left', actor: 'opus-1' });
  assert.equal(pendingReassign(f.s, f.s.task(id)), undefined);
});

test('a waiting reassignment is taken back, replaced, or lapses with the work; a job, a STOP and an install hold it', (t) => {
  const f = lead(fixture(t)), id = f.task('In progress'); f.as('opus-1', () => takeTask(f.s, id));
  const session = f.s.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,'opus-1','claude',?,?)", f.s.ws, new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
  give(f, id, { to: 'opus-2' }); give(f, id, { to: 'opus-3' });
  assert.equal(pendingReassign(f.s, f.s.task(id)).to, 'opus-3');
  const known = f.s.task(id).version, back = give(f, id, { to: 'opus-1' });
  assert.equal(pendingReassign(f.s, f.s.task(id)), undefined, 'given to its holder, it stays');
  assert.deepEqual([back.owner, back.version, back.reassigned], ['opus-1', known, 'withdrawn'], 'the holder goes on with the version it knows');
  assert.match(f.s.get("SELECT m.body FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='opus-1' ORDER BY m.id DESC LIMIT 1").body, /stays with you after all/);
  give(f, id, { to: null });
  // The session is proved gone: its row ended before this boot.
  f.s.run("UPDATE sessions SET started_at='2020-01-01T00:00:00.000Z',ended_at='2020-01-02T00:00:00.000Z' WHERE id=?", session);
  const round = () => { const log = []; f.as('lead', () => reassignRound(f.s, (e) => log.push(e))); return log; };
  setHold(f.s, 'install', 'a new build'); assert.deepEqual(round(), []); clearHold(f.s, 'install');
  assert.deepEqual(round().map((x) => [x.task, x.to]), [[id, null]]);
  assert.deepEqual([f.s.task(id).owner, f.s.task(id).status], [null, 'open']);
  assert.match(last(f, id).note, /gone without a hand-over/);
});

test('an approval ends a waiting reassignment for good, though the approval falls away later', (t) => {
  const f = lead(fixture(t)), id = f.task('In progress'); f.as('opus-1', () => { takeTask(f.s, id); submitTask(f.s, id, 'Ready', ['sol-1']); });
  f.s.run("INSERT INTO sessions(workspace_id,role,provider,started_at,last_seen_at) VALUES(?,'opus-1','claude',?,?)", f.s.ws, new Date().toISOString(), new Date().toISOString());
  assert.match(give(f, id, { to: 'opus-2' }).reassigned, /^waits/);
  f.as('sol-1', () => reviewTask(f.s, id, { approve: true, note: 'Read', expected_version: f.s.task(id).version }));
  assert.equal(f.s.task(id).reassign_event, null);
  f.as('opus-1', () => submitTask(f.s, id, 'Once more', ['sol-1']));
  assert.equal(pendingReassign(f.s, f.s.task(id)), undefined); assert.equal(f.s.task(id).owner, 'opus-1');
});

test('a task given away while its start is asked for starts nobody first: the start is refused and the task goes where it was given', (t) => {
  const f = lead(moved(t, `${NEW}=1,${SOL}=1`, ['opus-1', 'sol-1'])), id = f.task('A');
  assert.deepEqual([...f.round()], [`${id} opus-1 ${NEW}`]);
  assert.match(give(f, id, { to: 'sol-1' }).reassigned, /a start is asked for it/);
  const asked = openStart(f.s, 'opus-1');
  assert.throws(() => assertStays(f.s, asked), /given to somebody else since this start was asked for/);
  f.as('lead', () => f.s.tx(() => { f.s.event('supervisor-start', 'opus-1', 'refused', { reason: 'given away' }); returnPicked(f.s, 'opus-1', asked, 'given away'); }));
  assert.deepEqual([f.s.task(id).owner, f.s.task(id).for_role, last(f, id).reason], [null, 'sol-1', WHY]);
});

test('a target that no longer fits when the task is given up leaves it to any worker, and the one who asked is told', (t) => {
  const f = lead(fixture(t)), id = f.task('In progress'); f.as('opus-1', () => takeTask(f.s, id)); f.live('opus-1', { model: NEW, launch: 'T999' });
  give(f, id, { to: 'sol-1', must: 'tier-2/medium' });
  setRole(f.s, 'sol-1', { model: 'gpt-6-terra' });
  const now = works(f, 'opus-1', () => releaseTask(f.s, id, 'Handed back'));
  assert.deepEqual([now.owner, now.for_role, now.status], [null, null, 'open']);
  assert.match(f.s.get("SELECT m.body FROM messages m JOIN receipts r ON r.message_id=m.id WHERE r.recipient='lead' ORDER BY m.id DESC LIMIT 1").body, /is not for sol-1 as you asked/);
});

test('a holder that meets a new MUST goes on with the task; one below it hands it over', (t) => {
  const f = lead(fixture(t)), id = f.task('In progress'); f.live('opus-1', { model: NEW, launch: 'T999' });
  recordEffort(f.s, 'opus-1', { worker_id: 'w-opus-1', generation: 1 }, { effort: 'medium', source: 'test' });
  works(f, 'opus-1', () => takeTask(f.s, id));
  const same = give(f, id, { must: 'tier-2/medium', should: `${NEW}/high` });
  assert.deepEqual([same.reassigned, same.owner, same.status, same.must], ['now', 'opus-1', 'doing', 'tier-2/medium']);
  assert.throws(() => give(f, id, { must: 'tier-1/high', to: 'opus-1' }), /opus-1 is below the MUST/);
  assert.match(give(f, id, { must: 'tier-1/high' }).reassigned, /^waits/);
  assert.equal(f.s.task(id).needs, 'tier-2', 'it keeps the marks it is done under until then');
  works(f, 'opus-1', () => releaseTask(f.s, id, 'Handed back'));
  assert.deepEqual([f.s.task(id).needs, f.s.task(id).must_effort, f.s.task(id).for_role], ['tier-1', 'high', null]);
});

test('the command: a task made with its marks, one reassigned, and refusals', (t) => {
  const f = lead(fixture(t)), json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.slice(0, r.stdout.lastIndexOf('}') + 1)); };
  const made = json(f.run(['add', 'Marked from the start', '--must', 'tier-2/high', '--should', `${NEW}/high`], 'lead'));
  assert.deepEqual([made.must, made.should], ['tier-2/high', `${NEW}/high`]);
  const args = ['reassign', made.id, '--to', 'sol-1', '--expect', '1'];
  const none = f.run(args, 'lead'); assert.notEqual(none.status, 0); assert.match(none.stderr, /reason/);
  assert.equal(json(f.run([...args, '--reason', WHY], 'lead')).for_role, 'sol-1');
  assert.match(f.run(['add', 'Both', '--must', 'tier-2/high', '--needs', 'tier-1'], 'lead').stderr, /give one pair/);
  assert.match(f.run(['reassign', made.id, '--to', 'none', '--expect', '2', '--reason', WHY], 'opus-1').stderr, /Only the orchestrator/);
  assert.equal(json(f.run(['reassign', made.id, '--to', 'none', '--must', 'none', '--expect', '2', '--reason', WHY], 'lead')).must, null);
});
