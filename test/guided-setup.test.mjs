import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { suggestedName } from '../dist/guided-setup.js';
import { isNewer, latestRelease, renderLatest } from '../dist/latest-release.js';

const skip = process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0;
const cli = resolve('bin/sassato.js'), text = readFileSync('examples/project-instructions.md', 'utf8');
const NAME = 'Project name', YOU = 'Your name', ADD = 'Add it?', PAGE = 'Do you want the page';

/** An empty project folder, with stand-ins for the programs found on PATH, which are never run. */
function place(t, { programs = ['claude'], folder = 'Recipe Site' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sassato-guided-'))), bin = join(dir, 'bin'), project = join(dir, folder);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [bin, project]) mkdirSync(path);
  for (const program of [...programs, 'sassato']) { writeFileSync(join(bin, program), '#!/bin/sh\nexit 99\n'); chmodSync(join(bin, program), 0o755); }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SASSATO_'))),
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), SASSATO_DB: join(dir, 'state.db'), NODE: process.execPath, CLI: cli };
  return { dir, project, env, db: env.SASSATO_DB };
}
/** Runs setup in a terminal and answers each question as it appears, in order. */
async function setup(at, answers, { env = {}, cwd = at.project, args = '' } = {}) {
  const child = spawn('script', ['-qefc', `exec "$NODE" "$CLI" setup ${args}`, '/dev/null'], { cwd, env: { ...at.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', seen = 0, index = 0;
  const code = await new Promise((done, failed) => {
    const timer = setTimeout(() => { child.kill(); failed(new Error(`Setup waits for something else than ${answers[index]?.[0]}:\n${output}`)); }, 20_000);
    child.on('error', failed);
    child.on('close', (status) => { clearTimeout(timer); done(status); });
    child.stdout.on('data', (data) => {
      output += data;
      const found = index < answers.length ? output.indexOf(answers[index][0], seen) : -1;
      if (found >= 0) { seen = output.length; child.stdin.write(answers[index++][1]); }
    });
  });
  assert.equal(index, answers.length, `Not every question came:\n${output}`);
  return { code, output: output.replaceAll('\r', '') };
}
function run(at, args, { role, cwd = at.project } = {}) {
  const r = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, encoding: 'utf8', env: { ...at.env, ...(role ? { SASSATO_ROLE: role } : {}) } });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout);
}

test('made-up answers in an empty folder end in a working workspace', { skip }, async (t) => {
  const at = place(t), r = await setup(at, [[NAME, '\n'], [YOU, 'alice\n'], [ADD, 'yes\n'], [PAGE, '1,2\n']]);
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /Project name \[recipe-site\]/);
  assert.match(r.output, /Found: Claude Code\. Not found: Codex\./);
  // The whole text is shown before the question about it.
  for (const line of text.trimEnd().split('\n')) assert.ok(r.output.split(ADD)[0].includes(line), line);
  assert.equal(readFileSync(join(at.project, 'CLAUDE.md'), 'utf8'), text);
  assert.deepEqual(readdirSync(at.project), ['CLAUDE.md'], 'no settings and no hooks');

  const roles = run(at, ['roles']);
  assert.deepEqual(roles.map(({ name, kind, provider }) => [name, kind, provider]).sort(),
    [['alice', 'human', null], ['builder', 'agent', 'claude'], ['reviewer', 'agent', 'claude'], ['web-viewer', 'agent', null]]);
  const settings = run(at, ['workspace', 'settings']);
  assert.deepEqual([settings.question_viewers, settings.waits_viewers, settings.stats_viewers, settings.said_viewers ?? []], [{ 'web-viewer': ['alice'] }, ['web-viewer'], ['web-viewer'], []]);
  // The page's own reads work in the folder, and the one that got no yes does not.
  run(at, ['pending-questions', '--for', 'alice'], { role: 'web-viewer' });
  assert.throws(() => run(at, ['said', 'page'], { role: 'web-viewer' }), /viewer/);

  // The next step ends the output, and its first half gives the builder a task it can finish as the text says.
  const next = r.output.trimEnd().split('\n').at(-1);
  assert.match(next, /^ {2}sassato add '.+' --for builder --as alice && sassato launch builder --as alice$/);
  run(at, ['add', 'First task', '--for', 'builder'], { role: 'alice' });
  const builder = { role: 'builder' };
  run(at, ['take', 'T1'], builder); run(at, ['note', 'T1', 'text'], builder); run(at, ['ask-human', 'T1', 'question', '--options', 'A|B'], builder);
  run(at, ['answer', 'H1', '1'], { role: 'alice' });
  run(at, ['checkpoint', 'save', '--current', 'a', '--next', 'b', '--notes', 'c', '--expect', '0'], builder);
  run(at, ['done', 'T1', '--result', 'the page greets', '--evidence', 'the greeting test passes'], builder);
  assert.equal(run(at, ['show', 'T1']).status, 'done');
});

test('a no leaves every file as it was, and Enter is a no', { skip }, async (t) => {
  for (const no of ['no\n', '\n']) {
    const at = place(t, { programs: ['claude', 'codex'] }), before = '# Ours\n\nKeep this.';
    writeFileSync(join(at.project, 'CLAUDE.md'), before);
    const r = await setup(at, [[NAME, 'recipes\n'], [YOU, 'alice\n'], [ADD, no], [PAGE, no]]);
    assert.equal(r.code, 0, r.output);
    assert.equal(readFileSync(join(at.project, 'CLAUDE.md'), 'utf8'), before);
    assert.deepEqual(readdirSync(at.project), ['CLAUDE.md']);
    assert.deepEqual(run(at, ['roles']).map(({ name, provider }) => [name, provider]).sort(), [['alice', null], ['builder', 'claude'], ['reviewer', 'codex']]);
  }
});

test('ending it before the last answer leaves nothing at all', { skip }, async (t) => {
  for (const end of ['\x03', '\x04']) {
    const at = place(t), r = await setup(at, [[NAME, 'recipes\n'], [YOU, 'alice\n'], [ADD, 'yes\n'], [PAGE, end]]);
    assert.notEqual(r.code, 0); assert.match(r.output, /Setup cancelled; nothing was written/);
    assert.deepEqual([readdirSync(at.project), existsSync(at.db)], [[], false]);
  }
});

test('the text goes at the end of what is there, once per file, and a second run offers only what is missing', { skip }, async (t) => {
  const at = place(t, { programs: ['claude', 'codex'] }), agents = join(at.project, 'AGENTS.md');
  writeFileSync(agents, '# Ours'); symlinkSync('AGENTS.md', join(at.project, 'CLAUDE.md'));
  const first = await setup(at, [[NAME, 'Not a name\n'], ['start with a letter', 'recipes\n'], [YOU, 'builder\n'], ['is the name of a role', 'alice\n'], [ADD, 'perhaps\n'], ['yes or no', 'y\n'], [PAGE, '4\n'], ['numbers from 1 to 3', '\n']]);
  assert.equal(first.code, 0, first.output);
  assert.equal(readFileSync(agents, 'utf8'), `# Ours\n\n${text}`);
  assert.match(first.output, new RegExp(`at the end of CLAUDE\\.md \\(which is ${agents}\\):`));

  const second = await setup(at, [[YOU, 'mallory\n'], ['knows no human mallory, only alice', '\n'], [PAGE, 'tasks\n']]);
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /already belongs to the project recipes/); assert.match(second.output, /has the text for agents already/);
  assert.equal(readFileSync(agents, 'utf8'), `# Ours\n\n${text}`);
  const third = await setup(at, [[YOU, '\n']]);
  assert.equal(third.code, 0, third.output); assert.match(third.output, /The web page is set up already/);

  // A CLAUDE.md that takes in AGENTS.md needs no text of its own.
  const other = place(t, { programs: ['claude'] });
  writeFileSync(join(other.project, 'CLAUDE.md'), '@AGENTS.md\n');
  const fourth = await setup(other, [[NAME, '\n'], [YOU, 'alice\n'], [ADD, 'y\n'], [PAGE, '\n']]);
  assert.equal(fourth.code, 0, fourth.output);
  assert.deepEqual(['CLAUDE.md', 'AGENTS.md'].map((file) => readFileSync(join(other.project, file), 'utf8')), ['@AGENTS.md\n', text]);
});

test('another folder joins a project only after a yes, and keeps the grants of other pages', { skip }, async (t) => {
  const at = place(t, { programs: [] }), other = join(at.dir, 'other'); mkdirSync(other);
  const first = await setup(at, [[NAME, 'recipes\n'], [YOU, 'alice\n'], [PAGE, '\n']]);
  assert.equal(first.code, 0, first.output);
  assert.match(first.output, /Found: none\. Not found: Claude Code and Codex\./); assert.doesNotMatch(first.output, /Add it\?/);
  run(at, ['role', 'set', 'other-page', '--viewer'], { role: 'alice' }); run(at, ['workspace', 'set', '--stats-viewers', 'other-page'], { role: 'alice' });
  const joined = await setup(at, [[NAME, 'recipes\n'], ['Does this folder belong to it?', 'no\n'], [NAME, 'recipes\n'], ['Does this folder belong to it?', 'yes\n'], [YOU, 'alice\n'], [PAGE, 'all\n']], { cwd: other });
  assert.equal(joined.code, 0, joined.output);
  const settings = run(at, ['workspace', 'settings'], { cwd: other });
  assert.deepEqual([settings.stats_viewers, settings.said_viewers], [['other-page', 'web-viewer'], ['web-viewer']]);
});

test('a worker sets up nothing in a human\'s name, and setup runs only in a terminal on this computer', { skip }, async (t) => {
  const at = place(t), refused = await setup(at, [[NAME, 'recipes\n'], [YOU, 'alice\n']], { env: { SASSATO_ROLE: 'builder' } });
  assert.equal(refused.code, 4); assert.match(refused.output, /This session is builder/);
  const says = (args, env) => { const r = spawnSync(process.execPath, [cli, ...args], { cwd: at.project, encoding: 'utf8', env: { ...at.env, ...env } }); assert.notEqual(r.status, 0); return r.stderr; };
  assert.match(says(['setup']), /in a terminal; scripts use init/);
  assert.match(says(['setup', '--json']), /cannot use --json/);
  assert.match(says(['setup'], { SASSATO_SERVER: 'https://sassato.example.com' }), /SASSATO_SERVER is set/);
  assert.deepEqual([readdirSync(at.project), existsSync(at.db)], [[], false]);
});

test('a name is made from what the folder is called', () => {
  assert.deepEqual(['Recipe Site', 'café_2', '2026-plan', '***', 'x'.repeat(80)].map(suggestedName), ['recipe-site', 'cafe_2', 'plan', '', 'x'.repeat(64)]);
});

test('the newest version is asked for in one request, and each answer is one line', async () => {
  const asked = [], answer = (status, body) => async (url, options) => { asked.push([url, options.headers]); return new Response(JSON.stringify(body), { status }); };
  const newest = await latestRelease('0.1.2', answer(200, { tag_name: 'v0.2.0' }));
  assert.deepEqual(newest, { installed: '0.1.2', latest: '0.2.0', newer: true });
  assert.deepEqual(asked, [['https://api.github.com/repos/smithable/sassato/releases/latest', { Accept: 'application/vnd.github+json', 'User-Agent': 'sassato' }]]);
  assert.match(renderLatest(newest), /Installed: 0\.1\.2\. Newest: 0\.2\.0\. How to update/);
  assert.match(renderLatest(await latestRelease('0.2.0', answer(200, { tag_name: 'v0.2.0' }))), /nothing to update/);
  assert.match(renderLatest(await latestRelease('0.1.2', answer(404, {}))), /No release is published yet/);
  await assert.rejects(latestRelease('0.1.2', answer(403, {})), /GitHub answered 403/);
  await assert.rejects(latestRelease('0.1.2', answer(200, { tag_name: 'v0.2.0\n; rm' })), /no version that can be read/);
  await assert.rejects(latestRelease('0.1.2', async () => { throw new TypeError('fetch failed'); }), /GitHub did not answer/);
  assert.deepEqual([isNewer('0.10.0', '0.9.9'), isNewer('0.1.2', '0.1.3'), isNewer('1.0.0', '1.0.0')], [true, false, false]);
  const plain = spawnSync(process.execPath, [cli, 'version'], { encoding: 'utf8' });
  assert.equal(plain.stdout, spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).stdout);
});
