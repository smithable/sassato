import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';

test('after a refused ask-human the next send is refused once; a recorded question clears it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-ask-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.close();
  const run = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--workspace', 'team', '--db', db], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '' } });
  const ok = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result; };
  const send = (role, ...extra) => run('send', role === 'a' ? 'b' : 'a', 'Asked.', ...extra, '--as', role);
  const refusedAsk = () => assert.notEqual(run('ask-human', 'T99', 'Which one?', '--for', 'human', '--as', 'a').status, 0);
  ok('add', 'A task', '--as', 'a');
  ok('checkpoint', 'save', '--current', 'x', '--next', 'y', '--notes', 'z', '--expect', '0', '--as', 'a');
  const changes = () => JSON.parse(ok('checkpoint', 'show', '--as', 'a', '--json').stdout).own_changes_since;

  refusedAsk();
  assert.equal(send('b').status, 0, 'another role is not held');
  const held = send('a');
  assert.equal(held.status, 4);
  assert.match(held.stderr, /your last ask-human was refused/);
  assert.equal(held.stdout, '');
  assert.equal(changes(), 0, 'neither the refusal nor the held send is a change of the role');
  assert.equal(send('a').status, 0, 'held once');

  refusedAsk();
  assert.notEqual(run('send', 'nobody', 'Asked.', '--as', 'a').status, 0, 'refused for itself');
  assert.match(send('a').stderr, /your last ask-human was refused/, 'which did not use the hold up');

  refusedAsk();
  assert.equal(send('a', '--now').status, 0);

  ok('ask-human', 'T1', 'Which one?', '--for', 'human', '--as', 'a');
  assert.equal(send('a').status, 0, 'a recorded question clears the mark');
});
