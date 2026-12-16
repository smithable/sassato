import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assembleChanges, changeFiles, checkChanges, sealChangelog } from '../scripts/changelog.mjs';

const OLD = '# Changelog\n\n## 0.2.0 — unreleased\n\n- **Added:** old one, which\n  goes on (T1).\n- **Fixed:** old two (T2).\n\n## 0.1.0\n\n- First.\n';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sassato-changelog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'changes')); writeFileSync(join(root, 'changes/README.md'), '# Changes\n');
  writeFileSync(join(root, 'CHANGELOG.md'), OLD); sealChangelog(root);
  return { root, log: () => readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), put: (name, text) => writeFileSync(join(root, 'changes', name), text) };
}
const times = (text, part) => text.split(part).length - 1;

test('two branches with an entry each merge without a conflict, and assembly keeps both once and the history as it was (T3821)', t => {
  const { root, log, put } = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
  git('init', '-q', '-b', 'main'); commit();
  git('checkout', '-qb', 'one'); put('T10.md', '- **Added:** ten (T10).\n'); commit();
  git('checkout', '-q', 'main'); git('checkout', '-qb', 'two'); put('T9-nine.md', '- **Fixed:** nine,\n  in two lines (T9).\n- **Changed:** nine again (T9).\n'); commit();
  git('checkout', '-q', 'main'); git('merge', '-q', '--no-edit', 'one'); git('merge', '-q', '--no-edit', 'two');
  assert.deepEqual(checkChanges(root), []);
  assert.deepEqual(assembleChanges(root), { added: 3, files: 2 });
  const first = log();
  assert.match(first, /Seal: [0-9a-f]{12} -->\n\n- \*\*Fixed:\*\* nine,\n {2}in two lines \(T9\)\.\n- \*\*Changed:\*\* nine again \(T9\)\.\n- \*\*Added:\*\* ten \(T10\)\.\n- \*\*Added:\*\* old one, which\n {2}goes on \(T1\)\.\n- \*\*Fixed:\*\* old two \(T2\)\.\n\n## 0\.1\.0\n\n- First\.\n$/);
  assert.deepEqual(readdirSync(join(root, 'changes')), ['README.md']);
  assert.deepEqual(checkChanges(root), []);
  // Again with nothing new: not a byte changes.
  assert.deepEqual(assembleChanges(root), { added: 0, files: 0 });
  assert.equal(log(), first);
});

test('a run cut off before it removed the files adds nothing twice when it is run again (T3821)', t => {
  const { root, log, put } = fixture(t);
  put('T10.md', '- **Added:** ten (T10).\n'); put('T11.md', '- **Added:** eleven (T11).\n');
  cpSync(join(root, 'changes'), join(root, 'kept'), { recursive: true });
  assembleChanges(root); const first = log();
  cpSync(join(root, 'kept'), join(root, 'changes'), { recursive: true });
  rmSync(join(root, 'changes/T10.md'));
  put('T12.md', '- **Added:** twelve (T12).\n');
  assert.deepEqual(assembleChanges(root), { added: 1, files: 2 });
  for (const entry of ['ten (T10)', 'eleven (T11)', 'twelve (T12)', 'old two (T2)']) assert.equal(times(log(), entry), 1, entry);
  assert.notEqual(log(), first); assert.equal(existsSync(join(root, 'CHANGELOG.md.next')), false);
});

test('lint refuses a hand edit of the unreleased section and a file that is not an entry; assembly then changes nothing (T3821)', t => {
  const { root, log, put } = fixture(t);
  writeFileSync(join(root, 'CHANGELOG.md'), log().replace('- **Added:** old one', '- **Added:** by hand (T5).\n- **Added:** old one'));
  assert.match(checkChanges(root).join(), /edited by hand/);
  const before = log(); put('T10.md', '- **Added:** ten (T10).\n');
  assert.throws(() => assembleChanges(root), /edited by hand/);
  assert.equal(log(), before); assert.ok(existsSync(join(root, 'changes/T10.md')));
  // A correction that was meant.
  sealChangelog(root); assert.deepEqual(checkChanges(root), []);
  // A released version's text is not the section's.
  writeFileSync(join(root, 'CHANGELOG.md'), log().replace('- First.', '- First one.')); assert.deepEqual(checkChanges(root), []);
  for (const [name, text, why] of [['notes.md', '- x\n', /after its task/], ['T13.md', 'no dash\n', /each entry/], ['T14.md', '', /each entry/], ['T15.md', '- x\n# Head\n', /no heading/], ['T16.md', '- x\n=======\n- y\n', /merge marker/]]) {
    put(name, text); assert.match(changeFiles(root).errors.join(), why, name); rmSync(join(root, 'changes', name));
  }
});
