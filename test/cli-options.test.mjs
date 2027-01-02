import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { strings, booleans, allowed, globalFlags } from '../dist/cli.js';

test('every option a command allows is declared to the parser, which otherwise refuses it as unknown', () => {
  const declared = new Set([...strings, ...booleans]);
  const missing = Object.entries(allowed).flatMap(([command, keys]) => keys.filter((key) => !declared.has(key)).map((key) => `${command} --${key}`));
  assert.deepEqual(missing, []);
  assert.deepEqual(globalFlags.filter((key) => !declared.has(key)), []);
});

test('submit --reviewer is accepted from the command line', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-options-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', '--json', ...args], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  const run = (args) => { const r = raw(args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  run(['init', '--config', fixtureConfig]);
  run(['role', 'set', 'codex', '--provider', 'codex', '--as', 'human']);
  const task = run(['add', 'Fix the parser', '--as', 'a', '--review-required']);
  run(['take', task.id, '--as', 'a']);
  // The value reaches submit: a reviewer who is no role is refused, and the task stays in doing.
  assert.notEqual(raw(['submit', task.id, 'Fixed', '--reviewer', 'nobody', '--as', 'a']).status, 0);
  assert.equal(run(['show', task.id]).status, 'doing');
  assert.equal(run(['submit', task.id, 'Fixed', '--reviewer', 'codex', '--as', 'a']).status, 'review');
});

test('idle-reason says the reason was kept, not that a wait timed out (T1318)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-options-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (args, json = true) => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', ...(json ? ['--json'] : []), ...args], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  assert.equal(cli(['init', '--config', fixtureConfig]).status, 0);
  const r = cli(['idle-reason', 'waiting for a review on T1', '--as', 'a'], false);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Idle reason kept for a \(E\d+\): waiting for a review on T1\nNo new nudge until/);
  assert.doesNotMatch(r.stdout, /Timed out/);
});

test('misplaced and unknown options show syntax without echoing values or writing records', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-options-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', ...args],
    { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' } });
  const run = (...args) => {
    const r = cli(['--json', ...args]);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  run('init', '--config', fixtureConfig);
  const task = run('add', 'Option handling', '--as', 'a').id;
  run('take', task, '--as', 'a');
  const snapshot = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
  const before = snapshot();
  for (const [args, flag, syntax] of [
    [['send', 'b', 'POSITION_SENTINEL'], '--task', /Usage: sassato send ROLE.*TEXT .*--re T1/],
    [['block', task, 'POSITION_SENTINEL', '--kind', 'agent', '--waits-on', 'b'], '--reason', /Usage: sassato block T1 TEXT --kind .* --waits-on NAME/],
    [['done', task, '--result', 'RESULT_SENTINEL', '--evidence', 'EVIDENCE_SENTINEL'], '--note', /Usage: sassato done T1 .*--result TEXT.*--evidence TEXT.*--verify TEXT/],
    [['task', 'take', task], '--bogus', /Usage: sassato take T1 \[--hours 4\]$/m],
    [['send', 'b', 'POSITION_SENTINEL'], '--bogus', /Unknown option.*Usage: sassato send ROLE/],
  ]) {
    for (const option of [[flag, 'VALUE_SENTINEL'], [flag + '=VALUE_SENTINEL', '--json']]) {
      const r = cli(['--as', 'a', ...args, ...option]);
      assert.equal(r.status, 2, r.stderr);
      assert.equal(r.stdout, '');
      const said = option.includes('--json') ? JSON.parse(r.stderr).error : r.stderr;
      assert.match(said, syntax);
      // T4133: the option is named, and how to send text that starts with a dash.
      if (flag === '--bogus') assert.match(said, /Unknown option --bogus\. Usage: [^\n]*\nText that starts with a dash goes last, after --$/m);
      assert.doesNotMatch(r.stderr, /SENTINEL/);
      assert.ok(!r.stderr.includes(dir));
      assert.deepEqual(snapshot(), before);
    }
  }
});

test('an unknown option is named only when it is a plain lowercase long one (T4133)', () => {
  const said = (...args) => spawnSync(process.execPath, [resolve('bin/sassato.js'), 'take', 'T1', ...args], { encoding: 'utf8' }).stderr;
  assert.match(said('--task-id=SENTINEL'), /^sassato: Unknown option --task-id\. Usage: sassato take/);
  const odd = ['--Bogus', '--api_key', '--a1b2c3', '--ends-', '-z', '-zSENTINEL', '--räka', "--Bad '--private'", "--private' SENTINEL", "--private'. To specify SENTINEL"];
  // Nor is another word typed beside it taken for it: an option that is known, one's value, or text after --.
  const beside = [["--hours'junk", '--hours=4'], ["--private'junk", '--', '--private'], ['--Bad', '--body', '--private']];
  for (const words of [...odd.map((word) => [word]), ...beside]) {
    const answer = said(...words);
    assert.match(answer, /^sassato: Unknown option\. Usage: sassato take/, words.join(' '));
    for (const word of words.filter((word) => word !== '--')) assert.ok(!answer.includes(word), word);
    assert.doesNotMatch(answer, /private|SENTINEL/, words.join(' '));
  }
});

test('the usage names the feedback mark and says which flags go with an approval only (T4169, T4886)', () => {
  const help = spawnSync(process.execPath, [resolve('bin/sassato.js'), '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /add and update take --johan-feedback/);
  // What submit says since T5997 and done since T7350, on lines that both changed.
  assert.match(help, /submit T1 SUMMARY \[--reviewer ROLE\[,ROLE\]\] \(again while it is in review, for a new head or another reader: the read starts over\)/);
  assert.match(help, /done T1 .*\[--verify TEXT\] \[--handover-note TEXT\|none\] \[--disposition/);
  assert.match(help, /review T1 --approve\|--reject .*\[--commit FULL_SHA --effort LEVEL, both and only with --approve\]/);
  const refused = spawnSync(process.execPath, [resolve('bin/sassato.js'), 'review', 'T1', '--bogus'], { encoding: 'utf8' }).stderr;
  assert.match(refused, /Usage: sassato review T1 --approve\|--reject .*only with --approve\]/);
});
