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
const repositories = { app: 'example/app', cloud: 'example/cloud' };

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

test('the commit of one pull request on the line of another, in another repository, is the first one\'s when GitHub says so (T4835)', t => {
  const f = fixture(t, { 772: ['OPEN', OLD], 773: ['OPEN', OLD], 43: ['OPEN', NEWER] }), sha = OLD.slice(0, 8);
  const status = text => f.run(['send', 'worker', text]).status;
  assert.equal(status(`Approved example/app#772 ${OLD}.\nMerge example/cloud#43 first, then the commit ${sha}.`), 0);
  assert.equal(status(`app#772 (head ${sha}) is read.\nNow example/cloud#43, which waits on ${OLD}, can be fixed`), 0);
  // Held still: written beside the second as well; of the same repository; beside no other; or not the other's head.
  assert.equal(status(`app#772 at ${sha}\nexample/cloud#43 at ${sha}`), 4);
  assert.equal(status(`app#772 at ${sha}\nFor cloud#43 the head is ${sha}, I said cloud#43 head ${sha}`), 4);
  assert.equal(status(`example/cloud#43 first, then the commit ${sha}`), 4);
  const g = fixture(t, { 772: ['OPEN', OLD], 773: ['OPEN', NEWER] });
  assert.equal(g.run(['send', 'worker', `app#772 at ${sha}\napp#773 comes after commit ${sha}`]).status, 4);
  const h = fixture(t, { 772: ['OPEN', '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'], 43: ['OPEN', NEWER] });
  const out = h.run(['send', 'worker', `app#772 at ${sha}\ncloud#43 comes after commit ${sha}`]);
  assert.equal(out.status, 4);
  assert.match(out.stderr, /example\/app#772: the mail names .*\n\s+example\/cloud#43: the mail names/);
});
