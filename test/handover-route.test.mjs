// T6254: a refusal of a hand-over the controller asked for by itself goes to a role that reads mail. No provider is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { inbox, processIdentity, send, setRole } from '../dist/coordination.js';
import { refusalTo } from '../dist/handover-route.js';
import { supervisedPrompt } from '../dist/supervised.js';
import { requestStop } from '../dist/control.js';
import { confirmUrgent } from '../dist/urgent-confirm.js';
import { beatFile } from '../dist/waiter-beat.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

const asks = 'Declare ready.';
function setup(t, settings = { nudge_chain: ['first', 'second'] }) {
  const f = fixture(t), { s } = f;
  s.actor = 'human';
  for (const role of ['first', 'second']) setRole(s, role, { kind: 'agent', provider: 'claude' });
  setWorkspaceSettings(s, { default_human: 'human', ...settings });
  // The test's parent stands in for a waiter that runs in another process.
  const waits = (role, on = true) => {
    const file = beatFile(s, role);
    if (!on) return rmSync(file, { force: true });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ at: Date.now(), pid: process.ppid, identity: processIdentity(process.ppid) }));
  };
  const as = (role, fn) => { s.actor = role; return fn(); };
  const request = (from) => as(from, () => send(s, ['builder'], asks, { handover: true }).body);
  return { ...f, waits, as, request };
}
const named = (body) => body.match(/send the refusal to (\S+) by urgent mail, not to reviewer: reviewer is a program that reads no mail\.$/)?.[1];

test('the controller\'s request names the first role of the chain that reads mail, looked up at each request', (t) => {
  const f = setup(t);
  f.waits('first'); f.waits('second');
  assert.equal(named(f.request('reviewer')), 'first');
  f.waits('first', false);
  assert.equal(named(f.request('reviewer')), 'second');
  // replace_tells wins over the nudge chain, as it does for a replacement that stops.
  f.waits('first');
  f.as('human', () => setWorkspaceSettings(f.s, { replace_tells: ['second'] }));
  assert.equal(named(f.request('reviewer')), 'second');
});

test('with nobody in the chain to reach, the default human is named', (t) => {
  const f = setup(t);
  // Writes alone are no sign that anyone reads: only a session or a waiter is.
  f.as('first', () => f.s.event('workspace', 'demo', 'noop', {}));
  assert.equal(named(f.request('reviewer')), 'human');
  f.waits('first');
  assert.equal(refusalTo(f.s, 'builder', 'reviewer'), 'first');
  f.as('human', () => requestStop(f.s, ['first']));
  assert.equal(refusalTo(f.s, 'builder', 'reviewer'), 'human', 'a role under a STOP is passed over');
});

test('a role never hears of its own refusal, and an empty chain goes to the human', (t) => {
  const f = setup(t, { nudge_chain: ['builder', 'second'] });
  f.waits('builder'); f.waits('second');
  assert.equal(refusalTo(f.s, 'builder', 'reviewer'), 'second');
  f.as('human', () => setWorkspaceSettings(f.s, { nudge_chain: [] }));
  assert.equal(refusalTo(f.s, 'builder', 'reviewer'), 'human');
});

test('a human, an agent and a controller with a session of its own are answered directly', (t) => {
  const f = setup(t);
  f.waits('first');
  const plain = `Hand-over request (sassato send --handover).\n${asks}`;
  assert.equal(f.request('human'), plain);
  assert.equal(f.request('first'), plain);
  f.waits('reviewer');
  assert.equal(f.request('reviewer'), plain);
});

test('the start prompt sends a refusal where the request says, else to whoever asked', (t) => {
  const f = setup(t), prompt = supervisedPrompt(f.s, 'builder', f.task.id, 1);
  assert.match(prompt, /send an urgent mail with the refusal to the role the request names for it, or to whoever asked when it names none, re-arm the waiter and carry on\./);
  assert.match(prompt, /If it is refused for a stop, follow the stop and arm nothing\./);
});

test('receipt stays real: the named role is confirmed only once it has read, and mail to the controller is still escalated', async (t) => {
  const f = setup(t);
  f.waits('first');
  const to = named(f.request('reviewer'));
  const check = (mail, seconds, sleep) => { f.s.actor = 'builder'; return confirmUrgent(f.s, mail, { seconds, settle: 0, everyMs: 5, ...(sleep ? { sleep } : {}) }); };
  const report = f.as('builder', () => send(f.s, [to], 'Ready refused: fixture.', { urgent: true }));
  let looks = 0;
  // The wait ends at the receipt, so a long window costs nothing and a slow machine does not outlast it.
  const got = await check(report, 60, async () => { looks++; f.as('first', () => inbox(f.s)); f.s.actor = 'builder'; });
  assert.deepEqual([got.received, looks], [true, 1]);
  const lost = await check(f.as('builder', () => send(f.s, ['reviewer'], 'Ready refused: fixture.', { urgent: true })), 0.05);
  assert.deepEqual([lost.received, lost.waiting, lost.escalated_to], [false, ['reviewer'], 'first']);
});
