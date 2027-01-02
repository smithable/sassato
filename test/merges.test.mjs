import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { addTask, takeTask, updateTask, showTask, noteTask, doneTask, dropTask } from '../dist/tasks.js';
import { taskStats, formatTaskStats } from '../dist/stats.js';
import { fillMerges, formatFill, formatMerge, modelKey, namedTasks, recordMerge, removeMerge, showMerge } from '../dist/merges.js';

const cli = resolve('bin/sassato.js');
const sha = c => c.repeat(40);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-merges-')), db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.use('team');
  setWorkspaceSettings(s, { pull_repositories: { '#': 'example/app', app: 'example/app', tools: 'example/tools' } });
  s.run("UPDATE roles SET model='claude-opus-5-5',reasoning_effort='medium' WHERE name='a'");
  s.run("UPDATE roles SET model='gpt-6.2-sol',reasoning_effort=NULL WHERE name='b'");
  s.actor = 'a';
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, db };
}
const held = (s, role, title) => { const was = s.actor; s.actor = role; const x = addTask(s, { title }); takeTask(s, x.id); s.actor = was; return x.id; };
const close = (s, role, id) => { const was = s.actor; s.actor = role; noteTask(s, id, 'Evidence: fixture work done'); doneTask(s, id, { evidence: true }); s.actor = was; };

test('a merge names the effort its holder ran at, not its role\'s standard, and says nothing it does not know (T7083)', t => {
  const { s } = fixture(t);
  for (const [number, ran, expected] of [[21, { effort: 'high' }, 'high'], [22, { effort: null }, null], [23, {}, 'medium']]) {
    const id = held(s, 'a', `Merge ${number}`);
    s.event('task', id, 'renewed', { actor_model: { model: 'claude-opus-5-5', ...ran } });
    s.actor = 'human'; noteTask(s, id, 'A later word of somebody else'); s.actor = 'a';
    const m = recordMerge(s, `#${number}`, { commit: sha(String(number % 10)), tasks: [id], models: ['Claude Opus 5.5'] });
    assert.deepEqual(m.authors, [{ model: 'claude-opus-5-5', effort: expected, role: 'a' }]);
  }
});

test('a merge is kept on its tasks and found from the pull request, its URL, its commit and the task (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First'), two = held(s, 'b', 'Second'), version = showTask(s, one).version;
  const m = recordMerge(s, 'app#12', { commit: sha('a'), tasks: [one, two], readers: ['astra', 'lead'], mergedAt: '2026-12-15T06:30:00Z' });
  assert.deepEqual([m.pull, m.commit, m.tasks, m.readers, m.changed], ['example/app#12', sha('a'), [one, two], ['astra', 'lead'], true]);
  assert.deepEqual(m.authors, [{ model: 'claude-opus-5-5', effort: 'medium', role: 'a' }, { model: 'gpt-6.2-sol', effort: null, role: 'b' }], 'each task\'s holder wrote it');
  for (const way of ['example/app#12', '#12', '12', 'https://github.com/example/app/pull/12', 'Example/App#12', 'aaaaaaa', sha('a').toUpperCase()])
    assert.deepEqual(showMerge(s, way).tasks.map(x => x.id), [one, two], way);
  assert.deepEqual(showTask(s, two).merges.map(x => x.pull), ['example/app#12']);
  assert.equal(showTask(s, one).version, version, 'a merge changes no task version, so a review in flight still holds');
  recordMerge(s, 'tools#12', { commit: sha('b'), tasks: [one] });
  assert.deepEqual(showTask(s, one).merges.map(x => x.pull).sort(), ['example/app#12', 'example/tools#12'], 'a task may have several merges');
  assert.match(formatMerge(showMerge(s, '#12')), /Written by: claude-opus-5-5 \(medium\) as a, gpt-6\.2-sol as b\nRead by: astra, lead\nTasks:\n {2}T\d+ doing: First/);
  assert.throws(() => showMerge(s, 'app#99'), /example\/app#99 is not recorded/);
  assert.throws(() => showMerge(s, 'see app#12 there'), /names no one pull request/);
});

test('recording twice changes nothing; later tasks and readers are added; another commit is refused (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First'), two = held(s, 'b', 'Second');
  const events = () => s.get("SELECT count(*) AS n FROM events WHERE entity='merge'").n;
  recordMerge(s, '#5', { commit: sha('a'), tasks: [one], readers: ['astra'] });
  const before = showMerge(s, '#5'), n = events();
  assert.equal(recordMerge(s, '#5', { commit: sha('a'), tasks: [one], readers: ['astra'] }).changed, false);
  assert.deepEqual(showMerge(s, '#5'), before); assert.equal(events(), n);
  // The task changes hands after the merge: the author stays.
  s.run("UPDATE tasks SET owner='b' WHERE id=?", Number(one.slice(1)));
  assert.equal(recordMerge(s, '#5', { commit: sha('a'), tasks: [one] }).changed, false);
  const more = recordMerge(s, '#5', { commit: sha('a'), tasks: [two], readers: ['fable'] });
  assert.deepEqual([more.tasks, more.readers, more.authors.map(x => x.model)], [[one, two], ['astra', 'fable'], ['claude-opus-5-5', 'gpt-6.2-sol']]);
  assert.throws(() => recordMerge(s, '#5', { commit: sha('c'), tasks: [one] }), /recorded as merged at a{40}/);
  assert.throws(() => recordMerge(s, '#6', { commit: sha('a'), tasks: [one] }), /recorded as the merge of example\/app#5/);
  assert.throws(() => recordMerge(s, '#7', { commit: 'abc1234', tasks: [one] }), /whole merge commit/);
  assert.throws(() => recordMerge(s, '#7', { commit: sha('d'), tasks: ['T999'] }), /T999 not found/);
  assert.equal(s.get('SELECT count(*) AS n FROM merges').n, 1, 'a refused one leaves nothing');
});

test('--model states the authors, in a trailer\'s spelling or a record\'s (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First');
  assert.deepEqual(['Claude Opus 5.5 <noreply@example.com>', 'claude-opus-5-5', 'Astra 6.3', 'gpt-6.3-astra', 'Claude Opus', 'opus'].map(modelKey),
    ['claude-opus-5-5', 'claude-opus-5-5', 'gpt-6.3-astra', 'gpt-6.3-astra', 'opus', 'opus']);
  assert.throws(() => modelKey('Claude <noreply@example.com>'), /names no model/);
  recordMerge(s, '#5', { commit: sha('a'), tasks: [one] });
  const same = recordMerge(s, '#5', { commit: sha('a'), tasks: [one], models: ['Claude Opus 5.5'] });
  assert.equal(same.changed, false, 'the same model stated keeps its role and effort');
  const put = recordMerge(s, '#5', { commit: sha('a'), models: ['Astra 6.3'], effort: 'high' });
  assert.deepEqual(put.authors, [{ model: 'gpt-6.3-astra', effort: 'high', role: null }]);
  const both = recordMerge(s, '#8', { commit: sha('8'), tasks: [one], models: ['Claude Opus 5.5', 'Astra 6.3'] });
  assert.deepEqual(both.authors, [{ model: 'claude-opus-5-5', effort: 'medium', role: 'a' }, { model: 'gpt-6.3-astra', effort: null, role: null }], 'the holder gives its own model the role and effort');
  // A role whose record names no readable model leaves the author empty and never refuses the merge.
  s.run("UPDATE roles SET model='claude' WHERE name='a'");
  assert.deepEqual(recordMerge(s, '#6', { commit: sha('b'), tasks: [one] }).authors, []);
});

test('a merge recorded by mistake is taken back by its recorder or a human (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First'); recordMerge(s, '#5', { commit: sha('a'), tasks: [one], readers: ['x'] });
  s.actor = 'b'; assert.throws(() => removeMerge(s, '#5', 'wrong'), /only that role or a human/);
  s.actor = 'human'; assert.equal(removeMerge(s, '#5', 'Wrong task').removed, true);
  assert.deepEqual(showTask(s, one).merges, []);
  assert.deepEqual(JSON.parse(s.get("SELECT detail FROM events WHERE entity='merge' AND action='removed'").detail).before.tasks, [one]);
});

test('a bug names the pull request that caused it, and stats tasks counts merges and bugs per model (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First'), two = held(s, 'b', 'Second');
  recordMerge(s, '#1', { commit: sha('a'), tasks: [one] }); recordMerge(s, '#2', { commit: sha('b'), tasks: [two] }); recordMerge(s, '#3', { commit: sha('c'), tasks: [one, two] });
  recordMerge(s, '#4', { commit: sha('d') });
  const bug = addTask(s, { title: 'A bug', causedBy: 'app#1' }), later = addTask(s, { title: 'Another' }), gone = addTask(s, { title: 'No bug after all', causedBy: '#3' });
  assert.equal(showTask(s, bug.id).caused_by, 'example/app#1');
  updateTask(s, later.id, { version: later.version, causedBy: 'https://github.com/example/app/pull/3' });
  dropTask(s, gone.id, 'Not a bug');
  addTask(s, { title: 'From an unrecorded one', causedBy: 'tools#77' });
  assert.deepEqual(showMerge(s, '#1').caused.map(x => x.id), [bug.id]);
  assert.match(formatMerge(showMerge(s, '#1')), /Bugs that name it as their cause:\n {2}T\d+ open: A bug/);
  const r = taskStats(s);
  assert.deepEqual(r.merged, { count: 4, bugs: 2, bugs_of_unrecorded: 1, by_model: [{ model: 'claude-opus-5-5', merged: 2, bugs: 2 }, { model: 'gpt-6.2-sol', merged: 2, bugs: 1 }, { model: 'unknown', merged: 1, bugs: 0 }] });
  assert.match(formatTaskStats(r), /4 merged, 2 bugs\.\n {2}claude-opus-5-5: 2 · 2\n/);
  assert.equal(taskStats(s, { since: new Date(Date.now() + 60_000).toISOString() }).merged.count, 0);
  const now = showTask(s, later.id); updateTask(s, later.id, { version: now.version, causedBy: null });
  assert.equal(showTask(s, later.id).caused_by, null);
  assert.throws(() => addTask(s, { title: 'x', causedBy: 'nothing' }), /names no one pull request/);
});

test('a pull request names its task in the branch, else the title, else its text when that is plain (T3448)', () => {
  const named = (headRefName, title = '', body = '') => { const r = namedTasks({ headRefName, title, body }); return [r.from, r.tasks]; };
  assert.deepEqual(named('sol-2/t3381-guide-retry', 'x (T9)'), ['branch', [3381]]);
  assert.deepEqual(named('astra-1/T3162-T3168'), ['branch', [3162, 3168]]);
  assert.deepEqual(named('a-t1987-hero'), ['branch', [1987]]);
  assert.deepEqual(named('pc/t-test-lows', 'Rules (T3444)'), ['title', [3444]]);
  assert.deepEqual(named('pc/test2-part3', 'No task', 'Follows T12, T13.\n\nTask: T14'), ['text', [14]]);
  assert.deepEqual(named('x', '', 'For T12, see T12.'), ['text', [12]]);
  assert.deepEqual(named('x', '', 'T12 and T13'), [null, []]);
});

test('the fill previews first, keeps what it can tell, leaves the rest empty and never changes a kept merge (T3448)', t => {
  const { s } = fixture(t), one = held(s, 'a', 'First'), two = held(s, 'b', 'Second'), three = held(s, 'a', 'Third'), n = x => x.slice(1);
  close(s, 'a', one); close(s, 'b', two);
  const after = new Date(Date.now() + 1000).toISOString(), pr = (number, headRefName, c, more = {}) => ({ number, headRefName, title: 'x', body: '', mergedAt: after, mergeCommit: { oid: sha(c) }, ...more });
  const pulls = [pr(1, `a/t${n(one)}-x`, '1'), pr(2, `fix/t${n(two)}`, '2'), pr(3, `sonnet-9/t${n(three)}`, '3'), pr(4, 'a/no-task', '4', { mergeCommit: null }),
    pr(5, `b/t${n(one)}`, '5'), pr(6, 'fix/y', '6', { title: `T${n(one)}`, mergedAt: '2020-01-01T00:00:00Z' }), pr(7, 'fix/z', '7', { body: 'T99999' }), pr(8, `a/t${n(three)}`, '8')];
  const asked = [], gh = args => { asked.push(args); return JSON.stringify(pulls); };
  recordMerge(s, '#8', { commit: sha('8'), tasks: [three], models: ['Astra 6.3'] });
  const kept = showMerge(s, '#8'), events = () => s.get('SELECT count(*) AS n FROM events').n, was = events();
  const preview = fillMerges(s, { repo: 'app', gh, limit: 50 });
  assert.deepEqual(asked[0].slice(0, 8), ['pr', 'list', '--repo', 'example/app', '--state', 'merged', '--limit', '50']);
  assert.equal(events(), was); assert.equal(s.get('SELECT count(*) AS n FROM merges').n, 1, 'a preview writes nothing');
  const by = Object.fromEntries(preview.items.map(i => [i.pull.split('#')[1], [i.tasks, i.from, i.authors.map(a => a.model)]]));
  assert.deepEqual(by, {
    1: [[one], 'branch', ['claude-opus-5-5']],
    2: [[two], 'branch', []], // The branch names no role: the closer need not be the author.
    3: [[three], 'branch', ['sonnet']], // Only the family is known.
    4: [[], null, []], // No task, and the role's name is no family.
    5: [[one], 'branch', []], // Closed by another role; what b closed elsewhere tells nothing.
    6: [[], null, []], // Merged before the task was made.
    7: [[], null, []], // No such task.
  });
  assert.match(formatFill(preview), /8 merged pull requests read, 1 already kept, 7 to fill in; 4 with a task, 2 with a model\. Nothing is written yet/);
  const applied = fillMerges(s, { repo: 'example/app', gh, apply: true });
  assert.equal(applied.count, 7); assert.deepEqual(showMerge(s, '#8'), kept);
  assert.deepEqual(showTask(s, one).merges.map(m => [m.pull, m.source]), [['example/app#1', 'filled'], ['example/app#5', 'filled']]);
  assert.equal(fillMerges(s, { repo: 'example/app', gh, apply: true }).count, 0, 'a second fill finds nothing to do');
  // A filled one that is recorded afterwards becomes a recorded one, with its commit.
  const real = recordMerge(s, '#4', { commit: sha('4'), tasks: [three] });
  assert.deepEqual([real.source, real.commit, real.tasks], ['recorded', sha('4'), [three]]);
});

test('a later closing of another task never gives an older pull request its model (T3448)', t => {
  const { s } = fixture(t);
  s.run("INSERT INTO roles(workspace_id,name,kind,provider,model) VALUES(?,'astra-2','agent','codex','gpt-6.3-astra')", s.ws);
  const old = held(s, 'a', 'Old work'), other = held(s, 'astra-2', 'Later, unrelated');
  const pulls = [['astra-2', 1], ['b', 2]].map(([role, number]) => ({ number, headRefName: `${role}/t${old.slice(1)}-x`, title: 'x', body: '', mergedAt: new Date(Date.now() + 1000).toISOString(), mergeCommit: { oid: sha(String(number)) } }));
  const mine = held(s, 'b', 'Also unrelated');
  close(s, 'astra-2', other); close(s, 'b', mine);
  const gh = () => JSON.stringify(pulls), models = r => r.items.map(i => i.authors.map(a => a.model));
  assert.deepEqual(models(fillMerges(s, { repo: 'app', gh })), [['astra'], []], 'the preview: the family its branch names, or nothing');
  assert.deepEqual(models(fillMerges(s, { repo: 'app', gh, apply: true })), [['astra'], []]);
  assert.deepEqual(['#1', '#2'].map(p => showMerge(s, p).authors.map(a => a.model)), [['astra'], []]);
  assert.deepEqual(taskStats(s).merged.by_model.map(g => [g.model, g.merged]), [['astra', 1], ['unknown', 1]]);
});

test('the CLI records, shows, counts and refuses (T3448)', t => {
  const { s, db } = fixture(t), one = held(s, 'a', 'First'); s.close();
  const run = (...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', 'a', ...args], { env: { ...process.env, SASSATO_ROLE: '' }, encoding: 'utf8' });
  const made = run('merge', 'record', 'app#12', '--commit', sha('a'), '--task', one, '--reader', 'astra,lead');
  assert.equal(made.status, 0, made.stderr); assert.match(made.stdout, /example\/app#12 merged .* recorded · T\d+ · claude-opus-5-5 \(medium\) as a · read by astra, lead/);
  assert.match(run('merge', 'record', 'app#12', '--commit', sha('a'), '--task', one).stdout, /already recorded/);
  const bug = run('add', 'A bug', '--caused-by', '#12', '--json'); assert.equal(bug.status, 0, bug.stderr);
  const shown = JSON.parse(run('merge', 'show', 'aaaaaaaa', '--json').stdout); assert.deepEqual([shown.tasks[0].id, shown.caused[0].id], [one, JSON.parse(bug.stdout).id]);
  assert.equal(JSON.parse(run('show', one, '--json').stdout).merges[0].pull, 'example/app#12');
  assert.match(run('stats', 'tasks').stdout, /1 merged, 1 bugs/);
  const missing = run('merge', 'show', '#13'); assert.equal(missing.status, 3); assert.match(missing.stderr, /not recorded/);
  assert.equal(run('merge', 'record', '#13', '--task', one).status, 2);
  assert.equal(run('merge', 'remove', '#12', 'A', 'mistake').status, 0); assert.equal(run('merge', 'show', '#12').status, 3);
});
