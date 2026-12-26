import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { programOf, PROVIDERS, startedProviders, titles } from '../dist/providers.js';

/** The files that are about one provider's own program, or read records from before there was a choice. */
const OWN = {
  'providers.ts': 'the list', 'models.ts': 'the usual families', 'storage.ts': 'migrations', 'claude-model.ts': 'Claude Code', 'claude-session.ts': 'Claude Code', 'model-ran.ts': "Claude Code's hook",
  'codex-session.ts': 'Codex', 'codex-round.ts': 'Codex', 'launch-watch.ts': 'Codex', 'launch-watched.ts': 'Codex', 'supervised-codex.ts': 'Codex',
  'gemini-review.ts': 'the Gemini review', 'tasks.ts': 'the Gemini review', 'standing-grants.ts': 'the Gemini review', 'deferred-review.ts': 'the Gemini review',
  'admin.ts': 'the example team', 'migration.ts': 'an import of old records', 'usage-trial.ts': 'the report of one trial', 'cli.ts': 'the codex commands',
};

test('no rule of the core asks which provider it is', () => {
  const folder = new URL('../src/', import.meta.url), named = readdirSync(folder).filter((file) => file.endsWith('.ts') && !(file in OWN))
    .flatMap((file) => readFileSync(new URL(file, folder), 'utf8').split('\n').flatMap((line, i) => /['"`](claude|codex|gemini)['"`]/.test(line) ? [`${file}:${i + 1}`] : []));
  assert.deepEqual(named, []);
  assert.doesNotMatch(readFileSync(new URL('cli.ts', folder), 'utf8'), /provider[^\n]{0,20}[!=]==\s*'(claude|codex|gemini)'/);
});

test('a program is looked up by its command, never by the name of its provider', () => {
  const folder = new URL('../src/', import.meta.url);
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.ts'))) assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /resolveExecutable\((\w+\.)?provider\b/, file);
});

test('each program starts, resumes and changes a session with arguments of its own', () => {
  assert.deepEqual(startedProviders(), ['codex', 'claude']); assert.equal(titles(), 'Claude and Codex');
  assert.equal(programOf('gemini'), undefined); assert.equal(programOf('constructor'), undefined); assert.equal(programOf(null), undefined);
  const role = { model: 'm-1', reasoning_effort: 'high', permission_mode: 'auto', sandbox_mode: 'read-only', approval_policy: 'never' }, more = { advisor: 'm-2', autocompact: 200_000, watched: false };
  const claude = programOf('claude'), codex = programOf('codex');
  const args = claude.args('builder', role, more);
  assert.deepEqual(args, ['--model', 'm-1', '--name', 'builder', '--advisor', 'm-2', '--effort', 'high', '--permission-mode', 'auto', '--autocompact', '200000']);
  assert.deepEqual(claude.withChange(args, { model: 'm-1', effort: 'max', advisor: null }), ['--model', 'm-1', '--name', 'builder', '--effort', 'max', '--permission-mode', 'auto', '--autocompact', '200000']);
  assert.deepEqual(codex.args('builder', role, more), ['--model', 'm-1', '--config', 'model_reasoning_effort="high"', '--sandbox', 'read-only', '--ask-for-approval', 'never', '--no-daemon']);
  assert.ok(!codex.args('builder', role, { ...more, watched: true }).includes('--no-daemon'));
  assert.deepEqual([claude.resume('s'), codex.resume('s'), claude.begin('s'), codex.begin], [['--resume', 's'], ['resume', 's'], ['--session-id', 's'], undefined]);
  for (const { session } of Object.values(PROVIDERS)) if (session) {
    const changed = session.withEffort(session.args('builder', role, more), 'low');
    assert.equal(changed.filter((arg) => /high/.test(arg)).length, 0); assert.equal(changed.filter((arg) => /low/.test(arg)).length, 1);
  }
});
