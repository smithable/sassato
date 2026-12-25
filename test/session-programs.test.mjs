import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { programOf, PROVIDERS, startedProviders, titles } from '../dist/providers.js';

/** The files of the core that may name a provider, all for records of before there was a choice. */
const OWN = { 'providers.ts': 'restart requests without a provider', 'storage.ts': 'migrations', 'usage-trial.ts': 'the report of one trial' };

test('no rule of the core asks which provider it is', () => {
  const folder = new URL('../src/', import.meta.url), named = readdirSync(folder).filter((file) => file.endsWith('.ts') && !(file in OWN))
    .flatMap((file) => readFileSync(new URL(file, folder), 'utf8').split('\n').flatMap((line, i) => /['"`](claude|codex)['"`]/.test(line) ? [`${file}:${i + 1}`] : []));
  assert.deepEqual(named, []);
  assert.doesNotMatch(readFileSync(new URL('cli.ts', folder), 'utf8'), /provider[^\n]{0,20}[!=]==\s*'(claude|codex)'/);
});

test('the process helper names no program: what belongs to one is proven by its extension', () => {
  const helper = readFileSync(new URL('../bin/attended-process.py', import.meta.url), 'utf8');
  assert.doesNotMatch(helper, /codex|claude|powershell/i);
  assert.doesNotMatch(readFileSync(new URL('../extensions/codex-processes.py', import.meta.url), 'utf8'), /os\.kill|send_signal|pidfd|subprocess/);
});

test('the core reaches an extension only through its interface', () => {
  const folder = new URL('../src/', import.meta.url);
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.ts')))
    assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /extensions\/(?!index\.js)/, file);
});

test('a program is looked up by its command, never by the name of its provider', () => {
  const folder = new URL('../src/', import.meta.url);
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.ts'))) assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /resolveExecutable\((\w+\.)?provider\b/, file);
});

test('each program starts, resumes and changes a session with arguments of its own', () => {
  assert.deepEqual(startedProviders(), ['codex', 'claude']); assert.equal(titles(), 'Claude and Codex');
  assert.equal(programOf('forest'), undefined); assert.equal(programOf('constructor'), undefined); assert.equal(programOf(null), undefined);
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
