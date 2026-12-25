import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, normalize, resolve } from 'node:path';

// T5038: the README's own commands, run on the packed package without a network, and nothing of one team in what is shipped.
const root = resolve('.'), readme = readFileSync(join(root, 'README.md'), 'utf8');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const fences = (markdown) => [...markdown.matchAll(/```(?:sh|bash)\n([\s\S]*?)\n```/g)].map((match) => match[1]);
const blocks = (heading) => fences(readme.split(`\n## ${heading}\n`)[1].split('\n## ')[0]);
// Fetching and building need a network and are CI's own steps; everything else runs as written.
const fetches = /^(git (clone|pull)\b.*|cd sassato|npm ci|npm run build) &&$/;
const offline = (block) => block.split('\n').filter((line) => !fetches.test(line)).join('\n');
const supported = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;

test('the README install, example, update and way back work on the packed file, offline', { skip: !supported }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-readme-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'checkout'), project = join(dir, 'project'), prefix = join(dir, 'prefix'), home = join(dir, 'home');
  for (const path of [checkout, project, home]) mkdirSync(path);
  for (const path of ['package.json', ...manifest.files]) cpSync(join(root, path), join(checkout, path), { recursive: true });
  // Nothing of the caller's npm or Sassato settings: the global install must land in the scratch prefix, never the real one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_|SASSATO_|XDG_)/i.test(name)));
  Object.assign(env, { HOME: home, PATH: [join(prefix, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    npm_config_prefix: prefix, npm_config_cache: join(dir, 'cache'), npm_config_userconfig: join(dir, 'npmrc'), npm_config_registry: 'http://127.0.0.1:9' });
  // A person types these in a terminal, so they run in one.
  const run = (cwd, commands, strict = false) => {
    const file = join(dir, 'commands.sh');
    // The README's chains run as pasted; only lists of separate lines need the shell to stop by itself.
    writeFileSync(file, `${strict ? 'set -euo pipefail\n' : ''}${commands}\n`);
    const result = spawnSync('script', ['-qefc', `bash '${file}'`, '/dev/null'], { cwd, env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(result.status, 0, `${commands}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  assert.equal(run(checkout, 'npm prefix -g').trim(), prefix);
  run(checkout, offline(blocks('Install from source')[0]));
  assert.equal(run(project, 'command -v sassato').trim(), join(prefix, 'bin', 'sassato'));
  const example = run(project, blocks('Five-minute example')[0], true);
  assert.match(example, /demo \/ builder/);
  // The update is run in the checkout, as the README says; the tarball of the install is still there.
  const [update, back] = blocks('Update');
  run(checkout, offline(update));
  const backups = readdirSync(home).filter((name) => /^sassato-before-update-.*\.db$/.test(name));
  assert.equal(backups.length, 1);
  const database = join(home, '.local', 'share', 'sassato', 'sassato.db');
  for (const suffix of ['', '-wal', '-shm']) rmSync(database + suffix, { force: true });
  run(checkout, back.replace('BACKUP_FILE', `'${join(home, backups[0])}'`));
  // The restored workspace takes work again.
  run(project, "sassato add 'After the way back' --for builder --workspace demo --as alice\nsassato take T2 --workspace demo --as builder", true);
  assert.match(run(project, 'sassato show T1 --workspace demo'), /done/);
});

test('a failed step ends the README\'s install, update and way back, as pasted', { skip: process.platform !== 'linux' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-steps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stand-ins that only write down the call; the one numbered FAIL fails, and a failed pack prints nothing.
  const stubs = `step() { echo "$*" >> log; [ "$(wc -l < log)" -ne "$FAIL" ]; }
git() { step git "$@"; }
sassato() { step sassato "$@"; }
cd() { :; }
npm() { step npm "$@" || return 4; if [ "$1" = pack ]; then : > package.tgz; echo package.tgz; fi; }`;
  const paste = (block, fail) => {
    for (const name of ['log', 'package.tgz']) rmSync(join(dir, name), { force: true });
    const { status } = spawnSync('bash', ['-c', `${stubs}\n${block}`], { cwd: dir, env: { ...process.env, FAIL: String(fail) }, encoding: 'utf8' });
    return { status, calls: readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') };
  };
  for (const block of [blocks('Install from source')[0], ...blocks('Update')]) {
    const whole = paste(block, 0);
    assert.equal(whole.status, 0, block);
    whole.calls.forEach((call, index) => {
      const failed = paste(block, index + 1);
      assert.notEqual(failed.status, 0, call);
      assert.equal(failed.calls.length, index + 1, `ran on after a failed ${call}`);
    });
  }
});

const shipped = (path) => path === 'package.json' || manifest.files.some((entry) => path === entry || path.startsWith(`${entry}/`));

test('every relative link in a shipped document leads to a shipped file', () => {
  const documents = manifest.files.filter((path) => path.endsWith('.md'));
  const broken = documents.flatMap((path) => [...readFileSync(join(root, path), 'utf8').matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
    .map((match) => match[1]).filter((link) => !/^[a-z]+:/i.test(link))
    .map((link) => normalize(join(dirname(path), link))).filter((target) => !shipped(target) || !existsSync(join(root, target)))
    .map((target) => `${path} -> ${target}`));
  assert.deepEqual(broken, []);
});

test('the web view steps name every file the page is made of', () => {
  const files = new Set(['server.mjs']);
  for (const file of files) for (const match of readFileSync(join(root, 'web', file), 'utf8').matchAll(/from "\.\/([^"]+)"/g)) files.add(match[1]);
  const steps = readFileSync(join(root, 'web/README.md'), 'utf8').split('## User service')[1];
  assert.deepEqual([...files].filter((file) => !steps.includes(`\`${file}\``)), []);
});

test('the page, the unit files and the examples name no person or team', () => {
  const paths = [...['examples', 'deploy'].flatMap((folder) => readdirSync(join(root, folder)).map((name) => join(folder, name))),
    ...readdirSync(join(root, 'web')).filter((name) => /\.(mjs|service|timer)$/.test(name)).map((name) => join('web', name))];
  const named = /Johan|johan|hassist|\bHA\b|\b[Tt]he beta\b|Mariehamn|[Ss]mithable(?!\.ai|\/)/;
  assert.deepEqual(paths.flatMap((path) => readFileSync(join(root, path), 'utf8').split('\n')
    .filter((line) => named.test(line)).map((line) => `${path}: ${line.trim()}`)), []);
});

test('the program itself names no person, role or repository of one team', () => {
  const walk = (folder) => readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]);
  // The mark's column as the first migrations made it; the newest renames it.
  const migrations = /^ALTER TABLE tasks (ADD|RENAME) COLUMN johan_feedback|^ALTER TABLE task_closings RENAME COLUMN johan_feedback|^ {2}johan_feedback INTEGER/;
  assert.deepEqual(['src', 'bin', 'scripts', 'web'].flatMap(walk).filter((path) => !path.endsWith('.pyc')).flatMap((path) => readFileSync(join(root, path), 'utf8').split('\n')
    .filter((line) => /johan|hassist|smithable\/smithable|@smithable|smithable\.ai/i.test(line) && !(path === 'src/storage.ts' && migrations.test(line))).map((line) => `${path}: ${line.trim().slice(0, 160)}`)), []);
});

test('the commands in shipped documents name no person or team', () => {
  const documents = manifest.files.filter((path) => path.endsWith('.md') && path !== 'CHANGELOG.md');
  // Command blocks, inline commands with their options, and the JSON a reader copies.
  const commands = documents.flatMap((path) => {
    const text = readFileSync(join(root, path), 'utf8');
    const inline = [...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]*--[^`\n]*)`/g)].map((match) => match[1]);
    return [...fences(text), ...inline, ...text.match(/\{"version":1,"controller_id"[^`]*\}/g) ?? []].map((command) => `${path}: ${command}`);
  });
  // This setup's roles and people.
  const named = /\bfable\b(?!-)|Fable|hassist|\bjohan|Johan|--as ha\b|--workspace smithable/;
  assert.deepEqual(commands.flatMap((command) => command.split('\n').filter((line) => named.test(line)).map((line) => `${command.split(':')[0]}: ${line.trim()}`)), []);
});
