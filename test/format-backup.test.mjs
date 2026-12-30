import { stripKindMailSql, fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION } from '../dist/storage.js';
import { ServerState, serverStatePath } from '../dist/server-state.js';
import { backupBeforeFormat, newerFormatHelp } from '../dist/format-backup.js';

/** A workspace with a task and mail, in a folder with a space and a quote in its name. */
function fixture(t) {
  const top = mkdtempSync(join(tmpdir(), 'sassato-format-')), dir = join(top, "Anna's work"), db = join(dir, 'state.db');
  t.after(() => { chmodSync(dir, 0o700); rmSync(top, { recursive: true, force: true }); });
  mkdirSync(dir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SASSATO_')));
  const run = (args, path = db) => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', path, '--workspace', 'team', ...args], { encoding: 'utf8', env });
  const ok = (args, path) => { const r = run(args, path); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r; };
  ok(['init', '--config', fixtureConfig]); ok(['add', 'Paint the shed', '--as', 'a']); ok(['send', 'b', 'Written before the change', '--as', 'a']);
  const sql = (text, path = db) => { const d = new DatabaseSync(path); try { d.exec(text); } finally { d.close(); } };
  return { dir, db, run, ok, sql, copies: () => readdirSync(dir).filter((name) => name.includes('.format-')) };
}
/** All there is in a database: its format, its tables' texts and every row. */
const all = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const parts = db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all();
    return { format: db.prepare('PRAGMA user_version').get().user_version, check: db.prepare('PRAGMA integrity_check').get().integrity_check, parts,
      rows: parts.filter((p) => p.type === 'table' && !/^search_|^sqlite_stat/.test(p.name)).map((p) => [p.name, db.prepare(`SELECT * FROM "${p.name}"`).all()]) };
  } finally { db.close(); }
};

test('no copy for a new database, and none while the format stays', (t) => {
  const { ok, copies } = fixture(t);
  assert.equal(ok(['migrate']).stderr, '');
  assert.deepEqual(copies(), []);
});

test('the first write of a new version leaves the older database whole beside it, says where, and once only', (t) => {
  const { dir, db, run, ok, sql, copies } = fixture(t);
  sql(`${stripKindMailSql}PRAGMA user_version=47;`);
  const before = all(db);
  // Reading never changes the format, so it makes no copy either.
  assert.equal(run(['tasks']).status, 3); assert.deepEqual(copies(), []);
  const said = ok(['add', 'Written after the change', '--as', 'a', '--json']);
  assert.equal(copies().length, 1);
  const copy = join(dir, copies()[0]);
  assert.match(copies()[0], /^state\.db\.format-47-\d{4}-\d\d-\d\dT[\d-]+\.\d+Z\.db$/);
  assert.ok(said.stderr.includes(`changed from 47 to ${SCHEMA_VERSION}`) && said.stderr.includes(copy), said.stderr);
  assert.equal(JSON.parse(said.stdout).title, 'Written after the change');
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.deepEqual(all(copy), before);
  assert.equal(all(db).format, SCHEMA_VERSION);
  assert.equal(ok(['add', 'Another', '--as', 'a']).stderr.includes('format'), false);
  assert.equal(copies().length, 1);
});

test('migrate names the copy, and a restore of an older backup makes none', (t) => {
  const { dir, db, ok, sql, copies } = fixture(t);
  sql(`${stripKindMailSql}PRAGMA user_version=47;`);
  const { backup } = JSON.parse(ok(['migrate', '--json']).stdout);
  assert.equal(backup, join(dir, copies()[0]));
  ok(['restore', backup, '--db', join(dir, 'state-restored.db')], db);
  assert.equal(readdirSync(dir).filter((name) => name.includes('.format-')).length, 1);
});

test('a backup says what it leaves out where a server keeps its keys and passkeys beside the database, and nothing elsewhere (T6904)', (t) => {
  const { dir, db, ok } = fixture(t), backup = (name) => JSON.parse(ok(['backup', join(dir, name), '--as', 'human', '--json']).stdout);
  assert.deepEqual(backup('local.db'), { path: join(dir, 'local.db'), scope: 'all workspaces', schema: SCHEMA_VERSION });
  new ServerState(db).close();
  const { left_out, ...rest } = backup('server.db');
  assert.match(left_out, /keys and passkeys are not in this backup.*`sassato snapshot take DIR` holds both files/);
  assert.deepEqual(rest, { path: join(dir, 'server.db'), scope: 'all workspaces', schema: SCHEMA_VERSION });
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('server') || name.startsWith('local')).sort(), ['local.db', 'server.db']);
  assert.ok(readdirSync(dir).includes(serverStatePath(db).slice(dir.length + 1)), 'its own file is left where it is');
});

test('without room for the copy, or when the change fails, the database is as it was and no copy is left', (t) => {
  const { dir, db, run, sql, copies } = fixture(t);
  sql(`${stripKindMailSql}PRAGMA user_version=47;`);
  // One connection stays open, so that the database's own side files are there while the folder is closed.
  const open = new DatabaseSync(db); open.prepare('SELECT count(*) FROM tasks').get();
  try {
    if (process.getuid?.() !== 0) {
      chmodSync(dir, 0o500);
      const refused = run(['add', 'Not written', '--as', 'a']);
      chmodSync(dir, 0o700);
      assert.equal(refused.status, 3); assert.match(refused.stderr, /The database was not changed: .*backup.* could not be written/);
    }
  } finally { open.close(); }
  assert.equal(all(db).format, 47); assert.deepEqual(copies(), []);
  sql('CREATE TABLE archive_kind_mail(x);');
  assert.notEqual(run(['migrate']).status, 0);
  assert.equal(all(db).format, 47); assert.deepEqual(copies(), []);
});

test('an older version that meets a newer database says what to do, and its command goes back', (t) => {
  const { dir, db, run, ok, sql } = fixture(t);
  const newer = SCHEMA_VERSION + 1, at = '2026-01-02T03-04-05.678Z';
  ok(['backup', join(dir, `state.db.format-${SCHEMA_VERSION}-${at}.db`), '--as', 'human']);
  // An earlier copy, one this version cannot read either, and a file that only looks like one.
  for (const name of [`state.db.format-${SCHEMA_VERSION}-2025-01-02T03-04-05.678Z.db`, `state.db.format-${newer}-2027-01-02T03-04-05.678Z.db`, `state.db.format-1-$(touch x)-${at}.db`]) copyFileSync(db, join(dir, name));
  ok(['add', 'Written by the newer version', '--as', 'a']); sql(`PRAGMA user_version=${newer};`);
  for (const args of [['tasks'], ['add', 'x', '--as', 'a'], ['migrate']]) {
    const { status, stderr } = run(args);
    assert.equal(status, 3, args[0]);
    assert.match(stderr, new RegExp(`Its format is ${newer} and this version reads up to ${SCHEMA_VERSION}\\. Nothing was changed\\. Install the newer version again`));
    assert.match(stderr, /stop all work, move '\/.*\/state\.db', '\/.*\/state\.db-wal' and '\/.*\/state\.db-shm' aside/);
  }
  const command = /run: (sassato restore .*?) \(the copy/.exec(run(['tasks', '--json']).stderr.replaceAll('\\\\', '\\'))[1];
  assert.ok(command.includes(at), command);
  for (const suffix of ['', '-wal', '-shm']) rmSync(db + suffix, { force: true });
  const shell = spawnSync('sh', ['-c', `sassato() { "${process.execPath}" "${resolve('bin/sassato.js')}" "$@"; }\n${command}`], { cwd: dirname(dir), encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  const tasks = ok(['tasks']).stdout;
  assert.match(tasks, /Paint the shed/); assert.doesNotMatch(tasks, /newer version/);
});

test('the copies of two databases in one folder are never taken for each other', (t) => {
  const { dir, db } = fixture(t), other = join(dir, 'state');
  copyFileSync(db, other);
  // The other's is the later one, the case where the newest of both would be the wrong one.
  const own = backupBeforeFormat(db, SCHEMA_VERSION, new Date('2026-01-02T03:04:05.678Z')), others = backupBeforeFormat(other, SCHEMA_VERSION, new Date('2026-01-02T03:04:05.999Z'));
  const named = (path) => /run: sassato restore '(.*?)' --db '(.*?)'/.exec(newerFormatHelp(path, SCHEMA_VERSION + 1, SCHEMA_VERSION).replaceAll("'\\''", '%')).slice(1).map((each) => each.replaceAll('%', "'"));
  assert.deepEqual(named(db), [own, db]); assert.deepEqual(named(other), [others, other]);
  rmSync(own); assert.doesNotMatch(newerFormatHelp(db, SCHEMA_VERSION + 1, SCHEMA_VERSION), /sassato restore/);
});

test('a copy never takes the place of another of the same moment', (t) => {
  const { dir, db, ok, copies } = fixture(t), at = new Date('2026-01-02T03:04:05.678Z');
  const first = backupBeforeFormat(db, SCHEMA_VERSION, at), before = all(first);
  ok(['add', 'Written since', '--as', 'a']);
  assert.throws(() => backupBeforeFormat(db, SCHEMA_VERSION, at), /The database was not changed: .*EEXIST/);
  assert.deepEqual(all(first), before);
  assert.deepEqual(copies(), [first.slice(dir.length + 1)]);
});

test('with no copy to go back to, it says so without naming one', (t) => {
  const { run, sql } = fixture(t);
  sql(`PRAGMA user_version=${SCHEMA_VERSION + 1};`);
  const { stderr } = run(['tasks']);
  assert.match(stderr, /or restore a backup made with this version or an older one/); assert.doesNotMatch(stderr, /sassato restore/);
});

test('the release: one file name in the workflow and the README, and the job that may write runs no code of the repository', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8'), [pack, draft] = workflow.split('\n  draft:\n');
  assert.match(readFileSync('README.md', 'utf8'), /\nnpm install --global https:\/\/github\.com\/smithable\/sassato\/releases\/latest\/download\/sassato\.tgz\n/);
  assert.match(pack, /--silent\)" sassato\.tgz\n/); assert.match(draft, /gh release create "\$GITHUB_REF_NAME" sassato\.tgz --draft /);
  assert.doesNotMatch(pack, /contents: write|github\.token|secrets\./); assert.doesNotMatch(draft, /checkout|npm |node /);
  for (const [, version] of workflow.matchAll(/uses: \S+@(\S+)/g)) assert.match(version, /^[0-9a-f]{40}$/);
});

test('a tag that is not the version, not on main or without its changes is no release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-release-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sh = (line) => { const r = spawnSync('bash', ['-c', line], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }); return r; };
  const commit = 'git add -A && git -c user.name=x -c user.email=x@example.com commit -qm x';
  assert.equal(sh(`git init -qb main && echo '{"version":"1.2.3"}' > package.json && printf '# Changelog\\n\\n## 1.3.0 — unreleased\\n\\n## 1.2.3\\n' > CHANGELOG.md && ${commit} && git update-ref refs/remotes/origin/main HEAD`).status, 0);
  const tried = (tag) => { const r = sh(`bash '${resolve('scripts/release-check.sh')}' '${tag}'`); return [r.status, r.stderr]; };
  assert.deepEqual(tried('v1.2.3'), [0, '']);
  for (const tag of ['', '1.2.3', 'v1.2.3-x', 'v1.2.4']) assert.equal(tried(tag)[0], 1, tag);
  assert.equal(sh(`printf '# Changelog\\n\\n## 1.2.3 — unreleased\\n' > CHANGELOG.md && ${commit}`).status, 0);
  assert.match(tried('v1.2.3')[1], /not on main/);
  assert.equal(sh('git update-ref refs/remotes/origin/main HEAD').status, 0);
  assert.match(tried('v1.2.3')[1], /no section of its own/);
});
