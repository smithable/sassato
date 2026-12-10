import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { evidenceOf, missingPaths } from '../dist/verify-line.js';

// T2835: `done` by an agent asks for an Evidence or No evidence line in its own note on the task.
const cli = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-evidence-')), db = join(dir, 'state.db'), s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (as, args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 8000, env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' },
  });
  const task = () => { const r = run('alice', ['add', 'Work', '--for', 'builder']); assert.equal(r.status, 0, r.stderr); const id = /T\d+/.exec(r.stdout)?.[0]; assert.equal(run('builder', ['take', id]).status, 0); return id; };
  return { dir, run, task };
}

test('evidenceOf: both labels, ten characters, the last line of the newest note', () => {
  assert.equal(evidenceOf(['Evidence: sassato#234 merged as 8cc4682d']), 'Evidence: sassato#234 merged as 8cc4682d');
  assert.equal(evidenceOf(['No evidence: research read, nothing was changed']), 'No evidence: research read, nothing was changed');
  assert.equal(evidenceOf(['Evidence: short']), null, 'under ten characters');
  assert.equal(evidenceOf(['Evidence:']), null);
  assert.equal(evidenceOf(['> Evidence: a quoted line of somebody else']), null, 'a quotation is not the closer’s own line');
  assert.equal(evidenceOf(['x', 'evidence: an older note line is enough']), 'evidence: an older note line is enough');
  assert.deepEqual(missingPaths('Evidence: picture at /nonexistent/xyz/shot.png.'), ['/nonexistent/xyz/shot.png']);
  assert.deepEqual(missingPaths('No evidence: see /nonexistent/xyz'), []);
});

test('a relative file path that is not on disk is a warning too, prose and URLs are not', () => {
  assert.deepEqual(missingPaths('Evidence: test/nonexistent-xyz.mjs passes (9 cases)'), ['test/nonexistent-xyz.mjs']);
  assert.deepEqual(missingPaths('Evidence: the tests in (src/nonexistent/a.ts, b.ts) pass'), ['src/nonexistent/a.ts']);
  assert.deepEqual(missingPaths('Evidence: package.json and test/evidence-line.test.mjs exist'), [], 'files that are on disk, from the repository root');
  assert.deepEqual(missingPaths('Evidence: src/nonexistent/a.test.ts:12 and src/nonexistent/b.ts:3:4 fail'), ['src/nonexistent/a.test.ts', 'src/nonexistent/b.ts'], 'a :line suffix is not part of the path');
  assert.deepEqual(missingPaths('Evidence: see https://example.com/?file=src/nonexistent/a.ts, ratio 1/2.5'), [], 'inside a URL, and a numeric extension');
  assert.deepEqual(missingPaths('Evidence: /nonexistent/xyz/a.ts:12:3 fails, ~/nonexistent-xyz/b.ts:9 too'), ['/nonexistent/xyz/a.ts', '~/nonexistent-xyz/b.ts'], 'a :line suffix on an absolute path');
  assert.deepEqual(missingPaths('Evidence: it fails at /nonexistent/xyz/c.ts:12:3.'), ['/nonexistent/xyz/c.ts'], 'sentence punctuation after a :line suffix');
  assert.deepEqual(missingPaths('Evidence: https://example.com/?file=/nonexistent/a.ts and src/nonexistent/a.ts.123'), [], 'inside a URL; a name that goes on after the dot');
  assert.deepEqual(missingPaths('Evidence: both and/or either, 3/4 done, sassato#234 merged, see https://example.com/a/b.html'), []);
});

test('done by an agent is refused without the line, with the form and one example of each', (t) => {
  const f = fixture(t), id = f.task();
  const refused = f.run('builder', ['done', id]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /needs a line/);
  assert.match(refused.stderr, /Evidence: sassato#234 merged/);
  assert.match(refused.stderr, /No evidence: research read/);
  f.run('builder', ['note', id, 'Evidence: short']);
  assert.notEqual(f.run('builder', ['done', id]).status, 0, 'ten characters');
});

test('both forms are accepted, only from a note by the closer', (t) => {
  const f = fixture(t);
  const a = f.task(); assert.equal(f.run('builder', ['note', a, 'Fixed.\nEvidence: sassato#234 merged as 8cc4682d, test passes']).status, 0);
  assert.equal(f.run('builder', ['done', a]).status, 0);
  const b = f.task(); assert.equal(f.run('builder', ['note', b, 'No evidence: a decision, nothing was built']).status, 0);
  assert.equal(f.run('builder', ['done', b]).status, 0);
  const c = f.task(); assert.equal(f.run('alice', ['note', c, 'Evidence: written by somebody else, not the closer']).status, 0);
  assert.notEqual(f.run('builder', ['done', c]).status, 0, 'a note by another role does not count');
});

test('a human is never refused, and a drop is not touched', (t) => {
  const f = fixture(t);
  const a = f.task(); assert.equal(f.run('alice', ['done', a]).status, 0, f.run('alice', ['show', a]).stderr);
  const b = f.task(); assert.equal(f.run('builder', ['drop', b, 'no longer needed']).status, 0);
});

test('a path in the Evidence line that is not on disk is a warning, not a refusal', (t) => {
  const f = fixture(t), real = join(f.dir, 'shot.png'); writeFileSync(real, 'x');
  const a = f.task(); f.run('builder', ['note', a, 'Evidence: the picture ' + real]);
  const ok = f.run('builder', ['done', a]); assert.equal(ok.status, 0); assert.doesNotMatch(ok.stderr, /not on disk/);
  const b = f.task(); f.run('builder', ['note', b, 'Evidence: the picture /nonexistent/xyz/shot.png']);
  const warned = f.run('builder', ['done', b]); assert.equal(warned.status, 0);
  assert.match(warned.stderr, /warning: the Evidence line names \/nonexistent\/xyz\/shot.png, which is not on disk/);
});
