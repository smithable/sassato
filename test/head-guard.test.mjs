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

// gh answers `pr view N -R repo --json state,headRefOid` from a table of pull request number to [state, head]; no entry exits 1.
function fixture(t, heads) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-head-')), db = join(dir, 'state.db');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'alice';
  setWorkspaceSettings(s, { pull_repositories: repositories });
  s.run('INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)', s.ws, 'worker', 'agent');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const heads = ${JSON.stringify(heads)}, e = heads[process.argv[4]];
if (!e) process.exit(1);
console.log(JSON.stringify({ state: e[0], headRefOid: e[1] }));
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const run = (args, as = 'builder') => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: dir, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' },
  });
  return { run, sent: () => s.all('SELECT * FROM messages').length };
}

test('claims: one pull request and its commits on a line near the word head; old commits are not claims', () => {
  assert.deepEqual(headClaims('app#772 at e63ccc58 fix head', repositories).map(c => [c.pull.number, c.hashes]), [[772, ['e63ccc58']]]);
  assert.deepEqual(headClaims('app#772 head E63CCC58 (was 1111111a)', repositories).map(c => c.hashes), [['e63ccc58']]);
  assert.deepEqual(headClaims('app#772 is fine, but the word defaced and 12345678 stand apart', repositories), []);
  assert.deepEqual(headClaims('app#772 and app#773 at e63ccc58', repositories), []);
});

test('a mail naming a commit that is not the open pull request head is held once, the repeat goes', t => {
  const f = fixture(t, { 772: ['OPEN', NEWER] });
  let out = f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}, please read`]);
  assert.equal(out.status, 4, out.stderr);
  assert.match(out.stderr, /GitHub's head is 1111111aaaaa/);
  assert.equal(f.sent(), 0);
  out = f.run(['send', 'worker', `app#772 fix head ${OLD.slice(0, 8)}, please read`, '--seen-head']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.sent(), 1);
});

test('not held: the right head, an old and the new commit on one line, a second reader, a merged pull request, a lookup that fails, mail to oneself or from a human', t => {
  const f = fixture(t, { 772: ['OPEN', OLD], 773: ['MERGED', NEWER] });
  const to = (who, text, as) => f.run(['send', who, text, ...[]], as).status;
  assert.equal(to('worker', `app#772 fix head ${OLD.slice(0, 8)}`), 0);
  assert.equal(to('worker', `app#772 delta read from ${NEWER.slice(0, 8)}; head ${OLD.slice(0, 8)}`), 0);
  assert.equal(to('worker', `app#772 merged as ${NEWER.slice(0, 8)} (head ${OLD.slice(0, 8)})`), 0);
  assert.equal(to('alice', `app#772 fix head ${OLD.slice(0, 8)}`), 0);
  assert.equal(to('worker', `app#773 head ${OLD.slice(0, 8)}`), 0);
  assert.equal(to('worker', `app#999 fix head ${OLD.slice(0, 8)}`), 0);
  assert.equal(to('builder', `app#772 head ${NEWER.slice(0, 8)}`), 0);
  assert.equal(to('worker', `app#772 head ${NEWER.slice(0, 8)}`, 'alice'), 0);
  assert.equal(f.sent(), 8);
});

test('claims: main\'s own commit and a merge commit are no pull request\'s head (T6294)', () => {
  const claims = text => headClaims(text, repositories).map(c => c.hashes);
  for (const text of ['app#772 needs main at e63ccc58', "app#772 is behind main's commit e63ccc58", 'app#772 merged as e63ccc58', 'app#772: main is red at e63ccc58', 'app#772 waits, main (e63ccc58) is broken']) assert.deepEqual(claims(text), [], text);
  assert.deepEqual(claims('app#772 head 1111111a, main at e63ccc58'), [['1111111a']]);
  assert.deepEqual(claims('app#772 to main, head e63ccc58'), [['e63ccc58']]);
  assert.deepEqual(claims('app#772 merges main, now at e63ccc58'), [['e63ccc58']]);
  // A head named by way of main is a head.
  for (const text of ['app#772 head after rebase onto main is e63ccc58', 'app#772 targeting main: e63ccc58 is the new head', 'app#772 head, after syncing main: e63ccc58', 'app#772 SHA after merging main is e63ccc58', 'app#772 commit on top of main is e63ccc58', 'app#772 rebased onto main at e63ccc58', 'app#772 pushed on main now e63ccc58']) assert.deepEqual(claims(text), [['e63ccc58']], text);
});
