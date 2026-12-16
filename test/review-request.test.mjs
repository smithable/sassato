import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { requestedTasks, reviewRequest } from '../dist/review-request.js';

// T3803: a mail that asks for the review of a task that is not up for review is stopped before the reader does the read.
const cli = resolve('bin/sassato.js'), HEAD = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-review-request-')), db = join(dir, 'state.db'), s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']);
  for (const role of ['reader', 'other']) s.run('INSERT INTO roles(workspace_id,name,kind) VALUES(?,?,?)', s.ws, role, 'agent');
  s.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // No gh: a pull request that cannot be looked up holds no mail.
  const run = (as, ...args) => spawnSync(process.execPath, [cli, '--db', db, '--workspace', 'team', '--as', as, ...args], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, PATH: dir, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '' },
  });
  const ok = (as, ...args) => { const r = run(as, ...args); assert.equal(r.status, 0, r.stderr); return r; };
  const task = (holder) => { const id = /T\d+/.exec(ok('alice', 'add', 'Work').stdout)[0]; if (holder) ok(holder, 'take', id); return id; };
  return { run, ok, task };
}
const ask = (id) => `${id} is ready for your read: owner/app#12 at ${HEAD}.`;
const stopped = (r, ...texts) => { assert.equal(r.status, 4, r.stdout + r.stderr); for (const text of texts) assert.match(r.stderr, text); };

test('a request for a task its sender has not submitted is stopped, with the step named; after the step it passes', (t) => {
  const f = fixture(t), id = f.task('builder');
  stopped(f.run('builder', 'send', 'reader', ask(id), '--re', id, '--needs-reply'), new RegExp(`Not sent: this asks for a review of ${id}, which is doing, held by you`), new RegExp(`Submit it first: sassato submit ${id} "summary" --reviewer reader`));
  stopped(f.run('builder', 'send', 'reader', ask(id), '--urgent', '--no-confirm'), /not up for review/);
  assert.doesNotMatch(f.run('reader', 'inbox').stdout, /ready for your read/);
  f.ok('builder', 'submit', id, 'Ready', '--reviewer', 'reader');
  f.ok('builder', 'send', 'reader', ask(id), '--re', id, '--needs-reply');
});

test('an open task nobody holds, one another session works on and a blocked one are stopped too, each with its own step', (t) => {
  const f = fixture(t), open = f.task(), held = f.task('other'), blocked = f.task('builder');
  f.ok('builder', 'block', blocked, 'Waits for a key', '--kind', 'other', '--waits-on', 'alice');
  stopped(f.run('builder', 'send', 'reader', ask(open), '--needs-reply'), new RegExp(`Nobody holds it: .*sassato take ${open}, then sassato submit ${open}`), /--ledger-read/);
  const other = f.run('builder', 'send', 'reader', ask(held), '--needs-reply');
  stopped(other, /Its holder other submits it first/); assert.doesNotMatch(other.stderr, /--ledger-read/);
  stopped(f.run('builder', 'send', 'reader', ask(blocked), '--needs-reply'), new RegExp(`First its blocker is resolved \\(sassato blockers --task ${blocked}\\)`));
});

test('a request sent to all is checked as one sent to a reader', (t) => {
  const f = fixture(t), id = f.task('builder');
  for (const flag of [['--needs-reply'], ['--urgent', '--no-confirm']]) stopped(f.run('builder', 'send', 'all', ask(id), '--re', id, ...flag), new RegExp(`Not sent: this asks for a review of ${id}, which is doing`), /--reviewer ROLE/);
  assert.doesNotMatch(f.run('reader', 'inbox').stdout, /ready for your read/);
  f.ok('builder', 'send', 'all', ask(id), '--re', id);
  f.ok('builder', 'submit', id, 'Ready', '--reviewer', 'reader');
  f.ok('builder', 'send', 'all', ask(id), '--re', id, '--needs-reply');
});

test('ordinary mail, an answer to a review, a person and mail about other work pass', (t) => {
  const f = fixture(t), id = f.task('builder');
  f.ok('builder', 'send', 'reader', ask(id), '--re', id);
  f.ok('reader', 'send', 'builder', `${id}: changes requested at ${HEAD}. Please read the delta of owner/app#12 again when it is in.`, '--re', id, '--urgent', '--no-confirm');
  f.ok('builder', 'send', 'reader', `${id}: owner/app#12 waits for CI; the review comes after it. Is main open at ${HEAD}?`, '--re', id, '--needs-reply');
  f.ok('alice', 'send', 'reader', ask(id), '--re', id, '--needs-reply');
  f.ok('builder', 'send', 'alice', ask(id), '--re', id, '--needs-reply');
});

test('--ledger-read sends a read of work from outside and says how it is recorded; not for a task a session works on', (t) => {
  const f = fixture(t), outside = f.task(), held = f.task('builder');
  const sent = f.ok('builder', 'send', 'reader', ask(outside), '--re', outside, '--needs-reply', '--ledger-read', '--json');
  assert.match(JSON.parse(sent.stdout).body, new RegExp(`record it with read-record\\.sh\\. ${outside} is not up for review here, so there is no verdict to give with sassato review\\.$`));
  stopped(f.run('builder', 'send', 'reader', ask(held), '--re', held, '--needs-reply', '--ledger-read'), new RegExp(`${held} is doing, held by builder`));
  f.ok('builder', 'block', held, 'Waits for a key', '--kind', 'other', '--waits-on', 'alice');
  stopped(f.run('builder', 'send', 'reader', ask(held), '--re', held, '--needs-reply', '--ledger-read'), new RegExp(`${held} is blocked, held by builder\\. Its holder submits it once its blocker is resolved`));
  assert.doesNotMatch(f.run('builder', 'send', 'reader', ask(held), '--re', held, '--needs-reply').stderr, /--ledger-read/, 'not offered where it is refused');
  f.ok('builder', 'send', 'reader', ask(held), '--re', held);
  const waits = f.task();
  f.ok('alice', 'block', waits, 'Waits for its pull request', '--kind', 'other', '--waits-on', 'alice');
  f.ok('builder', 'send', 'reader', ask(waits), '--re', waits, '--needs-reply', '--ledger-read');
  const ready = f.task('builder');
  f.ok('builder', 'submit', ready, 'Ready', '--reviewer', 'reader');
  stopped(f.run('builder', 'send', 'reader', ask(ready), '--re', ready, '--needs-reply', '--ledger-read'), /send the mail without it/);
});

test('what is read as a request, and what is not', () => {
  for (const asks of [
    `T1 ready for your read: owner/app#12, head ${HEAD}`, `T1: please read owner/app#12 at ${HEAD}`, `T1: one more read, please, at head ${HEAD}`, `T1 #12 needs your final read`,
    `Sensitive read please: cloud #12 (T1)`, `T1 is pushed at ${HEAD}. Please re-read.`, `please take the sensitive review of owner/app#12 now`, `T1: please read PR 12 (docs/design/a.md)`, `T1: draft cloud#12 at ${HEAD} for your read`, `T1 #12 new head ${HEAD}. Waiting for your read of this head, then I merge.`,
  ]) assert.ok(reviewRequest(asks), asks);
  for (const other of [
    'T1: please read the task and take it', `T1: please read my note on T1 about #12`, `#12 (T1) APPROVED at ${HEAD}. Please read the low in the note.`, `T1: please review docs/design/look.md at ${HEAD}`,
    `T1: the pull request opens soon. Please read #12 when its head comes`, `Please read the next build before I install it: main at ${HEAD}`, `#12 is merged after your read`, `#12: I merge it once it has had your read`,
    `T1 decision on #12, for your read before I build it`, `Please read these now: 295, then 298, then 1866 and 1861 (T1, head ${HEAD})`, `T1 needs a pre-code design read: please review it at ${HEAD}`, `#12: updating it with main makes a new head that needs your read again. Shall I?`, `T1 draft in ~/scripts/t1 for your read, on top of ${HEAD}`, `T1 built: owner/app#12. Asked for your read and the other model's.`, `T1 ${HEAD} is read. Please submit it so I can record the review`,
  ]) assert.equal(reviewRequest(other), null, other);
  const text = `T7 is merged. T8 is ready for your read at ${HEAD}.`;
  assert.deepEqual(requestedTasks(text, reviewRequest(text), 'T9'), ['T8'], 'the task the sentence names comes before --re');
  assert.deepEqual(requestedTasks(`Please read ${HEAD}.`, `Please read ${HEAD}.`, 'T9'), ['T9']);
  assert.deepEqual(requestedTasks(`#12 moved (T7 changed a file). Please read ${HEAD}.`, `Please read ${HEAD}.`), ['T7']);
  assert.deepEqual(requestedTasks(`#12 has a conflict in a file that another session's T7 changed. Please read ${HEAD}.`, `Please read ${HEAD}.`), [], 'a task named in passing');
});
