import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { previewAllocation as preview } from '../dist/allocation-preview.js';
import { classesFor, LIGHT_CATEGORIES, PICK_MIN_MB } from '../dist/pick.js';

function snapshot() {
  const workspace = 'fiction';
  return {
    synthetic: true, workspace, revision: 1, complete: true, stopped: false,
    task: { workspace, ready: true, humanOnly: false, owner: null, target: null, kind: null,
      held: false, heavy: false, needs: 'core', category: 'engine' },
    candidates: [], unavailable: ['opus-01', 'opus-3', 'opus-7', 'legacy', 'sonnet-opus-2'],
    template: { workspace, enabled: true, provider: 'claude', model: 'opus', advisor: null,
      first: 1, last: 10, placementAllowed: true, providerReady: true, held: false },
    checkout: { workspace, registered: true, allowed: true, free: true },
    supervised: 4, policyRoles: 6, maximumWorkers: 4, managed: 2, unanswered: 0, reserved: 0,
    remaining: { host: 2, provider: 2, template: 2, starts: 1 }, refusals: 0, failedHolds: 0,
    room: { memoryMB: 4000, highLoad: false, heavyBusy: false },
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('only pure model matching, with no ambient probes, writes or reservations', async () => {
  const code = readFileSync(new URL('../dist/allocation-preview.js', import.meta.url), 'utf8');
  const modelNeeds = readFileSync(new URL('../dist/model-needs.js', import.meta.url), 'utf8');
  const ambient = /\b(import|require|process|fetch|globalThis|Date|performance|crypto|setTimeout|random)\b/;
  assert.doesNotMatch(code.replace(/^import \{[^\n]+\} from '\.\/model-needs\.js';$/m, ''), ambient);
  assert.doesNotMatch(modelNeeds, ambient);
  const a = snapshot();
  a.candidates.push({ role: 'opus-4', disposition: 'unsuitable', rank: 0 });
  const before = structuredClone(a);
  freeze(a);
  const pair = await Promise.all([a, a].map(async s => preview(s)));
  assert.deepEqual(pair, Array(2).fill({ outcome: 'proposed', role: 'opus-2', reason: 'no existing fit' }));
  assert.deepEqual(a, before);
  const b = structuredClone(a);
  b.revision++;
  b.reserved++;
  b.unavailable.push('opus-2');
  assert.equal(preview(b).role, 'opus-5');
  b.template.last = 4;
  assert.equal(preview(b).reason, 'no unused number');
  assert.deepEqual(preview(a), pair[0]);
});

test('synthetic allocation matches both tier providers and refuses missing advisors and reserved work', () => {
  for (const [needs, provider, model, advisor, modelVersion] of [
    ['tier-1', 'codex', 'astra', null], ['tier-1', 'claude', 'opus', null, 'claude-opus-5-6'],
    ['tier-2', 'codex', 'sol', null], ['tier-2', 'claude', 'opus', null],
    ['tier-3', 'codex', 'terra', null], ['tier-3', 'claude', 'sonnet', 'opus'],
  ]) {
    const s = snapshot();
    s.task.needs = needs;
    Object.assign(s.template, { provider, model, advisor, modelVersion });
    assert.equal(preview(s).outcome, 'proposed');
  }
  const s = snapshot();
  s.task.needs = 'tier-3';
  Object.assign(s.template, { provider: 'claude', model: 'sonnet', advisor: null });
  assert.equal(preview(s).outcome, 'refused');
  s.task.needs = 'tier-1';
  s.task.ui = 'final-look';
  s.task.workType = 'review';
  Object.assign(s.template, { provider: 'claude', model: 'fable' });
  assert.equal(preview(s).outcome, 'refused');
  Object.assign(s.template, { provider: 'codex', model: 'astra' });
  assert.match(preview(s).reason, /Opus 5.6 at high/);
  Object.assign(s.template, { provider: 'claude', model: 'opus', modelVersion: 'claude-opus-5-6' });
  assert.equal(preview(s).outcome, 'proposed');
  s.task.target = 'fable-1';
  assert.equal(preview(s).reason, 'preserve named route');
});

test('existing placement wins in stable order without mutating ranks or requiring new enrollment', () => {
  const s = snapshot();
  s.template.enabled = false;
  s.supervised = 16;
  s.candidates = [{ role: 'opus-6', rank: 1, disposition: 'start' },
    { role: 'opus-5', rank: 0, disposition: 'queue' }, { role: 'opus-2', rank: 0, disposition: 'live' }];
  const expected = { outcome: 'existing', role: 'opus-2', reason: 'live' };
  assert.deepEqual(preview(s), expected);
  s.candidates.reverse();
  assert.deepEqual(preview(freeze(s)), expected);
  for (const disposition of ['queue', 'start']) {
    assert.equal(preview({ ...s, candidates: [{ role: 'opus-6', rank: 0, disposition }] }).reason, disposition);
  }
});

test('stop, ambiguous state, named work, pending offers and workspace boundaries block proposals', () => {
  for (const patch of [{ synthetic: false }, { stopped: true }, { stopped: undefined }, { complete: false },
    { revision: NaN }, { unavailable: undefined }, { maximumWorkers: null }, { reserved: -1 },
    { candidates: [{ role: 'opus-1', disposition: 'unknown', rank: 0 }] },
    { candidates: Array(2).fill({ role: 'opus-1', disposition: 'live', rank: 0 }) }]) {
    assert.equal(preview({ ...snapshot(), ...patch }).outcome, 'refused');
  }
  for (const key of ['task', 'template', 'checkout']) {
    const s = snapshot();
    s[key].workspace = 'elsewhere';
    assert.equal(preview(s).reason, 'workspace mismatch');
  }
  for (const patch of [{ owner: 'legacy' }, { target: 'opus-2' }, { held: true }, { ready: false },
    { humanOnly: true }, { kind: 'sonnet-*' }]) {
    const s = snapshot();
    Object.assign(s.task, patch);
    assert.equal(preview(s).role, undefined);
  }
});

test('enrollment ceilings, lower worker budget, pending starts and refusal brake', () => {
  for (const [patch, reason] of [
    [{ supervised: 16 }, 'enrollment limit'], [{ policyRoles: 32 }, 'enrollment limit'],
    [{ maximumWorkers: 2 }, 'worker limit'], [{ unanswered: 1, reserved: 1 }, 'worker limit'],
    [{ refusals: 2 }, 'two failed attempts'], [{ failedHolds: 2 }, 'two failed attempts'],
  ]) assert.equal(preview({ ...snapshot(), ...patch }).reason, reason);
  for (const patch of [{ supervised: 17 }, { policyRoles: 33 }, { maximumWorkers: 7 }])
    assert.equal(preview({ ...snapshot(), ...patch }).outcome, 'refused');
  for (const key of Object.keys(snapshot().remaining)) {
    const s = snapshot();
    s.remaining[key] = 0;
    assert.equal(preview(s).outcome, 'wait');
  }
  assert.equal(preview({ ...snapshot(), supervised: 15, policyRoles: 31, refusals: 1 }).role, 'opus-2');
});

test('provider and checkout gates, template opt-in and machine room', () => {
  for (const [key, patch] of [
    ['template', { enabled: false }], ['template', { held: true }], ['template', { providerReady: false }],
    ['template', { placementAllowed: false }], ['template', { provider: 'other' }], ['template', { first: 0 }],
    ['checkout', { free: false }], ['checkout', { registered: false }], ['checkout', { allowed: false }],
    ['room', { memoryMB: PICK_MIN_MB - 1 }], ['room', { highLoad: true }], ['room', { heavyBusy: true }],
  ]) {
    const s = snapshot();
    Object.assign(s[key], patch);
    s.task.heavy = true;
    assert.equal(preview(s).role, undefined, JSON.stringify(patch));
  }
  for (const category of LIGHT_CATEGORIES) {
    const s = snapshot();
    s.room = { memoryMB: PICK_MIN_MB, highLoad: true, heavyBusy: false };
    s.task.category = category;
    assert.equal(preview(s).outcome, 'proposed');
  }
});

test('supported synthetic model classes match pick, and advisor routes stay distinct', () => {
  for (const model of ['sol', 'astra', 'opus', 'sonnet']) {
    const provider = ['sol', 'astra'].includes(model) ? 'codex' : 'claude';
    for (const needs of ['review', 'sonnet', 'opus', 'core']) {
      const s = snapshot();
      Object.assign(s.template, { model, provider });
      s.task.needs = needs;
      assert.equal(preview(s).outcome === 'proposed', classesFor(provider, model).includes(needs));
    }
  }
  const s = snapshot();
  Object.assign(s.task, { needs: 'sonnet', kind: 'sonnet-opus-*' });
  Object.assign(s.template, { model: 'sonnet', advisor: 'opus' });
  assert.equal(preview(s).role, 'sonnet-opus-1');
  s.template.advisor = null;
  assert.equal(preview(s).outcome, 'refused');
  Object.assign(s.task, { needs: 'review', kind: null });
  Object.assign(s.template, { model: 'sol', advisor: 'opus', provider: 'codex' });
  assert.equal(preview(s).outcome, 'refused');
});

test('an existing fresh start cannot bypass a hold, checkout reservation, STOP or refusal brake', () => {
  const s = snapshot();
  s.candidates = [{ role: 'opus-6', rank: 0, disposition: 'start' }];
  s.template.held = true;
  assert.equal(preview(s).reason, 'provider unavailable');
  s.template.held = false;
  s.checkout.free = false;
  assert.equal(preview(s).reason, 'checkout unavailable');
  s.stopped = true;
  assert.equal(preview(s).reason, 'STOP');
  s.stopped = false;
  s.checkout.free = true;
  s.refusals = 2;
  assert.equal(preview(s).reason, 'two failed attempts');
});
