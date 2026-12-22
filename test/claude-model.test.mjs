// T4624: the model, advisor and effort a Claude launch asks for, where each comes from, and no silent fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { now } from '../dist/errors.js';
import { setRoleAdvisor } from '../dist/workspace-settings.js';
import { planLaunch, launch } from '../dist/launch.js';
import { effectiveClaude, unsupportedOptions } from '../dist/claude-model.js';

function fixture(t, model = 'claude-opus-5-6') {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-claude-model-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true });
  s.run('INSERT INTO workspaces(name,created_at) VALUES(?,?)', 'test', now());
  const ws = s.get('SELECT id FROM workspaces WHERE name=?', 'test').id;
  s.run('INSERT INTO roles(workspace_id,name,kind,provider,working_dir) VALUES(?,?,?,?,?)', ws, 'human', 'human', 'claude', dir);
  s.run('INSERT INTO roles(workspace_id,name,kind,provider,working_dir,model,reasoning_effort) VALUES(?,?,?,?,?,?,?)', ws, 'a', 'agent', 'claude', dir, model, 'medium');
  s.use('test');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, s };
}
/** A Claude Code on PATH whose help lists the given options; it records being started. */
function fakeClaude(t, dir, options) {
  const bin = join(dir, 'bin'), log = join(dir, 'started');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fake 1'); process.exit(0); }
if (process.argv.includes('--help')) { console.log(${JSON.stringify(options.map(o => `  ${o} <value>`).join('\n'))}); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(log)}, 'started');
`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => { process.env.PATH = previous; });
  return log;
}

test('the dry run shows the model, advisor and effort a launch asks for, and where each comes from', t => {
  const f = fixture(t);
  setRoleAdvisor(f.s, 'a', 'claude-opus-5-6');
  const [plan] = planLaunch(f.s, ['a'], { fresh: true, noPrompt: true });
  assert.deepEqual(plan.effective, {
    model: { value: 'claude-opus-5-6', source: 'role' },
    advisor: { value: 'claude-opus-5-6', source: 'workspace setting' },
    effort: { value: 'medium', source: 'role' },
    problems: [],
  });
  assert.deepEqual(plan.args.slice(0, 2), ['--model', 'claude-opus-5-6']);
  assert.deepEqual(plan.args.slice(plan.args.indexOf('--advisor'), plan.args.indexOf('--advisor') + 2), ['--advisor', 'claude-opus-5-6']);
});

test('an explicit pin is kept as it is: an older full model id is no problem', t => {
  const f = fixture(t, 'claude-sonnet-5-5');
  const [plan] = planLaunch(f.s, ['a'], { fresh: true, noPrompt: true });
  assert.equal(plan.effective.model.value, 'claude-sonnet-5-5');
  assert.deepEqual(plan.effective.problems, []);
});

test('a family word as model or advisor, or no model, is shown by the dry run and refused by the launch', async t => {
  const f = fixture(t, 'opus');
  setRoleAdvisor(f.s, 'a', 'opus');
  const [plan] = planLaunch(f.s, ['a'], { fresh: true, noPrompt: true });
  assert.equal(plan.effective.problems.length, 2);
  assert.equal(plan.effective.problems[0], 'a: model is "opus", so Claude Code would pick the version; expected a full model id such as claude-opus-5-6 (role set a --model claude-opus-5-6).');
  assert.equal(plan.effective.problems[1], 'a: advisor is "opus", so Claude Code would pick the version; expected a full model id such as claude-opus-5-6 (role set a --advisor claude-opus-5-6).');
  const started = fakeClaude(t, f.dir, ['--advisor', '--effort']);
  await assert.rejects(launch(f.s, ['a'], { fresh: true, noPrompt: true, stopFile: join(f.dir, 'no-stop') }), /a: model is "opus"/);
  assert(!existsSync(started), 'nothing was started');
  assert.match(effectiveClaude('b', { model: 'sonnet' }, null).problems[0], /^b: model is "sonnet".*such as claude-sonnet-5-6 \(role set b --model claude-sonnet-5-6\)/);
  assert.match(effectiveClaude('b', {}, null).problems[0], /^b: model is not set, so Claude Code would pick the version/);
  assert.equal(effectiveClaude('b', {}, null).effort.source, 'Claude Code default');
});

test('a Claude Code that does not take --advisor or --effort is refused before anything starts', async t => {
  const f = fixture(t);
  setRoleAdvisor(f.s, 'a', 'claude-opus-5-6');
  const started = fakeClaude(t, f.dir, ['--model', '--effort']);
  await assert.rejects(launch(f.s, ['a'], { fresh: true, noPrompt: true, stopFile: join(f.dir, 'no-stop') }), /does not take --advisor/);
  assert(!existsSync(started), 'nothing was started');
  assert.deepEqual(unsupportedOptions('  --model <m>\n  --advisor <m>\n  --effort <level>', ['--advisor', 'x', '--effort', 'high']), []);
  assert.deepEqual(unsupportedOptions('  --model <m>', ['--model', 'x']), [], 'an old option is not probed');
});
