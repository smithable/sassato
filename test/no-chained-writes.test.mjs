import test from 'node:test';
import assert from 'node:assert/strict';
import { refusal } from '../scripts/no-chained-sassato-writes.mjs';
const bad = ['sassato note T1 "x"; sassato done T1', 'sassato send fable "hi" --re T1;\nsas note T1 y', 'cd r && sassato add "t" --for a; echo $?; sassato note T9 "z"', 'sassato --as c done T2 ; sassato fact set K V', 'T="$(sassato add \'t\' --for a)"; sassato note $T "x"', 'T=`sassato add t --for a`; sassato note $T x', 'T=$(sassato add t --for a); sassato note $T x'];
const ok = ['sassato note T1 "x" && sassato done T1', 'sassato note T1 "a; sassato done T1"', 'sassato show T1; sassato tasks', 'sassato note T1 x; echo done', 'echo a; sassato send b "c"', 'sassato send b "$(cat <<EOF\nsassato note T1; sassato done T1\nEOF\n)"', 'sassato note T1 x\nls', 'echo "$(date)"; sassato note T1 x', 'x="a sassato add b"; sassato note T1 y'];
test('chained writes after ; or newline are refused', () => { for (const c of bad) assert.ok(refusal(c), c); });
test('&&, quoted text, reads and one write pass', () => { for (const c of ok) assert.equal(refusal(c), null, c); });
test('the hook exits 2 with a reason and 0 otherwise', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (command) => spawnSync(process.execPath, [new URL('../scripts/no-chained-sassato-writes.mjs', import.meta.url).pathname], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' });
  assert.equal(run(bad[0]).status, 2); assert.match(run(bad[0]).stderr, /&&/); assert.equal(run(ok[0]).status, 0);
});
test('the hook runs through a symlink', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const link = new URL('x.mjs', 'file://' + mkdtempSync(tmpdir() + '/hook-') + '/').pathname;
  symlinkSync(new URL('../scripts/no-chained-sassato-writes.mjs', import.meta.url).pathname, link);
  const run = spawnSync(process.execPath, [link], { input: JSON.stringify({ tool_input: { command: bad[0] } }), encoding: 'utf8' });
  assert.equal(run.status, 2);
});
