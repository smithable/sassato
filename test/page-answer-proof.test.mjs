import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { answerOrigin } from '../dist/page-answer-proof.js';
import { Store } from '../dist/storage.js';
import { addTask, answerQuestion, askHuman, syntheticPageAnswerBatch, withdrawQuestion } from '../dist/tasks.js';

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const credential = { id: 'synthetic-credential', human: 'alice', publicKey: keys.publicKey,
  authenticator: 'synthetic-windows-hello', deviceBound: true };

function assertion(challenge, overrides = {}) {
  const { origin = answerOrigin, rp = 'localhost', flags = 0x05, privateKey = keys.privateKey,
    credentialId = credential.id, crossOrigin = false } = overrides;
  const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin }));
  const data = Buffer.alloc(37);
  createHash('sha256').update(rp).digest().copy(data);
  data[32] = flags;
  const signed = Buffer.concat([data, createHash('sha256').update(client).digest()]);
  return {
    credentialId,
    clientDataJSON: client.toString('base64url'),
    authenticatorData: data.toString('base64url'),
    signature: sign('sha256', signed, privateKey).toString('base64url'),
  };
}

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  initWorkspace(store, 'synthetic', undefined, ['alice', 'bob']);
  store.actor = 'builder';
  const question = (subject, forRole = 'alice', command) => {
    const task = addTask(store, { title: `Decide ${subject}` });
    return askHuman(store, task.id, { question: subject, forRole, options: ['First', 'Second'], command }).id;
  };
  const values = () => store.all('SELECT answer FROM questions ORDER BY id').map(row => row.answer);
  return { store, question, values };
}

test('one signed Save binds ordered answers, a separate tick and auditable proof for each item', t => {
  const { store, question, values } = fixture(t);
  const first = question('<b>Choose</b>', 'alice', 'example action');
  const second = question('Write a note');
  const batch = syntheticPageAnswerBatch(store, credential);
  const inputs = [{ question: first, choice: 2, commandTick: true }, { question: second, notes: 'One line\nAnother line' }];
  const { challenge } = batch.begin(inputs);
  inputs[0].choice = 1;
  const rows = batch.save(challenge, assertion(challenge));
  assert.deepEqual(values(), ['2: Second', 'One line\nAnother line']);
  assert.ok(rows.every(row => row.answered_by === 'alice' && row.source === 'page-proof'));
  assert.equal(rows[0].page_proof, rows[1].page_proof);
  assert.deepEqual(rows.map(row => row.command_tick), [true, false]);
  const proof = JSON.parse(store.get("SELECT detail FROM events WHERE entity='page-answer-proof'").detail);
  assert.match(proof.payload, /<b>Choose<\/b>/);
  assert.match(proof.payload, /example action/);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
  assert.equal(store.actor, 'builder');
  assert.throws(() => batch.save(challenge, assertion(challenge)), /already used/);
});

test('wrong origin, key, RP and flags each leave all answers untouched', t => {
  const { store, question, values } = fixture(t);
  const inputs = [question('First'), question('Second')].map(question => ({ question, choice: 1 }));
  const batch = syntheticPageAnswerBatch(store, credential);
  for (const overrides of [
    { origin: 'http://localhost:8301' }, { origin: 'http://127.0.0.1:8300' }, { crossOrigin: true },
    { credentialId: 'other' }, { privateKey: other.privateKey }, { rp: 'example.invalid' },
    { flags: 0x01 }, { flags: 0x04 }, { flags: 0x0d }, { flags: 0x15 },
  ]) {
    const { challenge } = batch.begin(inputs);
    assert.throws(() => batch.save(challenge, assertion(challenge, overrides)));
    assert.deepEqual(values(), [null, null]);
  }
  const nonPlatform = syntheticPageAnswerBatch(store, { ...credential, authenticator: 'another-provider' });
  const challenge = nonPlatform.begin(inputs).challenge;
  assert.throws(() => nonPlatform.save(challenge, assertion(challenge)), /credential is not accepted/);
  assert.deepEqual(values(), [null, null]);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE entity='page-answer-proof'").n, 0);
});

test('restarts, expiration, and a chat answer to the middle question prevent a partial batch', t => {
  const { store, question, values } = fixture(t);
  const questions = [question('First'), question('Middle'), question('Last')];
  const inputs = questions.map(question => ({ question, choice: 1 }));
  let now = 100;
  const batch = syntheticPageAnswerBatch(store, credential, () => now);
  const old = batch.begin(inputs);
  assert.throws(() => syntheticPageAnswerBatch(store, credential).save(old.challenge, assertion(old.challenge)), /unknown/);
  now += 300_000;
  assert.throws(() => batch.save(old.challenge, assertion(old.challenge)), /expired/);
  const current = batch.begin(inputs);
  store.actor = 'alice';
  answerQuestion(store, questions[1], 'A separate chat answer');
  store.actor = 'builder';
  assert.throws(() => batch.save(current.challenge, assertion(current.challenge)), /cannot be answered/);
  assert.deepEqual(values(), [null, 'A separate chat answer', null]);
});

test('concurrent tabs, duplicate questions and corrections keep the proof tied to one answer', t => {
  const { store, question, values } = fixture(t);
  const first = { question: question('First'), choice: 1 };
  const second = { question: question('Second'), choice: 1 };
  const batch = syntheticPageAnswerBatch(store, credential);
  assert.throws(() => batch.begin([first, first]), /twice/);
  const wrongHuman = { question: question('Bob only', 'bob'), notes: 'No' };
  assert.throws(() => batch.begin([first, wrongHuman]), /another human/);
  const tabOne = batch.begin([first, second]);
  const tabTwo = batch.begin([first, second]);
  const original = batch.save(tabOne.challenge, assertion(tabOne.challenge));
  assert.throws(() => batch.save(tabTwo.challenge, assertion(tabTwo.challenge)), /question changed/);
  const correction = batch.begin([{ question: first.question, notes: 'Revised' }]);
  const [revised] = batch.save(correction.challenge, assertion(correction.challenge));
  assert.notEqual(revised.page_proof, original[0].page_proof);
  assert.deepEqual(values(), ['Revised', '1: First', null]);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE entity='page-answer-proof'").n, 2);
});

test('a late database failure rolls back the answer, its proof, and its blocker resolution', t => {
  const { store, question, values } = fixture(t);
  const first = question('First');
  const second = question('Second');
  store.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE UPDATE ON questions
    WHEN OLD.id=${Number(second.slice(1))} BEGIN SELECT RAISE(ABORT,'Synthetic late failure'); END`);
  const batch = syntheticPageAnswerBatch(store, credential);
  const { challenge } = batch.begin([{ question: first, choice: 1 }, { question: second, choice: 1 }]);
  assert.throws(() => batch.save(challenge, assertion(challenge)), /Synthetic late failure/);
  assert.deepEqual(values(), [null, null]);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE entity='page-answer-proof'").n, 0);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM blockers WHERE status='open'").n, 2);
});

test('withdrawal invalidates the batch, but stopping the asking role does not prevent a note', t => {
  const { store, question, values } = fixture(t);
  const first = question('First');
  const second = question('Second');
  const batch = syntheticPageAnswerBatch(store, credential);
  const before = batch.begin([{ question: first, choice: 1 }, { question: second, choice: 1 }]);
  withdrawQuestion(store, second, 'Overtaken');
  assert.throws(() => batch.save(before.challenge, assertion(before.challenge)), /cannot be answered/);
  assert.deepEqual(values(), [null, null]);
  store.actor = 'alice';
  requestStop(store, ['builder']);
  store.actor = 'builder';
  const duringStop = batch.begin([{ question: first, notes: 'Recorded during the stop' }]);
  batch.save(duringStop.challenge, assertion(duringStop.challenge));
  assert.deepEqual(values(), ['Recorded during the stop', null]);
});

test('a correction flags an already completed action and grants no new command authority', t => {
  const { store, question, values } = fixture(t);
  const ref = question('Choose an action', 'alice', 'example action');
  const batch = syntheticPageAnswerBatch(store, credential);
  const initial = batch.begin([{ question: ref, choice: 1, commandTick: true }]);
  batch.save(initial.challenge, assertion(initial.challenge));
  const at = new Date().toISOString();
  const entry = store.run('INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text) VALUES(?,?,?,?,?,?,?)',
    store.ws, 'synthetic-evidence', 'alice', 'builder', at, at, 'Fixture only').lastInsertRowid;
  store.run('INSERT INTO relay_actions(entry,workspace_id,human,relay,command,action,invoked_at,finished_at,exit_code) VALUES(?,?,?,?,?,?,?,?,0)',
    entry, store.ws, 'alice', 'builder', '[]', JSON.stringify(['', 'synthetic', [], [], ref]), at, at);
  assert.throws(() => batch.begin([{ question: ref, choice: 2, commandTick: true }]), /Command tick/);
  const correction = batch.begin([{ question: ref, choice: 2 }]);
  const [revised] = batch.save(correction.challenge, assertion(correction.challenge));
  assert.equal(revised.command_already_ran, true);
  assert.deepEqual(values(), ['2: Second']);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 1);
});
