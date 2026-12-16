import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEvidence, RELEASE_REPOSITORIES } from '../dist/release-evidence.js';
import { collect, health, parseHealth, REPOSITORIES, write } from '../web/release-evidence.mjs';

const folder = (t) => { const dir = mkdtempSync(join(tmpdir(), 'release-evidence-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const A = 'a'.repeat(40), NOW = Date.parse('2026-01-02T12:00:00.000Z');
const file = (fields = {}) => ({ version: 1, checked_at: '2026-01-02T11:55:00.000Z', proven: true, history_from: '2025-12-01T00:00:00.000Z', repositories: { 'smithable/smithable': [A], 'smithable/smithable-cloud': [A] }, ...fields });
const both = (repositories) => file({ repositories: { ...file().repositories, ...repositories } });

/** A clone with a merged branch and a commit after the one that is released. */
function clone(t) {
  const dir = folder(t), git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'one');
  git('checkout', '-q', '-b', 'work'); git('commit', '-q', '--allow-empty', '-m', 'two'); const inside = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '-m', 'merge', 'work'); const merge = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'later'); return { dir, merge, inside, later: git('rev-parse', 'HEAD') };
}

test('only a recent, whole and private file of the right form proves anything', (t) => {
  const path = join(folder(t), 'release.json');
  const state = (value, mode = 0o600) => { rmSync(path, { force: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); chmodSync(path, mode); const e = readEvidence(path, NOW); if (e.state !== 'current') assert.equal(e.contains.size, 0); return e.state; };
  assert.equal(state(file()), 'current');
  assert.ok(readEvidence(path, NOW).contains.get('smithable/smithable').has(A));
  assert.equal(readEvidence(undefined, NOW).state, 'missing');
  assert.equal(readEvidence(`${path}-none`, NOW).state, 'missing');
  assert.equal(state(file({ checked_at: '2026-01-02T11:29:00.000Z' })), 'stale');
  assert.equal(state(file({ checked_at: '2026-01-02T12:05:00.000Z' })), 'stale', 'ahead of the clock');
  for (const wrong of ['', '{', 'null', '[]', file({ version: 2 }), file({ proven: false }), file({ proven: 'true' }), file({ checked_at: 'soon' }), file({ checked_at: undefined }), file({ repositories: undefined }), file({ repositories: {} }),
    file({ history_from: undefined }), file({ history_from: '2026-01-03T00:00:00.000Z' }), both({ 'smithable/smithable-cloud': undefined }), both({ 'smithable/smithable-cloud': [] }), both({ 'example/other': [A] }),
    both({ 'smithable/smithable': [A, 'abc1234'] }), both({ 'smithable/smithable': A }), file({ repositories: { 'Smithable/Smithable': [A], 'smithable/smithable-cloud': [A] } })])
    assert.equal(state(wrong), 'failed', JSON.stringify(wrong));
  assert.equal(state(file(), 0o622), 'failed', 'others may write it');
  state(file()); symlinkSync(path, `${path}-link`);
  assert.equal(readEvidence(`${path}-link`, NOW).state, 'failed');
});

test('the health answer is read whole or not at all', () => {
  assert.deepEqual(parseHealth('ok 20260102110000 abc1234 def5678\n'), { 'smithable/smithable-cloud': 'abc1234', 'smithable/smithable': 'def5678' });
  for (const wrong of ['', 'ok', '<!doctype html>', 'ok 20260102110000 abc1234', 'ok 20260102110000 abc1234 --all', 'ok 20260102110000 abc1234 def5678 more', 'ok 20260102110000 abc1234 def5678\n\n', 'ok 20260102110000 abc1234 def5678\nmore', 'bad 20260102110000 abc1234 def5678'])
    assert.throws(() => parseHealth(wrong), /did not name a release/);
});

test('an answer with a tail is refused whole, and so is one that is not a success', async () => {
  const line = 'ok 20260102110000 abc1234 def5678\n', asks = (body, status = 200) => health(async (url, options) => { assert.deepEqual([url, options.redirect], ['https://smithable.ai/health', 'error']); return new Response(body, { status }); });
  assert.equal(await asks(line), line);
  await assert.rejects(asks(line + ' '.repeat(400) + 'more'), /more than a release line/);
  await assert.rejects(asks(line, 503), /answered 503/);
  assert.deepEqual([...REPOSITORIES].sort(), [...RELEASE_REPOSITORIES].sort());
});

test('a release contains all its ancestors, and nothing after it; one failure leaves no proof', async (t) => {
  const one = clone(t), two = clone(t), clones = { 'smithable/smithable-cloud': one.dir, 'smithable/smithable': two.dir };
  const says = (a, b) => ({ read: async () => `ok 20260102110000 ${a.slice(0, 9)} ${b.slice(0, 9)}` });
  const value = await collect(clones, says(one.merge, two.later));
  assert.equal(value.proven, true);
  assert.ok(value.repositories['smithable/smithable-cloud'].includes(one.merge) && !value.repositories['smithable/smithable-cloud'].includes(one.later));
  assert.ok(value.repositories['smithable/smithable'].includes(two.later) && value.repositories['smithable/smithable'].includes(two.inside));
  // A clone cut short could miss an ancestor without knowing it.
  const cut = folder(t); execFileSync('git', ['clone', '-q', '--depth', '1', `file://${two.dir}`, cut]);
  assert.equal((await collect({ ...clones, 'smithable/smithable': cut }, says(one.merge, two.later))).proven, false);
  const path = join(folder(t), 'release.json');
  await write(path, value);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readEvidence(path).state, 'current');
  for (const [where, how] of [[clones, says(one.merge, 'f'.repeat(40))], [{ 'smithable/smithable': two.dir }, says(one.merge, two.merge)], [clones, { read: async () => { throw new Error('no answer'); } }]]) {
    const failed = await collect(where, how);
    assert.deepEqual([failed.proven, failed.repositories], [false, undefined]);
    // It replaces the proof from before.
    await write(path, failed);
    assert.equal(readEvidence(path).state, 'failed');
  }
  assert.deepEqual(readdirSync(join(path, '..')), ['release.json']);
});
