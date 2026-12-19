import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import * as tasks from '../dist/tasks.js';
import { closedSince, renderClosed } from '../dist/prune.js';
import { missingPaths, verifyOf } from '../dist/verify-line.js';

const cli = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-verify-'));
  const db = join(dir, 'state.db'), s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']); s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, db };
}
const raw = (db, args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'builder', ...args], {
  encoding: 'utf8', timeout: 5000, env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' },
});

test('revision-qualified evidence does not hide missing local paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, 'removed.ts');
  assert.deepEqual(missingPaths('Evidence: git diff abcdef1 1234567 -- src/removed.ts after checkout cleanup'), []);
  assert.deepEqual(missingPaths(`Evidence: (git diff abcdef1 1234567 -- src/removed.ts), local ${missing}:12`), [missing]);
  assert.deepEqual(missingPaths('Evidence: https://example.com/src/removed.ts'), []);
  assert.deepEqual(missingPaths('Evidence: src/definitely-missing-t3832.ts'), ['src/definitely-missing-t3832.ts']);
  assert.deepEqual(missingPaths('Evidence: git diff main HEAD -- src/definitely-missing-t3832.ts'), ['src/definitely-missing-t3832.ts']);
  assert.deepEqual(missingPaths(`Evidence: git:abcdef1:${missing}`), []); // An ambiguous token is not a local path.
  // The boundaries the documentation names (T4363): a closing parenthesis ends the exempt file, an opening one does not; backticks hide the command.
  assert.deepEqual(missingPaths('Evidence: the (git diff abcdef1 1234567 -- src/removed.ts) output'), []);
  assert.deepEqual(missingPaths('Evidence: git diff abcdef1 1234567 -- src/removed.ts('), ['src/removed.ts']);
  assert.deepEqual(missingPaths('Evidence: `git diff abcdef1 1234567 -- src/removed.ts`'), ['src/removed.ts']);
});

test('verifyOf: the two forms, the last one wins, anything else is not a Verify line', () => {
  assert.equal(verifyOf(['Verify: smithable.ai/apps in release 0.9.4 | pnpm smithable studio']), 'smithable.ai/apps in release 0.9.4 | pnpm smithable studio');
  assert.equal(verifyOf(['Verify: nothing to see: a script on the machine']), 'nothing to see: a script on the machine');
  assert.equal(verifyOf(['Verify: old | cmd one\nlater\nVerify: new | cmd two']), 'new | cmd two');
  assert.equal(verifyOf(['newer, none', 'Verify: a | b']), 'a | b', 'newest note first, and a note without the line is skipped');
  assert.equal(verifyOf(['Fixed.\r\nVerify: p | c\r\nlater']), 'p | c', 'CRLF notes');
  for (const bad of ['Verify:', 'Verify: only a page', 'Verify: | cmd', 'Verify: page |', 'verify later', 'Verify: nothing to see:', 'Verify: || cmd', 'Verify: a || ', 'Verify: page || cmd']) assert.equal(verifyOf([bad]), null, bad);
});

test('done on a task marked Johan feedback needs a Verify line; others close as before', (t) => {
  const { s, db } = fixture(t);
  const plain = tasks.addTask(s, { title: 'Plain' }); tasks.takeTask(s, plain.id); tasks.doneTask(s, plain.id);
  const marked = tasks.addTask(s, { title: 'His report', johanFeedback: true }); tasks.takeTask(s, marked.id);
  assert.throws(() => tasks.doneTask(s, marked.id), /marked Johan feedback[\s\S]*Verify: <a smithable\.ai page and the release it is in> \| <a local command>\nBoth halves are needed[\s\S]*\n  Verify: https:\/\/smithable\.ai\/apps, release 0\.9\.3 \| pnpm test[\s\S]*\n  Verify: nothing to see: <why>/);
  // The example line in the refusal is itself a line that closes.
  assert.ok(verifyOf(['Verify: https://smithable.ai/apps, release 0.9.3 | pnpm test -- packages/core']));
  tasks.noteTask(s, marked.id, 'Fixed in #5. Verify: only a page');
  assert.throws(() => tasks.doneTask(s, marked.id), /Verify:/);
  tasks.noteTask(s, marked.id, 'Merged as #5.\nVerify: smithable.ai/studio in release 0.9.4 | pnpm smithable studio');
  tasks.doneTask(s, marked.id);
  const other = tasks.addTask(s, { title: 'Nothing to see' }); tasks.takeTask(s, other.id); tasks.noteTask(s, other.id, 'Merged as #6\nVerify: nothing to see: a machine script');
  tasks.updateTask(s, other.id, { version: s.task(other.id).version, johanFeedback: true }); tasks.doneTask(s, other.id);
  const r = raw(db, ['tasks', '--closed-since', '2000-01-01', '--johan-feedback', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const items = JSON.parse(r.stdout).items;
  assert.deepEqual(items.map((i) => [i.id, i.johan_feedback, i.verify]), [
    [marked.id, true, 'smithable.ai/studio in release 0.9.4 | pnpm smithable studio'], [other.id, true, 'nothing to see: a machine script'],
  ]);
  const all = closedSince(s, { since: '2000-01-01' }).items;
  assert.deepEqual(all.map((i) => i.johan_feedback), [false, true, true]);
  assert.equal(all[0].verify, null);
  assert.match(renderClosed({ since: 'x', has_more: false, items: [items[0]] }), /\n    Verify: smithable\.ai\/studio in release 0\.9\.4 \| pnpm smithable studio$/);
});

test('a valid Verify note is not forgotten behind many later notes', (t) => {
  const { s } = fixture(t);
  const a = tasks.addTask(s, { title: 'Many notes', johanFeedback: true }); tasks.takeTask(s, a.id);
  tasks.noteTask(s, a.id, 'Verify: p | c');
  for (let i = 0; i < 60; i++) tasks.noteTask(s, a.id, `note ${i}`);
  tasks.doneTask(s, a.id);
});

test('a note from before a reopen is not the closing Verify line; tasks --johan-feedback lists the open ones', (t) => {
  const { s, db } = fixture(t);
  const a = tasks.addTask(s, { title: 'Reopened', johanFeedback: true }); tasks.takeTask(s, a.id);
  tasks.noteTask(s, a.id, 'Verify: p | c'); tasks.doneTask(s, a.id);
  tasks.reopenTask(s, a.id, 'not fixed'); tasks.takeTask(s, a.id);
  assert.throws(() => tasks.doneTask(s, a.id), /Verify:/);
  tasks.addTask(s, { title: 'Not marked' });
  const r = raw(db, ['tasks', '--johan-feedback', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).items.map((i) => i.id), [a.id]);
});
