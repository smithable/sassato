// Disposable T4238 experiment. No caller-supplied path, identity, enrollment or service.
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { initWorkspace } from '../../dist/admin.js';
import { check, id, integer, text } from '../../dist/errors.js';
import { humanRole } from '../../dist/humans.js';
import { verifyAnswerAssertion } from '../../dist/page-answer-proof.js';
import { Store } from '../../dist/storage.js';
import { terminal } from '../../dist/tasks.js';
import { mayHoldSecret, plain } from '../../dist/withhold.js';
import { commandStatus, createLedger } from './command-status.mjs';
import { credential } from './page-proof.mjs';

// Exercise the real private writer without shipping an unsigned entry point. Only this
// test module instance gets the extra export. The memory-only API stays unchanged.
async function fixtureWriter() {
  const target = new URL('../../dist/tasks.js?disposable-answers', import.meta.url).href;
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== target) return loaded;
    return { ...loaded, source: loaded.source + '\nexport { writeQuestionAnswer };\n' };
  } });
  try { return (await import(target)).writeQuestionAnswer; }
  finally { hook.deregister(); }
}
const write = await fixtureWriter();
const domain = 'disposable-question-batch-v1';
const digest = value => createHash('sha256').update(value).digest('base64url');
const random = () => randomBytes(32).toString('base64url');

function upgrade(s) {
  s.tx(() => {
    s.db.exec('CREATE TABLE IF NOT EXISTS fixture_version(version INTEGER PRIMARY KEY)');
    createLedger(s);
    const current = s.get('SELECT version FROM fixture_version');
    if (current) return check(current.version === 1, 'Unknown fixture version');
    s.db.exec(`
      CREATE TABLE fixture_keys(ws INTEGER, kid TEXT, human TEXT, pem TEXT, active INTEGER,
        PRIMARY KEY(ws,kid), UNIQUE(ws,kid,human));
      CREATE TABLE fixture_enabled(ws INTEGER PRIMARY KEY);
      CREATE TABLE fixture_batches(
        challenge TEXT PRIMARY KEY, nonce TEXT UNIQUE, ws INTEGER, kid TEXT, human TEXT,
        session TEXT, issued INTEGER, observed INTEGER, expires INTEGER, closed INTEGER,
        proof INTEGER UNIQUE REFERENCES events(id),
        FOREIGN KEY(ws,kid,human) REFERENCES fixture_keys(ws,kid,human));
      INSERT INTO fixture_version VALUES(1);
    `);
  });
}

function snapshot(s, key, inputs) {
  humanRole(s, key.human);
  check(Array.isArray(inputs) && inputs.length && inputs.length <= 20, 'Invalid batch size');
  check(new Set(inputs.map(i => i.question)).size === inputs.length, 'Duplicate question');
  return inputs.map(input => {
    check(Object.keys(input).every(k => ['question', 'choice', 'notes', 'commandTick'].includes(k)), 'Unexpected field');
    const { question, choice = null, notes = '', commandTick = false } = input;
    const q = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, id(question, 'H'));
    check(q && question === 'H' + q.id && s.get('SELECT waiting_on FROM blockers WHERE workspace_id=? AND id=?',
      s.ws, q.blocker_id)?.waiting_on === key.human, 'Wrong recipient');
    const task = s.task('T' + q.task_id);
    check(!terminal(task) && !s.get('SELECT 1 FROM rule_proposals WHERE workspace_id=? AND question_id=?', s.ws, q.id), 'Unavailable');
    const previous = s.get(`SELECT id,actor,json_extract(detail,'$.source') source FROM events
      WHERE workspace_id=? AND entity='question' AND entity_id=? AND action='answered' ORDER BY id DESC LIMIT 1`, s.ws, question);
    check(q.status === 'pending' || (q.status === 'answered' && q.answered_by === key.human &&
      previous?.actor === key.human && previous.source === domain), 'Not correctable');
    const revision = s.get("SELECT max(id) n FROM events WHERE workspace_id=? AND entity='question' AND entity_id=?", s.ws, question).n;
    const options = JSON.parse(q.options);
    if (choice !== null) integer(choice, 'choice', 1, options.length);
    if (notes !== '') text(notes, 'notes');
    const status = commandStatus(s, key.human, question, q.command);
    check((choice === null ? notes !== '' : Number.isInteger(choice)) && typeof commandTick === 'boolean' &&
      (!commandTick || (choice !== null && status === 'available')), 'Invalid answer');
    const answer = [choice === null ? '' : choice + ': ' + options[choice - 1], notes].filter(Boolean).join('\n');
    check([task.title, q.question, ...options, q.answer, q.recommendation, q.command, notes, answer]
      .every(v => v === null || (typeof v === 'string' && plain(v) === v && !mayHoldSecret(v))), 'Withheld');
    const display = { id: question, revision, task: task.id, title: task.title, taskVersion: task.version,
      question: q.question, status: q.status, options, prior: q.answer, answeredBy: q.answered_by, answeredAt: q.answered_at,
      recommendation: q.recommendation, command: q.command, commandStatus: status, supersedes: previous?.id ?? null,
      choice, notes, commandTick, answer };
    return { q, display };
  });
}

function freeze(s, key, batch, inputs) {
  const rows = snapshot(s, key, inputs);
  const display = rows.map(row => row.display);
  const payload = JSON.stringify([domain, s.ws, s.workspace, key.human, key.kid, batch.session,
    batch.nonce, batch.issued, batch.expires, display]);
  return { rows, display, payload, challenge: digest(payload) };
}

export function disposable(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-answers-'));
  const path = join(dir, 'questions.db');
  const copy = join(dir, 'restore.db');
  const connections = new Set();
  const clock = { now: undefined };
  const page = random();
  function open(file = path, readonly = false) {
    const s = new Store(file, undefined, { create: !readonly, readonly, busyTimeout: 0, managedCredentials: {} });
    connections.add(s);
    return s;
  }
  function close() {
    for (const s of connections) if (s.db.isOpen) s.close();
    connections.clear();
  }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }); });
  const seed = open();
  initWorkspace(seed, 'fiction', undefined, ['alice', 'bob']);
  seed.use('fiction');
  seed.actor = 'builder';

  function connect(tab = page) {
    const s = open();
    s.use('fiction');
    s.actor = 'builder';
    const session = digest(tab), workspace = s.ws;
    function transaction(fn) {
      // Observe after BEGIN IMMEDIATE. Even rejected requests persist the clock
      // observation. Only the attempted answer writes roll back on failure.
      let error;
      const result = s.tx(() => {
        check(s.ws === workspace && s.workspace === 'fiction' && !s.relay, 'Changed scope');
        const now = clock.now ?? Date.now();
        s.run(`UPDATE fixture_batches SET closed=(? < observed OR ? >= expires), observed=?
          WHERE closed=0`, now, now, now);
        s.db.exec('SAVEPOINT attempt');
        try { return fn(now); }
        catch (e) { s.db.exec('ROLLBACK TO attempt'); error = e; }
        finally { s.db.exec('RELEASE attempt'); }
      });
      if (error) throw error;
      return result;
    }
    function key() {
      const row = s.get('SELECT * FROM fixture_keys WHERE ws=? AND kid=? AND active=1', s.ws, credential.id);
      check(row && s.get('SELECT 1 FROM fixture_enabled WHERE ws=?', s.ws), 'Disabled');
      return row;
    }
    function lookup(challenge) {
      return s.get(`SELECT b.* FROM fixture_batches b JOIN fixture_keys k USING(ws,kid,human)
        WHERE b.ws=? AND b.kid=? AND session=? AND challenge=?`, s.ws, credential.id, session, challenge ?? null);
    }
    return {
      s,
      upgrade: () => upgrade(s),
      seedKey() {
        s.run('INSERT INTO fixture_keys VALUES(?,?,?,?,1)', s.ws, credential.id, credential.human,
          credential.publicKey.export({ type: 'spki', format: 'pem' }));
      },
      enable: () => s.run('INSERT INTO fixture_enabled VALUES(?)', s.ws),
      disable: () => s.tx(() => {
        s.run('DELETE FROM fixture_enabled WHERE ws=?', s.ws);
        s.run('UPDATE fixture_batches SET closed=1 WHERE ws=? AND closed=0', s.ws);
      }),
      begin: inputs => transaction(issued => {
        const k = key();
        // Keep only a bounded recent negative history. Pruned ids become unknown, never pending.
        s.run(`DELETE FROM fixture_batches WHERE challenge IN (SELECT challenge FROM fixture_batches
          WHERE closed=1 AND proof IS NULL AND ws=? AND human=? ORDER BY rowid DESC LIMIT -1 OFFSET 64)`, s.ws, k.human);
        check(s.get('SELECT count(*) n FROM fixture_batches WHERE ws=? AND human=? AND closed=0', s.ws, k.human).n < 64, 'Pending limit');
        const expires = issued + 300000, nonce = random();
        const { challenge, display } = freeze(s, k, { session, nonce, issued, expires }, inputs);
        s.run('INSERT INTO fixture_batches VALUES(?,?,?,?,?,?,?,?,?,0,NULL)',
          challenge, nonce, s.ws, k.kid, k.human, session, issued, issued, expires);
        return { challenge, display, expires };
      }),
      save: (challenge, inputs, assertion, beforeCommit) => transaction(() => {
        const k = key(), b = lookup(challenge);
        check(b?.closed === 0, 'No pending challenge');
        const batch = freeze(s, k, b, inputs);
        check(batch.challenge === challenge, 'Changed');
        const { credentialId, clientDataJSON, authenticatorData, signature } = assertion;
        const evidence = { credentialId, clientDataJSON, authenticatorData, signature };
        verifyAnswerAssertion(evidence, { ...credential, human: k.human, publicKey: createPublicKey(k.pem) }, challenge);
        const actor = s.actor;
        try {
          s.actor = k.human;
          const proof = s.event('fixture-proof', challenge, 'verified', { payload: batch.payload, assertion: evidence });
          for (const { q, display: d } of batch.rows) {
            write(s, q, d.answer, k.human, d.options, { pageProof: proof }, {
              source: domain, page_proof: proof, command_tick: d.commandTick, supersedes: d.supersedes,
              command_already_ran: d.commandStatus === 'completed', command_status: d.commandStatus,
            });
          }
          check(s.run('UPDATE fixture_batches SET closed=1,proof=? WHERE challenge=? AND closed=0', proof, challenge).changes === 1, 'Closed');
          beforeCommit?.();
          return { challenge, proof };
        } finally { s.actor = actor; }
      }),
      check: (challenge, beforeRead) => transaction(() => {
        beforeRead?.();
        const b = lookup(challenge);
        if (b?.proof) return { challenge, proof: b.proof };
        return b?.closed ? 'closed' : 'unknown';
      }),
    };
  }
  return { seed, clock, connect, restart() { close(); return connect(); },
    backup: () => backup(seed.db, copy), restored: () => open(copy, true), readonly: () => open(path, true) };
}
