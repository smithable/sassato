import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { initWorkspace } from '../dist/admin.js';
import { requestStop } from '../dist/control.js';
import { assertion, credential, other } from './fixtures/page-proof.mjs';
import { Store } from '../dist/storage.js';
import { addTask, answerQuestion, InvisibleReviewText, askHuman, syntheticPageAnswerBatch, withdrawQuestion } from '../dist/tasks.js';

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

// T4226: model the offline review, without a browser, a service or a persisted store.
// The display order deliberately differs from both creation order and click order.
function reviewFixture(t) {
  const { store, question, values } = fixture(t);
  const last = question('Map edition', 'alice', 'garden-demo prepare-map');
  const first = question('Guide note');
  const middle = askHuman(store, addTask(store, { title: 'Trail signs' }).id, {
    forRole: 'alice', question: 'Which <trail> & sign?', recommendation: 'Fern walk',
    options: ['Fern walk', 'Under the canopy', 'Moss & lichen'], command: 'garden-demo print "Trail signs"',
  }).id;
  const other = question('Workshop time');
  let now = 100;
  const batch = syntheticPageAnswerBatch(store, credential, () => now);
  const drafts = new Map([
    [last, { choice: 1, commandTick: false }],
    [other, { notes: 'Keep this draft' }],
    [middle, { choice: 3, notes: 'Line one\nLine two', commandTick: true }],
    [first, { notes: '<quiet corner> & tea' }],
  ]);
  const included = new Set([last, middle, first]);

  function card(id) {
    const row = store.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', store.ws, Number(id.slice(1)));
    const task = store.task('T' + row.task_id);
    const revision = store.get("SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='question' AND entity_id=?", store.ws, id).id;
    return { id, revision, task: task.id, title: task.title, version: task.version, wording: row.question,
      status: row.status, options: JSON.parse(row.options), prior: row.answer, by: row.answered_by, at: row.answered_at,
      recommendation: row.recommendation, command: row.command };
  }
  const cards = [first, middle, other, last].map(card);
  function review() {
    return store.snapshot(() => {
      const shown = cards.filter(item => included.has(item.id)).map(item => {
        // Never reinterpret a displayed index against a new list, even before begin().
        assert.deepEqual(card(item.id), item, 'Revisit changed question ' + item.id);
        const input = { question: item.id, ...drafts.get(item.id) };
        const option = input.choice ? item.options[input.choice - 1] : null;
        const answer = [option && input.choice + ': ' + option, input.notes].filter(Boolean).join('\n');
        return { ...structuredClone(item), input, option, answer };
      });
      const { challenge } = batch.begin(shown.map(item => item.input));
      return { shown, challenge };
    });
  }

  // Recover a lost response by the exact attempt, never by matching answer text.
  function reconcile({ challenge, shown }) {
    const proof = store.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='page-answer-proof' AND entity_id=?", store.ws, challenge);
    if (!proof) return 'unconfirmed';
    const events = store.all(`SELECT entity_id,detail FROM events WHERE workspace_id=? AND entity='question'
      AND action='answered' AND json_extract(detail,'$.page_proof')=? ORDER BY id`, store.ws, proof.id);
    assert.deepEqual(events.map(e => [e.entity_id, JSON.parse(e.detail).answer, JSON.parse(e.detail).command_tick]),
      shown.map(q => [q.id, q.answer, q.input.commandTick ?? false]));
    for (const q of shown) {
      const { question: id, ...submitted } = q.input;
      if (isDeepStrictEqual(drafts.get(id), submitted)) {
        drafts.delete(id);
        included.delete(id);
      }
    }
    return 'committed';
  }
  const proofs = () => store.all("SELECT id,detail FROM events WHERE entity='page-answer-proof' ORDER BY id");
  return { store, first, middle, last, other, card, cards, drafts, included, batch, values, review, reconcile, proofs,
    expire: () => { now += 300_000; } };
}

test('T4226 review order, exact wording, correction and independent ticks match the signed record', t => {
  const f = reviewFixture(t);
  const prior = f.batch.begin([{ question: f.middle, choice: 1, commandTick: true }]);
  f.batch.save(prior.challenge, assertion(prior.challenge));
  // A correction must start from a freshly read card, not the pending one.
  assert.throws(f.review, /Revisit changed question/);
  f.cards[1] = f.card(f.middle);
  const { shown, challenge } = f.review();
  assert.deepEqual(shown.map(q => [q.id, q.answer]), [
    [f.first, '<quiet corner> & tea'], [f.middle, '3: Moss & lichen\nLine one\nLine two'], [f.last, '1: First'],
  ]);
  assert.equal(shown[1].prior, '1: Fern walk');
  assert.equal(shown[1].recommendation, 'Fern walk');
  assert.equal(shown[1].wording, 'Which <trail> & sign?');
  f.drafts.get(f.middle).notes = 'Later draft';
  f.drafts.get(f.last).commandTick = true;
  const saved = f.batch.save(challenge, assertion(challenge));
  assert.deepEqual(saved.map(r => r.command_tick), [false, true, false]);
  const proof = f.proofs()[1];
  const payload = JSON.parse(JSON.parse(proof.detail).payload);
  assert.equal(createHash('sha256').update(JSON.stringify(payload)).digest('base64url'), challenge);
  assert.deepEqual(payload.at(-1), shown.map(q => [
    q.id, q.revision, q.task, q.title, q.version, q.wording, q.status, q.options, q.prior, q.by, q.at,
    q.recommendation, q.command, q.prior ? q.revision : null, false,
    q.input.choice ?? null, q.option, q.input.notes ?? '', q.input.commandTick ?? false,
  ]));
  assert.equal(saved[1].supersedes, shown[1].revision);
  assert.equal(f.reconcile({ shown, challenge }), 'committed');
  assert.equal(f.drafts.get(f.middle).notes, 'Later draft');
  assert.equal(f.drafts.get(f.other).notes, 'Keep this draft');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
});

test('T4226 a lost success response is reconciled once before considering a retry', t => {
  const f = reviewFixture(t);
  const attempt = f.review();
  // A second tab has the same proposed text but no proof of its own.
  const second = f.review();
  f.batch.save(attempt.challenge, assertion(attempt.challenge)); // discard the response
  assert.equal(f.reconcile(second), 'unconfirmed');
  assert.equal(f.drafts.size, 4);
  assert.equal(f.reconcile(attempt), 'committed');
  assert.equal(f.reconcile(attempt), 'committed');
  assert.deepEqual([...f.drafts], [[f.other, { notes: 'Keep this draft' }]]);
  assert.equal(f.included.size, 0);
  assert.throws(f.review, /one to twenty/);
  assert.equal(f.proofs().length, 1);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM events WHERE entity='question' AND action='answered'").n, 3);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
});

for (const [scenario, change, reason] of [
  ['wording', f => f.update('question', 'Revised sign?'), /question changed/],
  ['option order', f => f.update('options', JSON.stringify(['Under the canopy', 'Fern walk', 'Moss & lichen'])), /question changed/],
  ['replaced option', f => f.update('options', JSON.stringify(['Fern walk', 'Under the canopy', 'Pond'])), /question changed/],
  ['command', f => f.update('command', 'garden-demo revised'), /question changed/],
  ['withdrawn', f => withdrawQuestion(f.store, f.middle, 'Overtaken'), /cannot be answered/],
  ['chat', f => {
    f.store.actor = 'alice';
    answerQuestion(f.store, f.middle, 'Already answered in chat');
    f.store.actor = 'builder';
  }, /cannot be answered/],
  ['expired', f => f.expire(), /expired/],
  ['verification failed', () => {}, /verification|verified/i],
]) {
  test('T4226 ' + scenario + ' leaves the whole review unsaved and all drafts intact', t => {
    const f = reviewFixture(t);
    const drafts = structuredClone(f.drafts);
    const attempt = f.review();
    f.update = (field, value) => f.store.run('UPDATE questions SET ' + field + '=? WHERE id=?', value, Number(f.middle.slice(1)));
    change(f);
    const signed = assertion(attempt.challenge, scenario === 'verification failed' ? { flags: 1 } : {});
    assert.throws(() => f.batch.save(attempt.challenge, signed), reason);
    assert.equal(f.reconcile(attempt), 'unconfirmed');
    assert.deepEqual(f.drafts, drafts);
    assert.deepEqual(f.values(), [null, null, scenario === 'chat' ? 'Already answered in chat' : null, null]);
    assert.equal(f.proofs().length, 0);
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
    if (scenario === 'expired' || scenario === 'verification failed') {
      const fresh = f.review();
      assert.notEqual(fresh.challenge, attempt.challenge);
      f.batch.save(fresh.challenge, assertion(fresh.challenge));
      assert.equal(f.reconcile(fresh), 'committed');
      assert.equal(f.proofs().length, 1);
    } else assert.throws(f.review, /Revisit changed question/);
  });
}

test('T4226 notes alone cannot tick a command and a changed prior answer invalidates a correction', t => {
  const f = reviewFixture(t);
  f.drafts.set(f.middle, { notes: 'Keep the earlier wording', commandTick: true });
  assert.throws(f.review, /Command tick/);
  const initial = f.batch.begin([{ question: f.middle, choice: 2 }]);
  f.batch.save(initial.challenge, assertion(initial.challenge));
  f.cards[1] = f.card(f.middle);
  f.drafts.set(f.middle, { notes: 'New wording' });
  const correction = f.review();
  assert.equal(correction.shown[1].prior, '2: Under the canopy');
  // Isolate the prior text from event/version changes in this synthetic store.
  f.store.run('UPDATE questions SET answer=? WHERE id=?', 'Different prior answer', Number(f.middle.slice(1)));
  assert.throws(() => f.batch.save(correction.challenge, assertion(correction.challenge)), /question changed/);
  assert.equal(f.reconcile(correction), 'unconfirmed');
  assert.deepEqual(f.values(), [null, null, 'Different prior answer', null]);
  assert.equal(f.proofs().length, 1);
  assert.equal(f.drafts.size, 4);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
});

test('T4230 display is detached and uses the same snapshot as the signed answer', t => {
  const { store, question, values } = fixture(t);
  const batch = syntheticPageAnswerBatch(store, credential);
  const input = { question: question('A <literal> question'), choice: 2, notes: 'Original' };
  const { challenge, display } = batch.begin([input]);
  assert.equal(display[0].answer, '2: Second\nOriginal');
  assert.equal(display[0].commandTick, false);
  assert.deepEqual(display[0].options, ['First', 'Second']);
  input.notes = 'Edited';
  display[0].options.reverse();
  display[0].notes = 'Other';
  display[0].commandTick = true;
  const [saved] = batch.save(challenge, assertion(challenge));
  assert.deepEqual(values(), ['2: Second\nOriginal']);
  assert.equal(saved.command_tick, false);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM relay_actions').n, 0);
});

test('T4230 a withheld field cannot be returned in a review, even on an unselected option', t => {
  const { store, question } = fixture(t);
  const batch = syntheticPageAnswerBatch(store, credential);
  const input = { question: question('Choose'), choice: 1 };
  const hidden = 'token: fictional';
  for (const [table, column, value] of [
    ['tasks', 'title', hidden], ['questions', 'question', hidden],
    ['questions', 'options', JSON.stringify(['First', hidden])], ['questions', 'recommendation', hidden],
    ['questions', 'command', hidden], ['questions', 'question', 'Invisible\u202econtrol'],
  ]) {
    const before = store.get('SELECT * FROM ' + table)[column];
    store.run('UPDATE ' + table + ' SET ' + column + '=?', value);
    assert.throws(() => batch.begin([input]), /withheld/);
    store.run('UPDATE ' + table + ' SET ' + column + '=?', before);
  }
  assert.throws(() => batch.begin([{ ...input, notes: hidden }]), /withheld/);
  const initial = batch.begin([input]);
  batch.save(initial.challenge, assertion(initial.challenge));
  store.run('UPDATE questions SET answer=?', hidden);
  assert.throws(() => batch.begin([input]), /withheld/);
});

test('T4233 invisible text identifies only the affected question, including at Save', t => {
  const { store, question, values } = fixture(t);
  const batch = syntheticPageAnswerBatch(store, credential);
  const first = question('Guide'), middle = question('Trail'), last = question('Map');
  const inputs = [first, middle, last].map(question => ({ question, choice: 1 }));
  const diagnostic = error => {
    assert.ok(error instanceof InvisibleReviewText);
    assert.equal(error.questionId, middle);
    assert.equal(error.message, 'Review contains withheld text (invisible formatting)');
    assert.doesNotMatch(JSON.stringify(error), /fixture|Trail|\u200d|\u00ad/);
    return true;
  };
  for (const mark of ['\u200d', '\u00ad']) {
    inputs[1].notes = 'fixture' + mark + 'note';
    assert.throws(() => batch.begin(inputs), diagnostic);
  }
  inputs[1].notes = 'token: fixture\u00ad';
  assert.throws(() => batch.begin(inputs), e => !(e instanceof InvisibleReviewText) && e.message === 'Review contains withheld text');
  delete inputs[1].notes;
  const { challenge } = batch.begin(inputs);
  store.run('UPDATE questions SET options=? WHERE id=?', JSON.stringify(['First', 'fixture\u00ad']), Number(middle.slice(1)));
  assert.throws(() => batch.save(challenge, assertion(challenge)), diagnostic);
  assert.deepEqual(values(), [null, null, null]);
  assert.equal(store.get("SELECT count(*) n FROM events WHERE entity='page-answer-proof'").n, 0);
});

test('T4242 only notes can be edited, including when both the selected option and notes need repair', t => {
  const { store, question, values } = fixture(t);
  const batch = syntheticPageAnswerBatch(store, credential);
  const id = question('Guide');
  const input = { question: id, choice: 1 };
  const expected = fixed => error => {
    assert.ok(error instanceof InvisibleReviewText);
    assert.equal(error.fixed, fixed);
    assert.equal(error.questionId, id);
    assert.doesNotMatch(JSON.stringify(error), /private fixture|Guide|🔬/);
    return true;
  };
  for (const mark of ['\r\n', '\r', '\u0007', '\u007f', '\u0085', '👩\u200d🔬', '\ufeff', '\u202e']) {
    const notes = 'private fixture' + mark + 'text';
    assert.throws(() => batch.begin([{ ...input, notes }]), expected(false));
    const { challenge } = batch.begin([input]);
    store.run('UPDATE questions SET options=?', JSON.stringify([notes, 'Second']));
    assert.throws(() => batch.begin([{ ...input, notes }]), expected(true));
    assert.throws(() => batch.save(challenge, assertion(challenge)), expected(true));
    store.run('UPDATE questions SET options=?', JSON.stringify(['First', 'Second']));
  }
  for (const [table, column] of [['tasks', 'title'], ['questions', 'question'], ['questions', 'recommendation'],
    ['questions', 'command'], ['questions', 'answer']]) {
    const original = store.get('SELECT * FROM ' + table)[column];
    store.run('UPDATE ' + table + ' SET ' + column + '=?', 'private fixture\r\ntext');
    assert.throws(() => batch.begin([input]), expected(true));
    store.run('UPDATE ' + table + ' SET ' + column + '=?', original);
  }
  assert.deepEqual(values(), [null]);
});

test('T4242 withheld text anywhere in the group wins over specific hints at preview and Save', t => {
  const { store, question, values } = fixture(t);
  const batch = syntheticPageAnswerBatch(store, credential);
  const inputs = [question('Guide'), question('Trail')].map(question => ({ question, choice: 1 }));
  const generic = error => {
    assert.equal(error.message, 'Review contains withheld text');
    assert.equal(error.questionId, undefined);
    assert.equal(error.fixed, undefined);
    assert.doesNotMatch(JSON.stringify(error), /fictional|Guide|Trail/);
    return true;
  };
  const { challenge } = batch.begin(inputs);
  assert.throws(() => batch.begin([{ ...inputs[0], notes: 'note\u00ad' },
    { ...inputs[1], notes: 'token: fictional' }]), generic);
  store.run('UPDATE questions SET command=? WHERE id=1', 'hidden\u200dtext');
  store.run('UPDATE questions SET recommendation=? WHERE id=2', 'token: fictional\r\n');
  assert.throws(() => batch.begin(inputs), generic);
  assert.throws(() => batch.begin(inputs.toReversed()), generic);
  assert.throws(() => batch.save(challenge, assertion(challenge)), generic);
  assert.deepEqual(values(), [null, null]);
});
