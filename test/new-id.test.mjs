import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';

test('add, ask-human and send end with the new id alone; a refusal prints none', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.close();
  const run = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--workspace', 'team', '--db', db], { encoding: 'utf8' });
  const last = (result) => { assert.equal(result.status, 0, result.stderr); return result.stdout.trimEnd().split('\n').at(-1); };
  assert.equal(last(run('add', 'A task', '--as', 'a')), 'T1');
  assert.match(last(run('send', 'b', 'hello', '--as', 'a')), /^M\d+$/);
  assert.match(last(run('ask-human', 'T1', 'Which one?', '--for', 'human', '--as', 'a')), /^H\d+$/);
  const refused = run('send', 'nobody', 'hello', '--as', 'a');
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, '');
});

test('a refused review names the submit its owner has to run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.close();
  const run = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--workspace', 'team', '--db', db], { encoding: 'utf8' });
  const ok = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return JSON.parse(run('show', 'T1', '--as', 'a', '--json').stdout); };
  const review = (task) => run('review', 'T1', '--approve', '--note', 'read', '--expect', String(task.version), '--as', 'b');
  const refused = review(ok('add', 'A task', '--as', 'a'));
  assert.equal(refused.status, 4);
  assert.match(refused.stderr, /T1 is open, not awaiting review\. Its owner takes it and submits it first: sassato submit T1 "summary" --reviewer b\./);
  assert.match(review(ok('take', 'T1', '--as', 'a')).stderr, /T1 is doing, not awaiting review\. Its owner a submits it first/);
});
