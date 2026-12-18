// T4246, disposable evidence and accounting only. No shell, CLI invocation or live Store.
// Scope: one literal role-set grammar, fictional hook rows, trusted test session names,
// and the T4238 synthetic signer. Production still has no page authority. It would need
// authenticated session routing, coverage of every command/alias and a mandatory shared
// ledger at every dispatch site. A successful stub is not evidence of an external effect.
import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import test from 'node:test';
import { readArgv } from '../dist/cli.js';
import { requestStop, resumeWork } from '../dist/control.js';
import { check } from '../dist/errors.js';
import { verifyAnswerAssertion } from '../dist/page-answer-proof.js';
import { answerApproval, beginRelayAction, endRelayAction } from '../dist/relay-approval.js';
import { addTask, answerQuestion, askHuman } from '../dist/tasks.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { disposable } from './fixtures/durable-answers.mjs';
import { assertion, other } from './fixtures/page-proof.mjs';

const day = 86400000;
const domain = 'disposable-question-batch-v1';
const command = (target = 'builder', model = 'fictional') => 'sas role set ' + target + ' --model ' + model;

function parse(line) {
  const match = /^sas role set (builder|reviewer) --model ([a-z]+)$/.exec(line);
  check(match && line === match[0], 'Unsupported command');
  const [, target, model] = match;
  const argv = ['role', 'set', target, '--model', model];
  return { argv, args: [target], name: 'role set', options: { model } };
}

// The question is part of the key. A legacy raw entry can instead be linked through
// said_links. With no question attribution at all, conservatively block a matching command.
function unused(s, human, question, argv) {
  const key = JSON.stringify(argv);
  const used = s.get(`SELECT 1 FROM fixture_page_actions WHERE ws=? AND human=? AND question=?
    AND command=? AND (exit_code IS NULL OR exit_code=0)`, s.ws, human, question, key);
  check(!used, 'Used or uncertain');
  const attempts = s.all(`SELECT entry,command,json_extract(action,'$[4]') question FROM relay_actions
    WHERE workspace_id=? AND human=? AND (exit_code IS NULL OR exit_code=0)`, s.ws, human);
  for (const prior of attempts) {
    const refs = prior.question ? [prior.question] : s.all(
      "SELECT ref FROM said_links WHERE workspace_id=? AND said_id=? AND kind='question'", s.ws, prior.entry).map(r => r.ref);
    if (refs.length && !refs.includes(question)) continue;
    const { positionals, v } = readArgv(JSON.parse(prior.command));
    // Same target and mutation even if global flags, option spelling or order differ.
    check(JSON.stringify(positionals) !== JSON.stringify(argv.slice(0, 3)) || v.model !== argv[4], 'Used or uncertain');
  }
}

function verifyPage(s, human, question, proof, q, current, now) {
  const answer = JSON.parse(current.detail);
  check(answer.source === domain && answer.page_proof === proof && answer.command_tick === true, 'No current tick');
  const row = s.get(`SELECT b.*, k.pem, e.detail, e.created_at FROM fixture_batches b
    JOIN fixture_keys k USING(ws,kid,human) JOIN fixture_enabled w USING(ws)
    JOIN events e ON e.id=b.proof AND e.workspace_id=b.ws AND e.actor=b.human
    WHERE b.ws=? AND b.human=? AND b.proof=? AND b.closed=1 AND k.active=1
      AND e.entity='fixture-proof' AND e.entity_id=b.challenge AND e.action='verified'`, s.ws, human, proof);
  check(row, 'Page unavailable');
  const age = now - Date.parse(row.created_at);
  check(age >= 0 && age <= day, 'Expired proof');
  const { payload, assertion: signed } = JSON.parse(row.detail);
  const data = JSON.parse(payload);
  const header = [domain, s.ws, s.workspace, human, row.kid, row.session, row.nonce, row.issued, row.expires];
  check(data.length === 10 && JSON.stringify(data.slice(0, 9)) === JSON.stringify(header) &&
    createHash('sha256').update(payload).digest('base64url') === row.challenge, 'Proof binding');
  verifyAnswerAssertion(signed, { id: row.kid, human, publicKey: createPublicKey(row.pem),
    authenticator: 'synthetic-windows-hello', deviceBound: true }, row.challenge);
  const matches = data[9].filter(d => d.id === question);
  const d = matches[0];
  check(matches.length === 1 && d.commandTick === true && !d.commandRan && d.command === q.command &&
    d.question === q.question && d.task === q.task_id && d.answer === q.answer && d.answer === answer.answer &&
    d.supersedes === answer.supersedes && d.choice !== null, 'Wrong item');
}

function fixture(t) {
  const db = disposable(t), seed = db.seed;
  seed.actor = 'alice';
  setWorkspaceSettings(seed, { human_relays: { alice: ['reviewer'] }, said_relays: ['reviewer'] });
  seed.actor = 'builder';
  const lines = [command(), command('reviewer'), command('builder', 'second')];
  const inputs = lines.map((line, i) => {
    const task = addTask(seed, { title: 'Decision ' + i });
    const question = askHuman(seed, task.id, { question: 'Choose ' + i, command: line,
      forRole: 'alice', options: ['First', 'Second'], recommendation: 'First' }).id;
    return { question, choice: 1, commandTick: true };
  });
  const calls = [];
  let page = db.connect(), sequence = 0;
  function ledger() {
    // Belongs to the relay, available independently of the page service.
    page.s.db.exec(`CREATE TABLE fixture_page_actions(id INTEGER PRIMARY KEY,ws INTEGER,human TEXT,
      question TEXT,command TEXT,proof INTEGER REFERENCES events(id),relay TEXT,exit_code INTEGER);
      CREATE UNIQUE INDEX one_live ON fixture_page_actions(ws,human,question,command)
        WHERE exit_code IS NULL OR exit_code=0`);
  }
  function enable() {
    page.upgrade();
    page.seedKey();
    page.enable();
  }
  function save(items = inputs) {
    const { challenge } = page.begin(items);
    const { proof } = page.save(challenge, items, assertion(challenge));
    return { proof };
  }
  function relay() {
    const { s } = db.connect();
    s.actor = 'alice';
    s.relay = 'reviewer';
    return s;
  }
  // An independent fictional RC confirmation, never derived from a page proof.
  // For a race we model a second explicit approval on an already answered card.
  function chat(i = 0, { hook = 1, raw = false } = {}) {
    const s = relay(), question = inputs[i].question, words = 'Approved in this chat ' + ++sequence;
    const date = new Date().toISOString();
    return s.tx(() => {
      const entry = Number(s.run(`INSERT INTO said(workspace_id,key,human,relayed_by,said_at,recorded_at,text,from_hook)
        VALUES(?,?,?,?,?,?,?,?)`, s.ws, 'fixture-' + sequence, s.actor, s.relay, date, date, words, hook).lastInsertRowid);
      s.run("INSERT INTO said_links(workspace_id,said_id,kind,ref,linked_by,linked_at) VALUES(?,?,'question',?,?,?)",
        s.ws, entry, question, s.relay, date);
      if (!raw) {
        const record = answerApproval(s, question, words, String(entry), lines[i], readArgv);
        if (s.get('SELECT status FROM questions WHERE id=?', i + 1).status === 'pending') answerQuestion(s, question, words);
        record();
      }
      return { entry };
    });
  }
  function attempt(s, evidence, i = 0, { line = lines[i], session = 'reviewer', now = Date.now(), outcome = 0, inside } = {}) {
    const question = inputs[i].question, cmd = parse(line);
    const isChat = Object.hasOwn(evidence, 'entry');
    const id = s.tx(() => {
      const human = s.requireHuman(true), role = s.role(s.relay);
      check(s.workspace === 'fiction' && s.ws === seed.ws && role.kind === 'agent' && !role.viewer &&
        session === s.relay && workspaceSettings(s).human_relays[human]?.includes(s.relay), 'Unauthorized relay');
      check(!s.get('SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL', s.ws, s.relay), 'Stopped');
      const q = s.get(`SELECT * FROM questions WHERE workspace_id=? AND id=? AND status='answered'
        AND answered_by=?`, s.ws, Number(question.slice(1)), human);
      check(q && q.command === line, 'Wrong command');
      const current = s.get(`SELECT * FROM events WHERE workspace_id=? AND entity='question' AND entity_id=?
        AND action='answered' ORDER BY id DESC LIMIT 1`, s.ws, question);
      check(current?.actor === human && Object.keys(evidence).length === 1, 'Wrong evidence');
      unused(s, human, question, cmd.argv);
      let reserved;
      if (isChat) {
        check(s.get(`SELECT 1 FROM events WHERE workspace_id=? AND entity='question' AND entity_id=?
          AND action='approves' AND id>? AND json_extract(detail,'$.entry')=? AND json_extract(detail,'$.relay')=?
          AND json_extract(detail,'$.human')=?`, s.ws, question, current.id, evidence.entry, s.relay, human), 'No current chat approval');
        reserved = beginRelayAction(s, question + '#' + evidence.entry, cmd, session, readArgv);
      } else {
        verifyPage(s, human, question, evidence.proof, q, current, now);
        reserved = s.run(`INSERT INTO fixture_page_actions(ws,human,question,command,proof,relay)
          VALUES(?,?,?,?,?,?)`, s.ws, human, question, JSON.stringify(cmd.argv), evidence.proof, s.relay).lastInsertRowid;
      }
      inside?.();
      return reserved;
    });
    // The only simulated side effect, after COMMIT. Null means the result was lost.
    calls.push({ question, line, outcome, channel: isChat ? 'chat' : 'page' });
    if (outcome === null) return;
    if (isChat) endRelayAction(s, id, outcome);
    else s.run('UPDATE fixture_page_actions SET exit_code=? WHERE id=? AND exit_code IS NULL', outcome, id);
  }
  return { ledger, enable, save, chat, attempt, relay, inputs, calls, get page() { return page; },
    restart() { page = db.restart(); } };
}

test('RC still checks the hook with the page absent, disabled or unavailable', t => {
  const f = fixture(t);
  f.ledger();
  assert.throws(() => f.chat(0, { hook: 0 }), /chat-hook/);
  f.attempt(f.relay(), f.chat());
  f.enable();
  f.page.disable();
  f.attempt(f.relay(), f.chat(1), 1);
  f.page.s.db.exec('DROP TABLE fixture_enabled');
  f.attempt(f.relay(), f.chat(2), 2);
  assert.deepEqual(f.calls.map(c => c.channel), ['chat', 'chat', 'chat']);
  assert.equal(f.page.s.get('SELECT count(*) n FROM fixture_page_actions').n, 0);
});

for (const first of ['chat', 'page']) {
  test(first + ' reserves first, competing connection waits and both replays fail', t => {
    const f = fixture(t);
    f.ledger();
    f.enable();
    const page = f.save(), chat = f.chat();
    const [winner, loser] = first === 'chat' ? [chat, page] : [page, chat];
    const a = f.relay(), b = f.relay();
    f.attempt(a, winner, 0, { inside() {
      assert.equal(f.calls.length, 0);
      assert.throws(() => f.attempt(b, loser), /locked/);
    } });
    for (const e of [winner, loser]) assert.throws(() => f.attempt(b, e), /Used or uncertain/);
    assert.deepEqual(f.calls.map(c => c.channel), [first]);
  });

  test(first + ' unknown survives restart, failure permits only a still-authorized retry', t => {
    const f = fixture(t);
    f.ledger();
    f.enable();
    const page = f.save(), chat = f.chat();
    const [winner, loser] = first === 'chat' ? [chat, page] : [page, chat];
    f.attempt(f.relay(), winner, 0, { outcome: null });
    f.restart();
    for (const e of [winner, loser]) assert.throws(() => f.attempt(f.relay(), e), /Used or uncertain/);
    const second = f.chat(1);
    const [failed, retry] = first === 'chat' ? [second, page] : [page, second];
    f.attempt(f.relay(), failed, 1, { outcome: 1 });
    assert.throws(() => f.attempt(f.relay(), retry, 1, { session: 'builder' }), /Unauthorized/);
    f.attempt(f.relay(), retry, 1);
    assert.throws(() => f.attempt(f.relay(), failed, 1), /Used or uncertain/);
    assert.deepEqual(f.calls.map(c => c.outcome), [null, 1, 0]);
  });
}

test('pre-ledger raw chat history covers linked questions, including reordered flags and uncertain results', t => {
  const f = fixture(t);
  for (const [i, status] of [0, null, 1].entries()) {
    const { entry } = f.chat(i, { raw: true });
    const s = f.relay(), cmd = parse(command(i === 1 ? 'reviewer' : 'builder', i === 2 ? 'second' : 'fictional'));
    cmd.argv = ['--workspace', 'fiction', '--model=' + cmd.options.model, ...cmd.argv.slice(0, 3)];
    const id = beginRelayAction(s, String(entry), cmd, 'reviewer', readArgv);
    if (status !== null) endRelayAction(s, id, status);
  }
  f.ledger();
  f.enable();
  const page = f.save();
  for (const i of [0, 1]) assert.throws(() => f.attempt(f.relay(), page, i), /Used or uncertain/);
  f.attempt(f.relay(), page, 2);
  assert.deepEqual(f.calls.map(c => c.question), ['H3']);
});

test('correction cancels unused evidence, preserves completed history and leaves siblings independent', t => {
  const f = fixture(t);
  f.ledger();
  f.enable();
  const original = f.save();
  assert.equal(f.page.s.get('SELECT count(*) n FROM said').n, 0);
  const oldChat = f.chat();
  f.attempt(f.relay(), original, 1);
  const corrected = f.save([{ question: 'H1', notes: 'No' }, { question: 'H2', notes: 'Change' }]);
  for (const evidence of [original, corrected, oldChat]) assert.throws(() => f.attempt(f.relay(), evidence), /No current/);
  const fresh = f.save([f.inputs[0], f.inputs[1]]);
  assert.throws(() => f.attempt(f.relay(), original), /No current/);
  f.attempt(f.relay(), fresh);
  assert.throws(() => f.attempt(f.relay(), fresh, 1), /Used or uncertain/);
  assert.throws(() => f.attempt(f.relay(), f.chat(1), 1), /Used or uncertain/);
  f.attempt(f.relay(), original, 2);
  assert.deepEqual(f.calls.map(c => c.question), ['H2', 'H1', 'H3']);
});

test('notes, recommendation, unticked option and a different proof never grant approval', t => {
  const f = fixture(t);
  f.ledger();
  f.enable();
  const first = f.save([{ question: 'H1', notes: 'Yes ' + command() }, { question: 'H2', choice: 1 }]);
  const second = f.save([f.inputs[2]]);
  for (const i of [0, 1, 2]) assert.throws(() => f.attempt(f.relay(), first, i), /No current/);
  assert.throws(() => f.attempt(f.relay(), second, 2, { line: command('reviewer', 'second') }), /Wrong command/);
  assert.throws(() => f.attempt(f.relay(), second, 2, { line: command() }), /Wrong command/);
  assert.throws(() => f.attempt(f.relay(), second, 2, { line: command() + ' && other' }), /Unsupported/);
  assert.deepEqual(f.calls, []);
});

test('scope, authorized session, recorded key and STOP are mandatory', t => {
  const f = fixture(t);
  f.ledger();
  f.enable();
  const page = f.save(), chat = f.chat();
  for (const change of [{ actor: 'bob' }, { workspace: 'other' }, { relay: 'builder' }]) {
    const s = Object.assign(f.relay(), change);
    assert.throws(() => f.attempt(s, page, 0, { session: s.relay }), /Unauthorized/);
  }
  const s = f.page.s;
  s.actor = 'alice';
  requestStop(s, ['reviewer']);
  for (const evidence of [page, chat]) assert.throws(() => f.attempt(f.relay(), evidence), /Stopped/);
  resumeWork(s, ['reviewer']);
  s.run('UPDATE fixture_keys SET pem=?', other.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.throws(() => f.attempt(f.relay(), page), /signature/i);
  s.run('UPDATE fixture_keys SET active=0');
  assert.throws(() => f.attempt(f.relay(), page), /unavailable/);
  assert.deepEqual(f.calls, []);
});

test('future and expired evidence fail even after a known failure, age exactly one day is valid', t => {
  const f = fixture(t);
  f.ledger();
  f.enable();
  const page = f.save();
  const at = Date.parse(f.page.s.get('SELECT created_at FROM events WHERE id=?', page.proof).created_at);
  assert.throws(() => f.attempt(f.relay(), page, 0, { now: at - 1 }), /Expired/);
  f.attempt(f.relay(), page, 0, { now: at + day, outcome: 1 });
  assert.throws(() => f.attempt(f.relay(), page, 0, { now: at + day + 1 }), /Expired/);
  assert.deepEqual(f.calls.map(c => c.outcome), [1]);
});

test('same-channel retry after known failure, page history still protects RC during an outage', t => {
  const f = fixture(t);
  f.ledger();
  f.enable();
  const page = f.save(), chat = f.chat(1);
  for (const [i, evidence] of [page, chat].entries()) {
    f.attempt(f.relay(), evidence, i, { outcome: 1 });
    f.attempt(f.relay(), evidence, i);
    assert.throws(() => f.attempt(f.relay(), evidence, i), /Used or uncertain/);
  }
  f.page.s.db.exec('DROP TABLE fixture_enabled');
  const independent = f.chat();
  assert.throws(() => f.attempt(f.relay(), independent), /Used or uncertain/);
  assert.deepEqual(f.calls.map(c => c.outcome), [1, 0, 1, 0]);
});
