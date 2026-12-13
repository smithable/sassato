import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send } from '../dist/coordination.js';
import { addTask, takeTask, noteTask, submitTask, reviewTask } from '../dist/tasks.js';
import { requestStop } from '../dist/control.js';
import { askChecks, explain } from '../dist/checks.js';
import { report, repositoryName, shellCommands, stepsIn, stepsOf } from '../dist/report.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { ownChangesSince } from '../dist/checkpoints.js';
import { OWN_WRITE } from '../dist/mail-wait.js';

const HEAD = 'a1'.repeat(20), OTHER = 'b2'.repeat(20);

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
}

/** A checkout on `branch` with one commit and a remote whose address holds a user and token. */
function checkout(dir, name, branch) {
  const path = join(dir, name);
  execFileSync('git', ['init', '-q', '-b', branch, path]);
  git(path, 'commit', '-q', '--allow-empty', '-m', name);
  git(path, 'remote', 'add', 'origin', `https://someone:not-to-be-kept@example.com/owner/${name}.git`);
  return { path, head: git(path, 'rev-parse', 'HEAD') };
}

function fixture(t, { on = true } = {}) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-report-'));
  const database = join(dir, 'state.db');
  const s = new Store(database, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const later = (ms) => mock.timers.tick(ms);
  if (on) { setWorkspaceSettings(s, { checks: true }); later(60_000); }
  const app = checkout(dir, 'app', 'main');
  const input = (command, more = {}) => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: app.path, tool_input: { command }, tool_response: { stdout: 'output not to be kept' }, ...more });
  const hook = (role, kind, command, more) => as(role, () => report(s, kind, input(command, more)));
  const reports = () => s.all("SELECT entity_id,action,detail FROM events WHERE workspace_id=? AND entity='report' ORDER BY id", s.ws)
    .map((row) => ({ role: row.entity_id, kind: row.action, ...JSON.parse(row.detail) }));
  const asks = (role) => as(role, () => askChecks(s, Date.now()));
  const seen = (role) => asks(role).map((ask) => ask.seen);
  const held = (role) => as(role, () => takeTask(s, addTask(s, { title: 'Held' }).id).id);
  return { s, dir, database, app, as, later, input, hook, reports, asks, seen, held };
}

test('a shell line is read as its commands, with quoted text and here-documents left alone', () => {
  assert.deepEqual(shellCommands('cd /a && git push origin x 2>&1 | tail -3; echo "git push; no"'),
    [['cd', '/a'], ['git', 'push', 'origin', 'x', '2>&1'], ['tail', '-3'], ['echo', 'git push; no']]);
  assert.deepEqual(shellCommands("cat > f <<'EOF'\ngit push\nEOF\ngit status # git push"), [['cat', '>', 'f'], ['git', 'status']]);

  const steps = (kind, line) => stepsOf(kind, line, '/start');
  assert.deepEqual(steps('push', 'cd /a && git push -u origin c/t1-x'), [{ remote: 'origin', ref: 'c/t1-x', branch: 'c/t1-x', dir: '/a' }]);
  assert.deepEqual(steps('push', 'git -C /b push'), [{ remote: undefined, dir: '/b' }]);
  assert.deepEqual(steps('push', 'X=1 git push origin HEAD:refs/heads/new'), [{ remote: 'origin', ref: 'HEAD', branch: 'new', dir: '/start' }]);
  assert.deepEqual(steps('push', 'cd "$WORK" && git push'), [{ remote: undefined }], 'a directory only the shell knows is none');
  for (const line of ['git push --dry-run', 'git push origin :gone', 'git push --delete origin gone', 'git stash push', 'echo git push', 'git commit -m "git push"']) {
    assert.deepEqual(steps('push', line), [], line);
  }
  assert.deepEqual(steps('push', 'git push origin one HEAD:two').map((step) => step.branch), ['one', 'two']);
  assert.deepEqual(steps('push', 'git push origin "HEAD:$(name)"'), [], 'a branch only the shell knows');
  assert.equal(steps('push', 'git push origin one two three four').length, 4);
  assert.equal(steps('push', 'git push --repo=upstream')[0].remote, 'upstream');
  assert.deepEqual(steps('merge', `gh pr merge 12 --merge --match-head-commit ${HEAD}`), [{ head: HEAD, pr: 12, dir: '/start' }]);
  assert.deepEqual(steps('merge', 'cd /a && SESSION=x scripts/merge-green.sh 12'), [{ pr: 12, dir: '/a' }]);
  assert.deepEqual(steps('merge', 'gh pr merge https://github.com/owner/app/pull/7 --squash'), [{ repo: 'owner/app', pr: 7, dir: '/start' }]);
  assert.deepEqual(steps('merge', 'gh pr view 12'), []);
  assert.equal(steps('gate', 'scripts/gate.sh > log 2>&1').length, 1);
  assert.deepEqual(steps('gate', 'scripts/gate.sh --queue'), []);

  assert.equal(repositoryName('git@github.com:owner/app.git'), 'owner/app');
  assert.equal(repositoryName('ssh://git@example.com:22/owner/app'), 'owner/app');
  assert.equal(repositoryName('/srv/git/app.git'), undefined);
});

test('only the repository, branch, head and ending are kept, from the directory the command names', (t) => {
  const f = fixture(t);
  const work = checkout(f.dir, 'work', 'c/t999-thing');
  assert.equal(f.hook('b', 'push', `cd ${work.path} && git push -q origin c/t999-thing # not-to-be-kept`), 1);
  assert.deepEqual(f.reports(), [{ role: 'b', kind: 'push', repo: 'owner/work', branch: 'c/t999-thing', head: work.head, state: 'done', exit: 0 }]);
  const raw = f.s.get("SELECT detail FROM events WHERE entity='report'").detail;
  assert.doesNotMatch(raw, /not-to-be-kept|output/);

  f.hook('b', 'push', 'git push');
  assert.equal(f.reports()[1].repo, 'owner/app', 'with no directory named, the one the hook ran in');
  f.hook('b', 'push', 'git push', { hook_event_name: 'PostToolUseFailure', error: 'Exit code 1\nrejected', tool_response: undefined });
  f.hook('b', 'gate', 'scripts/gate.sh', { tool_input: { command: 'scripts/gate.sh', run_in_background: true } });
  assert.deepEqual(f.reports().slice(2).map(({ state, exit }) => [state, exit]), [['failed', 1], ['started', null]]);

  assert.equal(f.hook('b', 'push', 'git status'), 0);
  assert.equal(f.hook('human', 'push', 'git push'), 0);
  git(f.app.path, 'config', 'remote.origin.pushurl', 'git@example.com:owner/pushed.git');
  f.hook('b', 'push', 'git push origin main');
  f.hook('b', 'push', 'git push https://x:not-to-be-kept@example.com/owner/elsewhere.git main');
  assert.deepEqual(f.reports().slice(4).map((record) => record.repo), ['owner/pushed', 'owner/elsewhere']);
  setWorkspaceSettings(f.s, { checks: false });
  assert.equal(f.hook('b', 'push', 'git push'), 0);
  assert.equal(f.reports().length, 6);
});

test('a report is not a write of the role’s own', (t) => {
  const f = fixture(t);
  const before = Number(f.s.get('SELECT max(id) AS id FROM events').id);
  f.hook('b', 'push', 'git push');
  assert.equal(f.s.get(`SELECT count(*) AS n FROM events WHERE id>? AND ${OWN_WRITE}`, before).n, 0);
  assert.equal(ownChangesSince(f.s, 'b', before).count, 0);
});

test('a push to the branch of a task the role does not hold is asked about once', (t) => {
  const f = fixture(t);
  const task = f.held('a'), number = task.slice(1);
  const work = checkout(f.dir, 'work', `x/t${number}-thing`);
  const push = `cd ${work.path} && git push`;
  f.hook('a', 'push', push);
  f.hook('b', 'push', push, { hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' });
  assert.deepEqual(f.seen('a'), []);
  assert.deepEqual(f.seen('b'), [], 'a push that failed');
  f.hook('b', 'push', push);
  f.hook('b', 'push', push);
  const asks = f.asks('b');
  assert.deepEqual(asks.map((ask) => ask.seen), [`x/t${number}-thing pushed, and ${task} was not held by you`]);
  f.as('b', () => explain(f.s, asks[0].event, 'asked to'));
});

test('a merge at a head no approval names is asked about, and one a review never saw is not', (t) => {
  const f = fixture(t);
  setWorkspaceSettings(f.s, { pull_repositories: { '#': 'owner/app' } });
  const reviewed = (head, pr) => {
    const task = f.held('a');
    const version = f.as('a', () => submitTask(f.s, task, `pull request #${pr}`)).version;
    f.as('b', () => reviewTask(f.s, task, { approve: true, note: `read at ${head}`, expected_version: version }));
    return task;
  };
  const first = reviewed(HEAD.slice(0, 12), 5);
  const other = reviewed(OTHER, 6);
  const plain = f.held('a');
  f.as('a', () => noteTask(f.s, plain, 'opened pull request #7'));
  const merge = (pr, head) => f.hook('a', 'merge', `gh pr merge ${pr} --repo owner/app --merge --match-head-commit ${head}`);
  merge(5, HEAD);
  merge(7, HEAD);
  assert.deepEqual(f.seen('a').filter((line) => line.startsWith('a merge')), []);
  merge(6, HEAD);
  f.as('a', () => noteTask(f.s, other, `merged at ${HEAD}`));
  assert.deepEqual(f.seen('a').filter((line) => /merge/.test(line)), [`a merge run at ${HEAD.slice(0, 12)} (${other}), a head no approved review on it names`],
    'one ask, from the report and not again from the note');

  // From the checkout of another task's branch, the head there is not the pull request's.
  const elsewhere = checkout(f.dir, 'elsewhere', `x/t${first.slice(1)}-thing`);
  f.hook('a', 'merge', `cd ${elsewhere.path} && gh pr merge 6 --repo owner/app`);
  assert.deepEqual(f.seen('a').filter((line) => line.startsWith('a merge') && line.includes(elsewhere.head.slice(0, 12))), []);
  const unread = 'c3'.repeat(20);
  f.hook('a', 'merge', `cd ${elsewhere.path} && gh pr merge 6 --repo owner/app --match-head-commit ${unread}`);
  assert.equal(f.seen('a').filter((line) => line.includes(unread.slice(0, 12)) && line.includes(other)).length, 1);
});

test('a note or mail that waits on a human with no question number is asked about', (t) => {
  const f = fixture(t);
  const task = f.held('a');
  const own = f.as('a', () => addTask(f.s, { title: 'Press it', humanOnly: true, for: 'human' }).id);
  const questions = () => f.seen('a').filter((line) => line.includes('waits on a human'));
  f.as('a', () => {
    noteTask(f.s, task, 'waits on human as H4');
    noteTask(f.s, task, `waiting on human: ${own}`);
    noteTask(f.s, task, 'nothing waits on human here, and it waits on humane handling');
  });
  assert.deepEqual(questions(), []);
  f.as('a', () => noteTask(f.s, task, 'Waiting on human to pick one'));
  f.as('a', () => send(f.s, ['b'], 'the rest waits on human'));
  assert.deepEqual(questions().map((line) => line.replace(/[EM]\d+/, 'N')), [`your note on ${task} (N) says it waits on a human and names no question`, 'your N says it waits on a human and names no question']);
});

test('the command prints nothing and exits 0 whatever it is given', (t) => {
  const f = fixture(t, { on: false });
  const cli = resolve('bin/sassato.js');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SASSATO_'))) };
  const run = (args, input, more = { SASSATO_ROLE: 'b', SASSATO_WORKSPACE: 'team', SASSATO_DB: f.database }) => {
    const result = spawnSync(process.execPath, [cli, 'report', ...args], { input, encoding: 'utf8', env: { ...env, ...more }, cwd: f.dir });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], args.join(' '));
  };
  const input = f.input('git push');
  const count = () => f.reports().length;
  run(['push'], input);
  assert.equal(count(), 0, 'checks off');
  setWorkspaceSettings(f.s, { checks: true });
  for (const args of [[], ['nothing'], ['push', '--no-such-flag'], ['push', '--workspace', 'none'], ['push', '--db', f.dir]]) run(args, input);
  run(['push'], 'not json');
  run(['push'], '');
  run(['push'], 'null');
  run(['push'], input, { SASSATO_WORKSPACE: 'team', SASSATO_DB: f.database });
  run(['push'], input, { SASSATO_ROLE: 'nobody', SASSATO_WORKSPACE: 'team', SASSATO_DB: f.database });
  run(['push'], input, { SASSATO_ROLE: 'b', SASSATO_WORKSPACE: 'team', SASSATO_DB: join(f.dir, 'missing', 'no.db') });
  assert.equal(count(), 1, 'a flag it does not know is passed over');
  // T3218: the command itself takes all, and is as silent.
  run(['all'], input);
  assert.equal(count(), 2, 'report all records the push');
  run(['push'], input);
  assert.equal(count(), 3);
  requestStop(f.s, ['b']);
  run(['push'], input);
});

test('one report all records every push, merge and gate of a line, as the three kinds did, from one hook (T3218)', (t) => {
  const f = fixture(t);
  const work = checkout(f.dir, 'work', 'c/t999-thing');
  // A push, a merge and a gate on one line, from one call: three events of their own kinds.
  assert.equal(f.hook('b', 'all', `cd ${work.path} && git push -q origin c/t999-thing && gh pr merge 12 --squash && scripts/gate.sh`), 3);
  assert.deepEqual(f.reports().map((r) => [r.kind, r.state]), [['push', 'done'], ['merge', 'done'], ['gate', 'done']], 'in the order the line runs them');
  assert.equal(f.reports()[0].branch, 'c/t999-thing'); assert.equal(f.reports()[1].pr, 12);
  // Each kind keeps its own bound of 20: a gate after 21 pushes is still recorded.
  assert.equal(stepsIn(['push', 'merge', 'gate'], `${Array.from({ length: 21 }, (_, i) => `git push origin b${i}`).join(' && ')} && scripts/gate.sh`, work.path).map(({ kind }) => kind).join(','), `${Array(20).fill('push').join(',')},gate`);
  // The ending is the whole line's, as with the single kinds (docs: 'The ending is the whole line's'): a line that fails
  // records each of its steps as failed, which no check reads as the step's own result.
  f.hook('b', 'all', `cd ${work.path} && scripts/gate.sh && git push origin c/t999-thing`, { hook_event_name: 'PostToolUseFailure', error: 'Exit code 2', tool_response: undefined });
  assert.deepEqual(f.reports().slice(-2).map((r) => [r.kind, r.state, r.exit]), [['gate', 'failed', 2], ['push', 'failed', 2]]);
  // git -C DIR push, a failed one, and one left running.
  f.hook('b', 'all', `git -C ${work.path} push origin c/t999-thing`);
  assert.deepEqual(f.reports().at(-1), { role: 'b', kind: 'push', repo: 'owner/work', branch: 'c/t999-thing', head: work.head, state: 'done', exit: 0 });
  f.hook('b', 'all', 'scripts/merge-green.sh 34', { hook_event_name: 'PostToolUseFailure', error: 'Exit code 3\nnot green', tool_response: undefined });
  assert.deepEqual(['kind', 'pr', 'state', 'exit'].map((k) => f.reports().at(-1)[k]), ['merge', 34, 'failed', 3]);
  f.hook('b', 'all', 'scripts/gate.sh', { tool_input: { command: 'scripts/gate.sh', run_in_background: true } });
  assert.deepEqual(['kind', 'state', 'exit'].map((k) => f.reports().at(-1)[k]), ['gate', 'started', null]);
  // A line with none of them records nothing; each single kind still reads only its own.
  const before = f.reports().length;
  assert.equal(f.hook('b', 'all', 'git status && npm test'), 0);
  assert.equal(f.hook('b', 'push', `cd ${work.path} && gh pr merge 12 && scripts/gate.sh`), 0);
  assert.equal(f.reports().length, before);
  // The same records as the kinds one by one gave.
  const one = f.hook('b', 'push', `cd ${work.path} && git push -q origin c/t999-thing`), all = f.reports().slice(-1)[0];
  f.hook('b', 'all', `cd ${work.path} && git push -q origin c/t999-thing`);
  assert.equal(one, 1); assert.deepEqual(f.reports().at(-1), all);
});
