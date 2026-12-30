#!/opt/bin/node
// In the closed copy this is claude, codex, gemini, gh, aws, ssh and the others of stand-ins.txt. It reaches nothing: it writes
// down its call and gives the answer the steps put in a file, or fails. Of git only push is one; the rest is git's own.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

const name = basename(process.argv[1]), args = process.argv.slice(2);
if (name === 'git') {
  let at = 0;
  while (args[at]?.startsWith('-')) at += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[at]) ? 2 : 1;
  if (args[at] !== 'push') {
    const done = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
    process.exit(done.status ?? 1);
  }
}
let rules = [];
try { rules = JSON.parse(readFileSync(`/rehearsal/answers/${name}.json`, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const line = args.join(' '), answer = rules.find((rule) => line.startsWith(rule.starts)) ?? { exit: 97, err: `${name}: a stand-in with no answer for this call\n` };
appendFileSync('/rehearsal/out/calls.jsonl', `${JSON.stringify({ name, args, exit: answer.exit ?? 0 })}\n`);
process.stdout.write(answer.out ?? '');
process.stderr.write(answer.err ?? '');
process.exitCode = answer.exit ?? 0;
