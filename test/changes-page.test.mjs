import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Everything here is made up; the key is put together so that no scanner takes the file for a leak.
const KEY = ['sk', 'ant', 'api03', 'Zz9'.repeat(12)].join('-');
const bin = resolve('bin/sassato.js'), sha = (n) => String(n).repeat(40).slice(0, 40), SINCE = new Date(Date.now() - 86_400_000).toISOString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-changes-')), db = join(dir, 'state.db'), proof = join(dir, 'release.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '' } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const as = (role) => [['--as', role], { role }];
  const act = (role, ...args) => run([...args, '--as', role], { role });
  /** A closed task of b's with a Verify line, merged as the pull requests given: [repository#number, commit]. */
  const done = (title, pulls, { verify = `https://example.org/${title.replace(/\W+/g, '-')}, release 1 | none`, args = [], close = true } = {}) => {
    const { id } = act('b', 'add', title, ...args);
    act('b', 'take', id);
    act('b', 'note', id, `Evidence: merged, the tests pass${verify ? `\nVerify: ${verify}` : ''}`);
    for (const [pull, commit] of pulls) act('b', 'merge', 'record', pull, '--commit', commit, '--task', id);
    if (close) act('b', 'done', id);
    return id;
  };
  const evidence = (commits, fields = {}) => writeFileSync(proof, JSON.stringify({ version: 1, checked_at: new Date().toISOString(), proven: true, history_from: new Date(Date.now() - 60 * 86_400_000).toISOString(), repositories: { 'smithable/smithable': commits, 'smithable/smithable-cloud': [sha(0)] }, ...fields }), { mode: 0o600 });
  const read = (viewer = 'eye', since = SINCE, options) => raw(['changes-page', '--since', since, '--json', '--as', viewer], options);
  const page = () => { const r = read(); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const allow = (value = 'eye') => run(['workspace', 'set', '--changes-viewers', value, '--as', 'human']);
  for (const workspace of ['team', 'other']) { run(['init'], { workspace }); for (const viewer of ['eye', 'ear']) run(['role', 'set', viewer, '--viewer', '--as', 'human'], { workspace }); }
  run(['workspace', 'set', '--release-evidence', proof, '--as', 'human']);
  return { db, proof, raw, run, as, act, done, evidence, read, page, allow };
}
const seen = (page) => page.changes.flatMap((c) => c.tasks.map((task) => task.id)).sort();

test('refused by default; a human names a viewer, in one workspace, and takes it back', (t) => {
  const { raw, read, allow, page } = fixture(t);
  for (const who of ['eye', 'ear', 'a', 'b', 'human']) assert.equal(read(who).status, 3, who);
  for (const value of ['a', 'human', 'nobody', '*']) assert.notEqual(raw(['workspace', 'set', '--changes-viewers', value, '--as', 'human']).status, 0, value);
  for (const role of ['b', 'eye']) for (const who of ['b', 'eye', 'human']) assert.notEqual(raw(['workspace', 'set', '--changes-viewers', 'eye', '--as', who], { role }).status, 0);
  for (const path of ['release.json', '../x', '/a\nb']) assert.notEqual(raw(['workspace', 'set', '--release-evidence', path, '--as', 'human']).status, 0, path);
  assert.equal(read().status, 3, 'a refused grant gives nothing');
  allow();
  assert.deepEqual(page().changes, []);
  assert.equal(read('ear').status, 3);
  assert.equal(read('eye', SINCE, { workspace: 'other' }).status, 3);
  for (const role of ['a', 'b']) assert.equal(read('eye', SINCE, { role }).status, 3, `a session of ${role} as the viewer`);
  for (const since of ['soon', '2020-01-01']) assert.equal(read('eye', since).status, 2, since);
  assert.equal(raw(['changes-page', '--as', 'eye']).status, 2);
  for (const args of [['merge', 'show', '#1'], ['stats'], ['stats', 'tasks'], ['pending-questions', '--for', 'human'], ['said', 'page'], ['disclose', 'T1', 'safe', 'x']]) assert.equal(raw([...args, '--as', 'eye']).status, 3, args.join(' '));
  allow('none');
  assert.equal(read().status, 3);
});

test('work nobody reviewed, and a security finding, is a bare number until its release is proven', (t) => {
  const { act, done, evidence, read, page, allow } = fixture(t);
  allow();
  const plain = done('Plain words', [['smithable/smithable#1', sha(1)]], { args: ['--johan-feedback', '--category', 'studio'] });
  const marked = done('Marked hole', [['smithable/smithable#2', sha(2)]]), area = done('Area hole', [['smithable/smithable#3', sha(3)]], { args: ['--area', 'security'] });
  act('a', 'disclose', marked, 'security', 'a finding');
  act('a', 'disclose', area, 'safe', 'read it');
  const bare = (why) => {
    const result = read(), got = JSON.parse(result.stdout);
    assert.deepEqual([got.changes, got.withheld], [[], [plain, marked, area]], why);
    for (const hidden of ['Plain', 'hole', 'example', sha(1), sha(2), 'feedback', 'studio', 'finding']) assert.ok(!result.stdout.includes(hidden), `${why}: ${hidden}`);
  };
  bare('no evidence');
  evidence([sha(1), sha(2), sha(3)], { checked_at: new Date(Date.now() - 45 * 60_000).toISOString() }); bare('stale');
  evidence([sha(1), sha(2), sha(3)], { proven: false }); bare('failed');
  evidence([sha(9)]); bare('not in the release');
  evidence([sha(1), sha(2)]);
  const result = page();
  assert.deepEqual([seen(result), result.withheld], [[plain, marked].sort(), [area]]);
  assert.deepEqual(result.changes.find((c) => c.pull === 'smithable/smithable#1'), { pull: 'smithable/smithable#1', merged_at: result.changes.find((c) => c.pull === 'smithable/smithable#1').merged_at, release: 'released',
    tasks: [{ id: plain, title: 'Plain words', verify: 'https://example.org/Plain-words, release 1 | none', feedback: true, category: 'studio' }] });
});

test('a review as safe is another role\'s, holds for what was read, and never shows a finding', (t) => {
  const { raw, act, done, evidence, page, allow } = fixture(t);
  allow(); evidence([sha(9)]);
  const one = done('First work', [['smithable/smithable#1', sha(1)]]), two = done('Second work', [['example/tool#2', sha(2)]]);
  assert.match(raw(['disclose', one, 'safe', 'mine', '--as', 'b'], { role: 'b' }).stderr, /your own work/);
  for (const wrong of [['disclose', one], ['disclose', one, 'fine', 'x'], ['disclose', one, 'safe'], ['disclose', 'T99', 'safe', 'x']]) assert.notEqual(raw([...wrong, '--as', 'a'], { role: 'a' }).status, 0, wrong.join(' '));
  assert.deepEqual(seen(page()), []);
  for (const id of [one, two]) act('a', 'disclose', id, 'safe', 'read the title and the line');
  assert.deepEqual(page().changes.map((c) => [c.pull, c.release]).sort(), [['example/tool#2', 'elsewhere'], ['smithable/smithable#1', 'waiting']]);
  // Something new to show has not been reviewed.
  act('b', 'merge', 'record', 'smithable/smithable#5', '--commit', sha(5), '--task', one);
  assert.deepEqual([seen(page()), page().withheld], [[two], [one]]);
  act('a', 'disclose', one, 'safe', 'read it again');
  assert.equal(page().changes.length, 3);
  // Anyone may call it a finding; after that no role makes it safe, the one that marked it last no more than another.
  act('b', 'disclose', one, 'security', 'it is one after all');
  act('a', 'disclose', one, 'security', 'so it is');
  assert.deepEqual(page().withheld, [one]);
  for (const role of ['a', 'b']) assert.equal(raw(['disclose', one, 'safe', 'no', '--as', role], { role }).status, 3, role);
  assert.equal(raw(['disclose', one, 'safe', 'it is not', '--as', 'human']).status, 0);
  assert.deepEqual(page().withheld, []);
  act('a', 'disclose', one, 'security', 'again');
  assert.equal(raw(['disclose', one, 'safe', 'a human did before', '--as', 'a'], { role: 'a' }).status, 3);
  // 'waiting' says it is not in the release: only where the history reaches back to the merge.
  evidence([sha(9)], { history_from: new Date(Date.now() - 1000 * 3600).toISOString() });
  assert.equal(page().changes.find((c) => c.pull === 'example/tool#2').release, 'elsewhere');
  act('a', 'disclose', two, 'safe', 'still');
  const three = done('Third work', [['smithable/smithable#8', sha(8)]]); act('a', 'disclose', three, 'safe', 'read it');
  evidence([sha(9)], { history_from: new Date(Date.now() - 1).toISOString(), checked_at: new Date().toISOString() });
  assert.equal(page().changes.find((c) => c.pull === 'smithable/smithable#8').release, 'unknown');
});

test('a pull request for several tasks is shown only when each may be, and a task is released only when all of it is', (t) => {
  const { act, done, evidence, page, allow } = fixture(t);
  allow();
  const safe = done('Safe part', [['smithable/smithable#1', sha(1)]]), hole = done('Hidden part', [['smithable/smithable#1', sha(1)], ['smithable/smithable#2', sha(2)]]);
  const open = done('Not closed', [['smithable/smithable#3', sha(3)]], { close: false }), outside = done('Outside part', [['smithable/smithable#4', sha(4)], ['example/tool#1', sha(7)]]);
  act('a', 'disclose', safe, 'safe', 'read it');
  evidence([sha(1), sha(3), sha(4)]);
  assert.deepEqual([page().changes, page().withheld], [[], [safe, hole, open, outside]], 'one merge of each is not proven, or it is not closed');
  evidence([sha(1), sha(2), sha(3), sha(4)]);
  assert.deepEqual([page().changes.map((c) => c.pull).sort(), page().withheld], [['smithable/smithable#1', 'smithable/smithable#2'], [open, outside]]);
});

test('a text that may hold a secret is withheld also when the change is released', (t) => {
  const { db, done, evidence, read, allow } = fixture(t);
  allow();
  const id = done('Rotate it', [['smithable/smithable#1', sha(1)]], { verify: null });
  const open = new DatabaseSync(db); open.prepare('UPDATE tasks SET title=? WHERE id=?').run(`Uses ${KEY}`, Number(id.slice(1))); open.close();
  evidence([sha(1)]);
  const result = read();
  assert.ok(!result.stdout.includes(KEY));
  assert.deepEqual(JSON.parse(result.stdout).changes[0].tasks, [{ id, title: null, verify: null, feedback: false, category: null }]);
});
