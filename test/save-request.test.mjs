import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { requestStop } from '../dist/control.js';
import { addTask, askHuman } from '../dist/tasks.js';
import { disposable } from './fixtures/durable-answers.mjs';
import { assertion, other } from './fixtures/page-proof.mjs';
import { fixtureService, saveRequest } from './fixtures/save-request.mjs';

const save = '/questions/save', begin = save + '/begin', check = save + '/check';
const origin = 'http://localhost:8300';
function headers(cap) {
  return ['Host', 'localhost:8300', 'Origin', origin, 'Content-Type', 'application/json',
    'Sec-Fetch-Site', 'same-origin', 'X-Questions-Page', cap];
}
function fixture(t, enabled = true) {
  const db = disposable(t);
  db.clock.now = Date.now();
  const inputs = ['Map', 'Trail'].map((title, i) => {
    const task = addTask(db.seed, { title });
    const question = askHuman(db.seed, task.id, { question: title, forRole: 'alice', options: ['First'],
      command: 'sas role set builder --model fictional' }).id;
    return { question, choice: 1, notes: 'Draft "quoted": ' + i, commandTick: i === 0 };
  });
  let admin = db.connect();
  admin.upgrade();
  if (enabled) { admin.seedKey(); admin.enable(); }
  let service = fixtureService(db, admin);
  const cap = service.authorizedGet();
  function post(target, data, token = cap, endpoint = service) {
    const body = Buffer.from(JSON.stringify(data));
    return saveRequest('POST', target, [...headers(token), 'Content-Length', String(body.length)], [body], endpoint);
  }
  function preview(token = cap) {
    const res = post(begin, { inputs }, token);
    assert.equal(res.body.state, 'review');
    assert.equal(res.body.publicKey.userVerification, 'required');
    assert.equal(res.body.publicKey.rpId, 'localhost');
    assert.equal(res.body.display[0].commandStatus, 'available');
    return res.body;
  }
  function submission(review, options) {
    return { handle: review.handle, inputs, assertion: assertion(review.publicKey.challenge, options) };
  }
  return { db, inputs, cap, post, preview, submission,
    get admin() { return admin; }, get s() { return admin.s; }, get service() { return service; },
    restart() { admin = db.restart(); service = fixtureService(db, admin); } };
}

test('default viewer stays GET only, disabled fixture has no authority even with a page capability', t => {
  // Static guard only. No listener or port is opened to exercise the viewer.
  const viewer = readFileSync(new URL('../web/server.mjs', import.meta.url), 'utf8');
  assert.match(viewer, /if \(req.method !== "GET"\) return reply\(405/);
  assert.doesNotMatch(viewer, /saveRequest|questions\/save|X-Questions-Page/i);
  const f = fixture(t, false);
  assert.equal(f.post(begin, { inputs: f.inputs }).body.state, 'refused');
  f.admin.seedKey();
  assert.equal(f.post(begin, { inputs: f.inputs }).body.state, 'refused');
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_batches').n, 0);
});

test('literal POST targets, raw headers and framing only', t => {
  const f = fixture(t), body = Buffer.from(JSON.stringify({ inputs: f.inputs }));
  const h = [...headers(f.cap), 'Content-Length', String(body.length)];
  const call = (raw, verb = 'POST', path = begin) => saveRequest(verb, path, raw, [body], f.service);
  for (const verb of ['OPTIONS', 'GET', 'post', 'PUT']) assert.equal(call(h, verb).status, 404);
  for (const path of [begin + '/', begin + '?', begin + '#x', '/questions/save/%62egin', '/questions//save/begin',
    '/questions/./save/begin', '/questions/save/../save', origin + begin, '/questions/enroll', '/command', '/sql']) {
    assert.equal(call(h, 'POST', path).status, 404);
  }
  for (let i = 0; i < h.length; i += 2) {
    assert.equal(call([...h, h[i].toUpperCase(), h[i + 1]]).status, 400);
    assert.equal(call(h.toSpliced(i, 2)).status, 400);
  }
  for (const [name, value] of [['Host', '127.0.0.1:8300'], ['Host', 'localhost:8301'], ['Origin', 'null'],
    ['Origin', origin + '/'], ['Origin', origin + '.example'], ['Origin', 'http://localhost:8301'],
    ['Content-Type', 'application/json; charset=utf-8'], ['Sec-Fetch-Site', 'same-site'],
    ['Content-Length', '01'], ['Content-Length', '0'], ['Content-Length', '12,12']]) {
    assert.equal(call(h.with(h.indexOf(name) + 1, value)).status, 400);
  }
  for (const pair of [['Transfer-Encoding', 'chunked'], ['Content-Encoding', 'gzip'], ['Forwarded', 'x'],
    ['X-Forwarded-Host', 'localhost'], ['Origin ', origin], ['bad'], ['test', 'bad\r\n']]) {
    assert.equal(call([...h, ...pair]).status, 400);
  }
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_batches').n, 0);
});

test('strict JSON rejects duplicate and escaped fields, invalid UTF-8, untrusted scope and ill-typed input', t => {
  const f = fixture(t);
  for (const bad of ['{"inputs":[],"inputs":[{"question":"H1","notes":"ok"}]}',
    '{"inputs":[{"question":"H1","notes":"first","no\\u0074es":"last"}]}',
    '{"inputs":[{"question":"H1","notes":"\\ud800"}]}', 'null', '[]', '{}{}', '\ufeff{}',
    Buffer.from([0xff]), ...['human', 'actor', 'key', 'clock', 'sql', 'command', 'path', 'workspace', '__proto__']
      .map(k => JSON.stringify({ inputs: f.inputs, [k]: 'injected' }))]) {
    const bytes = Buffer.from(bad);
    assert.equal(saveRequest('POST', begin, [...headers(f.cap), 'Transfer-Encoding', 'chunked'], [bytes], f.service).status, 400);
  }
  for (const input of [{ choice: '1' }, { notes: 1 }, { question: ['H1'] }, { commandTick: 1 }, { actor: 'bob' }]) {
    assert.equal(f.post(begin, { inputs: [{ ...f.inputs[0], ...input }] }).status, 400);
  }
  assert.equal(f.post(begin, { inputs: Array(21).fill(f.inputs[0]) }).body.state, 'split');
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_batches').n, 0);
});

test('cap the stream before buffering more, reserve room for the signed resubmission', t => {
  const f = fixture(t), max = 256 * 1024;
  const h = [...headers(f.cap), 'Transfer-Encoding', 'chunked'];
  let readPast = false;
  function* stream() { yield Buffer.alloc(max); yield Buffer.alloc(1); readPast = true; }
  assert.equal(saveRequest('POST', begin, h, stream(), f.service).status, 413);
  assert.equal(readPast, false);
  assert.equal(saveRequest('POST', begin, [...headers(f.cap), 'Content-Length', String(max + 1)], [], f.service).status, 413);
  const body = Buffer.from(JSON.stringify({ inputs: f.inputs }));
  assert.equal(saveRequest('POST', begin, h, [body, Buffer.alloc(max - body.length, 32)], f.service).body.state, 'split');
  assert.equal(saveRequest('POST', begin, h, [body.subarray(0, 5), body.subarray(5)], f.service).body.state, 'review');
});

test('signed sibling origin, wrong key, missing verification and unsigned Save all close only their own attempt', t => {
  const f = fixture(t);
  for (const options of [{ origin: 'http://localhost:8301' }, { origin: origin + '/' }, { privateKey: other.privateKey },
    { credentialId: 'other' }, { rp: 'example.invalid' }, { flags: 1 }, { flags: 0x0d }, null]) {
    const r = f.preview(), request = options ? f.submission(r, options) : { handle: r.handle, inputs: f.inputs };
    assert.deepEqual(f.post(save, request).body, { state: 'refused', scope: r.scope });
    assert.equal(f.post(check, { handle: r.handle }).body.state, 'uncommitted');
    assert.equal(f.post(save, f.submission(r)).body.state, 'refused');
  }
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM questions WHERE status='answered'").n, 0);
});

test('capabilities bind page and subject, swapped handles and stale tabs cannot close another page', t => {
  const f = fixture(t), tab = f.service.authorizedGet(), a = f.preview(), b = f.preview(tab);
  const bob = fixtureService(f.db, f.admin, 'bob');
  assert.equal(f.post(begin, { inputs: f.inputs }, f.cap, bob).status, 403);
  assert.equal(f.post(begin, { inputs: f.inputs }, bob.authorizedGet(), bob).status, 409);
  assert.equal(f.post(save, f.submission(a), 'x'.repeat(43)).status, 403);
  assert.equal(f.post(check, { handle: a.handle }, tab).body.state, 'unknown');
  assert.equal(f.post(save, f.submission(a), tab).body.state, 'unknown');
  assert.equal(f.post(check, { handle: a.handle }).body.state, 'pending');
  assert.equal(f.post(save, { ...f.submission(a), handle: b.handle }, tab).body.state, 'refused');
  assert.equal(f.post(save, f.submission(a)).body.state, 'committed');
  assert.equal(f.post(check, { handle: a.handle }, tab).body.state, 'unknown');
  assert.equal(f.post(check, { handle: 'x'.repeat(43) }).body.state, 'unknown');
});

test('lost reply survives restart, Check is text-free and no private proof goes into events', t => {
  const f = fixture(t), review = f.preview(), request = f.submission(review);
  const pending = JSON.stringify(f.s.all('SELECT * FROM fixture_batches'));
  assert.ok(!pending.includes(f.cap) && !pending.includes('Draft'));
  f.restart();
  requestStop(f.s, ['builder']);
  f.post(save, request); // committed response lost
  f.restart();
  const receipt = f.post(check, { handle: review.handle });
  assert.deepEqual(receipt.body, { state: 'committed', scope: review.scope });
  assert.equal(receipt.headers['Cache-Control'], 'no-store');
  assert.equal(receipt.headers['Access-Control-Allow-Origin'], undefined);
  assert.deepEqual(f.post(save, request).body, receipt.body);
  const events = JSON.stringify(f.s.all('SELECT * FROM events'));
  for (const value of [f.cap, review.handle, request.assertion.signature, request.assertion.clientDataJSON]) {
    assert.ok(!events.includes(value));
    assert.ok(!JSON.stringify(receipt).includes(value));
  }
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='question' AND action='answered'").n, 2);
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 1);
  assert.equal(f.s.get('SELECT count(*) n FROM relay_actions').n, 0);
});

test('pending state survives infrastructure failure, writer contention and restart, closes at deadline', t => {
  const f = fixture(t), r = f.preview(), request = f.submission(r);
  f.s.tx(() => assert.equal(f.post(check, { handle: r.handle }).body.state, 'unknown'));
  f.s.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF answer ON questions WHEN NEW.id=2 BEGIN SELECT RAISE(ABORT,'private failure'); END");
  assert.deepEqual(f.post(save, request).body, { state: 'unknown' });
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
  assert.equal(f.s.get("SELECT count(*) n FROM questions WHERE status='answered'").n, 0);
  f.restart();
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'pending');
  f.db.clock.now = r.expires;
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'uncommitted');
  f.db.clock.now--;
  assert.equal(f.post(save, request).body.state, 'refused');
});

test('rate and pending limits span tabs without blocking Check', t => {
  const f = fixture(t), tab = f.service.authorizedGet(), r = f.preview();
  for (let i = 1; i < 64; i++) f.preview(i % 2 ? tab : f.cap);
  assert.deepEqual(f.post(begin, { inputs: f.inputs }, tab).body, { state: 'refused', reason: 'pending-limit' });
  for (let i = 65; i < 96; i++) assert.equal(f.post(begin, {}).status, 400);
  assert.equal(f.post(begin, {}, tab).status, 429);
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'pending');
  f.db.clock.now = r.expires;
  f.preview(tab);
});

test('disable and revocation permanently cancel outstanding approvals while retaining receipts', t => {
  const f = fixture(t);
  for (const action of ['disable', 'revoke']) {
    const committed = f.preview();
    assert.equal(f.post(save, f.submission(committed)).body.state, 'committed');
    const pending = f.preview();
    f.admin[action]();
    if (action === 'disable') f.admin.enable();
    else f.s.run('UPDATE fixture_keys SET active=1');
    assert.equal(f.post(save, f.submission(pending)).body.state, 'refused');
    assert.equal(f.post(check, { handle: committed.handle }).body.state, 'committed');
    assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs WHERE valid=1').n, 0);
  }
});

test('trusted endpoint and workspace must stay in scope, even with a valid capability', t => {
  const f = fixture(t);
  for (const endpoint of [{ address: '0.0.0.0', port: 8300 }, { address: '127.0.0.1', port: 8301 }]) {
    const wrong = fixtureService(f.db, f.admin, 'alice', endpoint);
    assert.equal(wrong.authorizedGet(), undefined);
    assert.equal(f.post(begin, { inputs: f.inputs }, f.cap, wrong).status, 403);
  }
  f.s.workspace = 'different';
  assert.equal(f.post(begin, { inputs: f.inputs }).status, 403);
});

test('clock observation persists across invalid requests, restart and clock recovery', t => {
  const f = fixture(t), r = f.preview();
  f.db.clock.now += 5000;
  assert.equal(f.post(begin, {}).status, 400);
  f.restart();
  f.db.clock.now--;
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'uncommitted');
  f.db.clock.now += 10000;
  assert.equal(f.post(save, f.submission(r)).body.state, 'refused');
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
});

test('fixed refusal codes preserve withholding precedence and never echo rejected text', t => {
  const f = fixture(t);
  const items = structuredClone(f.inputs);
  items[0].notes = 'hidden\u200dnote';
  assert.deepEqual(f.post(begin, { inputs: items }).body,
    { state: 'refused', reason: 'invisible', invisibleQuestion: 'H1', fixed: false });
  items[1].notes = 'token: fictional';
  assert.deepEqual(f.post(begin, { inputs: items }).body, { state: 'refused', reason: 'withheld' });
  const a = f.preview(), b = f.preview();
  f.s.run('UPDATE questions SET recommendation=? WHERE id=2', 'hidden\r\ntext');
  assert.deepEqual(f.post(save, f.submission(a)).body,
    { state: 'refused', reason: 'invisible', scope: a.scope, invisibleQuestion: 'H2', fixed: true });
  f.s.run('UPDATE questions SET recommendation=? WHERE id=2', 'Different');
  assert.deepEqual(f.post(save, f.submission(b)).body, { state: 'refused', reason: 'changed', scope: b.scope });
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
});

test('page cap spans services per subject, last preview survives restart through its deadline', t => {
  const f = fixture(t), start = f.db.clock.now;
  const second = fixtureService(f.db, f.admin);
  const idle = Array.from({ length: 7 }, () => second.authorizedGet());
  const bob = fixtureService(f.db, f.admin, 'bob');
  assert.ok(bob.authorizedGet());
  f.db.clock.now = start + 599999;
  const r = f.preview();
  f.restart();
  f.db.clock.now++;
  assert.equal(f.post(begin, { inputs: f.inputs }).status, 403);
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'pending');
  assert.ok(f.service.authorizedGet());
  assert.equal(f.post(check, { handle: r.handle }, idle[0]).status, 403);
  assert.equal(f.post(check, { handle: r.handle }, idle[1]).status, 200);
  f.db.clock.now = r.expires;
  assert.equal(f.post(check, { handle: r.handle }).body.state, 'uncommitted');
  f.db.clock.now++;
  assert.equal(f.post(check, { handle: r.handle }).status, 403);
  assert.ok(f.service.authorizedGet());
  assert.equal(f.s.get("SELECT count(*) n FROM fixture_pages WHERE human='alice'").n, 2);
  f.db.clock.now = start;
  assert.equal(f.post(begin, { inputs: f.inputs }).status, 403);
});

test('unknown capability takes no writer lock and a revoked page loses the race before and after admission', t => {
  const f = fixture(t), other = f.db.connect().s;
  other.tx(() => {
    assert.equal(f.post(begin, { inputs: f.inputs }, 'x'.repeat(43)).status, 403);
    assert.equal(f.post(begin, { inputs: f.inputs }).status, 503);
  });
  const tx = f.s.tx.bind(f.s);
  f.s.tx = fn => {
    other.run('DELETE FROM fixture_pages');
    return tx(fn);
  };
  assert.equal(f.post(begin, { inputs: f.inputs }).status, 403);
  f.s.tx = tx;
  const cap = f.service.authorizedGet(), r = f.preview(cap);
  function* chunks() {
    other.run('DELETE FROM fixture_pages');
    yield Buffer.from(JSON.stringify(f.submission(r)));
  }
  assert.equal(saveRequest('POST', save, [...headers(cap), 'Transfer-Encoding', 'chunked'], chunks(), f.service).body.state, 'unknown');
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
});

test('malformed Save stops even when the refusal dependency returns normally', () => {
  let refused = 0, saved = 0;
  const service = { page: () => ({ refuse() { refused++; }, save() { saved++; } }) };
  const raw = [...headers('x'.repeat(43)), 'Transfer-Encoding', 'chunked'];
  const body = Buffer.from(JSON.stringify({ handle: 'a'.repeat(43) }));
  assert.equal(saveRequest('POST', save, raw, [body], service).body.state, 'unknown');
  assert.equal(refused, 1);
  assert.equal(saved, 0);
});

test('expiry observed during a body read persists even if the clock then goes backwards', t => {
  const f = fixture(t), start = f.db.clock.now;
  f.db.clock.now += 599999;
  const r = f.preview();
  function* chunks() {
    f.db.clock.now = start + 900000;
    yield Buffer.from(JSON.stringify(f.submission(r)));
  }
  const raw = [...headers(f.cap), 'Transfer-Encoding', 'chunked'];
  assert.equal(saveRequest('POST', save, raw, chunks(), f.service).body.state, 'unknown');
  f.restart();
  f.db.clock.now = r.expires - 1;
  assert.equal(f.post(save, f.submission(r)).status, 403);
  assert.equal(f.s.get('SELECT closed FROM fixture_batches').closed, 1);
  assert.equal(f.s.get('SELECT count(*) n FROM fixture_proofs').n, 0);
});

test('reloads replace only idle pages and preserve scoped recovery on a full set', t => {
  const f = fixture(t);
  const bob = fixtureService(f.db, f.admin, 'bob'), otherPage = bob.authorizedGet();
  const saved = f.preview(), samePage = f.preview();
  assert.notEqual(saved.scope, samePage.scope);
  assert.deepEqual(f.post(save, f.submission(saved)).body, { state: 'committed', scope: saved.scope });
  for (let i = 0; i < 20; i++) assert.ok(f.service.authorizedGet());
  assert.ok(bob.page(otherPage, check));
  const pending = Array.from({ length: 7 }, () => {
    const cap = f.service.authorizedGet();
    return { cap, handle: f.preview(cap).handle };
  });
  f.restart();
  assert.equal(f.service.authorizedGet(), undefined);
  for (const { cap, handle } of pending) assert.equal(f.post(check, { handle }, cap).body.state, 'pending');
  assert.deepEqual(f.post(check, { handle: saved.handle }).body, { state: 'committed', scope: saved.scope });
  f.db.clock.now = saved.expires;
  assert.equal(f.service.authorizedGet(), undefined);
  assert.deepEqual(f.post(check, { handle: samePage.handle }).body, { state: 'uncommitted', scope: samePage.scope });
  f.db.clock.now++;
  assert.ok(f.service.authorizedGet());
  assert.equal(f.s.get("SELECT count(*) n FROM fixture_pages WHERE human='alice'").n, 8);
});

test('a missing or mismatched proof cannot settle Save or Check', t => {
  const f = fixture(t), review = f.preview(), request = f.submission(review);
  for (const result of [undefined, { proof: 1 }, { challenge: review.handle }, { challenge: 'other', proof: 1 }]) {
    const service = { page: () => ({ save: () => result, check: () => result }) };
    assert.equal(f.post(save, request, f.cap, service).body.state, 'unknown');
    assert.equal(f.post(check, { handle: review.handle }, f.cap, service).body.state, 'unknown');
  }
});
