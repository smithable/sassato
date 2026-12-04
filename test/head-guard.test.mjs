import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { headClaims } from '../dist/head-guard.js';

const cli = resolve('bin/sassato.js');
const OLD = 'e63ccc5837e7eaa5e2f7978fb89b3ee86b84642c', NEWER = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const repositories = { app: 'example/app' };

// gh answers `pr view N -R repo --json headRefOid` from a table of pull request number to head; no entry exits 1.
function fixture(t, heads) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-head-')), db = join(dir, 'state.db');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  setWorkspaceSettings(s, { pull_repositories: repositories });
  s.run('INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)', s.ws, 'worker', 'agent');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const heads = ${JSON.stringify(heads)}, head = heads[process.argv[4]];
if (!head) process.exit(1);
console.log(JSON.stringify({ headRefOid: head }));
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const run = (args, as = 'builder') => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: dir, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' },
  });
  return { run, sent: () => s.all('SELECT * FROM messages').length };
}

test('claims: one pull request and a commit on a line near the word head', () => {
  assert.deepEqual(headClaims('app#772 at e63ccc58 fix head', repositories).map(c => [c.pull.number, c.hash, c.fresh]), [[772, 'e63ccc58', true]]);
  assert.deepEqual(headClaims('app#772 is fine, but the word defaced and 12345678 stand apart', repositories), []);
  assert.deepEqual(headClaims('app#772 and app#773 at e63ccc58', repositories), []);
});

test('a mail naming a commit that is not the pull request head on GitHub is held once, the repeat goes', t => {
  const f = fixture(t, { 772: NEWER });
  let out = f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}, please read`]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /GitHub's head is 1111111aaaaa/);
  assert.equal(f.sent(), 0);
  out = f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}, please read`, '--seen-head']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 1);
});

test('the right head is sent; a failed lookup is sent; a human is not held', t => {
  const f = fixture(t, { 772: OLD });
  assert.equal(f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}`]).status, 0);
  assert.equal(f.run(['send', 'worker', `app#999 fix head ${OLD.slice(0, 8)}`]).status, 0);
  assert.equal(f.run(['send', 'worker', `app#772 fix head ${NEWER.slice(0, 8)}`], 'alice').status, 0);
  assert.equal(f.sent(), 3);
});

test('a commit called new that an earlier mail of the same role already named is held once', t => {
  const f = fixture(t, { 772: OLD });
  assert.equal(f.run(['send', 'worker', `app#772 head ${OLD.slice(0, 8)}, please read`]).status, 0);
  const again = f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}`]);
  assert.equal(again.status, 4, again.stderr);
  assert.match(again.stderr, /already named it/);
  assert.equal(f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}`, '--seen-head']).status, 0);
  // Not called new: a mere mention of the same head again is not held.
  assert.equal(f.run(['send', 'worker', `reminder: app#772 at ${OLD.slice(0, 8)}`]).status, 0);
});
