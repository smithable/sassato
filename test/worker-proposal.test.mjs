// T6237: the numbers proposed beside the numbers set. Made-up readings, records and machines; no provider runs.
import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { processIdentity, setRole } from '../dist/coordination.js';
import { addTask } from '../dist/tasks.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { registerCheckout } from '../dist/checkouts.js';
import { setSupervisorPolicy } from '../dist/supervisor-policy.js';
import { keepUsageSample } from '../dist/usage-advisory.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { workersRound } from '../dist/supervisor-workers.js';
import { currentProposal, propose, proposalRound, renderProposal } from '../dist/worker-proposal.js';
import { parseLimits, parseWorkers, setWorkers, wouldDecide } from '../dist/workers.js';

const NEW = 'claude-opus-5-6', PAIR = 'claude-sonnet-5-6+claude-opus-5-6', SOL = 'gpt-6.2-sol';
const MINUTE = 60_000, HOUR = 60 * MINUTE, CORES = 16;
process.env.SASSATO_JOB_CORES = String(CORES);
const ROOM = { load: 1, mem: 32_000 };
const cli = new URL('../bin/sassato.js', import.meta.url).pathname;
const iso = (ms) => new Date(ms).toISOString();

/** `t0` is five hours on, when the numbers the fixture itself sets no longer stand as set by hand. */
function fixture(t, { workers = `${PAIR}=1,${NEW}=2,${SOL}=1`, limits, maximum = 9 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-proposal-')), db = join(dir, 'state.db'), t0 = Date.now() + 5 * HOUR;
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const names = ['opus-1', 'opus-2', 'opus-3', 'opus-4', 'sonnet-opus-1', 'sonnet-opus-2', 'sol-1', 'sol-2', 'sol-3'];
  for (const role of names) setRole(s, role, role.startsWith('sol') ? { kind: 'agent', provider: 'codex', model: SOL } : { kind: 'agent', provider: 'claude', model: role.startsWith('sonnet') ? 'claude-sonnet-5-6' : NEW });
  setWorkspaceSettings(s, { advisor: { 'sonnet-opus-1': NEW, 'sonnet-opus-2': NEW }, supervised_roles: names, replace_roles: names, actuate_roles: names, real_roles: names, workers_names: names, workers: parseWorkers(workers), ...(limits ? { workers_limits: parseLimits(limits) } : {}) });
  const controller = randomUUID();
  setSupervisorPolicy(s, { version: 1, controller_id: controller, controller_role: 'lead', worker_roles: names, repository_ids: [], controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: maximum });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, 'c.lock'), null, null, iso(Date.now()));
  for (const role of names) {
    const repo = join(dir, `repo-${role}`); spawnSync('git', ['init', '-q', repo]);
    s.event('supervisor-replace', role, 'retired', { reason: 'test', worker_id: `old-${role}`, generation: 1, checkout_id: registerCheckout(s, repo).checkout_id });
  }
  const live = (role) => {
    const [model, advisor] = role.startsWith('sol') ? [SOL] : role.startsWith('sonnet') ? ['claude-sonnet-5-6', NEW] : [NEW], at = iso(Date.now());
    s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
      VALUES(?,?,?,?,1,?,'starting',?,?,?,?,?,?)`, `w-${role}`, s.ws, role, controller, '0'.repeat(64), role.startsWith('sol') ? 'codex' : 'claude', process.pid, processIdentity(process.pid), '0'.repeat(64), at,
    JSON.stringify({ evidence_kind: 'supervised', task_id: 'T1', configuration: { model, argv_template: advisor ? ['--advisor', advisor] : [] } }));
  };
  const gone = (role) => s.run('DELETE FROM managed_workers WHERE role=?', role);
  /** One reading of a provider: percent used of each window. */
  const use = (provider, at, short, weekly, { shortReset = t0 + 4 * HOUR, weekReset = t0 + 72 * HOUR } = {}) => {
    const windows = {};
    for (const [window, used, reset] of [['short', short, shortReset], ['weekly', weekly, weekReset]]) if (used !== undefined) windows[window] = { provider, window, used_percent: used, resets_at: reset / 1000, read_at: iso(at), source: 'fixture' };
    keepUsageSample(s, { provider, at, windows }, at);
  };
  /** An hour in which both providers use so little that it lasts. */
  const healthy = (at = t0) => { for (const p of ['claude', 'codex']) { use(p, at - HOUR, 20, 20); use(p, at, 21, 20.1); } };
  const task = (title, more = {}) => addTask(s, { title, needs: 'tier-1', ...more }).id;
  const look = (at = t0, room = ROOM) => as('lead', () => propose(s, at, room));
  const round = (at = t0, room = ROOM) => as('lead', () => proposalRound(s, at, () => {}, room));
  const run = (args, actor = 'human') => spawnSync(process.execPath, [cli, ...args, '--db', db, '--workspace', 'team', '--as', actor], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
  return { s, as, live, gone, use, healthy, task, look, round, run, t0 };
}
const of = (p, model = NEW) => p.numbers.find((n) => n.model === model);
const raws = (p) => Object.fromEntries(p.numbers.map((n) => [n.model, n.raw]));
const why = (p, model) => of(p, model).why.join('; ');
/** Opus is full and tier-1 work waits for it; every reading is good, so only what a test changes keeps the number. */
function waiting(t, more = {}) {
  const f = fixture(t, { limits: `${NEW}=1-4`, ...more });
  f.live('opus-1'); f.live('opus-2'); f.waits = f.task('Waits for a place');
  return f;
}

test('with nothing waiting and room everywhere the numbers set are what is proposed, and nothing is written but the reading', (t) => {
  const f = fixture(t, { limits: `${NEW}=0-6` }); f.healthy();
  const before = workspaceSettings(f.s), from = f.s.get('SELECT max(id) id FROM events').id, made = f.round();
  assert.deepEqual(made.numbers, [PAIR, NEW, SOL].map((model) => ({ model, number: model === NEW ? 2 : 1, proposed: model === NEW ? 2 : 1, raw: model === NEW ? 2 : 1, why: [] })));
  assert.deepEqual(workspaceSettings(f.s), before);
  assert.deepEqual(f.s.all('SELECT entity,action,actor FROM events WHERE id>?', from).map((e) => ({ ...e })), [{ entity: 'workers-proposal', action: 'sampled', actor: 'lead' }]);
  assert.equal(f.s.get("SELECT count(*) n FROM documents WHERE type='event' AND body LIKE '%heavy_job%'").n, 0, 'not in the search index');
});

test('one more is proposed for work that waits for a full model, within a human\'s limits and after two readings', (t) => {
  const f = waiting(t); f.healthy();
  const first = of(f.round());
  assert.deepEqual([first.raw, first.proposed], [3, 2]); assert.match(first.why.join(), new RegExp(`${f.waits} waits for a place; this reading says 3|${f.waits} waits for a place,this reading says 3`));
  assert.equal(f.round(f.t0 + 9 * MINUTE), undefined, 'one reading in ten minutes');
  for (const p of ['claude', 'codex']) f.use(p, f.t0 + 10 * MINUTE, 21, 20.1);
  assert.equal(of(f.round(f.t0 + 10 * MINUTE)).proposed, 3);
  // Two more tasks: up to the limit of four and no further.
  f.task('B'); f.task('C');
  const then = f.t0 + 10 * MINUTE;
  assert.equal(of(f.look(then)).raw, 4); assert.match(why(f.look(then), NEW), /a human's limit is 4/);
  // Without limits a number is never raised.
  const g = waiting(t, { limits: undefined }); g.healthy();
  assert.equal(of(g.look()).raw, 2); assert.match(why(g.look(), NEW), /workspace set --workers-limits/);
});

test('what is missing, old or not known yet never raises a number', (t) => {
  const cases = {
    'no reading at all': () => {},
    'old readings': (f) => { for (const p of ['claude', 'codex']) { f.use(p, f.t0 - HOUR - 16 * MINUTE, 20, 20); f.use(p, f.t0 - 16 * MINUTE, 21, 20.1); } },
    'one window only': (f) => { f.use('claude', f.t0 - HOUR, 20); f.use('claude', f.t0, 21); },
    'no pace yet': (f) => { f.use('claude', f.t0 - 20 * MINUTE, 20, 20); f.use('claude', f.t0, 20, 20); },
    'little left': (f) => { f.use('claude', f.t0 - HOUR, 86, 20); f.use('claude', f.t0, 86, 20); },
  };
  for (const [name, read] of Object.entries(cases)) {
    const f = waiting(t); read(f);
    assert.equal(of(f.look()).raw, 2, name); assert.match(why(f.look(), NEW), /waits for a place, but claude/, name);
  }
  const f = waiting(t); f.healthy();
  assert.equal(of(f.look(f.t0, { load: NaN, mem: 32_000 })).raw, 2); assert.equal(of(f.look(f.t0, { load: 1, mem: 0 })).raw, 2);
  assert.match(f.look(f.t0, { load: 1, mem: 0 }).numbers[1].why.join(), /cannot be read/);
  assert.equal(of(f.look()).raw, 3, 'the same work with every reading there');
});

test('a provider\'s models share one budget: what its pace does not bear comes off the end of the list, and the other provider keeps its number', (t) => {
  const f = fixture(t, { workers: `${PAIR}=2,${NEW}=4,${SOL}=2` }); f.healthy();
  for (const role of ['opus-1', 'opus-2', 'sonnet-opus-1', 'sonnet-opus-2']) f.live(role);
  // 25 points in an hour and a half: the 55 left last 3.3 of the 3.5 hours to the reset, so three of the four workers.
  f.use('claude', f.t0 + 30 * MINUTE, 45, 20.1); f.use('codex', f.t0 + 30 * MINUTE, 21, 20.1);
  const made = f.look(f.t0 + 30 * MINUTE), total = of(made, PAIR).raw + of(made).raw;
  assert.match(why(made, NEW), /claude, short: at today's pace the 55% left ends at .*, before the reset at .*, so it bears about \d of the 4 workers/);
  const bears = Number(/bears about (\d)/.exec(why(made, NEW))[1]);
  assert.ok(bears < 4 && bears > 1); assert.equal(total, bears); assert.equal(of(made, PAIR).raw, 2, 'the first of the list is kept longest');
  assert.equal(of(made, SOL).raw, 2);
  // A human's least holds, for both models of the provider.
  setWorkspaceSettings(f.s, { workers_limits: parseLimits(`${NEW}=2-4,${PAIR}=1-2`) });
  assert.deepEqual([of(f.look(f.t0 + 30 * MINUTE)).raw, of(f.look(f.t0 + 30 * MINUTE), PAIR).raw], [2, Math.max(1, bears - 2)]);
  // Work that waits raises none of them.
  f.task('Waits'); assert.ok(of(f.look(f.t0 + 30 * MINUTE)).raw <= 2);
});

test('a raise for one model of a provider is counted against the others of it', (t) => {
  // The allowance bears three: opus has two and the pair one.
  const f = waiting(t, { limits: `${NEW}=1-4,${PAIR}=1-4` }); f.live('sonnet-opus-1');
  f.use('claude', f.t0 - HOUR, 20, 20); f.use('claude', f.t0, 21, 21); // 79 points at 1 an hour, 72 hours to go
  assert.equal(of(f.look()).raw, 2); assert.match(why(f.look(), NEW), /claude bears 3 workers at today's pace/);
  f.use('claude', f.t0 + MINUTE, 21, 20.5); // half that pace
  assert.equal(of(f.look(f.t0 + MINUTE)).raw, 3);
});

test('the pace is laid to the workers that made it, so fewer workers now are not cut again for it', (t) => {
  const f = fixture(t, { workers: `${NEW}=4,${SOL}=1` });
  for (const role of ['opus-1', 'opus-2', 'opus-3', 'opus-4']) f.live(role);
  const at = (i) => f.t0 + i * 10 * MINUTE;
  for (let i = 0; i <= 6; i++) { f.use('claude', at(i), 10 + 4 * i, 20); f.round(at(i)); } // 24 points an hour for an hour
  const four = Number(/of the ([\d.]+) workers/.exec(why(f.look(at(6)), NEW))[1]);
  assert.equal(four, 4);
  for (const role of ['opus-3', 'opus-4']) f.gone(role);
  const made = f.look(at(6));
  assert.ok(Number(/of the ([\d.]+) workers/.exec(why(made, NEW))[1]) > 3.5, why(made, NEW));
  assert.equal(of(made).raw, 3);
});

test('a provider out of its limit has the number 0 until its reset, and the proposal ends with the window it was read in', (t) => {
  const f = waiting(t), reset = f.t0 + 15 * MINUTE;
  f.use('claude', f.t0, 99, 20, { shortReset: reset });
  const made = f.round();
  assert.equal(of(made).raw, 1, 'a human\'s least'); assert.equal(of(made, PAIR).raw, 0); assert.match(why(made, PAIR), /out of its limit/);
  assert.equal(made.until, iso(reset));
  assert.ok('numbers' in f.as('lead', () => currentProposal(f.s, reset - 1)));
  assert.match(f.as('lead', () => currentProposal(f.s, reset)).none, /ended at/);
  // After the reset a provider that was out is back with its second good reading, as for placement; until then nothing changes.
  const good = (at) => { f.use('claude', at, 1, 20, { shortReset: reset + 5 * HOUR }); return f.round(at); };
  const one = good(reset + MINUTE); assert.deepEqual([of(one).raw, of(one).proposed, of(one, PAIR).proposed], [1, 2, 1]);
  // The new window has no pace yet, so nothing is raised either.
  const two = good(reset + 11 * MINUTE);
  assert.deepEqual(raws(two), { [PAIR]: 1, [NEW]: 2, [SOL]: 1 }); assert.equal(of(two).proposed, 2);
});

test('a number set by hand stands for four hours over the readings and the limits, and ends the proposal before it', (t) => {
  const f = waiting(t); f.healthy(); f.round();
  setWorkspaceSettings(f.s, { workers_setters: ['lead'] });
  f.as('lead', () => setWorkers(f.s, NEW, '6'));
  assert.match(f.as('lead', () => currentProposal(f.s, f.t0 + MINUTE)).none, /a setting changed/);
  const now = Date.now(); f.use('claude', now + 1000, 99, 99);
  const s2 = f.as('lead', () => propose(f.s, now + 2000, { load: 40, mem: 500 }));
  assert.deepEqual([of(s2).raw, of(s2).proposed], [6, 6], 'over a limit of 4, a provider that is out and a full machine');
  assert.match(why(s2, NEW), /^set by lead, so it stands until /);
  assert.ok(Date.parse(s2.until) <= now + 4 * HOUR + 5000);
  // Hours later the human's limit holds again.
  const later = f.look(f.t0); assert.equal(of(later).raw, 4); assert.match(why(later, NEW), /a human's limit is 4/);
  // Setting another number marks only that model as set by hand.
  f.as('lead', () => setWorkers(f.s, SOL, '2'));
  f.as('lead', () => setWorkers(f.s, SOL, '1'));
  assert.match(why(f.look(Date.now() + 2000), SOL), /set by lead/);
});

test('memory and load: fewer under pressure, more only with room, and between the two the numbers stay', (t) => {
  const f = waiting(t); f.healthy(); f.live('sonnet-opus-1');
  const at = (load, mem) => raws(f.look(f.t0, { load, mem }));
  const set = { [PAIR]: 1, [NEW]: 2, [SOL]: 1 };
  assert.equal(at(1, 32_000)[NEW], 3);
  for (const [load, mem] of [[CORES * 0.75, 32_000], [CORES, 32_000], [CORES * 1.2, 32_000], [1, 3_500], [1, 5_000]]) assert.deepEqual(at(load, mem), set, `${load} ${mem}`);
  // Three run. One too many: first the free place of sol, then one of the last model that has any over its least.
  assert.deepEqual(at(CORES * 1.25, 32_000), { [PAIR]: 1, [NEW]: 1, [SOL]: 0 });
  assert.deepEqual(at(1, 2_500), { [PAIR]: 1, [NEW]: 1, [SOL]: 0 });
  assert.deepEqual(at(1, 100), { [PAIR]: 0, [NEW]: 1, [SOL]: 0 }, 'a human\'s least is kept');
  // A heavy job that runs leaves no room for more.
  f.s.run("INSERT INTO jobs(workspace_id,role,kind,command,status,need_mb,cpu_need,margin,pid,created_at) VALUES(?,'opus-1','gate','x','running',1,1,1,1,?)", f.s.ws, iso(Date.now()));
  assert.deepEqual(at(1, 32_000), set);
});

test('a change needs two readings in a row, so one bad moment changes nothing', (t) => {
  const f = waiting(t); f.healthy();
  const step = (i, room) => { const at = f.t0 + i * 10 * MINUTE; for (const p of ['claude', 'codex']) f.use(p, at, 21, 20.1); return of(f.round(at, room)); };
  const bad = { load: CORES * 2, mem: 32_000 };
  assert.deepEqual([step(1, bad), step(2, ROOM), step(3, bad), step(4, bad)].map((n) => [n.raw, n.proposed]), [[1, 2], [3, 2], [1, 2], [1, 1]]);
  // A reading that is too old to stand beside this one counts as none.
  const at = f.t0 + 90 * MINUTE; f.use('claude', at, 21, 20.1);
  assert.deepEqual([of(f.round(at, bad)).raw, of(f.as('lead', () => currentProposal(f.s, at))).proposed], [1, 2]);
});

test('no more than the policy\'s workers or the free names under the setting', (t) => {
  const f = waiting(t, { maximum: 4 }); f.healthy();
  assert.equal(of(f.look()).raw, 2); assert.match(why(f.look(), NEW), /the policy allows 4 workers/, 'the numbers set take all four');
  const g = waiting(t); g.healthy();
  setWorkspaceSettings(g.s, { workers_names: ['opus-1', 'opus-2'] });
  const at = Date.now() + 5 * HOUR; g.healthy(at + 2 * MINUTE);
  assert.equal(of(g.look(at + 2 * MINUTE)).raw, 2); assert.match(why(g.look(at + 2 * MINUTE), NEW), /has no free name/);
});

test('work named for a role asks for a place only when that name is free', (t) => {
  const f = fixture(t, { limits: `${NEW}=1-4` }); f.live('opus-1'); f.live('opus-2'); f.healthy();
  f.task('Named', { forRole: 'opus-4' });
  assert.equal(of(f.look()).raw, 3);
  f.task('Named too', { forRole: 'opus-4' });
  assert.equal(of(f.look()).raw, 3); assert.match(why(f.look(), NEW), /opus-4 is counted for other work/);
});

test('during a STOP or an install hold nothing is read or shown, and a round with a proposal starts what one without it starts', (t) => {
  const f = waiting(t); f.healthy(); f.round();
  const starts = () => f.as('lead', () => wouldDecide(f.s, { room: ROOM })).map((x) => [x.id, x.setting]), asked = starts();
  for (let i = 1; i < 4; i++) { for (const p of ['claude', 'codex']) f.use(p, f.t0 + i * 10 * MINUTE, 21, 20.1); f.round(f.t0 + i * 10 * MINUTE); }
  assert.equal(of(f.as('lead', () => currentProposal(f.s, f.t0 + 30 * MINUTE))).proposed, 3);
  assert.deepEqual(starts(), asked); assert.deepEqual(f.as('lead', () => workersRound(f.s, { log: () => {}, room: ROOM, blocked: () => false })), []);
  requestStop(f.s, ['lead']);
  const n = () => f.s.get("SELECT count(*) n FROM events WHERE entity='workers-proposal'").n, was = n();
  assert.equal(f.round(f.t0 + 60 * MINUTE), undefined); assert.equal(n(), was);
  assert.match(f.as('lead', () => currentProposal(f.s, f.t0 + 30 * MINUTE)).none, /STOP/);
});

test('only a human sets the limits; the report shows them, the proposal and why there is none', (t) => {
  const f = fixture(t);
  for (const bad of ['opus=1-2', `${NEW}=2`, `${NEW}=3-`, `${NEW}=1-40`, '']) assert.throws(() => parseLimits(bad), undefined, bad);
  assert.throws(() => setWorkspaceSettings(f.s, { workers_limits: parseLimits(`${NEW}=3-2`) }), /least and a most/);
  assert.throws(() => setWorkspaceSettings(f.s, { workers_limits: parseLimits(`${NEW}=1-2,${NEW}=1-3`) }), /each model once/);
  setWorkspaceSettings(f.s, { workers_setters: ['lead'] });
  assert.equal(f.run(['workspace', 'set', '--workers-limits', `${NEW}=1-4`], 'lead').status, 3, 'not a role that sets numbers');
  assert.equal(f.run(['workspace', 'set', '--workers-limits', `${NEW}=1-4`]).status, 0);
  assert.equal(f.as('lead', () => setWorkers(f.s, NEW, '3')).number, 3); assert.equal(workspaceSettings(f.s).workers_limits.length, 1, 'a number leaves them alone');
  assert.match(f.run(['workers'], 'opus-2').stdout, /Proposed numbers: none \(the supervisor has made none yet\)/);
  f.as('lead', () => proposalRound(f.s, Date.now(), () => {}, ROOM));
  const text = f.run(['workers'], 'opus-2'), json = JSON.parse(f.run(['workers', '--json'], 'opus-2').stdout);
  assert.match(text.stdout, new RegExp(`Suggestions only.*\\n  .*\\n  ${NEW}: 3, as set\\. set by lead`), text.stderr);
  assert.match(text.stdout, /From: .*claude short unknown \(missing window\).*load 1 on 16 cores, 32000 MB available; no heavy job; 0 waiting/);
  assert.deepEqual(json.limits, [{ model: NEW, least: 1, most: 4 }]); assert.equal(json.proposal.numbers.length, 3);
  assert.equal(f.run(['workspace', 'set', '--workers-limits', 'none']).status, 0); assert.equal(workspaceSettings(f.s).workers_limits, undefined);
  assert.deepEqual(renderProposal({ none: 'x' }), ['Proposed numbers: none (x).']);
});
