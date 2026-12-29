import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readlinkSync, symlinkSync, lstatSync, chmodSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync, spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.INSTALL_LOAD_WAIT = '0';   // T2812: no test waits for the real load; the wait test sets its own

/** An installed build from before T6716, which answers its question as any command it does not know. */
const OLDER = "if(process.argv[3]==='restart-check'){console.error('sassato: Unknown command supervise restart-check. Run sassato --help.');process.exit(2);}";
// scripts/install.sh (T2564): every refusal before the switch leaves the installed build and the database alone.
function fixture(t, { folder = false, fake = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const bare = join(dir, 'origin.git'), clone = join(dir, 'clone');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', bare, clone);
  writeFileSync(join(clone, 'package.json'), fake ? '{"name":"fixture","version":"0.0.0","scripts":{"build":"mkdir -p dist && touch dist/cli.js","test":"touch tests-ran","smoke":"touch smoke-ran"}}\n' : '{"name":"fixture","version":"0.0.0"}\n');
  if (fake) {   // a project that builds, with a CLI that answers --version and fails doctor on the database named FAIL_DB
    writeFileSync(join(clone, 'package-lock.json'), '{"name":"fixture","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"0.0.0"}}}\n');
    mkdirSync(join(clone, 'bin'));
    writeFileSync(join(clone, 'bin', 'sassato.js'), 'const a=process.argv[2];if(a==="doctor"&&process.env.WS_LOG)require("fs").appendFileSync(process.env.WS_LOG,(process.env.SASSATO_WORKSPACE||"-")+"\\n");if(a==="--version")console.log(JSON.stringify({build:"fx1"}));else if(a==="doctor"&&process.env.SASSATO_DB===process.env.FAIL_DB)process.exit(1);else if(process.argv[3]==="restart-check"&&process.env.HELD_WORKER){console.error(process.env.HELD_WORKER);process.exit(4);}\n');
  }
  git(clone, 'add', '.'); git(clone, 'commit', '-q', '-m', 'main'); git(clone, 'push', '-q', 'origin', 'HEAD:main');
  const onMain = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', '-b', 'side'); writeFileSync(join(clone, 'x'), 'x'); git(clone, 'add', '.'); git(clone, 'commit', '-q', '-m', 'side');
  const offMain = git(clone, 'rev-parse', 'HEAD');
  // The installed build: a global prefix whose sassato is a link to an export folder with a dist/cli.js.
  const prefix = join(dir, 'prefix'), installed = join(dir, 'installed');
  // With folder, the installed package is a real folder at the prefix (as on the real machine), not a link.
  const pkg = join(prefix, 'lib', 'node_modules', 'sassato'), at = folder ? pkg : installed;
  mkdirSync(join(prefix, 'lib', 'node_modules'), { recursive: true }); mkdirSync(join(at, 'dist'), { recursive: true }); mkdirSync(join(at, 'bin'), { recursive: true });
  writeFileSync(join(at, 'dist', 'cli.js'), ''); writeFileSync(join(at, 'bin', 'sassato.js'), OLDER);
  if (!folder) symlinkSync(installed, pkg);
  const db = join(dir, 'state.db'); writeFileSync(db, '');
  // The `sassato` command the script calls after the switch: whatever the global package then is.
  const cmd = join(dir, 'cmd'); mkdirSync(cmd);
  writeFileSync(join(cmd, 'sassato'), `#!/bin/sh\nexec "${process.execPath}" "${pkg}/bin/sassato.js" "$@"\n`); chmodSync(join(cmd, 'sassato'), 0o755);
  // T3182: a gh of the fixture's own, never GitHub: it logs its arguments and answers from FAKE_GH_OUT, or fails without one.
  writeFileSync(join(cmd, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/gh.log"\n[ -n "$FAKE_GH_OUT" ] || { echo "could not connect" >&2; exit 1; }\ncat "$FAKE_GH_OUT"\n`); chmodSync(join(cmd, 'gh'), 0o755);
  const run = (...args) => spawnSync('bash', [resolve('scripts/install.sh'), '--repo', clone, ...args], { encoding: 'utf8', env: { ...process.env, HOME: dir, npm_config_offline: 'true', npm_config_audit: 'false', PATH: cmd + ':' + process.env.PATH, npm_config_prefix: prefix, SASSATO_DB: db, FAIL_DB: process.env.FAIL_DB ?? '' } });
  const untouched = () => folder ? assert.equal(lstatSync(pkg).isDirectory(), true) : assert.equal(readlinkSync(pkg), installed);
  const lockFile = join(prefix, 'lib', 'node_modules', 'sassato.lock');
  return { dir, run, onMain, offMain, untouched, lockFile, pkg, db, clone, git };
}

test('a commit that is not on origin/main, or does not exist, is refused and nothing is exported (T2564)', (t) => {
  const f = fixture(t);
  for (const [ref, text] of [[f.offMain, /not on origin\/main/], ['nonexistent-ref', /no such commit/]]) {
    const into = join(f.dir, `into-${ref.slice(0, 4)}`);
    const r = f.run('--commit', ref, '--into', into);
    assert.notEqual(r.status, 0); assert.match(r.stderr, text); assert.equal(existsSync(into), false); f.untouched();
  }
});

test('an export folder that exists is refused, and an argument it does not know is a usage error (T2564)', (t) => {
  const f = fixture(t);
  const r = f.run('--commit', f.onMain, '--into', f.dir);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /fresh folder/); f.untouched();
  const u = f.run('--force');
  assert.equal(u.status, 2); assert.match(u.stderr, /unknown argument/);
});

test('a build that fails leaves the installed build in place and installs nothing (T2564)', (t) => {
  const f = fixture(t);
  const into = join(f.dir, 'into');
  const r = f.run('--commit', f.onMain, '--into', into);   // the fixture has no lockfile, so npm ci fails
  assert.notEqual(r.status, 0); assert.equal(existsSync(join(into, 'src', 'INSTALLED_COMMIT')), false); f.untouched();
  assert.equal(existsSync(into), false, 'a run that fails before the switch removes the folder it made (T2818)');
});

test('a second install while one holds the lock is refused and touches nothing (T2564)', (t) => {
  const f = fixture(t);
  const holder = spawn('bash', ['-c', `exec 9>"${f.lockFile}"; flock 9; sleep 20`]);
  t.after(() => holder.kill());
  spawnSync('sleep', ['1']);
  const into = join(f.dir, 'into');
  const r = f.run('--commit', f.onMain, '--into', into);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /another install holds/); assert.equal(existsSync(into), false); f.untouched();
});

test('a real folder as the installed package is switched by two renames, and a failure after the switch renames it back (T2564)', (t) => {
  const ok = fixture(t, { folder: true, fake: true });
  const into = join(ok.dir, 'into');
  const r = ok.run('--commit', ok.onMain, '--into', into);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(readlinkSync(ok.pkg), join(into, 'src')); assert.equal(existsSync(join(into, 'old-build', 'dist', 'cli.js')), true);
  assert.match(r.stdout, /installed [0-9a-f]{40}/);

  const bad = fixture(t, { folder: true, fake: true });
  process.env.FAIL_DB = bad.db; t.after(() => { delete process.env.FAIL_DB; });
  const intoBad = join(bad.dir, 'into');
  const b = bad.run('--commit', bad.onMain, '--into', intoBad);   // doctor fails on the live database only, after the switch
  assert.notEqual(b.status, 0); assert.match(b.stderr, /is back in place/);
  bad.untouched(); assert.equal(existsSync(join(bad.pkg, 'dist', 'cli.js')), true); assert.equal(existsSync(join(intoBad, 'old-build')), false);
});

test('a worker that would refuse the supervisor\'s restart stops the install before the switch, in a dry run too (T6716)', (t) => {
  const f = fixture(t, { folder: true, fake: true });
  process.env.HELD_WORKER = 'builder generation 3 (blocked)'; process.env.INSTALL_RESTART_WAIT = '0';
  t.after(() => { delete process.env.HELD_WORKER; delete process.env.INSTALL_RESTART_WAIT; });
  const asked = join(f.dir, 'asked'), runs = () => existsSync(asked) ? readFileSync(asked, 'utf8').length : 0;
  // The installed build's answer by the number of the question; without one it does not know the command.
  const installed = (answer, code = 4) => writeFileSync(join(f.pkg, 'bin', 'sassato.js'), answer === undefined ? OLDER :
    `if(process.argv[3]==='restart-check'){const f=require('fs');f.appendFileSync(${JSON.stringify(asked)},'.');const n=f.readFileSync(${JSON.stringify(asked)},'utf8').length;if(${answer}){console.error(process.env.HELD_WORKER);process.exit(${code});}console.log('{"clear": true}');}`);
  const refused = (into, ...more) => {
    rmSync(asked, { force: true });
    const r = f.run('--commit', f.onMain, '--into', join(f.dir, into), ...more);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /builder generation 3 \(blocked\)[^]*could not be restarted after this install[^]*nothing was installed/);
    f.untouched(); assert.equal(existsSync(join(f.dir, into)), false); return r;
  };
  installed(undefined); assert.match(refused('copy', '--dry-run').stdout, /proof on a copy/); refused('copy');
  installed('true'); assert.doesNotMatch(refused('first', '--dry-run').stdout, /export/); assert.equal(runs(), 3, 'asked again before it counts');
  installed('n>1'); assert.match(refused('late').stdout, /proof on a copy/); assert.equal(runs(), 4);
  // A last question that fails in any other way is no yes, and the copy's answer from before does not stand in for it.
  installed('n>1', 1); refused('fails'); assert.equal(runs(), 4);
  // One that was only between two states holds nothing back, and the installed build's word is enough.
  installed('n===1'); rmSync(asked);
  const r = f.run('--commit', f.onMain, '--into', join(f.dir, 'through')); assert.equal(r.status, 0, r.stderr);
});

// T2818: the workspace, and the export folder of a run that failed.
const withWorkspaces = (db, names) => { const d = new DatabaseSync(db); d.exec('CREATE TABLE workspaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT)'); for (const n of names) d.prepare('INSERT INTO workspaces(name, created_at) VALUES (?, ?)').run(n, 'x'); d.close(); };

test('several workspaces need --workspace, refused before any step; an unknown one is refused (T2818)', (t) => {
  delete process.env.SASSATO_WORKSPACE;
  const f = fixture(t); withWorkspaces(f.db, ['a', 'b']);
  const into = join(f.dir, 'into');
  const r = f.run('--commit', f.onMain, '--into', into);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /2 workspaces; pass --workspace/); assert.equal(existsSync(into), false); f.untouched();
  const u = f.run('--commit', f.onMain, '--into', into, '--workspace', 'zzz');
  assert.notEqual(u.status, 0); assert.match(u.stderr, /no workspace zzz/); assert.equal(existsSync(into), false);
});

test('the workspace reaches the commands run on the copy: given, from the environment, or the only one (T2818)', (t) => {
  delete process.env.SASSATO_WORKSPACE;
  t.after(() => { delete process.env.WS_LOG; delete process.env.SASSATO_WORKSPACE; });
  const seen = (args, names, env) => {
    const f = fixture(t, { fake: true }); withWorkspaces(f.db, names);
    process.env.WS_LOG = join(f.dir, 'ws.log'); if (env) process.env.SASSATO_WORKSPACE = env; else delete process.env.SASSATO_WORKSPACE;
    const r = f.run('--commit', f.onMain, '--into', join(f.dir, 'into'), '--dry-run', ...args);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return readFileSync(process.env.WS_LOG, 'utf8').trim();
  };
  assert.equal(seen(['--workspace', 'b'], ['a', 'b']), 'b');
  assert.equal(seen([], ['a', 'b'], 'a'), 'a');
  assert.equal(seen([], ['only']), 'only');
});

test('a folder left by a run that failed is replaced; a finished or switched one, and any other folder, is refused (T2818)', (t) => {
  const f = fixture(t);
  const left = (name, files) => { const d = join(f.dir, name); mkdirSync(d); for (const x of files) writeFileSync(join(d, x), ''); return d; };
  const stale = left('stale', ['.install-sh', 'stray']);
  const r = f.run('--commit', f.onMain, '--into', stale);   // not a fake project: it fails again at npm ci, and removes what it made
  assert.match(r.stderr, /earlier run that failed before the switch; replacing/); assert.equal(existsSync(join(stale, 'stray')), false); assert.equal(existsSync(stale), false);
  for (const files of [['.install-sh', 'done', 'keep'], ['.install-sh', 'switched', 'keep'], ['keep']]) {
    const d = left('kept-' + files.join('-'), files);
    const k = f.run('--commit', f.onMain, '--into', d);
    assert.notEqual(k.status, 0); assert.match(k.stderr, /fresh folder/); assert.equal(existsSync(join(d, 'keep')), true, files.join());
  }
  f.untouched();
});

test('a symbolic link as the export folder is refused and its target left alone (T2818)', (t) => {
  const f = fixture(t); const target = join(f.dir, 'target'); mkdirSync(target); writeFileSync(join(target, '.install-sh'), ''); writeFileSync(join(target, 'keep'), '');
  const link = join(f.dir, 'link'); symlinkSync(target, link);
  const r = f.run('--commit', f.onMain, '--into', link);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /symbolic link/); assert.equal(existsSync(join(target, 'keep')), true);
});

test('a dry run that passes leaves its folder marked done, so the next run refuses it (T2818)', (t) => {
  delete process.env.SASSATO_WORKSPACE;
  const f = fixture(t, { fake: true }); const into = join(f.dir, 'into');
  const r = f.run('--commit', f.onMain, '--into', into, '--dry-run');
  assert.equal(r.status, 0, r.stderr + r.stdout); assert.equal(existsSync(join(into, 'done')), true);
  const again = f.run('--commit', f.onMain, '--into', into, '--dry-run');
  assert.notEqual(again.status, 0); assert.match(again.stderr, /fresh folder/); assert.equal(existsSync(join(into, 'done')), true);
});

test('the tests wait for the load to fall below the cores, up to INSTALL_LOAD_WAIT, and go on after that; 0 turns it off (T2812)', (t) => {
  delete process.env.SASSATO_WORKSPACE;
  const f = fixture(t, { fake: true }); const busy = join(f.dir, 'loadavg'); writeFileSync(busy, '999.00 999.00 999.00 1/1 1\n');
  const env = (extra) => { for (const [k, v] of Object.entries({ INSTALL_LOADAVG: busy, INSTALL_LOAD_POLL: '1', ...extra })) process.env[k] = v; t.after(() => { delete process.env.INSTALL_LOADAVG; delete process.env.INSTALL_LOAD_POLL; process.env.INSTALL_LOAD_WAIT = '0'; }); };
  env({ INSTALL_LOAD_WAIT: '2', INSTALL_LOAD_POLL: '30' });   // a poll longer than the wait is cut to the time left
  const r = f.run('--commit', f.onMain, '--into', join(f.dir, 'a'), '--dry-run');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /load 999 on \d+ cores: waiting for it to fall below the cores before the tests, 2 seconds at most \(INSTALL_LOAD_WAIT\)/);
  assert.match(r.stdout, /went on after [2-9] seconds, load 999/);
  process.env.INSTALL_LOAD_WAIT = '0';
  const off = f.run('--commit', f.onMain, '--into', join(f.dir, 'b'), '--dry-run');
  assert.equal(off.status, 0, off.stderr + off.stdout); assert.doesNotMatch(off.stdout, /waiting for it to fall/);
  writeFileSync(busy, '0.10 0.10 0.10 1/1 1\n'); process.env.INSTALL_LOAD_WAIT = '600';
  const quiet = f.run('--commit', f.onMain, '--into', join(f.dir, 'c'), '--dry-run');
  assert.equal(quiet.status, 0, quiet.stderr + quiet.stdout); assert.doesNotMatch(quiet.stdout, /waiting for it to fall|went on after/);
});

test('the script works under umask 077 and makes its folder and the database copy owner-only (T2967 L3)', () => {
  const text = readFileSync(resolve('scripts/install.sh'), 'utf8');
  assert.match(text, /^set -euo pipefail\numask 077/m);
  assert.match(text, /mkdir "\$into"[^\n]*\nchmod 700 "\$into"/);
  assert.match(text, /&& chmod 600 "\$1"[^]*\ncopy_live "\$into\/before\.db"/);
});

// T3182: the local npm test is skipped only for a commit on origin/main with a completed, successful CI run of that
// commit on a push to main (T3217: whatever the checkout's branch, HEAD or changes). Every other case runs the tests here. The smoke test always runs.
test('install.sh skips the local tests only for a commit GitHub CI passed on main, and runs them in every other case (T3182)', (t) => {
  const f = fixture(t, { fake: true });
  f.git(f.clone, 'checkout', '-q', '--detach', f.onMain);
  const run = (label, runs, prepare = () => {}, ref = f.onMain) => {
    const out = join(f.dir, `gh-${label}.json`);
    if (runs !== undefined) writeFileSync(out, typeof runs === 'string' ? runs : JSON.stringify(runs));
    process.env.FAKE_GH_OUT = runs === undefined ? '' : out; t.after(() => { delete process.env.FAKE_GH_OUT; });
    prepare();
    const into = join(f.dir, `into-${label}`), r = f.run('--commit', ref, '--into', into, '--dry-run');
    assert.equal(r.status, 0, label + ': ' + r.stderr + r.stdout);
    return { r, tests: existsSync(join(into, 'src', 'tests-ran')), smoke: existsSync(join(into, 'src', 'smoke-ran')) };
  };
  const ok = { databaseId: 4242, status: 'completed', conclusion: 'success', headSha: f.onMain, event: 'push', headBranch: 'main', createdAt: '2026-12-12T20:00:00Z' };
  const later = { createdAt: '2026-12-12T21:00:00Z', databaseId: 4343 };
  const green = run('green', [ok]);
  assert.equal(green.tests, false); assert.equal(green.smoke, true);
  assert.match(green.r.stdout, /GitHub CI run 4242 of github.com\/smithable\/sassato passed for [0-9a-f]{40} on a push to main; the local npm test is skipped/);
  const asked = readFileSync(join(f.dir, 'gh.log'), 'utf8').trim().split('\n').at(-1);
  assert.match(asked, new RegExp(`^run list -R github.com/smithable/sassato --workflow ci.yml --commit ${f.onMain} --event push --branch main `));
  for (const [label, runs, why, prepare] of [
    ['missing', [], /no CI run on a push to main for this commit/],
    ['running', [{ ...ok, status: 'in_progress', conclusion: '' }], /no passing run: in_progress\/none/],
    ['failed', [{ ...ok, conclusion: 'failure' }], /no passing run: completed\/failure/],
    ['other commit', [{ ...ok, headSha: f.offMain }], /no CI run on a push to main for this commit/],
    ['pull request', [{ ...ok, event: 'pull_request' }], /no CI run on a push to main for this commit/],
    ['not json', 'oops', /gh gave no JSON/],
    ['an older success, a later failure', [{ ...ok }, { ...ok, ...later, conclusion: 'failure' }], /no passing run: completed\/failure/],
    ['an older success, a later run going', [{ ...ok, ...later, status: 'in_progress', conclusion: '' }, { ...ok }], /no passing run: in_progress\/none/],
    ['a success and a failure at the same time', [{ ...ok }, { ...ok, databaseId: 4344, conclusion: 'failure' }], /two runs of this commit at the same time/],
    ['unreachable', undefined, /gh did not answer: could not connect/],
  ]) {
    const x = run(label, runs, prepare);
    assert.equal(x.tests, true, label); assert.equal(x.smoke, true, label); assert.match(x.r.stdout, why, label);
  }
  // T3217: a clone on another branch, with a change in its tree, installs the export of the commit: green, the tests are
  // skipped; without a green run they run here. Nothing of the tree is installed.
  f.git(f.clone, 'checkout', '-q', 'side'); writeFileSync(join(f.clone, 'package.json'), '{}\n'); writeFileSync(join(f.clone, 'stray'), 'x');
  // The tracked package.json in the tree differs from the commit's, so the check below tells the two apart.
  assert.notEqual(readFileSync(join(f.clone, 'package.json'), 'utf8').trim(), f.git(f.clone, 'show', `${f.onMain}:package.json`));
  const side = run('another branch, green', [ok]);
  assert.equal(side.tests, false); assert.equal(side.smoke, true);
  assert.match(side.r.stdout, /GitHub CI run 4242 of github.com\/smithable\/sassato passed for [0-9a-f]{40} on a push to main; the local npm test is skipped/);
  assert.equal(existsSync(join(f.dir, 'into-another branch, green', 'src', 'stray')), false, 'the export holds the commit, not the tree');
  // T3225: a tracked file changed in the tree is installed as the commit has it, not as the tree does.
  assert.equal(readFileSync(join(f.dir, 'into-another branch, green', 'src', 'package.json'), 'utf8').trim(), f.git(f.clone, 'show', `${f.onMain}:package.json`), 'package.json is the commit\'s blob');
  const red = run('another branch, no green run', []);
  assert.equal(red.tests, true); assert.equal(red.smoke, true); assert.match(red.r.stdout, /the tests run here: no CI run on a push to main for this commit/);
});

// T4243: real npm, local tarballs only. All paths, including npm's cache and
// the simulated global package and database, belong to the disposable fixture.
function dependencies(t) {
  const f = fixture(t, { fake: true });
  const dir = join(f.dir, 'package');
  mkdirSync(dir);
  const pkg = JSON.parse(readFileSync(join(f.clone, 'package.json')));
  const lock = JSON.parse(readFileSync(join(f.clone, 'package-lock.json')));
  for (const [name, bin, dev] of [['runtime', 'run-fixture', false], ['@fixture/build', 'build-fixture', true]]) {
    const manifest = { name, version: '1.0.0', bin: { [bin]: 'cli.js' } };
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, 'cli.js'), '#!/usr/bin/env node\n');
    const archive = bin + '.tgz';
    const tar = spawnSync('tar', ['-czf', join(f.clone, archive), '-C', f.dir, 'package']);
    assert.equal(tar.status, 0);
    const field = dev ? 'devDependencies' : 'dependencies';
    pkg[field] = lock.packages[''][field] = { [name]: 'file:' + archive };
    lock.packages['node_modules/' + name] = { ...manifest, resolved: 'file:' + archive, dev };
  }
  for (const phase of ['build', 'test', 'smoke']) {
    pkg.scripts[phase] = 'test -x node_modules/.bin/build-fixture && ' + pkg.scripts[phase];
  }
  writeFileSync(join(f.clone, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(f.clone, 'package-lock.json'), JSON.stringify(lock));
  const cli = join(f.clone, 'bin', 'sassato.js');
  writeFileSync(cli, `require('runtime/cli.js');
if (require('node:fs').existsSync('node_modules/@fixture/build')) process.exit(7);
` + readFileSync(cli, 'utf8'));
  f.git(f.clone, 'add', '.');
  f.git(f.clone, 'commit', '-qm', 'local packages');
  f.git(f.clone, 'push', '-q', 'origin', 'HEAD:main');
  return { ...f, head: f.git(f.clone, 'rev-parse', 'HEAD') };
}

test('T4243 prunes after smoke with local or skipped tests and keeps the production CLI usable', t => {
  const f = dependencies(t);
  const gh = join(f.dir, 'ci.json');
  process.env.FAKE_GH_OUT = gh;
  t.after(() => { delete process.env.FAKE_GH_OUT; });
  for (const skip of [false, true]) {
    writeFileSync(gh, JSON.stringify(skip ? [{ databaseId: 1, status: 'completed', conclusion: 'success',
      headSha: f.head, event: 'push', headBranch: 'main', createdAt: '2026-12-12T20:00:00Z' }] : []));
    const into = join(f.dir, 'proof-' + skip);
    const r = f.run('--commit', f.head, '--into', into, '--dry-run');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const src = join(into, 'src');
    assert.equal(existsSync(join(src, 'tests-ran')), !skip);
    assert.ok(existsSync(join(src, 'smoke-ran')));
    assert.ok(existsSync(join(into, 'before.db')));
    assert.ok(existsSync(join(src, 'node_modules/.bin/run-fixture')));
    assert.equal(lstatSync(join(src, 'node_modules/@fixture/build'), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(src, 'node_modules/.bin/build-fixture'), { throwIfNoEntry: false }), undefined);
    f.untouched();
  }
});

test('T4243 prune, leftover package or link, missing runtime and failed startup all stop before switch', t => {
  const f = dependencies(t);
  const npm = join(f.dir, 'cmd', 'npm');
  const before = readFileSync(f.db);
  for (const [label, fault, message] of [
    ['prune', 'exit 9', /staged prune failed/],
    ['package', 'exit 0', /staged runtime validation failed/],
    ['link', 'ln -s ../missing/cli.js node_modules/.bin/build-fixture', /staged runtime validation failed/],
    ['alias', 'ln -s ../runtime/cli.js node_modules/.bin/build-fixture', /staged runtime validation failed/],
    ['runtime', 'rm -rf node_modules/runtime node_modules/.bin/run-fixture', /missing production dependencies/],
    ['startup', 'echo "process.exit(8)" > bin/sassato.js', /staged CLI failed/],
  ]) {
    const into = join(f.dir, 'failure-' + label);
    // Drop this wrapper from PATH before delegating. Faults only run in this fixture's export.
    writeFileSync(npm, `#!/bin/bash
set -eu
export PATH="\${PATH#*cmd:}"
if [ "$1" != prune ]; then exec npm "$@"; fi
[ "$PWD" = "${into}/src" ] && [ -f smoke-ran ] || exit 99
${fault.startsWith('exit') ? '' : 'npm "$@"'}
${fault}
`, { mode: 0o755 });
    const r = f.run('--commit', f.head, '--into', into);
    assert.notEqual(r.status, 0, label);
    assert.match(r.stderr, message, label + ': ' + r.stderr);
    assert.doesNotMatch(r.stdout, /proof on a copy|switch the global link/);
    assert.equal(existsSync(into), false);
    assert.deepEqual(readFileSync(f.db), before);
    f.untouched();
  }
});

test('with no --into the export goes under the data folder, made when it is not there (T5289)', (t) => {
  const f = fixture(t, { fake: true });
  const data = join(f.dir, 'data'); const before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = data;
  t.after(() => { if (before === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = before; });
  const r = f.run('--commit', f.onMain, '--dry-run');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(join(data, 'sassato', 'installs', `install-${f.onMain.slice(0, 8)}`, 'done')), true);
});

test('a new build that asks more of the database than the installed one is not installed, in a dry run too (T6784)', (t) => {
  const f = fixture(t, { fake: true }), seen = join(f.dir, 'seen');
  const d = new DatabaseSync(f.db); d.exec("CREATE TABLE workspaces(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO workspaces(name) VALUES('team')"); d.close();
  const commit = (code) => {
    f.git(f.clone, 'checkout', '-q', 'main'); mkdirSync(join(f.clone, 'scripts'), { recursive: true });
    writeFileSync(join(f.clone, 'scripts', 'real-db-compare.mjs'), `import { appendFileSync, existsSync } from 'node:fs'; const a = process.argv.slice(2); appendFileSync(${JSON.stringify(seen)}, JSON.stringify([...a, existsSync(a[1])]) + '\\n'); process.exit(${code});\n`);
    f.git(f.clone, 'add', '.'); f.git(f.clone, 'commit', '-q', '-m', `compare ${code}`); f.git(f.clone, 'push', '-q', 'origin', 'HEAD:main'); return f.git(f.clone, 'rev-parse', 'HEAD');
  };
  const slow = commit(1);
  for (const more of [['--dry-run'], []]) {
    const into = join(f.dir, 'slow'), r = f.run('--commit', slow, '--into', into, ...more);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /asks more of the database than the installed one[^]*nothing was installed/); f.untouched(); assert.equal(existsSync(into), false);
  }
  const into = join(f.dir, 'even'), r = f.run('--commit', commit(0), '--into', into);
  assert.equal(r.status, 0, r.stderr + r.stdout); assert.equal(readlinkSync(f.pkg), join(into, 'src'));
  assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8').trim().split('\n').at(-1)), [join(into, 'src'), join(into, 'before.db'), '--installed', join(f.dir, 'installed'), '--workspace', 'team', true]);
});
