import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { COMMAND_NEEDS } from '../dist/command-check.js';

// T4317 (from T4313, T4236): ask-human --command refuses a command that would fail for want of a note or a reason.
const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-command-check-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = ['--db', join(dir, 'state.db'), '--workspace', 'team'];
  const raw = args => spawnSync(process.execPath, [bin, ...base, ...(args[0] === 'init' ? [...args, '--config', fixtureConfig] : args)], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '' } });
  const run = args => { const r = raw([...args, '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  run(['init']);
  return { raw, run };
}

test('a command lacking its note or reason is refused when the question is asked', t => {
  const { raw, run } = fixture(t);
  const task = run(['add', 'A task to ask on', '--as', 'a']);
  for (const [command, why] of [['sassato drop T9', /drop also needs its note/], ['sassato supervise retire terra-1', /supervise retire also needs its --reason/]]) {
    const refused = raw(['ask-human', task.id, 'Run it?', '--command', command, '--as', 'a']);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, why); assert.match(refused.stderr, /would not run as written/);
  }
  const both = raw(['ask-human', task.id, 'Run both?', '--command', 'sassato drop T9 && sassato supervise retire terra-1', '--as', 'a']);
  assert.match(both.stderr, /drop also needs its note[^]*supervise retire also needs its --reason/);
  const empty = raw(['ask-human', task.id, 'Run it?', '--command', 'sassato drop T9 ""', '--as', 'a']);
  assert.equal(empty.status, 2, empty.stderr); assert.match(empty.stderr, /drop also needs its note/);
  assert.equal(raw(['drop', 'T9', '', '--as', 'a']).stderr.includes('Missing note'), true);
  for (const blank of ['" "', '"  "']) {
    const spaced = raw(['ask-human', task.id, 'Run it?', '--command', `sassato drop T9 ${blank}`, '--as', 'a']);
    assert.equal(spaced.status, 2, spaced.stderr); assert.match(spaced.stderr, /drop also needs its note/);
  }
  const reason = raw(['ask-human', task.id, 'Run it?', '--command', 'sassato supervise retire terra-1 --reason " "', '--as', 'a']);
  assert.match(reason.stderr, /supervise retire also needs its --reason/);
  assert.equal(raw(['ask-human', task.id, 'Run it?', '--command', 'sassato drop T9 "no longer needed"', '--as', 'a']).status, 0);
});

test('a command with a flag that does not apply or a name that is not one is refused too, and a text that is not a sassato command is left alone', t => {
  const { raw, run } = fixture(t);
  const task = run(['add', 'Another task', '--as', 'a']);
  assert.match(raw(['ask-human', task.id, 'Q1?', '--command', 'sassato drop T9 "x" --reason y', '--as', 'a']).stderr, /--reason does not apply to drop/);
  assert.match(raw(['ask-human', task.id, 'Q2?', '--command', 'sassato frobnicate T9', '--as', 'a']).stderr, /unknown command in this build/);
  assert.equal(raw(['ask-human', task.id, 'Q3?', '--command', 'tofu apply -auto-approve', '--as', 'a']).status, 0);
});

test('every requirement in the table is one the real command refuses without', t => {
  const { raw } = fixture(t);
  const fill = n => Array.from({ length: n }, (_, i) => ['T1', 'B1', 'x', 'y'][i] ?? 'z');
  for (const [name, needs] of Object.entries(COMMAND_NEEDS)) {
    const words = name.split(' ');
    const flags = (needs.flags ?? []).flatMap(flag => [`--${flag}`, 'x']);
    const without = (needs.words.length > 0 ? raw([...words, ...fill(needs.words.length - 1), ...flags, '--as', 'a']) : null);
    if (without) assert.match(without.stderr, /Missing/, `${name} with one word fewer: ${without.stderr}`);
    for (const flag of needs.flags ?? []) {
      const lacking = raw([...words, ...fill(needs.words.length), ...(needs.flags ?? []).filter(f => f !== flag).flatMap(f => [`--${f}`, 'x']), '--as', 'a']);
      assert.match(lacking.stderr, new RegExp(`Missing --${flag}`), `${name} without --${flag}: ${lacking.stderr}`);
    }
    if (needs.text) {
      const blank = raw([...words, ...fill(needs.words.length - 1), '', ...flags, '--as', 'a']);
      assert.match(blank.stderr, /Missing/, `${name} with an empty last word: ${blank.stderr}`);
      assert.notEqual(raw([...words, ...fill(needs.words.length - 1), ' ', ...flags, '--as', 'a']).status, 0, `${name} with a blank last word`);
    }
    const complete = raw([...words, ...fill(needs.words.length), ...flags, '--as', 'a']);
    assert.doesNotMatch(complete.stderr, /^sassato: Missing/, `${name} with everything: ${complete.stderr}`);
  }
});
