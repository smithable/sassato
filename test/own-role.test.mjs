import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';

test('a session started as one agent role does not write as another', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-own-role-')), db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (own, as, ...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), ...args, '--db', db, '--workspace', 'team', '--as', as],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, SASSATO_ROLE: own, SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  const refused = cli('b', 'a', 'add', 'Mistyped');
  assert.equal(refused.status, 4, refused.stderr);
  assert.match(refused.stderr, /This session is b \(SASSATO_ROLE\), so it does not write as a/);
  // T2950: an agent session writes as a human only as a named relay.
  const person = cli('b', 'human', 'add', 'For a person');
  assert.equal(person.status, 4, person.stderr);
  assert.match(person.stderr, /b \(SASSATO_ROLE\), which is not a relay for human/);
  for (const [own, as, ...args] of [['b', 'b', 'add', 'Own'], ['b', 'a', 'tasks'], ['', 'a', 'add', 'No session role'], ['elsewhere', 'a', 'add', 'A role of another workspace']]) {
    const run = cli(own, as, ...args);
    assert.equal(run.status, 0, `${own} as ${as} ${args[0]}: ${run.stderr}`);
  }
});
