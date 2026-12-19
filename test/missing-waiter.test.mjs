import assert from 'node:assert/strict';
import test from 'node:test';
import { MissingWaiter } from './fixtures/missing-waiter.mjs';

const minute = 60_000;
const owner = {
  workspace: 'demo', role: 'worker', worker: 'one', conversation: 'chat', controller: 'controller',
  launch: 'launch', configuration: 'digest', checkout: 'tree', task: 'T1', boot: 'boot',
  generation: 1, epoch: 0, version: 3, pid: 70, start: 5
};
const waiter = { launch: 'launch', generation: 1, boot: 'boot', pid: 71, start: 6, polling: true };

let nextLifetime = 0;
function fixture(overrides = {}, options = { enabled: true }) {
  const detector = new MissingWaiter({ ...options, lifetime: 'instance-' + ++nextLifetime });
  const frame = {
    at: 0, run: 'awake-1', wakeEvent: 'event-1', activity: 0, assignment: { ...owner }, session: { ...owner },
    stop: false, controllerStop: false, phase: 'running', handover: false, install: false,
    quiet: false, nudged: true, provider: 'claude', waitMode: 'required', launcherWatch: false,
    processes: [{ pid: 70, start: 5, boot: 'boot' }], complete: true, waiters: [], history: 'never',
    busy: false, holds: [], channel: 'verified', window: minute,
    ...overrides
  };
  function sample(delta = 0, fields = {}) {
    frame.at += delta;
    const input = { ...frame, ...fields };
    const before = structuredClone(input);
    const state = detector.step(input);
    assert.deepEqual(input, before);
    // Every simulated round, including failures, is limited to inert challenge
    // data and audit observations. No commands or runnable callbacks.
    for (const packet of detector.outbox) {
      assert.deepEqual(Object.keys(packet).sort(), ['attempt', 'channel', 'incident', 'nonce', 'owner', 'run']);
      assert.equal(packet.channel, 'independent');
      assert.ok(Object.isFrozen(packet));
    }
    return state;
  }
  function advance(minutes) {
    let state = sample();
    for (let i = 0; i < minutes; i++) state = sample(minute);
    return state;
  }
  const receipt = (patch = {}) => ({ ...detector.outbox.at(-1), kind: 'delivered', ...patch });
  const reply = (patch = {}) => ({ ...detector.outbox.at(-1), kind: 'worker', ...patch });
  return { detector, frame, sample, advance, receipt, reply };
}

test('disabled by default, no reads, writes or transport', () => {
  const d = new MissingWaiter();
  assert.equal(d.step(), 'disabled');
  assert.equal(new MissingWaiter({ enabled: true }).step(), 'disabled');
  assert.deepEqual(d.outbox, []);
  assert.deepEqual(d.audit, []);
  assert.equal(fixture({}, { enabled: 'yes' }).advance(20), 'disabled');
});

test('only confirmed loss for ten continuous awake minutes permits a challenge, even after recent work', () => {
  for (const loss of [{}, { history: 'ended', waiters: [waiter] }, { history: 'armed', waiters: [waiter] }]) {
    const f = fixture(loss);
    assert.equal(f.advance(9), 'grace');
    f.frame.activity = 9 * minute;
    assert.equal(f.sample(minute - 1), 'grace');
    assert.equal(f.detector.outbox.length, 0);
    assert.equal(f.sample(1), 'awaiting receipt');
    assert.equal(f.detector.outbox[0].channel, 'independent');
    assert.equal(f.detector.outbox.length, 1);
  }
});

test('exempt, transitional or uncertain sessions never get probed', () => {
  for (const fields of [
    { provider: 'codex' }, { provider: 'codex', launcherWatch: true }, { launcherWatch: true },
    { waitMode: 'exempt' }, { install: true }, { quiet: true }, { nudged: false }, { handover: true },
    ...['starting', 'boot-cleanup', 'reconciling', 'draining', 'ready', 'retiring', 'stopped'].map(phase => ({ phase })),
    { stop: undefined }, { assignment: null }, { complete: false }, { processes: [] }, { processes: [null] },
    { processes: [{ ...owner, start: 77 }] }, { history: 'armed' }, { history: 'unknown' },
    { history: 'armed', waiters: [waiter, waiter] },
    { history: 'armed', waiters: [{ ...waiter, launch: 'old' }] },
    { history: 'armed', waiters: [waiter], processes: [owner, { ...waiter, start: 77 }] },
    { history: 'ended', waiters: [waiter], processes: [owner, waiter] },
    { history: 'armed', waiters: [{ ...waiter, polling: false }], processes: [owner, waiter] }
  ]) {
    const f = fixture(fields);
    assert.ok(['excluded', 'unknown'].includes(f.advance(15)), JSON.stringify(fields));
    assert.deepEqual(f.detector.outbox, []);
  }
});

test('two full windows start at verified receipts, retry once, deduplicate concurrent rounds and alerts', () => {
  const f = fixture({ window: 3 * minute });
  f.advance(10);
  const first = f.receipt();
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(f.sample(), 'awaiting receipt');
    assert.equal(f.detector.outbox.length, attempt);
    if (attempt === 2) assert.equal(f.sample(0, { receipt: first }), 'awaiting receipt');
    assert.equal(f.sample(minute, { receipt: f.receipt() }), 'waiting for reply');
    assert.equal(f.sample(minute, { receipt: f.receipt() }), 'waiting for reply');
    f.sample(minute);
    assert.equal(f.sample(minute - 1), 'waiting for reply');
    assert.equal(f.sample(1), attempt === 1 ? 'awaiting receipt' : 'unanswered');
  }
  assert.equal(f.advance(5), 'unanswered');
  const [a, b] = f.detector.outbox;
  assert.deepEqual(b, { ...a, attempt: 2 });
  assert.equal(f.detector.outbox.length, 2);
  assert.equal(f.detector.audit.filter(e => e.state === 'unanswered').length, 1);
  assert.equal(JSON.stringify(f.detector.audit).includes(a.nonce), false);
  assert.equal(f.sample(0, { reply: { ...a, kind: 'worker' } }), 'answered, rearm needed');
  assert.equal(f.sample(0, { reply: f.reply() }), 'answered, rearm needed');
  assert.equal(f.sample(0, { history: 'armed', waiters: [waiter], processes: [owner, waiter] }), 'healthy');
});

test('missing route or unproven delivery is contact unknown, never silence', () => {
  const absent = fixture({ channel: 'absent' });
  assert.equal(absent.advance(18), 'contact unknown');
  assert.deepEqual(absent.detector.outbox, []);
  for (const patch of [{ owner: 'other' }, { nonce: 'replay' }, { channel: 'wake' }, { run: 'old' },
    { incident: 0 }, { attempt: 2 }, { kind: 'queued' }, { kind: 'failed' }]) {
    const f = fixture();
    f.advance(10);
    f.sample(0, { receipt: f.receipt(patch) });
    assert.equal(f.advance(6), 'contact unknown');
    assert.equal(f.detector.outbox.length, 1);
  }
  const f = fixture();
  f.advance(10);
  f.sample(0, { receipt: f.receipt() });
  f.advance(2);
  assert.equal(f.advance(2), 'contact unknown');
  assert.equal(f.detector.outbox.length, 2);
});

function beforeDeadline(attempt) {
  const f = fixture();
  f.advance(10);
  for (let i = 1; i <= attempt; i++) {
    f.sample(0, { receipt: f.receipt() });
    assert.equal(f.sample(minute), 'waiting for reply');
    if (i < attempt) f.sample(minute);
  }
  return f;
}

test('reject wrong replies, honor late or concurrent answers and activity before retry or report', () => {
  for (const attempt of [1, 2]) {
    const f = beforeDeadline(attempt);
    for (const patch of [{ owner: 'other' }, { nonce: 'old' }, { incident: 0 }, { kind: 'proxy' },
      { channel: 'wake' }, { run: 'old' }])
      assert.equal(f.sample(0, { reply: f.reply(patch) }), 'waiting for reply');
    assert.equal(f.sample(minute, { reply: f.reply() }), 'answered, rearm needed');
    assert.equal(f.advance(5), 'answered, rearm needed');
    assert.equal(f.detector.outbox.length, attempt);
    const busy = beforeDeadline(attempt);
    assert.equal(busy.sample(minute, { activity: busy.frame.at }), 'active, rearm needed');
    assert.equal(busy.detector.outbox.length, attempt);
  }
});

test('recheck STOP, changes of ownership, rearm and protected work at every boundary', () => {
  const changed = Object.entries(owner).map(([key, value]) => ({
    session: { ...owner, [key]: typeof value === 'string' ? 'different' : value + 1 }
  }));
  for (const fields of [
    ...changed, { stop: true }, { controllerStop: true }, { handover: true }, { busy: true },
    { complete: false }, { history: 'armed', waiters: [waiter], processes: [owner, waiter] },
    ...['lease', 'job', 'lock', 'child', 'dirty', 'unpushed', 'checkpoint', 'approval'].map(hold => ({ holds: [hold] }))
  ]) {
    for (const attempt of [0, 1, 2]) {
      const f = attempt ? beforeDeadline(attempt) : fixture();
      if (!attempt) f.advance(9);
      assert.ok(['deferred', 'excluded', 'healthy', 'unknown'].includes(f.sample(minute, fields)));
      assert.equal(f.detector.outbox.length, attempt);
      assert.equal(f.sample(), 'grace');
    }
  }
});

test('sleep, crash, lost polling continuity and new generation require fresh observations', () => {
  for (const event of ['resume', 'gap', 'rollback', 'replacement', 'rearmed']) {
    const f = beforeDeadline(2);
    const stale = f.reply();
    if (event === 'rearmed') f.frame.wakeEvent = 'event-3';
    if (event === 'resume') f.frame.run = 'awake-2';
    if (event === 'replacement') f.frame.assignment.generation = f.frame.session.generation = 2;
    assert.equal(f.sample(event === 'gap' ? minute + 1 : event === 'rollback' ? -1 : 0), 'grace');
    assert.equal(f.advance(10), 'awaiting receipt');
    assert.equal(f.sample(0, { reply: stale }), 'awaiting receipt');
  }
  const old = beforeDeadline(1);
  const fresh = fixture({ run: 'after-crash' });
  fresh.advance(10);
  assert.equal(fresh.sample(0, { receipt: old.receipt(), reply: old.reply() }), 'awaiting receipt');
});

test('restart in the same awake run cannot reuse a receipt or worker reply', () => {
  const prior = beforeDeadline(1);
  const fresh = fixture();
  fresh.advance(10);
  assert.equal(fresh.receipt().run, prior.receipt().run);
  assert.equal(fresh.receipt().owner, prior.receipt().owner);
  assert.equal(fresh.receipt().incident, prior.receipt().incident);
  assert.equal(fresh.sample(0, { receipt: prior.receipt() }), 'awaiting receipt');
  assert.equal(fresh.sample(0, { reply: prior.reply() }), 'awaiting receipt');
  assert.notEqual(fresh.receipt().nonce, prior.receipt().nonce);
  assert.equal(fresh.sample(0, { receipt: fresh.receipt() }), 'waiting for reply');
});

test('contact loss at retry, wider windows and recovery before the first receipt', () => {
  const f = beforeDeadline(1);
  assert.equal(f.sample(minute, { window: 4 * minute }), 'waiting for reply');
  assert.equal(f.sample(minute), 'waiting for reply');
  assert.equal(f.sample(minute, { channel: 'lost' }), 'contact unknown');
  assert.equal(f.detector.outbox.length, 1);
  assert.equal(f.advance(5), 'contact unknown');
  assert.equal(f.detector.outbox.length, 1);

  const early = fixture();
  early.advance(10);
  assert.equal(early.sample(0, { receipt: early.receipt(), reply: early.reply() }), 'answered, rearm needed');
  assert.equal(early.advance(4), 'answered, rearm needed');
  assert.equal(early.detector.outbox.length, 1);
});

test('the offline fixture has no imports or host capabilities and is outside the package', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./fixtures/missing-waiter.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(import|require|process|globalThis|fetch|WebSocket|Date|setTimeout|setInterval)\b/);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.every(path => !path.startsWith('test')));
});
