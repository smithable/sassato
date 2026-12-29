import { fixtureConfig } from './fixtures/team.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { readSassato } from '../web/read.mjs';
import { webView } from '../web/server.mjs';

const bin = resolve('bin/sassato.js');
async function serve(t, read, { human = 'alice', workspace = 'team' } = {}) {
  const server = webView(read, human, undefined, workspace);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  return async (path) => { const r = await fetch(`http://localhost:${server.address().port}${path}`, { redirect: 'manual' }); return { status: r.status, headers: r.headers, text: await r.text() }; };
}
/** The page's three parts by their heading, without the markup when `plain`. */
const plain = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const parts = (text) => Object.fromEntries([...text.matchAll(/<section><h2>([^<]+)<\/h2>(.*?)<\/section>/gs)].map(([, name, body]) => [name, body]));
const sum = (text) => plain(/<p class="sum">(.*?)<\/p>/s.exec(text)[1]);
const menu = (text) => [...(/<nav aria-label="[^"]*">(.*?)<\/nav>/s.exec(text) ?? /<header>.*?<nav[^>]*>(.*?)<\/nav>/s.exec(text))[1].matchAll(/<a href="([^"]+)"[^>]*>([^<]+)/g)].map(([, address, name]) => [name, address]);
const inert = ({ headers, text }) => {
  assert.match(headers.get('content-security-policy'), /default-src 'none'/); assert.doesNotMatch(headers.get('content-security-policy'), /script-src(?! 'none')/);
  assert.doesNotMatch(text, /<script|\son\w+=|href="(?:javascript|data):/i);
};

const hour = 3_600_000, ago = (hours) => new Date(Date.now() - hours * hour).toISOString();
const task = (id, fields = {}) => ({ id, title: `Title ${id}`, owner: null, status: 'open', updated_at: ago(1), ...fields });
const question = (id, fields = {}) => ({ id, title: `Asks ${id}`, question: `Words of ${id}`, options: ['Yes', 'No'], recommendation: 'No', asked_at: ago(2), asked_by: 'b', asked_by_self: false, task_id: null, ...fields });
const refusal = () => { throw Object.assign(new Error('private refusal'), { code: 3 }); };
/** Answers the page's reads from made-up data; a read named in `off` is refused or fails. */
const made = ({ tasks = [], workers = [], questions = [], line, waits, off = {} }, calls = []) => async (...argv) => {
  calls.push(argv);
  if (off[argv[0]]) throw off[argv[0]] === 'refused' ? Object.assign(new Error('private refusal'), { code: 3 }) : new Error('private failure');
  if (argv[0] === 'tasks') return { items: tasks, has_more: false };
  if (argv[0] === 'supervise') return { workers };
  if (argv[0] === 'pending-questions' && argv.includes('--include-tasks')) return { items: questions.map((item) => ({ kind: 'question', ...item })), ...(line ? { answer_line: line } : {}) };
  if (argv[0] === 'pending-questions') return { questions, ...(line ? { answer_line: line } : {}) };
  if (argv[0] === 'waits-page' && waits) return { questions: [], more: false, tasks: [], ...waits };
  return refusal();
};
const worker = (role, state, work, fields = {}) => ({ role, session: { state, last_seen_at: ago(3) }, management: { state: 'running' }, responsiveness: { state: 'acknowledged' }, work, ...fields });

test('Now has its three parts, each task in one place only', async (t) => {
  const calls = [];
  const get = await serve(t, made({
    questions: [question('H1', { task_id: 'T1' }), question('H2', { title: '<b>Bold</b>' }), question('H3', { asked_by_self: true })],
    workers: [worker('quiet', 'running', [{ id: 'T3', status: 'doing' }], { responsiveness: { state: 'overdue' } }), worker('fine', 'running', [{ id: 'T7', status: 'doing' }])],
    tasks: [
      task('T1', { status: 'blocked', owner: 'fine' }), task('T2', { human_only: true, title: 'Sign <i>it</i>' }), task('T3', { status: 'doing', owner: 'quiet' }),
      task('T4', { status: 'blocked', owner: 'fine' }), task('T5', { status: 'review', owner: 'fine', updated_at: ago(30) }), task('T6', { status: 'review', owner: 'fine', updated_at: ago(3) }),
      task('T7', { status: 'doing', owner: 'fine', updated_at: ago(2) }), task('T8'), task('T9', { status: 'done', completed_at: ago(0) }), task('T10', { status: 'dropped' }),
    ],
  }, calls));
  const page = await get('/');
  assert.equal(page.status, 200); inert(page); assert.doesNotMatch(page.text, /<button|<form|<input/);
  assert.equal(sum(page.text), '2 questions and 1 task for you, 1 stuck worker, 2 stuck tasks.');
  assert.match(page.text, /Updated <time datetime="/);
  assert.deepEqual(menu(page.text), [['Now', '/'], ['All tasks', '/tasks?view=all'], ['History', '/history']]);
  const now = parts(page.text), names = Object.keys(now);
  assert.deepEqual(names, ['Waiting for you', 'Stuck', 'Being worked on']);
  const titles = (name) => [...now[name].matchAll(/Title (T\d+)/g)].map(([, id]) => id);
  assert.deepEqual(names.map(titles), [[], ['T3', 'T4', 'T5'], ['T7', 'T6']]);
  assert.match(now['Waiting for you'], /id="H1".*Yes.*No.*[Ss]uggested.*sassato answer H1 2 --workspace team --as alice.*id="H2".*Sign &lt;i&gt;it/s);
  assert.doesNotMatch(page.text, /id="H3"|<b>Bold|<i>it|Title T8|Title T10/);
  assert.match(plain(now.Stuck), /quiet is not answering and has Title T3 last sign 3 hours ago/);
  assert.match(plain(now.Stuck), /Title T4 waits for something else/);
  assert.match(plain(now.Stuck), /Title T5 waits for a review nobody took it/);
  assert.match(plain(now['Being worked on']), /Title T7 fine, last change 2 hours ago/);
  assert.match(plain(now['Being worked on']), /1 finished today , 1 next/);
  assert.doesNotMatch(plain(page.text.replace(/<style>.*?<\/style>/s, '')), /overdue|blocked by/i);
  // Only what the viewer role reads for the other pages.
  assert.deepEqual([...new Set(calls.map(([command]) => command))].sort(), ['pending-questions', 'supervise', 'tasks', 'waits-page']);
});

test('an empty workspace, and a page nobody is named for, still say something useful', async (t) => {
  const empty = await (await serve(t, made({})))('/');
  assert.equal(empty.status, 200); inert(empty);
  assert.equal(sum(empty.text), 'Nothing waits for you and nothing is stuck.');
  assert.match(plain(empty.text), /Nothing waits for you\. .*Nothing is stuck\. .*Nobody works on anything right now\. .*There are no tasks yet\..*sassato add "WHAT TO DO" --workspace team --as alice/);
  const calls = [], nobody = await (await serve(t, made({ tasks: [task('T1', { human_only: true })] }, calls), { human: null }))('/');
  assert.match(plain(nobody.text), /does not know whose they are.*SASSATO_WEB_HUMAN.*Title T1/);
  assert.ok(!calls.some(([command]) => command === 'pending-questions'));
});

test('a permission that is off, or a read that failed, is said plainly and hides nothing else', async (t) => {
  const data = { tasks: [task('T1', { status: 'doing', owner: 'b' })], questions: [question('H1')], workers: [] };
  const off = await (await serve(t, made({ ...data, off: { 'pending-questions': 'refused' } })))('/');
  assert.equal(off.status, 200);
  assert.match(off.text, /may not read them until you allow it with <code>sassato workspace set --question-viewers &#39;\{&quot;web-viewer&quot;:\[&quot;alice&quot;\]\}&#39; --workspace team --as alice/);
  assert.match(sum(off.text), /As far as can be seen/, 'it does not claim that nothing waits');
  assert.match(parts(off.text)['Being worked on'], /Title T1/);
  const failed = await (await serve(t, made({ ...data, off: { 'pending-questions': 'failed', supervise: 'failed' } })))('/');
  assert.match(plain(failed.text), /questions could not be read just now.*Whether the workers answer could not be read just now.*Title T1/);
  for (const { text } of [off, failed]) assert.doesNotMatch(text, /private/);
  assert.equal((await (await serve(t, made({ ...data, off: { tasks: 'failed' } })))('/')).status, 503);
});

test('why a task is stuck and how long a question has waited, only where that may be read', async (t) => {
  const data = {
    tasks: [task('T1', { status: 'blocked', owner: 'b' }), task('T2', { status: 'blocked' }), task('T3', { status: 'blocked' }), task('T4', { status: 'blocked' }), task('T5'), task('T6', { status: 'blocked' })],
    questions: [question('H1'), question('H2')],
  };
  const wait = (fields) => ({ since: ago(72), role: null, on: null, question: null, reason: null, withheld: false, ...fields });
  const waits = { questions: [{ id: 'H1', since: ago(5) }], tasks: [
    { id: 'T1', waits: [wait({ role: 'a', reason: 'The <b>key</b> is missing' }), wait({ since: ago(1), on: 'the weather', reason: 'Rain' })], after: ['T5', 'T99'] },
    { id: 'T2', waits: [wait({ role: 'second', question: 'H9' })], after: [] }, { id: 'T6', waits: [wait({ since: null, role: 'second', question: 'H8' }), wait({ on: 'the weather', reason: 'Rain' })], after: [] }, { id: 'T3', waits: [wait({ role: 'alice', withheld: true })], after: [] }] };
  const page = await (await serve(t, made({ ...data, waits })))('/'); inert(page);
  const now = parts(page.text), stuck = plain(now.Stuck);
  assert.match(stuck, /Title T1 waits for a: The &lt;b&gt;key&lt;\/b&gt; is missing; and for the weather: Rain; and for Title T5 , T99 b, stuck for 3 days/);
  assert.match(stuck, /Title T2 waits for second to answer H9 stuck for 3 days/);
  assert.match(stuck, /Title T3 waits for you \(the reason is not shown here\) stuck for 3 days/);
  assert.match(stuck, /Title T4 waits for something else/);
  // A question whose time may not be read: no time for it, nor one that would leave it out.
  assert.match(stuck, /Title T6 waits for second to answer H8; and for the weather: Rain(?! *stuck)/); assert.doesNotMatch(stuck, /null|1970|Invalid/);
  assert.match(plain(now['Waiting for you']), /Asks H1 Has waited for 5 hours .*Asks H2 Words of H2/);
  // Not allowed, or not readable: the page as it is without the permission, and nothing said of it.
  const [without, failed] = await Promise.all([{}, { off: { 'waits-page': 'failed' } }].map(async (more) => (await serve(t, made({ ...data, ...more })))('/')));
  for (const { status, text } of [without, failed]) {
    assert.equal(status, 200); assert.doesNotMatch(text, /private|Has waited|waits-page/);
    assert.equal([...parts(text).Stuck.matchAll(/waits for something else/g)].length, 5);
  }
});

test("the answer in the workspace's own words takes the place of the command", async (t) => {
  const { text } = await (await serve(t, made({ questions: [question('H1')], line: 'You answer in the <b>helper</b> chat.' })))('/');
  assert.match(text, /You answer in the &lt;b&gt;helper&lt;\/b&gt; chat\./); assert.match(text, /Its number is H1/); assert.doesNotMatch(text, /sassato answer/);
});

test('History opens on what may be read, names the changes only once set up, and the old addresses go on working', async (t) => {
  const allowed = new Set();
  const get = await serve(t, async (...argv) => {
    if (argv[0] === 'said' && allowed.has('said')) return { items: [], page: 1, pages: 1, total: 0, open: { items: [], more: 0 }, waiting: { total: 0 } };
    if (argv[0] === 'changes-page' && allowed.has('changes')) return { evidence: { state: 'missing' }, more: false, withheld: [], changes: [] };
    if (argv[0] === 'said' || argv[0] === 'changes-page' || argv[0] === 'stats-page') return refusal();
    return made({ questions: [question('H1')], tasks: [task('T1')] })(...argv);
  });
  const none = await get('/history');
  assert.equal(none.status, 200);
  assert.match(none.text, /--stats-viewers web-viewer --workspace team --as alice.*--said-viewers web-viewer/s);
  assert.doesNotMatch(none.text, /href="\/changes/);
  allowed.add('changes');
  const changes = await get('/changes');
  assert.equal(changes.status, 200); assert.match(changes.text, /<a href="\/changes" aria-current="page"/);
  for (const path of ['/tasks', '/questions', '/sessions', '/sessions?all=1']) { const page = await get(path); assert.equal(page.status, 200, path); inert(page); }
  const old = await get('/?all=1');
  assert.deepEqual([old.status, new URL(old.headers.get('location')).pathname + new URL(old.headers.get('location')).search], [302, '/sessions?all=1']);
  const stats = await get('/stats');
  assert.equal(stats.status, 503); assert.match(stats.text, /To allow it: <code>sassato workspace set --stats-viewers web-viewer/);
  assert.equal((await get('/toString')).status, 404);
});

test('the page of a real made-up workspace, read as the viewer role', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-web-now-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SASSATO_'))), SASSATO_DB: join(dir, 'state.db') };
  const run = (role, ...args) => {
    const r = spawnSync(process.execPath, [bin, ...args, '--workspace', 'team', ...(role ? ['--as', role] : []), '--json'], { encoding: 'utf8', env: { ...env, ...(role === 'human' ? { SASSATO_ROLE: 'human' } : {}) } });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout);
  };
  run('', 'init', '--config', fixtureConfig); run('human', 'role', 'set', 'web-viewer', '--viewer');
  const get = async () => (await (await serve(t, readSassato('team', [process.execPath, bin], env), { human: 'human' }))('/')).text;
  assert.match(await get(), /There are no tasks yet/);
  const built = run('b', 'add', 'Build the shed').id; run('b', 'take', built);
  const held = run('a', 'add', 'Paint the shed').id; run('a', 'take', held); run('a', 'block', held, 'The key is missing', '--kind', 'agent', '--waits-on', 'b');
  run('b', 'add', 'Sign the form', '--human-only');
  const asked = run('b', 'add', 'Choose a colour').id;
  run('b', 'ask-human', asked, 'Which colour?', '--options', 'Red|Blue', '--recommend', 'Blue');
  assert.match(await get(), /may not read them until you allow it/);
  run('human', 'workspace', 'set', '--question-viewers', '{"web-viewer":["human"]}');
  const text = await get(), now = parts(text);
  assert.match(sum(text), /^1 question and 1 task for you, /);
  assert.match(plain(now['Waiting for you']), /Which colour\?.*Red.*Blue.*sassato answer H\d+ 2 --workspace team --as human.*Sign the form/);
  assert.match(now.Stuck, /Paint the shed/); assert.doesNotMatch(text, /The key is missing/);
  assert.match(`${now.Stuck}${now['Being worked on']}`, /Build the shed/);
  run('human', 'workspace', 'set', '--waits-viewers', 'web-viewer');
  const told = parts(await get());
  assert.match(plain(told.Stuck), /Paint the shed waits for b: The key is missing/);
  assert.match(plain(told['Waiting for you']), /Has waited since just now/);
  run('human', 'workspace', 'set', '--waits-viewers', 'none');
  assert.doesNotMatch(await get(), /The key is missing|Has waited/);
});
