import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import test from 'node:test';
import { requestStop, resumeWork } from '../dist/control.js';
import { waitForWork } from '../dist/mail-wait.js';
import { verifyAnswerAssertion } from '../dist/page-answer-proof.js';
import { addTask, answerQuestion, askHuman, syntheticPageAnswerBatch } from '../dist/tasks.js';
import { disposable } from './fixtures/durable-answers.mjs';
import { assertion, credential, other } from './fixtures/page-proof.mjs';

function questions(s) {
  return ['Colour', 'Shape', 'Texture'].map((subject, i) => {
    const task = addTask(s, { title: 'Choose ' + subject });
    const question = askHuman(s, task.id, { question: subject, forRole: 'alice',
      options: ['First', 'Second'], command: 'sas role set builder --model fictional' }).id;
    return { question, choice: 1, notes: 'Exact line\n' + subject, commandTick: i === 0 };
  });
}
function setup(t) {
  const f = disposable(t), inputs = questions(f.seed);
  f.clock.now = Date.now();
  const a = f.connect();
  a.upgrade();
  a.seedKey();
  a.enable();
  const { challenge: c, expires } = a.begin(inputs);
  return { ...f, inputs, a, c, expires, save: connection => connection.save(c, inputs, assertion(c)) };
}
const answers = s => s.all('SELECT answer FROM questions ORDER BY id').map(q => q.answer);
const events = s => s.all("SELECT * FROM events WHERE entity='question' AND action='answered' ORDER BY id");
function empty(s) {
  assert.deepEqual(answers(s), [null, null, null]);
  assert.deepEqual(events(s), []);
  assert.equal(s.get("SELECT count(*) n FROM fixture_proofs").n, 0);
  assert.equal(s.get("SELECT count(*) n FROM fixture_batches WHERE proof IS NOT NULL").n, 0);
}
function audit(s, challenge) {
  const row = s.get(`SELECT e.detail,k.pem,k.human,k.kid,b.ws FROM fixture_batches b
    JOIN fixture_keys k USING(ws,kid,human) JOIN fixture_proofs e ON e.id=b.proof AND e.ws=b.ws
    WHERE b.challenge=? AND e.challenge=b.challenge`, challenge);
  const { payload, assertion: signed } = JSON.parse(row.detail);
  assert.equal(createHash('sha256').update(payload).digest('base64url'), challenge);
  const data = JSON.parse(payload);
  assert.deepEqual(data.slice(0, 5), ['disposable-question-batch-v1', row.ws, 'fiction', row.human, row.kid]);
  verifyAnswerAssertion(signed, { ...credential, id: row.kid, human: row.human, publicKey: createPublicKey(row.pem) }, challenge);
  return data.at(-1);
}

test('additive upgrade starts off and keyless, backup and read-only rollback retain evidence', async t => {
  const f = disposable(t), inputs = questions(f.seed), a = f.connect(), s = a.s;
  const schema = () => s.all("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE '%fixture_%' ORDER BY name");
  const before = schema(), version = s.get('PRAGMA user_version');
  a.upgrade();
  a.upgrade();
  assert.deepEqual(schema(), before);
  assert.deepEqual(s.get('PRAGMA user_version'), version);
  assert.throws(() => syntheticPageAnswerBatch(s, credential), /in-memory/);
  assert.equal(s.get('SELECT count(*) n FROM fixture_keys').n, 0);
  assert.throws(() => a.begin(inputs), /Disabled/);
  a.seedKey();
  assert.throws(() => a.begin(inputs), /Disabled/);
  a.enable();
  const { challenge: c, display } = a.begin(inputs);
  assert.doesNotMatch(JSON.stringify(s.all('SELECT * FROM fixture_batches')), /Exact line|Colour/);
  const receipt = a.save(c, inputs, assertion(c));
  const pending = a.begin(inputs).challenge;
  a.disable();
  assert.equal(a.check(pending), 'closed');
  assert.equal(a.check(c).proof, receipt.proof);
  s.run('UPDATE fixture_keys SET active=0');
  await f.backup();
  for (const old of [f.restored(), f.readonly()]) {
    assert.equal(old.get('PRAGMA integrity_check').integrity_check, 'ok');
    assert.deepEqual(old.all('PRAGMA foreign_key_check'), []);
    assert.deepEqual(audit(old, c), display);
    assert.deepEqual(answers(old), display.map(d => d.answer));
    assert.throws(() => old.db.exec('DELETE FROM fixture_keys'), /readonly/);
  }
});

test('restart before deadline, lost reply after commit, duplicate, correction and one wake per question', async t => {
  const f = setup(t);
  f.clock.now = f.expires - 1;
  const a = f.restart();
  const since = a.s.get('SELECT max(id) n FROM events').n;
  f.save(a);
  const b = f.restart(), s = b.s;
  const receipt = b.check(f.c);
  assert.equal(events(s).length, 3);
  assert.deepEqual(receipt, { challenge: f.c, proof: JSON.parse(events(s)[0].detail).page_proof });
  assert.throws(() => f.save(b), /No pending/);
  const display = audit(s, f.c);
  assert.deepEqual(answers(s), f.inputs.map(i => '1: First\n' + i.notes));
  const reader = f.connect().s;
  reader.actor = 'builder';
  let cursor = since;
  for (const [i, event] of events(s).entries()) {
    const detail = JSON.parse(event.detail);
    assert.equal(detail.page_proof, receipt.proof);
    assert.equal(detail.answer, display[i].answer);
    assert.equal(detail.command_tick, i === 0);
    assert.equal(detail.source, 'disposable-question-batch-v1');
    const wake = await waitForWork(reader, { since: cursor, timeout: 1, settle: 0, stopFile: s.path + '.stop' });
    assert.equal(wake.reason, 'answer');
    assert.equal(wake.question, f.inputs[i].question);
    assert.equal(wake.cursor, event.id);
    cursor = wake.cursor;
  }
  assert.equal((await waitForWork(reader, { since: cursor, timeout: 1, settle: 0, stopFile: s.path + '.stop' })).reason, 'timeout');
  const correction = [{ question: 'H2', notes: 'New words' }];
  const next = b.begin(correction);
  assert.equal(next.display[0].prior, display[1].answer);
  assert.equal(next.display[0].commandTick, false);
  b.save(next.challenge, correction, assertion(next.challenge));
  assert.equal(JSON.parse(events(s)[3].detail).supersedes, events(s)[1].id);
  assert.deepEqual(answers(s), [display[0].answer, 'New words', display[2].answer]);
});

test('Save holds writer first, Check after deadline observes late success', t => {
  const f = setup(t), b = f.connect();
  const receipt = f.a.save(f.c, f.inputs, assertion(f.c), () => {
    f.clock.now = f.expires;
    empty(b.s);
    assert.throws(() => b.check(f.c), /locked/);
  });
  assert.deepEqual(b.check(f.c), receipt);
  assert.equal(events(b.s).length, 3);
});

test('Check closes at deadline under writer lock, a late Save cannot reopen after restart', t => {
  const f = setup(t), b = f.connect();
  assert.equal(b.check(f.c), 'pending');
  f.clock.now = f.expires;
  assert.equal(b.check(f.c, () => {
    assert.equal(b.s.get('SELECT closed FROM fixture_batches').closed, 1);
    assert.throws(() => f.save(f.a), /locked/);
  }), 'closed');
  f.clock.now--;
  const a = f.restart();
  assert.throws(() => f.save(a), /No pending/);
  assert.equal(a.check(f.c), 'closed');
  empty(a.s);
});

test('observed regression after a refused Save survives reopening and clock recovery', t => {
  const f = setup(t);
  const sibling = f.a.begin(f.inputs);
  f.clock.now += 1000;
  assert.throws(() => f.a.save(f.c, f.inputs, assertion(f.c, { privateKey: other.privateKey })));
  f.clock.now--;
  assert.equal(f.restart().check(sibling.challenge), 'closed');
  f.clock.now += 5000;
  const a = f.restart();
  assert.equal(a.check(f.c), 'closed');
  assert.throws(() => f.save(a), /No pending/);
  empty(a.s);
});

test('different tab, unknown or missing Check, wrong assertion and stale middle chat answer', t => {
  const f = setup(t), b = f.connect('second tab');
  const second = b.begin(f.inputs);
  for (const c of [undefined, 'unknown', second.challenge]) assert.equal(f.a.check(c), 'unknown');
  assert.throws(() => f.save(b), /No pending/);
  const fresh = () => f.a.begin(f.inputs).challenge;
  assert.throws(() => f.a.save(fresh(), f.inputs, assertion(second.challenge)), /challenge/);
  assert.throws(() => f.a.begin([f.inputs[0], f.inputs[0]]), /Duplicate/);
  assert.throws(() => f.a.begin([{ question: 'H1', notes: 'soft\u00adhyphen' }]), /withheld/);
  assert.throws(() => f.a.save(fresh(), f.inputs.toReversed(), assertion(f.c)), /Changed/);
  const edited = structuredClone(f.inputs);
  edited[0].commandTick = false;
  assert.throws(() => f.a.save(fresh(), edited, assertion(f.c)), /Changed/);
  empty(b.s);
  b.s.actor = 'alice';
  answerQuestion(b.s, 'H2', 'Chat');
  assert.throws(() => f.save(f.a), /Not correctable/);
  assert.deepEqual(answers(b.s), [null, 'Chat', null]);
  assert.equal(events(b.s).length, 1);
  f.clock.now = f.expires;
  assert.equal(b.check(f.c), 'unknown');
  assert.equal(f.a.check(f.c), 'closed');
});

test('middle write abort and connection loss before commit leave no answers, proof or wakes', t => {
  const f = setup(t), s = f.a.s;
  s.db.exec(`CREATE TEMP TRIGGER fail BEFORE UPDATE OF answer ON questions WHEN NEW.id=2
    BEGIN SELECT RAISE(ABORT,'middle write'); END`);
  assert.throws(() => f.save(f.a), /middle write/);
  empty(s);
  s.db.exec('DROP TRIGGER fail');
  assert.throws(() => f.a.save(f.c, f.inputs, assertion(f.c), () => {
    assert.equal(events(s).length, 3);
    s.close();
  }), /closed|open/i);
  const b = f.restart();
  empty(b.s);
  assert.equal(b.check(f.c), 'pending');
  f.save(b);
  assert.equal(events(b.s).length, 3);
});

test('cap spans tabs, expired entries are bounded, old ids cannot replay and committed receipts survive', t => {
  const f = setup(t), b = f.connect('other');
  const receipt = f.save(f.a);
  const old = b.begin(f.inputs).challenge;
  for (let i = 1; i < 64; i++) f.a.begin(f.inputs);
  assert.throws(() => b.begin(f.inputs), /limit/);
  f.clock.now = f.expires;
  const later = b.begin(f.inputs);
  f.clock.now = later.expires;
  b.begin(f.inputs);
  assert.equal(b.s.get('SELECT count(*) n FROM fixture_batches WHERE proof IS NULL').n, 65);
  assert.equal(b.check(old), 'unknown');
  assert.throws(() => b.save(old, f.inputs, assertion(old)), /No pending/);
  assert.deepEqual(f.a.check(f.c), receipt);
  assert.equal(events(b.s).length, 3);
});

test('revocation blocks pending Save, STOP still records and wakes without execution', async t => {
  const f = setup(t), s = f.a.s;
  s.run('UPDATE fixture_keys SET active=0');
  assert.throws(() => f.save(f.a), /Disabled/);
  empty(s);
  s.run('UPDATE fixture_keys SET active=1');
  s.actor = 'alice';
  requestStop(s, ['builder']);
  let since = s.get('SELECT max(id) n FROM events').n;
  const { challenge } = f.a.begin(f.inputs);
  f.a.save(challenge, f.inputs, assertion(challenge));
  assert.equal(s.get('SELECT count(*) n FROM relay_actions').n, 0);
  assert.equal(s.get("SELECT count(*) n FROM tasks WHERE status='done'").n, 0);
  assert.equal(events(s).length, 3);
  resumeWork(s, ['builder']);
  s.actor = 'builder';
  for (const input of f.inputs) {
    const result = await waitForWork(s, { since, timeout: 1, settle: 0, stopFile: s.path + '.stop' });
    assert.equal(result.question, input.question);
    since = result.cursor;
  }
});

test('Save alone closes at deadline, wrong scope and unexpected identity fields fail closed', t => {
  const f = setup(t), a = f.a;
  assert.throws(() => a.begin([{ ...f.inputs[0], human: 'bob' }]), /Unexpected/);
  const bob = askHuman(a.s, addTask(a.s, { title: 'Separate' }).id, { question: 'Different person?', forRole: 'bob' });
  assert.throws(() => a.begin([{ question: bob.id, notes: 'No' }]), /recipient/);
  a.s.workspace = 'different';
  assert.throws(() => a.check(f.c), /scope/);
  assert.throws(() => f.save(a), /scope/);
  a.s.workspace = 'fiction';
  f.clock.now = f.expires;
  assert.throws(() => f.save(a), /No pending/);
  f.clock.now--;
  const b = f.restart();
  assert.equal(b.check(f.c), 'closed');
  assert.throws(() => f.save(b), /No pending/);
  assert.deepEqual(events(b.s), []);
});
