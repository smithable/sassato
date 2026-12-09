import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readlinkSync, symlinkSync, lstatSync, chmodSync } from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

// scripts/install.sh (T2564): every refusal before the switch leaves the installed build and the database alone.
function fixture(t, { folder = false, fake = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const bare = join(dir, 'origin.git'), clone = join(dir, 'clone');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', bare, clone);
  writeFileSync(join(clone, 'package.json'), fake ? '{"name":"fixture","version":"0.0.0","scripts":{"build":"mkdir -p dist && touch dist/cli.js","test":"true"}}\n' : '{"name":"fixture","version":"0.0.0"}\n');
  if (fake) {   // a project that builds, with a CLI that answers --version and fails doctor on the database named FAIL_DB
    writeFileSync(join(clone, 'package-lock.json'), '{"name":"fixture","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"0.0.0"}}}\n');
    mkdirSync(join(clone, 'bin'));
    writeFileSync(join(clone, 'bin', 'sassato.js'), 'const a=process.argv[2];if(a==="--version")console.log(JSON.stringify({build:"fx1"}));else if(a==="doctor"&&process.env.SASSATO_DB===process.env.FAIL_DB)process.exit(1);\n');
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
  writeFileSync(join(at, 'dist', 'cli.js'), ''); writeFileSync(join(at, 'bin', 'sassato.js'), '');
  if (!folder) symlinkSync(installed, pkg);
  const db = join(dir, 'state.db'); writeFileSync(db, '');
  // The `sassato` command the script calls after the switch: whatever the global package then is.
  const cmd = join(dir, 'cmd'); mkdirSync(cmd);
  writeFileSync(join(cmd, 'sassato'), `#!/bin/sh\nexec "${process.execPath}" "${pkg}/bin/sassato.js" "$@"\n`); chmodSync(join(cmd, 'sassato'), 0o755);
  const run = (...args) => spawnSync('bash', [resolve('scripts/install.sh'), '--repo', clone, ...args], { encoding: 'utf8', env: { ...process.env, PATH: cmd + ':' + process.env.PATH, npm_config_prefix: prefix, SASSATO_DB: db, FAIL_DB: process.env.FAIL_DB ?? '' } });
  const untouched = () => folder ? assert.equal(lstatSync(pkg).isDirectory(), true) : assert.equal(readlinkSync(pkg), installed);
  const lockFile = join(prefix, 'lib', 'node_modules', 'sassato.lock');
  return { dir, run, onMain, offMain, untouched, lockFile, pkg, db };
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
