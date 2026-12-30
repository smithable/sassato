import test from 'node:test';
import assert from 'node:assert/strict';
import { moved, NEW, SOL } from './fixtures/workers.mjs';
import { checkCommand } from '../dist/placement.js';
import { takeRequests } from '../dist/take-request.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

// T6525: a mail that asks a worker to take a task it could not take is stopped before the worker reads it.
function fixture(t, { workers = `${NEW}=4,${SOL}=2`, names = ['opus-1', 'opus-2', 'sol-1'] } = {}) {
  const f = moved(t, workers, names), { s } = f; setWorkspaceSettings(s, { orchestrator: 'lead' });
  // What opus-1 took in its session is written before the record of its generation: after that only the session itself may write as it.
  const first = f.done('opus-1', 'docs'); f.live('opus-1', { model: NEW }); f.live('opus-2', { model: NEW }); f.live('sol-1', { model: SOL });
  const mails = () => s.all('SELECT body FROM messages ORDER BY id').map((m) => m.body);
  const send = (to, text, ...more) => f.run(['send', to, text, '--urgent', '--no-confirm', ...more], 'lead');
  const goes = (to, text, ...more) => { const n = mails().length, r = send(to, text, ...more); assert.equal(r.status, 0, r.stderr); assert.equal(mails().length, n + 1); assert.equal(mails().at(-1), text, 'the text is sent as it is'); assert.doesNotMatch(r.stderr, /take would be refused/); };
  const held = (to, text, ...wants) => { const n = mails().length, r = send(to, text); assert.equal(r.status, 4, r.stdout + r.stderr); assert.equal(mails().length, n, 'nothing is sent'); for (const w of [/Not sent: this asks/, /--seen-placement/, ...wants]) assert.match(r.stderr, w); return r.stderr; };
  return { ...f, first, goes, held };
}

test('a task that wants a fresh session: the worker that took one already is not asked, until the printed command names it', (t) => {
  const f = fixture(t), id = f.task('Follow-on', { forRole: 'opus-*' }), ask = `Well done. Next for you: ${id}. Take it now.`;
  f.goes('opus-2', ask);
  const said = f.held('opus-1', ask, new RegExp(`${id} is for 'opus-\\*' and wants a fresh session: opus-1's took ${f.first}`), /Its creator human or a coordinator places it by name/);
  f.goes('opus-1', ask, '--seen-placement');
  const [, command] = /: sassato (update .*)$/m.exec(said), args = command.match(/"[^"]*"|\S+/g).map((x) => x.replaceAll('"', ''));
  const placed = f.run(args, 'lead'); assert.equal(placed.status, 0, placed.stderr);
  assert.equal(f.s.task(id).for_role, 'opus-1'); assert.equal(checkCommand(f.s, id, 'opus-1', 'take').refused, false);
  f.goes('opus-1', ask);
});

test('another tier: the reason is the placement rule\'s, and no command is offered that would not help', (t) => {
  const f = fixture(t), id = f.task('Hard', { needs: 'tier-1' });
  const said = f.held('sol-1', `Please take ${id}.`, /sol-1 \(sol\) does not fit tier-1/, /Placing it by name would not help/);
  assert.doesNotMatch(said, /sassato update/);
  f.goes('sol-1', `Please take ${f.task('Easier')}.`);
});

test('a worker for reviews only, and one started for a review, take no open task', (t) => {
  const f = fixture(t, { workers: `${NEW}=4,${SOL}=2:reviews-only` }), id = f.task('Build');
  f.held('sol-1', `${id} is yours: small, with its test.`, /is for reviews only, so it takes no open task/, new RegExp(`sassato update ${id} --for sol-1`));
  f.s.run("UPDATE managed_workers SET context=json_set(context,'$.read',json(?)) WHERE role='opus-2'", JSON.stringify({ task: 'T1', submission: 1, reader: 'opus-2' }));
  f.held('opus-2', `Please pick up ${id}`, /opus-2 was started for a review/);
  f.goes('opus-1', `${id} is yours: small, with its test.`);
});

test('mail that asks for nothing, names a task by --re only, goes to several or comes from a human', (t) => {
  const f = fixture(t), id = f.task('Follow-on', { forRole: 'sol-*' }), free = f.task('Free');
  f.goes('opus-1', `Do NOT take ${id}: a fresh Sol does it.`);
  f.goes('opus-1', 'What do you know of this one?', '--re', id);
  let r = f.run(['send', 'opus-1', 'Please take it now.', '--re', id], 'lead'); assert.equal(r.status, 4, 'ordinary mail is asked the same'); assert.match(r.stderr, new RegExp(`take ${id}, and the take`));
  f.goes('opus-1', `Please take ${free}; ${id} goes to Sol.`);
  f.held('opus-1', `Please take ${free}, then start ${id}.`, new RegExp(`take ${id}, and the take`));
  r = f.run(['send', 'opus-1,opus-2', `Please take ${id}`, '--no-confirm'], 'lead'); assert.equal(r.status, 0, r.stderr);
  r = f.run(['send', 'opus-1', `Please take ${id}`, '--no-confirm'], 'human'); assert.equal(r.status, 0, r.stderr);
});

test('the words of a request, and those that only name a task', () => {
  const asks = ['Please take T5 now.', 'If that is done, take T5 (the advice) while you wait, then T6.', 'A task for you, T5 (planned): take it now.', 'Next for you: T5 (counts); Astra reads.', 'T5 is yours while you wait.',
    'T5 (priority 80, private) is yours to take now: it holds a release.', 'A small task for you while you wait for the turn: T5, a check.', 'Your next task is T5.', 'Next, while they think about it: T5 (a test).', 'You may start T5.', 'Next for opus-2: T5.',
    'Proceed with T5 as planned.', 'You have been free since two and T5 needs you.', 'So please start on T5 today.'];
  for (const text of asks) assert.deepEqual(takeRequests(text).ids, [5], text);
  const not = ['do NOT take T5.', 'Don\'t take T5.', 'Take T5 or not?', 'take T5 refused: it wants a fresh session.', 'I can take T5 if you like.', 'opus-2 will take T5.', 'I asked opus-3 to take T5.', 'Before you take T5, read this.', 'Take T5 off the list.',
    'T5 is yours to place.', 'T5 is yours as its creator, please hand it on.', 'T5 is open and waits for T6.', 'Keep T5 for a fresh worker.', 'T5 carries your name: please take the name off yourself.', 'The mend is T5.', 'Is T5 still open?'];
  for (const text of not) assert.deepEqual(takeRequests(text), { ids: [], it: false }, text);
  for (const text of ['Please take it now.', 'It is free. Take it when the build is green.', 'You can take this one.', 'Assigned to you. Please take now.']) assert.deepEqual(takeRequests(text), { ids: [], it: true }, text);
  for (const text of ['Take it easy.', 'Please take it up with the reader.', 'I will take it.', 'It takes this long.']) assert.equal(takeRequests(text).it, false, text);
  // The longest mail there is, of the words the rules look for, is read at once.
  const start = process.cpuUsage().user;
  for (const part of ['take T5 ', 'next for you ', 'take now then first ', 'T5 (', 'a-', 'work for you while ']) takeRequests(`${part.repeat(Math.floor(100_000 / part.length))}take T5`);
  assert.ok(process.cpuUsage().user - start < 5_000_000, 'a long mail took seconds');
});
