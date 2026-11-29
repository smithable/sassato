import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, acknowledge } from '../dist/coordination.js';
import { addTask, takeTask, noteTask, doneTask, reopenTask, askHuman, answerQuestion } from '../dist/tasks.js';
import { setFact } from '../dist/coordination.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { askChecks, explain, listChecks, renderChecks } from '../dist/checks.js';
import { findStalls } from '../dist/stalls.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { saveNotificationProgress } from '../dist/notification-progress.js';
import { wake } from '../dist/wake.js';
import { ownChangesSince } from '../dist/checkpoints.js';
import { OWN_WRITE } from '../dist/mail-wait.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE;

// Virtual time, as in the nudge's tests: Date is mocked, so stored event times and the checks' clock move together.
function fixture(t, { on = true } = {}) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-checks-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => {
    const before = s.actor; s.actor = role;
    let result;
    try { result = fn(); } catch (error) { s.actor = before; throw error; }
    if (result instanceof Promise) return result.finally(() => { s.actor = before; });
    s.actor = before; return result;
  };
  const later = (ms) => mock.timers.tick(ms);
  const turnOn = () => { setWorkspaceSettings(s, { checks: true }); later(MINUTE); };
  if (on) turnOn();
  // A waiter armed and never ended: the role counts as waiting from here.
  const running = (role) => as(role, () => s.tx(() => s.event('waiter', role, 'armed', { since: 0 })));
  const asks = (role) => as(role, () => askChecks(s, Date.now()));
  const events = () => s.all("SELECT entity_id,action,detail FROM events WHERE workspace_id=? AND entity='check' ORDER BY id", s.ws);
  const held = (role, title = 'Held') => as(role, () => takeTask(s, addTask(s, { title }).id).id);
  const finished = (role, note, options) => {
    const id = held(role);
    return as(role, () => { if (note) noteTask(s, id, note); doneTask(s, id, options); return id; });
  };
  return { s, dir, as, later, turnOn, running, asks, events, held, finished };
}
const seen = (asks) => asks.map((ask) => ask.seen);

test('off until a human turns it on, and only records made after that are looked at', (t) => {
  const f = fixture(t, { on: false });
  assert.equal(workspaceSettings(f.s).checks, false);
  f.finished('b', 'looked at it');
  assert.deepEqual(f.asks('b'), []);
  assert.deepEqual(f.events(), []);
  assert.throws(() => f.as('b', () => setWorkspaceSettings(f.s, { checks: true })), /human/);
  f.later(MINUTE);
  f.turnOn();
  assert.deepEqual(f.asks('b'), [], 'closed before the checks were on');
  const after = f.finished('b', 'read it, nothing to do');
  assert.deepEqual(seen(f.asks('b')), [`${after} done, its last note names no result`]);
});

test('done with no result: a note or reference that names one is enough, and a human is never asked', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { pull_repositories: { '#': 'owner/app' } });
  f.finished('b', 'merged as https://github.com/owner/app/pull/7');
  f.finished('b', 'led to T1 and the rest');
  f.finished('b', 'pull request #12 is on main');
  f.finished('b', 'on main at 4f3d18f87c34');
  f.finished('b', 'asked as H3');
  f.as('b', () => setFact(f.s, 'api.limit', { body: 'ten', source: 'x' }));
  f.finished('b', 'recorded in api.limit.');
  const lesson = f.as('b', () => takeTask(f.s, addTask(f.s, { title: 'Feedback: slow' }).id).id);
  f.as('b', () => { noteTask(f.s, lesson, 'a lesson'); doneTask(f.s, lesson); });
  f.finished('b', 'nothing named', { ref: 'a1b2c3d' });
  const own = f.held('b');
  f.as('b', () => { noteTask(f.s, own, `${own} is finished`); doneTask(f.s, own); });
  assert.deepEqual(seen(f.asks('b')), [`${own} done, its last note names no result`], 'its own number is no result');
  const closed = f.held('b');
  doneTask(f.s, closed);
  assert.deepEqual(f.asks('human'), [], 'closed by a human');
  assert.equal(f.asks('b').length, 0);
});

test('a task closed twice is one item, and an answered item takes no second answer', (t) => {
  const f = fixture(t);
  const id = f.finished('b', 'looked at it');
  reopenTask(f.s, id, 'again');
  f.as('b', () => { takeTask(f.s, id); doneTask(f.s, id); });
  const asks = f.asks('b');
  assert.equal(asks.length, 1);
  f.as('b', () => explain(f.s, asks[0].event, 'nothing to do'));
  assert.throws(() => explain(f.s, asks[0].event, 'something else'), /answered already/);
});

test('an owner asked once that stops waking is named after twice the stall time', (t) => {
  const f = fixture(t);
  f.running('b');
  const id = f.held('b');
  const stalled = () => findStalls(f.s, Date.now()).some((stall) => stall.key === id);
  f.later(4 * HOUR + 2 * MINUTE);
  f.asks('b');
  f.as('b', () => f.s.tx(() => f.s.event('waiter', 'b', 'ended', {})));
  assert.equal(stalled(), false);
  f.later(4 * HOUR);
  assert.equal(stalled(), true);
});

test('turning the checks off and on again forgets the answers given before', (t) => {
  const f = fixture(t);
  f.running('b');
  const id = f.held('b');
  f.later(4 * HOUR + 2 * MINUTE);
  const quiet = () => f.asks('b').filter((ask) => ask.seen.includes('no write on it'));
  const [first] = quiet();
  f.as('b', () => explain(f.s, first.event, 'a long run'));
  setWorkspaceSettings(f.s, { checks: false });
  f.turnOn();
  f.later(4 * HOUR + 2 * MINUTE);
  const again = quiet();
  assert.equal(again.length, 1);
  assert.throws(() => f.as('b', () => explain(f.s, first.event, 'late')), /before the checks were last turned on/);
  f.as('b', () => explain(f.s, again[0].event, 'still running'));
});

test('an ask is made once, again one interval later as missed, and never a third time', (t) => {
  const f = fixture(t);
  f.running('b');
  f.finished('b', 'looked at it');
  const [first] = f.asks('b');
  assert.match(first.event, /^E\d+$/);
  assert.equal(first.rule, 'A finished task says what it led to.');
  assert.equal(first.again, false);
  assert.deepEqual(f.asks('b'), [], 'a second waiter right after gets nothing');
  f.later(14 * MINUTE);
  assert.deepEqual(f.asks('b'), []);
  f.later(2 * MINUTE);
  const [again] = f.asks('b');
  assert.equal(again.again, true);
  f.later(HOUR);
  assert.deepEqual(f.asks('b'), []);
  f.later(HOUR);
  assert.deepEqual(f.asks('b'), []);
  assert.deepEqual(f.events().map((event) => event.action), ['asked', 'missed', 'asked', 'missed']);
  const [row] = listChecks(f.s);
  assert.equal(row.state, 'missed');
  assert.deepEqual(row.asks, [first.event, again.event]);
  assert.match(renderChecks([row]), /· b · missed ·/);
});

test('an answer closes the item; a fixed one clears without an answer', (t) => {
  const f = fixture(t);
  f.running('b');
  f.finished('b', 'looked at it');
  const second = f.finished('b', 'looked at it too');
  const [one, two] = f.asks('b');
  assert.throws(() => f.as('c', () => explain(f.s, one.event, 'not mine')), /was asked of b/);
  assert.throws(() => f.as('b', () => explain(f.s, 'E999999', 'x')), /not an ask/);
  assert.throws(() => f.as('b', () => explain(f.s, one.event, 'x'.repeat(501))));
  f.as('b', () => explain(f.s, one.event, 'nothing was there to do'));
  f.as('b', () => noteTask(f.s, second, 'result: see T1'));
  f.later(HOUR);
  assert.deepEqual(f.asks('b'), []);
  const rows = listChecks(f.s, { role: 'b' });
  assert.deepEqual(rows.map((row) => row.state), ['explained', 'cleared']);
  assert.equal(rows[0].why, 'nothing was there to do');
  assert.equal(two.again, false);
  assert.deepEqual(listChecks(f.s, { since: '2026-11-23' }), []);
});

test('nothing is asked inside quiet hours, or after the checks are turned off', (t) => {
  const f = fixture(t);
  f.finished('b', 'looked at it');
  setWorkspaceSettings(f.s, { quiet_hours: { from: '10:00', to: '12:00', zone: 'UTC' } });
  assert.deepEqual(f.asks('b'), []);
  f.later(2 * HOUR);
  setWorkspaceSettings(f.s, { checks: false });
  assert.deepEqual(f.asks('b'), []);
  f.turnOn();
  assert.deepEqual(f.asks('b'), [], 'what was closed before the checks were turned on again is not looked at');
});

test('a held, quiet task asks its owner first; the stall mail names it only after the ask is missed', (t) => {
  const f = fixture(t);
  f.running('b');
  const id = f.held('b');
  const stalled = () => findStalls(f.s, Date.now()).some((stall) => stall.key === id);
  f.later(3 * HOUR);
  assert.ok(!f.asks('b').some((ask) => ask.seen.startsWith(`${id} doing`)));
  f.later(HOUR + 2 * MINUTE);
  assert.equal(stalled(), false, 'not named before the owner has been asked');
  assert.ok(seen(f.asks('b')).includes(`${id} doing, no write on it for 4 h`));
  assert.equal(stalled(), false);
  f.later(16 * MINUTE);
  f.asks('b');
  assert.equal(stalled(), true, 'missed');
});

test('an explained quiet task is not named; with no wake to carry the ask it is named after twice the time', (t) => {
  const f = fixture(t);
  f.running('b');
  f.running('c');
  const answered = f.held('b'), unasked = f.held('c');
  const stalled = (id) => findStalls(f.s, Date.now()).some((stall) => stall.key === id);
  f.later(4 * HOUR + 2 * MINUTE);
  const ask = f.asks('b').find((entry) => entry.seen.startsWith(`${answered} doing`));
  f.as('b', () => explain(f.s, ask.event, 'a long job runs'));
  assert.equal(stalled(unasked), false);
  f.later(4 * HOUR);
  assert.equal(stalled(answered), false);
  assert.equal(stalled(unasked), true);
});

test('with the checks off the stall look names a quiet task at the stall time', (t) => {
  const f = fixture(t, { on: false });
  f.running('b');
  const id = f.held('b');
  f.later(4 * HOUR + 2 * MINUTE);
  assert.ok(findStalls(f.s, Date.now()).some((stall) => stall.key === id));
});

test('no checkpoint: asked after an hour of work while holding, not for time spent waiting, cleared by one', (t) => {
  const f = fixture(t);
  f.running('b');
  const id = f.held('b');
  const checkpoint = () => seen(f.asks('b')).filter((line) => line.includes('checkpoint'));
  const work = (minutes) => { for (let i = 0; i < minutes; i += 10) { f.as('b', () => noteTask(f.s, id, 'step')); f.later(10 * MINUTE); } };
  f.later(3 * HOUR);
  assert.deepEqual(checkpoint(), [], 'waiting is not work');
  work(30);
  assert.deepEqual(checkpoint(), []);
  work(30);
  assert.deepEqual(checkpoint(), [`holding ${id}, no checkpoint for an hour of work`]);
  f.as('b', () => saveCheckpoint(f.s, { current: 'x', next: 'y', notes: 'n', expected_version: 0 }));
  work(20);
  assert.deepEqual(checkpoint(), []);
  assert.equal(listChecks(f.s).find((row) => row.seen.includes('checkpoint')).state, 'cleared');
  work(60);
  assert.equal(checkpoint().length, 1, 'a new hour without one is a new item');
});

test('no checkpoint: closing the longest-held task after a checkpoint keeps the same item', (t) => {
  const f = fixture(t);
  f.running('b');
  const first = f.held('b');
  f.later(MINUTE);
  const second = f.held('b');
  f.later(MINUTE);
  f.as('b', () => saveCheckpoint(f.s, { current: 'x', next: 'y', notes: 'n', expected_version: 0 }));
  const work = (id) => { for (let i = 0; i < 70; i += 10) { f.as('b', () => noteTask(f.s, id, 'step')); f.later(10 * MINUTE); } };
  work(first);
  const ask = f.asks('b').find((one) => one.seen.includes('checkpoint'));
  f.as('b', () => { explain(f.s, ask.event, 'nothing to save'); doneTask(f.s, first, { ref: 'T9' }); });
  work(second);
  assert.deepEqual(seen(f.asks('b')).filter((line) => line.includes('checkpoint')), []);
});

test('an ask made near the end of its week is still repeated; an older record is not first asked about', (t) => {
  const f = fixture(t);
  f.running('b');
  const late = f.finished('b', 'read it');
  const unseen = f.finished('a', 'read it');
  f.later(7 * 24 * HOUR - MINUTE);
  assert.equal(f.asks('b').length, 1);
  f.later(20 * MINUTE);
  const again = f.asks('b');
  assert.deepEqual(seen(again), [`${late} done, its last note names no result`]);
  assert.equal(again[0].again, true);
  assert.deepEqual(f.asks('a'), [], unseen);
});

test('mail unanswered: urgent after one nudge interval, needs-reply after the stall time', (t) => {
  const f = fixture(t);
  f.running('b');
  const urgent = f.as('a', () => send(f.s, ['b'], 'urgent', { urgent: true })).id;
  f.as('a', () => send(f.s, ['b'], 'a question', { needsReply: true }));
  f.as('a', () => send(f.s, ['b'], 'ordinary'));
  assert.deepEqual(f.asks('b'), []);
  f.later(16 * MINUTE);
  assert.deepEqual(seen(f.asks('b')), [`${urgent} from a (urgent) not acknowledged`]);
  f.as('b', () => acknowledge(f.s, urgent));
  f.later(4 * HOUR);
  assert.match(seen(f.asks('b')).join(), /^M\d+ from a \(needs-reply\) not acknowledged$/);
});

test('a note says merged, naming a commit that no approved review on the task names', (t) => {
  const f = fixture(t);
  const id = f.held('b');
  f.as('b', () => noteTask(f.s, id, 'merged as 4f3d18f87c34'));
  assert.deepEqual(f.asks('b'), [], 'a task that went to no review');
  f.as('a', () => f.s.tx(() => f.s.event('task', id, 'submitted', { note: 'please read' })));
  assert.deepEqual(f.asks('b'), [], 'the note came before the review');
  f.as('b', () => noteTask(f.s, id, 'merged as 4f3d18f87c34'));
  assert.equal(f.asks('b').length, 1);
  f.as('b', () => noteTask(f.s, id, 'not merged yet: CI runs'));
  f.as('b', () => noteTask(f.s, id, 'merged as https://github.com/owner/app/pull/7, no commit named'));
  assert.deepEqual(f.asks('b'), []);
  f.as('a', () => f.s.tx(() => f.s.event('task', id, 'review-approved', { note: 'read at 9c1d2e3' })));
  f.as('b', () => noteTask(f.s, id, 'merged, head 9c1d2e3f00aa'));
  assert.deepEqual(f.asks('b'), [], 'the approval names that head');
});

test('a wake carries the asks, and a quiet one with an ask is printed in full', async (t) => {
  const f = fixture(t);
  const clock = { now: () => Date.now(), monotonic: () => Date.now(), sleep: async (ms) => { mock.timers.tick(Math.max(ms, 1)); await new Promise(setImmediate); } };
  f.finished('b', 'looked at it');
  const cursor = Number(f.s.get('SELECT max(id) n FROM events WHERE workspace_id=?', f.s.ws).n);
  f.as('b', () => saveNotificationProgress(f.s, { cursor, expected_version: 0 }));
  const outcome = await f.as('b', () => wake(f.s, { timeout: 1, settle: 0, clock, stopFile: join(f.dir, 'stop') }));
  assert.match(outcome.text, /^Wake for b: 0 entries/);
  assert.match(outcome.text, /asks:\n  E\d+ · T\d+ done, its last note names no result · A finished task says what it led to\./);
  assert.match(outcome.text, /sassato explain E123 "why" --as b --workspace team/);
  assert.match(outcome.text, /re-arm in the same response: sassato wake/);
});

test('an answer is not a write of the role for its timers or its checkpoint', (t) => {
  const f = fixture(t);
  f.finished('b', 'looked at it');
  const [ask] = f.asks('b');
  const cursor = Number(f.s.get('SELECT max(id) n FROM events WHERE workspace_id=?', f.s.ws).n);
  f.as('b', () => explain(f.s, ask.event, 'nothing was there to do'));
  assert.equal(f.s.get(`SELECT count(*) n FROM events WHERE workspace_id=? AND actor='b' AND id>? AND ${OWN_WRITE}`, f.s.ws, cursor).n, 0);
  assert.equal(ownChangesSince(f.s, 'b', cursor).count, 0);
});

test('from the command line: a human turns the checks on, the role explains, anyone lists', (t) => {
  const f = fixture(t, { on: false });
  // The command line runs on the real clock, so the records are made on it too.
  mock.timers.reset();
  const run = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', join(f.dir, 'state.db'), ...args, '--workspace', 'team'],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, SASSATO_WORKSPACE: '', SASSATO_ROLE: '', SASSATO_DB: '' } });
  const ok = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result.stdout; };
  assert.notEqual(run('workspace', 'set', '--checks', 'on', '--as', 'b').status, 0);
  assert.notEqual(run('workspace', 'set', '--checks', 'maybe', '--as', 'human').status, 0);
  ok('workspace', 'set', '--checks', 'on', '--as', 'human');
  assert.match(ok('checks', '--as', 'b'), /No session check has asked anything/);
  f.finished('b', 'looked at it');
  const [ask] = f.asks('b');
  assert.notEqual(run('explain', ask.event, 'not mine', '--as', 'c').status, 0);
  assert.match(ok('explain', ask.event, 'nothing was there to do', '--as', 'b'), new RegExp(`Explained ${ask.event}`));
  assert.match(ok('checks', '--role', 'b', '--as', 'lead'), /· b · explained ·.*nothing was there to do/);
});

test('a finished task that holds a human answer is not asked for a result', (t) => {
  const f = fixture(t);
  const id = f.held('b');
  const question = f.as('b', () => askHuman(f.s, id, { question: 'Blue or green?', forRole: 'human' }));
  f.as('human', () => answerQuestion(f.s, question.id, 'Green'));
  f.as('b', () => { if (f.s.task(id).status !== 'doing') takeTask(f.s, id); doneTask(f.s, id); });
  assert.deepEqual(f.asks('b'), []);
});
