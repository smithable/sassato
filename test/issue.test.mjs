import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-issue-')), args = ['--db', join(dir, 'state.db'), '--workspace', 'team'];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (a) => spawnSync(process.execPath, [bin, ...args, ...(a[0] === 'init' ? [...a, '--config', fixtureConfig] : a)], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '' } });
  const run = (a) => { const r = raw([...a, '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  run(['init']);
  return { raw, run };
}

test('issue makes one parked feedback task for the escalation role; it wakes nobody', (t) => {
  const { run } = fixture(t);
  run(['workspace', 'set', '--nudge-escalate', 'lead', '--as', 'human']);
  const task = run(['issue', 'the gate said exit 0 and failed', '--cost', '12', '--as', 'c']);
  assert.match(task.title, /^Feedback \(issue\): the gate said exit 0/);
  assert.equal(task.for_role, 'lead');
  assert.match(task.body, /about 12 minutes/);
  assert.equal(run(['show', task.id, '--as', 'c']).status, 'blocked');
});

test('issue refuses no one to report to, a second line, an unknown task, a bad cost', (t) => {
  const { raw, run } = fixture(t);
  assert.notEqual(raw(['issue', 'x', '--as', 'c']).status, 0);
  assert.equal(raw(['issue', 'x', '--to', 'lead', '--as', 'c']).status, 0);
  assert.notEqual(raw(['issue', 'a\nb', '--to', 'lead', '--as', 'c']).status, 0);
  assert.notEqual(raw(['issue', 'x', '--to', 'lead', '--re', 'T999', '--as', 'c']).status, 0);
  assert.notEqual(raw(['issue', 'x', '--to', 'human', '--as', 'c']).status, 0);
  assert.notEqual(raw(['issue', 'x', '--to', 'lead', '--cost', 'many', '--as', 'c']).status, 0);
  assert.equal(run(['tasks', '--for', 'lead']).items.length, 1);
});

test('issues lists what was reported and what sassato saw, each once with its count', (t) => {
  const { raw, run } = fixture(t);
  run(['issue', 'gate lied', '--to', 'lead', '--as', 'c']);
  const task = run(['add', 'Some work', '--owner', 'a', '--as', 'a']);
  // Two refused takes of the same task by the same role are one line with a count.
  run(['take', task.id, '--as', 'a']);
  for (let i = 0; i < 2; i++) assert.notEqual(raw(['take', task.id, '--as', 'b']).status, 0);
  run(['idle-reason', 'waiting for a review', '--as', 'a']);
  const list = run(['issues', '--since', '2000-01-01']);
  const by = Object.groupBy(list.items, (i) => i.source);
  assert.match(by.reported[0].line, /gate lied/);
  assert.equal(by.reported[0].role, 'c');
  assert.equal(by.refused[0].count, 2);
  assert.equal(by.refused[0].task, task.id);
  assert.equal(by.idle[0].line, 'idle: waiting for a review');
  const text = raw(['issues', '--since', '2000-01-01', '--as', 'c']);
  assert.match(text.stdout, /refused b .*\(x2\)/);
  assert.notEqual(raw(['issues', '--since', 'soon']).status, 0);
  assert.equal(run(['issues', '--since', '2999-01-01']).items.length, 0);
});

test('issues --since DATE is that day in the workspace zone (T2549)', (t) => {
  const { run } = fixture(t);
  assert.equal(run(['issues', '--since', '2026-12-07', '--as', 'c']).since, '2026-12-06T22:00:00.000Z');
  assert.equal(run(['issues', '--since', '2026-07-07', '--as', 'c']).since, '2026-07-06T21:00:00.000Z');
  assert.equal(run(['issues', '--since', '2026-12-07T10:00:00Z', '--as', 'c']).since, '2026-12-07T10:00:00.000Z');
});
