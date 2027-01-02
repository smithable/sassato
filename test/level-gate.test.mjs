// T7350: only the roles a human names give a task its level, and with levels_required a task without one is given to nobody.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture, moved, NEW, ROOM } from './fixtures/workers.mjs';
import { requestStop } from '../dist/control.js';
import { context, inbox, renderContext, setRole } from '../dist/coordination.js';
import { waitForWork } from '../dist/mail-wait.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { offeredTask, pick, renderPick } from '../dist/pick.js';
import { proposeRule } from '../dist/rules.js';
import { reassign } from '../dist/reassign.js';
import { tellStalls } from '../dist/stalls.js';
import { installReplayConfiguration } from '../dist/standing-install.js';
import { startNext } from '../dist/supervisor-next.js';
import { startable } from '../dist/supervisor-start.js';
import { addTask, askHuman, assertTakes, doneTask, handoffTask, listTasks, releaseTask, showTask, takeTask, updateTask } from '../dist/tasks.js';
import { toPlace, toPlaceText } from '../dist/level-gate.js';
import { wake } from '../dist/wake.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';

const MUST = 'tier-2/medium', WHY = 'The text says what, where and how it is proven', HOUR = 3_600_000;
const assistant = (f) => setRole(f.s, 'hassist', { kind: 'agent', provider: 'claude', model: NEW });
/** The setting that makes a task wait, with the orchestrator named. */
const required = (f, more = {}) => { assistant(f); setWorkspaceSettings(f.s, { orchestrator: 'lead', levels_required: true, ...more }); return f; };
/** A task as it is usually made: with no level at all. */
const plain = (f, title = 'Some work', more = {}, as = 'opus-3') => f.as(as, () => addTask(f.s, { title, ...more })).id;
const give = (f, id, options, as = 'lead') => f.as(as, () => reassign(f.s, id, { version: f.s.task(id).version, reason: WHY, ...options }));
const change = (f, id, options, as) => f.as(as, () => updateTask(f.s, id, { version: f.s.task(id).version, ...options }));
const take = (f, id, as = 'opus-1') => f.as(as, () => takeTask(f.s, id));
const picked = (f) => pick(f.s, { ...ROOM, slots: 20 }).picked.map((p) => p.task);
const placed = (f) => toPlace(f.s).map((row) => `T${row.id}`);
const WAITS = /waits for its level: .* or a human gives it one \(sassato reassign T\d+ --must TIER\/EFFORT --reason TEXT --expect \d+\), and until then nobody is given it/;
const LEAVE = /Only lead or a human sets --must, --should, --needs and --effort: leave it out, the orchestrator sets it/;

test('level_setters: every way to set or change a level is refused to the others, and open to the named roles and a human', (t) => {
  const f = fixture(t); assistant(f); setWorkspaceSettings(f.s, { orchestrator: 'lead', level_setters: ['lead'] });
  const levels = [{ must: MUST }, { must: 'tier-1/high', should: `${NEW}/high` }, { needs: 'tier-2' }, { needs: 'opus' }, { effort: 'high' }];
  for (const as of ['opus-1', 'hassist']) for (const level of levels) assert.throws(() => plain(f, 'Work', level, as), LEAVE);
  const id = plain(f, 'Work', { body: 'What, where and how', category: 'docs', priority: 70 }, 'opus-1');
  assert.deepEqual(['needs', 'effort', 'must_effort', 'should_model'].map((key) => f.s.task(id)[key]), [null, null, null, null], 'made without them, as is usual');
  for (const level of [{ needs: 'tier-2' }, { needs: null }, { effort: 'high' }, { effort: null }]) assert.throws(() => change(f, id, level, 'opus-1'), LEAVE);
  change(f, id, { title: 'Work, said better' }, 'opus-1');
  for (const marks of [{ must: MUST }, { must: null }, { should: null }]) assert.throws(() => give(f, id, marks, 'hassist'), LEAVE);
  assert.equal(give(f, id, { priority: 60 }, 'hassist').priority, 60, 'what the human assistant else may change, it still may');
  assert.equal(f.s.task(id).must_effort, null);
  give(f, id, { must: MUST }); assert.equal(f.s.task(id).must_effort, 'medium');
  for (const as of ['lead', 'human']) for (const level of levels) plain(f, `Work of ${as}`, level, as);
  const by = f.run(['add', 'Work', '--needs', 'tier-2'], 'opus-1'); assert.equal(by.status, 3); assert.match(by.stderr, LEAVE);
  setWorkspaceSettings(f.s, { level_setters: [] }); plain(f, 'Work', { needs: 'tier-2' }, 'opus-1');
});

test('levels_required: a task without a MUST is given out by no pick, offer, list, start or take, and by all of them once it has one', (t) => {
  const f = fixture(t), id = plain(f); assistant(f); setWorkspaceSettings(f.s, { orchestrator: 'lead' });
  assert.equal(offeredTask(f.s, 'opus-1', ROOM), id, 'off: it is offered'); required(f); assert.equal(offeredTask(f.s, 'opus-1', ROOM), undefined);
  const tier = f.task('Only a tier, which is no MUST'), ready = plain(f, 'Ready', { must: MUST }, 'lead');
  assert.deepEqual(picked(f), [ready]);
  assert.match(renderPick(pick(f.s, { ...ROOM, slots: 20 })), new RegExp(`${id}, ${tier} wait for their level \\(sassato tasks --no-level\\)`));
  for (const as of ['opus-1', 'sol-1', 'lead']) assert.throws(() => take(f, id, as), WAITS);
  assert.throws(() => take(f, tier), WAITS); assert.equal(f.s.task(id).status, 'open');
  const listed = (as) => f.as(as, () => listTasks(f.s, { available: true })).map((row) => row.id);
  assert.deepEqual(listed('opus-1'), [ready]); assert.deepEqual(listed('human').sort(), [id, tier, ready].sort());
  assert.deepEqual(f.as('opus-1', () => listTasks(f.s, { noLevel: true })).map((row) => row.id), [id, tier]);
  const brief = f.as('opus-1', () => context(f.s, { brief: true })); assert.deepEqual(brief.sections.available.map((row) => row.id), [ready]);
  assert.equal(showTask(f.s, id).waits, 'waits for its level'); assert.ok(!('waits' in showTask(f.s, ready)));
  give(f, id, { must: MUST });
  assert.deepEqual(picked(f), [id, ready]); assert.ok(listed('opus-1').includes(id)); assert.equal(assertTakes(f.s, f.s.task(id), 'opus-1').action, 'claimed');
});

test('levels_required: the supervisor starts nobody on it, by the setting, at a finish or by a person\'s command', (t) => {
  const f = required(moved(t, `${NEW}=2`, ['opus-1'])), id = plain(f);
  assert.deepEqual([...f.round()], []); assert.deepEqual(f.waits(), []);
  const named = plain(f, 'Named', { forRole: 'opus-1' }); assert.deepEqual([...f.round()], []);
  const why = (task) => { let said; f.as('human', () => startable(f.s, 'opus-2', task, undefined, true, (condition, verify) => { if (condition === 'task') try { verify(); } catch (error) { said = error.message; } })); return said; };
  const owned = plain(f, 'Owned', { owner: 'opus-2' }); assert.match(why(owned), WAITS);
  give(f, owned, { must: MUST }); assert.equal(why(owned), undefined);
  give(f, named, { must: MUST }); assert.deepEqual([...f.round()], [`${named} opus-1 ${NEW}`]);
  assert.equal(f.s.task(id).owner, null);
});

test('levels_required: work that came for a role does not hold up the next task it may start', (t) => {
  const f = required(fixture(t), { pick_start_roles: ['opus-1'] }), waiting = plain(f, 'Came without a level', { forRole: 'opus-1', priority: 80 }), ready = plain(f, 'Came with one', { forRole: 'opus-1', must: MUST }, 'lead');
  const got = f.as('lead', () => startNext(f.s, 'opus-1', f.checkout, ROOM));
  assert.equal(got.task, ready, got.reason); assert.equal(f.s.task(waiting).owner, null);
});

test('levels_required: what is not asked', (t) => {
  const f = required(fixture(t), { category_levels: { levels: { sassato: 'tier-1/high' }, except: [] } }), not = (id, as) => { assert.ok(!placed(f).includes(id), id); if (as) take(f, id, as); };
  not(plain(f, 'A read', { type: 'review' }), 'opus-1'); not(plain(f, 'A read', { category: 'review' }), 'opus-1');
  not(plain(f, 'Feedback (workflow): a word', { owner: 'opus-1' }), 'opus-1');
  not(plain(f, 'A person\'s own', { humanOnly: true })); not(plain(f, 'For a person', { forRole: 'human' }));
  not(plain(f, 'For the assistant', { forRole: 'hassist' }), 'hassist'); not(plain(f, 'The orchestrator\'s own', { forRole: 'lead' }), 'lead');
  const core = plain(f, 'Core', { category: 'sassato' }); not(core); assert.ok(picked(f).includes(core), 'its category gives it a level');
  const person = plain(f, 'Work a person takes'); assert.ok(placed(f).includes(person)); take(f, person, 'human');
  const asked = f.as('opus-2', () => addTask(f.s, { title: 'Which one', body: 'Which of the two?', owner: 'opus-2', forRole: 'opus-2' })).id;
  assert.ok(placed(f).includes(asked)); f.as('opus-2', () => askHuman(f.s, asked, { question: 'Which of the two?' })); f.s.run("UPDATE questions SET status='cancelled'"); f.s.run("UPDATE blockers SET status='resolved'"); f.s.run("UPDATE tasks SET status='open' WHERE id=?", Number(asked.slice(1)));
  not(asked, 'opus-2');
  const rule = f.as('opus-3', () => proposeRule(f.s, 'a-rule', 'The text of a rule')).task; assert.ok(!placed(f).includes(rule));
  const sorted = plain(f, 'Feedback (workflow): now it is work', { category: 'scripts' }); assert.throws(() => take(f, sorted), WAITS);
});

test('levels_required: who holds it already is not disturbed, whoever it is handed to; a released one waits', (t) => {
  const f = fixture(t), held = plain(f, 'Held'), lapsed = plain(f, 'Held, its time ran out'), handed = plain(f, 'Handed on'), back = plain(f, 'Given back');
  for (const id of [held, lapsed, handed, back]) take(f, id);
  f.s.run("UPDATE tasks SET lease_until='2020-01-01T00:00:00.000Z' WHERE id=?", Number(lapsed.slice(1)));
  required(f);
  assert.equal(take(f, lapsed).status, 'doing'); f.as('opus-1', () => doneTask(f.s, held));
  f.as('opus-1', () => handoffTask(f.s, handed, 'opus-2', 'Half of it is built')); assert.ok(!placed(f).includes(handed)); assert.equal(take(f, handed, 'opus-2').owner, 'opus-2');
  f.as('opus-1', () => releaseTask(f.s, back, 'Something else goes first')); assert.deepEqual(placed(f), [back]); assert.throws(() => take(f, back), WAITS);
  // Given by name to somebody who never took it is not holding it.
  const named = plain(f, 'Assigned', { owner: 'opus-1' }); assert.throws(() => take(f, named), WAITS);
});

test('levels_required: one that waits is not made a review or a feedback note by those who may not level it', (t) => {
  const f = required(fixture(t), { level_setters: ['lead'] }), id = plain(f, 'Work', {}, 'opus-1'), no = /only lead or a human makes it a review or a feedback note/;
  for (const way of [{ type: 'review' }, { category: 'review' }, { title: 'Feedback: some work' }]) assert.throws(() => change(f, id, way, 'opus-1'), no);
  change(f, id, { category: 'docs', priority: 60 }, 'opus-1'); change(f, id, { forRole: 'hassist' }, 'opus-1'); change(f, id, { forRole: null }, 'hassist'); assert.deepEqual(placed(f), [id]);
  const own = plain(f, 'The orchestrator\'s', {}, 'lead'); assert.deepEqual(placed(f), [id, own]); change(f, own, { type: 'review' }, 'lead'); change(f, id, { type: 'review' }, 'human'); assert.deepEqual(placed(f), []);
});

test('the orchestrator\'s brief and wake show the five of highest priority, and nobody else\'s do', async (t) => {
  const f = required(fixture(t)), ids = [10, 80, 50, 70, 30, 60].map((priority) => plain(f, `Work of priority ${priority}`, { priority })), order = [1, 3, 5, 2, 4].map((n) => ids[n]);
  const blocked = plain(f, 'Waits for another', { priority: 85 }); f.s.run('INSERT INTO dependencies(workspace_id,task_id,depends_on) VALUES(?,?,?)', f.s.ws, Number(blocked.slice(1)), Number(ids[0].slice(1)));
  const shown = (text) => [...text.matchAll(/^ {0,2}(T\d+) \(version \d+, priority \d+\): /gm)].map((m) => m[1]);
  const brief = (as) => f.as(as, () => renderContext(context(f.s, { brief: true })));
  assert.match(brief('lead'), /^To place: 6\. Nobody is given them before they have a level: sassato reassign T1 --must TIER\/EFFORT --reason TEXT --expect VERSION$/m);
  assert.deepEqual(shown(brief('lead')), order); assert.match(brief('lead'), /and 1 more: sassato tasks --no-level/);
  for (const as of ['opus-1', 'hassist', 'human']) assert.doesNotMatch(brief(as), /To place/);
  const latest = f.s.get('SELECT max(id) n FROM events').n, woken = async (role) => { const before = f.s.actor; f.s.actor = role; try { return (await wake(f.s, { stopFile: join(f.dir, 'STOP'), timeout: 1, settle: 1, settleMax: 1 })).text; } finally { f.s.actor = before; } };
  for (const role of ['lead', 'opus-2']) f.as(role, () => saveNotificationProgress(f.s, { cursor: latest, expected_version: 0 }));
  assert.deepEqual(shown(await woken('lead')), order); assert.doesNotMatch(await woken('opus-2'), /To place/);
  assert.equal(f.run(['tasks', '--no-level', '--json'], 'lead').stdout.match(/"id": ?"T\d+"/g).length, 6);
  for (const id of ids) give(f, id, { must: MUST }); assert.equal(toPlaceText(f.s, 'lead'), undefined); assert.doesNotMatch(brief('lead'), /To place/);
});

test('the orchestrator is told once of those of priority 50 or more that have waited an hour', (t) => {
  const f = fixture(t); assistant(f); setWorkspaceSettings(f.s, { orchestrator: 'lead', nudge_escalate: 'hassist' });
  const high = plain(f, 'Waits long', { priority: 50 }), low = plain(f, 'Waits long too', { priority: 49 });
  f.s.run('UPDATE tasks SET created_at=?', new Date(Date.now() - 9 * HOUR).toISOString());
  const mail = () => f.as('lead', () => inbox(f.s, { peek: true })).filter((m) => /Waiting for a level/.test(m.body)), look = (after, as = 'opus-3') => f.as(as, () => tellStalls(f.s, Date.now() + after));
  look(0); assert.equal(mail().length, 0, 'the setting is off');
  setWorkspaceSettings(f.s, { levels_required: true });
  look(0.9 * HOUR); assert.equal(mail().length, 0, 'an hour from when it was switched on');
  look(1.1 * HOUR, 'lead'); assert.equal(mail().length, 0, 'its own waiter leaves it to another');
  look(1.1 * HOUR); assert.equal(mail().length, 1); assert.match(mail()[0].body, new RegExp(`^Waiting for a level for more than an hour \\(1\\).*\\n  ${high} \\(version`)); assert.ok(!mail()[0].body.includes(`${low} (`));
  look(3 * HOUR); look(30 * HOUR); assert.equal(mail().length, 1, 'once');
  const more = plain(f, 'Waits as well', { priority: 80 }); look(32 * HOUR); assert.equal(mail().length, 2); assert.ok(mail().some((m) => m.body.includes(`${more} (`) && !m.body.includes(`${high} (`)));
  plain(f, 'And this', { priority: 80 }); requestStop(f.s, ['lead']); look(34 * HOUR); assert.equal(mail().length, 2, 'nothing in a STOP');
});

test('a level wakes the one the task is for, and its time of waiting starts then', async (t) => {
  const f = required(fixture(t)), id = plain(f, 'For one', { forRole: 'opus-1' }), stopFile = join(f.dir, 'STOP');
  const since = () => f.s.get('SELECT max(id) n FROM events').n, woken = async (from) => { const before = f.s.actor; f.s.actor = 'opus-1'; try { return await waitForWork(f.s, { since: from, timeout: 1, settle: 0, settleMax: 1, stopFile }); } finally { f.s.actor = before; } };
  const first = since(); change(f, id, { priority: 20 }, 'opus-3'); assert.equal((await woken(first)).reason, 'timeout');
  const second = since(); give(f, id, { must: MUST }); const got = await woken(second);
  assert.ok(JSON.stringify(got).includes('task-assigned') && JSON.stringify(got).includes(id), JSON.stringify(got));
  const third = since(); give(f, id, { priority: 30 }); assert.equal((await woken(third)).reason, 'timeout', 'another reassignment wakes nobody, as before');
});

test('both off: the fingerprint, the lists, the pick and the wake are those of the build before', (t) => {
  const f = fixture(t); assistant(f); setWorkspaceSettings(f.s, { orchestrator: 'lead' });
  const id = plain(f, 'Work', { priority: 80 }), print = () => installReplayConfiguration(f.s).configurationFingerprint, all = () => JSON.stringify([print(), pick(f.s, { ...ROOM, slots: 20 }), f.as('opus-1', () => listTasks(f.s, { available: true })), showTask(f.s, id).waits, toPlaceText(f.s, 'lead'), placed(f)]);
  const before = all(); assert.ok(!before.includes('level'), before); assert.ok(picked(f).includes(id));
  assert.ok(!('level_setters' in workspaceSettings(f.s)) && !('levels_required' in workspaceSettings(f.s)));
  for (const patch of [{ level_setters: ['lead'] }, { levels_required: true }]) assert.throws(() => f.as('lead', () => setWorkspaceSettings(f.s, patch)), /human/i);
  for (const patch of [{ level_setters: ['human'] }, { level_setters: ['lead', 'lead'] }, { level_setters: ['nobody'] }, { levels_required: 'yes' }]) assert.throws(() => setWorkspaceSettings(f.s, patch));
  assert.equal(f.run(['workspace', 'set', '--level-setters', 'lead', '--levels-required', 'on']).status, 0);
  assert.deepEqual([workspaceSettings(f.s).level_setters, workspaceSettings(f.s).levels_required], [['lead'], true]); assert.notEqual(print(), JSON.parse(before)[0]); assert.deepEqual(picked(f), []);
  assert.notEqual(f.run(['workspace', 'set', '--levels-required', 'yes']).status, 0);
  assert.equal(f.run(['workspace', 'set', '--level-setters', 'none', '--levels-required', 'off']).status, 0);
  assert.equal(all(), before); assert.equal(take(f, id).owner, 'opus-1');
});
