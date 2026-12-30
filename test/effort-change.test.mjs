// T6227: a live worker's effort is changed between two tasks, with inert providers only. No session, no provider, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, setRole } from '../dist/coordination.js';
import { addTask, releaseTask, submitTask, takeTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { placementCheck, roleClasses, snapshotOf } from '../dist/placement.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { effortRound, REST_MS } from '../dist/supervisor-effort.js';
import { askEffort, EFFORT_WAIT_MS, runningEffort, settleEffort } from '../dist/effort-change.js';
import { taskHeld } from '../dist/supervisor-workers.js';
import { workBlocker } from '../dist/supervisor-idle.js';
import { recordRan } from '../dist/model-ran.js';
import { fixtureCredentials, managedEffort } from './fixtures/managed-effort.mjs';
import { fixtureConfig } from './fixtures/team.mjs';

const OPUS = { provider: 'claude', model: 'claude-opus-5-6' }, SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' }, SOL = { provider: 'codex', model: 'gpt-6.2-sol' };

/** One live worker `w` running at `effort`, its role's default `role_effort`, and an adaptor that only writes down what it is asked. */
function live(t, { model = SONNET, effort = 'medium', role_effort = 'medium', roles = ['w'], version = '2.1.358 (Claude Code)' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'effort-change-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true, managedCredentials: fixtureCredentials });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  setRole(s, 'w', { kind: 'agent', ...model, reasoning_effort: role_effort });
  setSupervisorPolicy(s, { version: 1, controller_id: randomUUID(), controller_role: 'lead', worker_roles: ['w'], repository_ids: [], controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: 1 });
  const on = ['w'];
  setWorkspaceSettings(s, { supervised_roles: on, replace_roles: on, actuate_roles: on, real_roles: on, effort_roles: roles });
  const worker = managedEffort(s, dir, 'w', effort);
  s.run('UPDATE managed_workers SET external_id=?,context=? WHERE id=?', 'thread-1', JSON.stringify({ evidence_kind: 'supervised', task_id: 'T999', configuration: { ...model, version } }), worker.worker_id);
  const calls = [], log = [], state = { at: effort, refuse: undefined, waits: undefined, clear: () => {}, waiter: true };
  const adaptor = {
    waits: async () => state.waits,
    give: async (_target, change) => { calls.push(`${change.from}>${change.to}`); if (!state.refuse) state.at = state.lands ?? change.to; return state.refuse; },
    ...(model.provider === 'codex' ? { read: async () => state.at } : {}),
  };
  const as = (actor, fn) => { const before = s.actor; s.actor = actor; try { return fn(); } finally { s.actor = before; } };
  const mark = (state_) => as('w', () => s.event('session', 'w', state_, { role: 'w' }));
  const round = async (later = REST_MS + 1000) => {
    const before = s.actor; s.actor = 'lead';
    try { await effortRound(s, Date.now() + later, { log: (e) => log.push(e), clear: (role) => state.clear(role), adaptors: { [model.provider]: adaptor }, waiter: () => state.waiter }); } finally { s.actor = before; }
  };
  const take = (task, ran) => as('w', () => takeTask(s, task, { effort: ran }));
  const steps = () => s.all("SELECT action,detail FROM events WHERE workspace_id=? AND entity='supervisor-effort' ORDER BY id", s.ws).map((e) => e.action);
  const mails = () => s.all("SELECT m.body FROM receipts r JOIN messages m ON m.id=r.message_id WHERE r.workspace_id=? AND r.recipient='w' ORDER BY m.id", s.ws).map((m) => m.body);
  const waits = () => log.filter((e) => e.step === 'waiting').map((e) => e.reason);
  const task = (more = {}) => addTask(s, { title: 'Fixture work', ...more }).id;
  return { s, dir, worker, calls, log, state, as, mark, round, take, steps, mails, waits, task, level: () => snapshotOf(s, 'w').effort };
}
/** 4: not in a state for it, as every wait for a change is; 3: a placement rule. */
const refused = (fn, text, code = 4) => assert.throws(fn, (e) => { assert.equal(e.code, code); assert.match(e.message, text); return true; });

test('a task that asks for more raises the session once its turn has ended, and not before', async (t) => {
  const f = live(t), id = f.task({ effort: 'high' });
  f.mark('busy');
  refused(() => f.take(id, 'medium'), /T\d+ is not taken yet: it asks for high effort \(task T\d+\) and this session runs at medium.*conversation kept.*sassato take T\d+ again/s);
  assert.equal(f.s.task(id).status, 'open');
  assert.deepEqual(f.steps(), ['requested']);
  refused(() => f.take(id, 'medium'), /not taken yet/);
  assert.deepEqual(f.steps(), ['requested'], 'asked once');
  await f.round();
  assert.deepEqual(f.calls, []); assert.match(f.waits().at(-1), /turn has not ended/);
  f.mark('free');
  await f.round(0);
  assert.deepEqual(f.calls, [], 'its hooks may still run');
  await f.round();
  assert.deepEqual(f.calls, ['medium>high']);
  assert.equal(f.level(), 'medium', 'a higher level counts once the session shows it');
  assert.match(f.mails().at(-1), /changed from medium to high for T\d+.*conversation kept.*Run sassato take T\d+ now/s);
  await f.round();
  assert.equal(f.calls.length, 1); assert.equal(f.mails().length, 1);
  assert.equal(f.take(id, 'high').status, 'doing');
  assert.equal(f.level(), 'high');
  assert.deepEqual(f.steps(), ['requested', 'sent', 'told', 'level', 'changed']);
  const done = JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='supervisor-effort' AND action='changed'").detail);
  assert.deepEqual([done.from, done.to, done.why, done.task, done.source, done.generation], ['medium', 'high', 'task', id, `task ${id}`, 1]);
  assert.equal(JSON.parse(f.s.get("SELECT detail FROM events WHERE entity='task' AND action='claimed' ORDER BY id DESC LIMIT 1").detail).actor_model.effort, 'high');
  assert.deepEqual(runningEffort(f.s, 'w'), { effort: 'high', source: `task ${id}; it was medium` });
});

test('the next task with the role\'s own level brings it down again', async (t) => {
  const f = live(t, { effort: 'high' }), id = f.task();
  f.mark('busy'); refused(() => f.take(id, 'high'), /asks for medium effort \(role\) and this session runs at high/);
  f.mark('free'); await f.round();
  assert.deepEqual(f.calls, ['high>medium']);
  assert.equal(f.level(), 'medium', 'a lower level counts at once: the record is never above what runs');
  assert.equal(f.take(id, 'medium').status, 'doing');
});

test('nothing is changed in the middle of a task', async (t) => {
  const f = live(t), first = f.task(), next = f.task({ effort: 'high' });
  f.mark('busy'); f.take(first, 'medium');
  assert.equal(f.take(next, 'medium').status, 'doing', 'the second goes on at the level that runs');
  f.mark('free'); await f.round();
  assert.deepEqual([f.calls, f.steps()], [[], []]);
  // Asked for between two tasks, and a task taken before the supervisor looked: refused, at the latest after ten minutes.
  const g = live(t), wants = g.task({ effort: 'high' }), other = g.task();
  g.mark('busy'); refused(() => g.take(wants, 'medium'), /not taken yet/); g.take(other, 'medium'); g.mark('free');
  await g.round();
  assert.match(g.waits().at(-1), new RegExp(`in the middle of ${other}`));
  await g.round(EFFORT_WAIT_MS + 1000);
  assert.deepEqual([g.calls, g.steps()], [[], ['requested', 'kept', 'told']]);
  g.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(other.slice(1)));
  assert.equal(g.take(wants, 'medium').status, 'doing', 'answered once: it goes on at the level that runs');
  assert.match(g.mails().at(-1), /stays at medium.*not at rest within ten minutes/s);
});

test('a turn that goes on after its end mark, a missing waiter, a STOP, a lock and a job each hold the change', async (t) => {
  const f = live(t), id = f.task({ effort: 'high' });
  f.mark('busy'); f.mark('free'); // a hook held this turn open: it goes on without a new mark
  refused(() => f.take(id, 'medium'), /not taken yet/);
  await f.round(); assert.match(f.waits().at(-1), /turn has not ended/);
  f.mark('free'); f.as('w', () => addTask(f.s, { title: 'Written after the mark' }));
  await f.round(); assert.match(f.waits().at(-1), /still writes/);
  f.mark('busy'); f.mark('free'); f.state.waiter = false;
  await f.round(); assert.match(f.waits().at(-1), /no waiter/);
  f.state.waiter = true; f.state.clear = () => { throw new Error('Protected lock(s) held: merge'); };
  await f.round(); assert.match(f.waits().at(-1), /lock/);
  f.state.clear = () => {}; f.state.waits = 'its prompt is not empty';
  await f.round(); assert.match(f.waits().at(-1), /prompt is not empty/);
  f.state.waits = undefined;
  const stop = f.as('human', () => requestStop(f.s, ['w'], 'fixture stop')), looks = f.log.length;
  await f.round();
  assert.ok(stop); assert.equal(f.log.length, looks, 'a STOP: not even a look');
  assert.deepEqual([f.calls, f.steps()], [[], ['requested']]);
});

test('meanwhile no other worker is started for the task and this one is not asked to finish', async (t) => {
  const f = live(t), id = f.task({ effort: 'high' }), row = () => f.s.task(id), w = () => f.s.get("SELECT * FROM managed_workers WHERE role='w'");
  assert.equal(taskHeld(f.s, row(), Date.now()), undefined);
  f.mark('busy'); refused(() => f.take(id, 'medium'), /not taken yet/);
  assert.match(f.as('lead', () => taskHeld(f.s, row(), Date.now())), /w takes it once its effort is changed/);
  assert.match(workBlocker(f.s, { ...w(), context: JSON.stringify({ evidence_kind: 'supervised', read: true }) }), new RegExp(`waits for another effort to take ${id}`));
  assert.equal(f.as('lead', () => taskHeld(f.s, row(), Date.now() + EFFORT_WAIT_MS + 1000)), undefined, 'ten minutes at most');
  // Another request between: the first is asked again, not left without an answer.
  const other = f.task({ effort: 'xhigh' });
  refused(() => f.take(other, 'medium'), /xhigh/); refused(() => f.take(id, 'medium'), /high effort/);
  assert.deepEqual(f.steps(), ['requested', 'requested', 'requested']);
  // Taken by somebody else before the change: said so, and nothing is changed.
  f.as('a', () => takeTask(f.s, id)); f.mark('free'); await f.round();
  assert.deepEqual(f.calls, []); assert.match(f.mails().at(-1), /is doing and not for you to take any more\. Your effort is still medium/);
});

test('a change that did not take leaves the record at what runs, and the take is judged by it', async (t) => {
  const f = live(t, { model: OPUS }), id = f.task({ needs: 'tier-1' });
  assert.ok(roleClasses(f.s, 'w').includes('tier-1'), 'offered what it can be raised for');
  assert.deepEqual(placementCheck(f.s, { act: 'take', role: 'w', task: f.s.task(id) }).filter((x) => x.level === 'refuse'), []);
  const given = f.as('lead', () => f.task({ needs: 'tier-1', forRole: 'w' })); assert.equal(f.s.task(given).for_role, 'w', 'it can be given what it can be raised for');
  f.mark('busy'); refused(() => f.take(id, 'medium'), /asks for high effort \(Opus tier-1\)/);
  f.mark('free'); await f.round();
  refused(() => f.take(id, 'medium'), /tier-1/i, 3);
  assert.equal(f.s.task(id).status, 'open');
  assert.equal(f.level(), 'medium');
  assert.deepEqual(f.steps(), ['requested', 'sent', 'told', 'kept']);
  // Refused by the provider: the same, and said in the mail.
  const g = live(t, { model: OPUS }), other = g.task({ needs: 'tier-1' });
  g.state.refuse = 'its prompt is not empty';
  g.mark('busy'); refused(() => g.take(other, 'medium'), /not taken yet/); g.mark('free'); await g.round();
  assert.match(g.mails().at(-1), /stays at medium.*prompt is not empty.*left to another worker/s);
  refused(() => g.take(other, 'medium'), /tier-1/i, 3);
  // A session found lower than it was: the record goes down to it, never up by the session's own word.
  const h = live(t, { effort: 'high', role_effort: 'high' }), top = h.task({ effort: 'xhigh' });
  h.mark('busy'); refused(() => h.take(top, 'high'), /xhigh/); h.mark('free'); await h.round();
  h.as('w', () => settleEffort(h.s, 'w', 'low')); assert.equal(h.level(), 'low');
  h.as('w', () => settleEffort(h.s, 'w', 'max')); assert.equal(h.level(), 'low');
});

test('a role outside effort_roles, a model that would read its conversation again and an old Claude Code are left as before', (t) => {
  for (const [options, tier] of [[{ roles: [] }], [{ model: { provider: 'claude', model: 'claude-sonnet-4-6' } }], [{ version: '2.1.300 (Claude Code)' }]]) {
    const f = live(t, options), id = f.task({ effort: 'high' });
    assert.equal(f.take(id, 'medium').status, 'doing', JSON.stringify([options, tier])); assert.deepEqual(f.steps(), []);
  }
  const f = live(t, { model: OPUS, roles: [] }), id = f.task({ needs: 'tier-1' });
  assert.throws(() => f.as('lead', () => f.task({ needs: 'tier-1', forRole: 'w' })), /tier-1/);
  assert.ok(!roleClasses(f.s, 'w').includes('tier-1')); refused(() => f.take(id, 'medium'), /tier-1/i, 3);
});

test('a task it still holds in review is not left below what it asks for', async (t) => {
  const f = live(t, { effort: 'high' }), held = f.task({ effort: 'high' }), next = f.task();
  f.take(held, 'high'); f.as('w', () => submitTask(f.s, held, 'Ready', ['a']));
  assert.equal(f.take(next, 'high').status, 'doing', 'an answer would send it back with no take');
  assert.deepEqual(f.steps(), []);
});

test('Codex: the app server says what it runs at, before and after', async (t) => {
  const f = live(t, { model: SOL }), id = f.task({ effort: 'high' });
  refused(() => f.take(id), /asks for high effort/);
  f.state.waits = 'its conversation is active'; await f.round();
  assert.deepEqual(f.calls, []); f.state.waits = undefined;
  await f.round();
  assert.deepEqual([f.calls, f.level()], [['medium>high'], 'high']);
  assert.deepEqual(f.steps(), ['requested', 'sent', 'level', 'changed', 'told']);
  assert.equal(f.take(id).status, 'doing');
  // A supervisor that stopped between the update and its record finds out, and tells once.
  const g = live(t, { model: SOL }), other = g.task({ effort: 'high' });
  refused(() => g.take(other), /not taken yet/);
  g.as('lead', () => g.s.event('supervisor-effort', 'w', 'sent', { ...g.worker, why: 'task', task: other, from: 'medium', to: 'high', source: 'fixture' }));
  g.state.at = 'high'; await g.round(); await g.round();
  assert.deepEqual([g.calls, g.level(), g.mails().length], [[], 'high', 1]);
});

const reading = (s, used, at = Date.now(), provider = 'claude') => {
  const one = { provider, window: 'weekly', used_percent: used, resets_at: Math.floor(Date.now() / 1000) + 86_400, read_at: new Date(at).toISOString(), source: 'fixture' };
  keepUsageSample(s, { provider, at, windows: { short: one, weekly: one } }, Date.now());
  return one;
};
test('while usage runs out an idle session at its role\'s own level goes to medium, and back afterwards', async (t) => {
  const f = live(t, { effort: 'high', role_effort: 'high' });
  const warn = (on, used) => { const one = reading(f.s, used); f.as('lead', () => f.s.event('usage-pace', 'claude', on ? 'warned' : 'cleared', on ? { window: 'weekly', reset: one.resets_at * 1000, runsOut: 0, text: 'fixture' } : {})); };
  warn(true, 80); f.mark('busy'); f.mark('free');
  await f.round(); assert.deepEqual(f.calls, [], 'off until a human turns it on');
  f.as('human', () => setWorkspaceSettings(f.s, { effort_saving: ['claude'] }));
  await f.round(); await f.round();
  assert.deepEqual([f.calls, f.level(), f.mails()], [['high>medium'], 'medium', []], 'an idle session is not woken for it');
  // A role's own level waits; a task's own, and a tier, do not.
  const plain = f.task(), wants = f.task({ effort: 'high' });
  f.mark('busy'); refused(() => f.take(wants, 'medium'), /asks for high effort \(task/);
  assert.equal(f.take(plain, 'medium').status, 'doing');
  f.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(plain.slice(1)));
  f.mark('free'); await f.round(); // the asked change comes first, and there is no task in hand
  assert.deepEqual(f.calls, ['high>medium', 'medium>high']);
  const g = live(t, { effort: 'high', role_effort: 'high' });
  g.as('human', () => setWorkspaceSettings(g.s, { effort_saving: ['claude'] }));
  const say = (on) => { const one = reading(g.s, 80); g.as('lead', () => g.s.event('usage-pace', 'claude', on ? 'warned' : 'cleared', on ? { window: 'weekly', reset: one.resets_at * 1000, runsOut: 0, text: 'fixture' } : {})); };
  say(true); g.mark('busy'); g.mark('free'); await g.round(); say(false); await g.round();
  assert.deepEqual([g.calls, g.steps().filter((x) => x === 'sent').length], [['high>medium'], 1], 'its last change is settled first');
  g.as('w', () => settleEffort(g.s, 'w', 'medium')); await g.round();
  assert.deepEqual(g.calls, ['high>medium', 'medium>high']);
});

test('an old reading of usage changes nothing', async (t) => {
  const f = live(t, { effort: 'high', role_effort: 'high' });
  f.as('human', () => setWorkspaceSettings(f.s, { effort_saving: ['claude'] }));
  const one = reading(f.s, 80, Date.now() - 3 * 3_600_000);
  f.as('lead', () => f.s.event('usage-pace', 'claude', 'warned', { window: 'weekly', reset: one.resets_at * 1000, runsOut: 0, text: 'fixture' }));
  f.mark('busy'); f.mark('free'); await f.round();
  assert.deepEqual(f.calls, []);
});

test('the settings are a human\'s, a subset of real_roles, and empty by default', (t) => {
  const f = live(t, { roles: [] });
  assert.equal(workspaceSettings(f.s).effort_roles, undefined); assert.equal(workspaceSettings(f.s).effort_saving, undefined);
  assert.throws(() => setWorkspaceSettings(f.s, { effort_roles: ['a'] }), /only roles in real_roles/);
  assert.throws(() => setWorkspaceSettings(f.s, { effort_saving: ['gemini'] }), /claude, codex or both/);
  f.s.actor = 'lead'; assert.throws(() => setWorkspaceSettings(f.s, { effort_roles: ['w'] }), (e) => e.code === 3);
});

test('a level the supervisor changed is what the turn-end hook is compared with', async (t) => {
  const f = live(t), id = f.task({ effort: 'high' }), env = { SASSATO_ASKED_MODEL: SONNET.model, SASSATO_ASKED_EFFORT: 'medium' };
  f.s.run("INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at) SELECT workspace_id,role,provider,external_id,pid,process_start,updated_at,updated_at FROM managed_workers WHERE role='w'");
  const hook = (level) => f.as('w', () => recordRan(f.s, JSON.stringify({ hook_event_name: 'Stop', session_id: 'thread-1', model: SONNET.model, effort: { level } }), env));
  assert.deepEqual(hook('medium').differs, []);
  f.mark('busy'); refused(() => f.take(id, 'medium'), /not taken yet/); f.mark('free'); await f.round();
  assert.deepEqual(hook('high').differs, []);
  assert.deepEqual(hook('low').differs, ['effort low, asked high']);
});

/** Usage is on course to run out, and a human lets idle sessions of the provider be lowered for it. */
const usage = (f, provider) => {
  f.as('human', () => setWorkspaceSettings(f.s, { effort_saving: [provider] }));
  const one = reading(f.s, 80, Date.now(), provider); f.as('lead', () => f.s.event('usage-pace', provider, 'warned', { window: 'weekly', reset: one.resets_at * 1000, runsOut: 0, text: 'fixture' }));
};

test('Codex: what it wrote before its turn ended does not hold a change, and one idle since long is lowered', async (t) => {
  const f = live(t, { model: SOL, role_effort: 'high', effort: 'medium' }), id = f.task();
  refused(() => f.take(id), /asks for high effort/);
  f.as('w', () => send(f.s, ['lead'], 'One last word in the same turn'));
  await f.round(0); assert.deepEqual(f.calls, []); assert.match(f.waits().at(-1), /still writes/);
  await f.round(); assert.deepEqual(f.calls, ['medium>high']); assert.equal(f.level(), 'high');
  f.take(id); f.s.run("UPDATE tasks SET status='done' WHERE id=?", Number(id.slice(1)));
  usage(f, 'codex');
  await f.round(EFFORT_WAIT_MS + 1000); assert.deepEqual(f.calls, ['medium>high', 'high>medium']);
});

test('one mail for a request: what the session\'s own take settles after it is not mailed again', async (t) => {
  const f = live(t, { model: OPUS }), id = f.task({ needs: 'tier-1' });
  f.mark('busy'); refused(() => f.take(id, 'medium'), /asks for high/); f.mark('free'); f.state.lands = 'medium';
  await f.round(); assert.equal(f.mails().length, 1);
  refused(() => f.take(id, 'medium'), /tier-1/, 3); assert.equal(f.steps().at(-1), 'kept');
  await f.round(); await f.round(); assert.equal(f.mails().length, 1);
  const g = live(t), other = g.task({ effort: 'high' });
  g.mark('busy'); refused(() => g.take(other, 'medium'), /asks for high/); g.mark('free'); await g.round();
  g.take(other, 'high'); g.as('w', () => releaseTask(g.s, other, 'not mine after all')); g.mark('free');
  await g.round(); assert.equal(g.mails().length, 1); assert.equal(taskHeld(g.s, g.s.task(other), Date.now()), undefined, 'taken once and given back: free for anyone');
});

test('a session raised for a task is not lowered to save usage before it has taken it', async (t) => {
  const f = live(t, { model: OPUS }), id = f.task({ needs: 'tier-1' });
  usage(f, 'claude');
  f.mark('busy'); refused(() => f.take(id, 'medium'), /asks for high/); f.mark('free'); await f.round();
  f.as('w', () => settleEffort(f.s, 'w', 'high')); assert.equal(f.level(), 'high'); f.mark('free');
  await f.round(); assert.deepEqual(f.calls, ['medium>high']);
  // It never took it: lowered after ten minutes, and a later take asks again instead of being judged at medium.
  await f.round(EFFORT_WAIT_MS + 1000); assert.deepEqual(f.calls, ['medium>high', 'high>medium']);
  f.as('w', () => settleEffort(f.s, 'w', 'medium')); refused(() => f.take(id, 'medium'), /asks for high/);
});

test('the placement rules judge a take by the change it waits for, and only one session waits for a task', (t) => {
  const f = live(t, { model: OPUS }), id = f.task({ needs: 'tier-1' });
  refused(() => f.take(id, 'high'), /tier-1/, 3); assert.deepEqual(f.steps(), [], 'the record says medium, and nothing would change it');
  refused(() => f.take(id, 'medium'), /asks for high/);
  const said = f.s.tx(() => askEffort(f.s, 'a', f.s.task(id), { from: 'medium', to: 'high', source: 'fixture' }));
  assert.match(said, /is not taken: w takes it once its effort is changed/); assert.deepEqual(f.steps(), ['requested']);
});

test('a marked task: its MUST is what the session is raised for, and never lowered below (T6781)', async (t) => {
  const f = live(t, { model: OPUS }), id = f.task({ must: 'tier-1/high' });
  f.mark('busy'); refused(() => f.take(id, 'medium'), /asks for high effort/); f.mark('free');
  await f.round(); assert.deepEqual(f.calls, ['medium>high']);
  assert.equal(f.take(id, 'high').status, 'doing');
  // Saving usage lowers the SHOULD to the MUST's own effort and no further.
  const h = live(t, { model: OPUS, effort: 'high' }), mild = h.task({ must: 'tier-2/medium', should: 'claude-opus-5-6/high' });
  usage(h, 'claude'); h.mark('busy'); refused(() => h.take(mild, 'high'), /asks for medium effort .*lowered to save usage/s);
  const g = live(t, { model: SOL }), out = g.task({ must: 'tier-1/high' });
  refused(() => g.take(out), /tier-1/, 3); assert.deepEqual(g.steps(), [], 'no effort makes this model meet it');
});

test('sensitive and core work is not lowered to save usage, also when its level is only the role\'s', (t) => {
  for (const kind of [{ critical: true }, { category: 'sassato' }]) {
    const f = live(t, { effort: 'high', role_effort: 'high' }), id = f.task(kind);
    usage(f, 'claude'); f.mark('busy');
    assert.equal(f.take(id, 'high').status, 'doing', JSON.stringify(kind)); assert.deepEqual(f.steps(), []);
  }
});

test('why a worker is kept is asked for that worker alone, however many roles have the setting', (t) => {
  const f = live(t), row = () => f.s.get("SELECT * FROM managed_workers WHERE role='w'"), over = f.task();
  f.s.run("UPDATE tasks SET status='dropped' WHERE id=?", Number(over.slice(1)));
  f.s.run("UPDATE managed_workers SET context=json_set(context,'$.task_id',?)", over); f.mark('free');
  const asked = () => { let n = 0; const { get, all } = f.s; f.s.get = (...a) => { n++; return get.apply(f.s, a); }; f.s.all = (...a) => { n++; return all.apply(f.s, a); };
    try { assert.equal(workBlocker(f.s, row()), undefined); return n; } finally { f.s.get = get; f.s.all = all; } };
  const one = asked(), more = ['x-1', 'x-2', 'x-3', 'x-4'];
  for (const role of more) setRole(f.s, role, { kind: 'agent', ...SONNET, reasoning_effort: 'medium' });
  const all = ['w', ...more]; setWorkspaceSettings(f.s, { supervised_roles: all, replace_roles: all, actuate_roles: all, real_roles: all, effort_roles: all });
  assert.equal(asked(), one);
});
