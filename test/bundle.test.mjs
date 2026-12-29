import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send } from '../dist/coordination.js';
import { addTask } from '../dist/tasks.js';

// The command in one file (T6764): bin/sassato.js starts dist/cli.bundle.js, made of dist/cli.js and all it imports.
test('the one file answers as the separate modules do, output and exit status', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-bundle-')), db = join(dir, 'state.db'), plain = join(dir, 'plain.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  addTask(s, { title: 'A task to list' }); send(s, ['b'], 'A mail to read');
  s.close();
  writeFileSync(plain, `const { main } = await import(${JSON.stringify(pathToFileURL(resolve('dist/cli.js')).href)});\nawait main();\n`);
  const run = (entry, args) => {
    const r = spawnSync(process.execPath, [entry, '--db', db, '--workspace', 'team', ...args], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, SASSATO_ROLE: '' } });
    // The time of the call is the one thing that differs between two runs of the same command.
    const same = text => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME');
    return { status: r.status, out: same(r.stdout), err: same(r.stderr) };
  };
  const said = [];
  for (const args of [['context', '--as', 'b', '--brief'], ['status'], ['inbox', '--peek', '--as', 'b'], ['wake', '--as', 'b', '--timeout', '1'], ['busy'], ['free'],
    ['tasks', '--json'], ['show', 'T99'], ['no-such-command']]) {
    const one = run(resolve('bin/sassato.js'), args);
    assert.deepEqual(one, run(plain, args), args.join(' '));
    said.push(one);
  }
  assert.ok(said.some(r => r.status === 0 && /A mail to read/.test(r.out)), 'the fixture is read');
  assert.ok(said.some(r => r.status !== 0 && r.err), 'a refusal is compared too');
});

test('no module in the one file takes that file for its own, and it brings nothing but node with it', async () => {
  assert.match(readFileSync('bin/sassato.js', 'utf8'), /import\('\.\.\/dist\/cli\.bundle\.js'\)/);
  const { metafile } = await build({ entryPoints: ['dist/cli.js'], bundle: true, platform: 'node', format: 'esm', write: false, outdir: 'unused', metafile: true, logLevel: 'silent' });
  const modules = Object.keys(metafile.inputs);
  assert.ok(modules.includes('dist/launch.js') && modules.includes('dist/server.js'));
  for (const file of modules) {
    // There import.meta.url is the bundle's: a folder made from it is right, a module's own path must name the file.
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?<!dirname\()fileURLToPath\(import\.meta\.url\)/, file);
    for (const [, path] of readFileSync(file, 'utf8').matchAll(/new URL\('(\.[^'$]+)', ?import\.meta\.url\)/g)) assert.ok(existsSync(join('dist', path)), `${file} names ${path}`);
  }
  for (const { imports } of Object.values(metafile.outputs)) assert.deepEqual(imports.filter(i => !i.path.startsWith('node:')).map(i => i.path), []);
});

test('a terminal launch still runs from its own file', () => {
  const r = spawnSync(process.execPath, [resolve('dist/launch.js'), '--run-token', Buffer.from('{}').toString('base64url')], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /database/);
});
