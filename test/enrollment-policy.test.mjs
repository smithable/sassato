// T4231: the enrolment policy as an isolated state machine, with fictional authenticators and a controlled clock.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { ENROLMENT_TTL_MS, EnrolmentMachine, EnrolmentRefused, WINDOWS_HELLO_AAGUIDS } from '../dist/enrollment-policy.js';
import { answerOrigin } from '../dist/page-answer-proof.js';

const HELLO = WINDOWS_HELLO_AAGUIDS[0], ONE_PASSWORD = 'bada5566-a7aa-401f-bd96-45619a55120d', ZERO = '00000000-0000-0000-0000-000000000000';
const UNKNOWN = '11111111-2222-3333-4444-555555555555';
const owner = { actor: 'alice', terminal: true, relayed: false, approvedByHuman: false };

function clock(start = Date.parse('2026-12-18T12:00:00Z')) { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; }
let counter = 0;
const random = (n) => { counter += 1; return createHash('sha256').update(`r${counter}`).digest().subarray(0, n); };

/** A fictional authenticator: an ES256 key, an AAGUID and the flags it reports. */
function authenticator({ aaguid = HELLO, id = `cred-${++counter}` } = {}) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), raw = Buffer.from(id);
  return {
    id: raw.toString('base64url'), keys,
    register(challenge, { flags = 0x45, origin = answerOrigin, type = 'webauthn.create', attachment = 'platform', guid = aaguid, rp = 'localhost', key, publicKey = keys.publicKey } = {}) {
      const data = Buffer.concat([createHash('sha256').update(rp).digest(), Buffer.from([flags]), Buffer.alloc(4),
        Buffer.from(guid.replaceAll('-', ''), 'hex'), Buffer.from([raw.length >> 8, raw.length & 0xff]), raw, key ?? cose(keys.publicKey)]);
      return { credentialId: raw.toString('base64url'), attachment,
        clientDataJSON: Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })).toString('base64url'),
        authenticatorData: data.toString('base64url'), publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
    },
    assert(challenge, { flags = 0x05, origin = answerOrigin } = {}) {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
      const data = Buffer.alloc(37); createHash('sha256').update('localhost').digest().copy(data); data[32] = flags;
      return { credentialId: raw.toString('base64url'), clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'),
        signature: sign('sha256', Buffer.concat([data, createHash('sha256').update(client).digest()]), keys.privateKey).toString('base64url') };
    },
    credential(human = 'alice') { return { id: raw.toString('base64url'), human, publicKey: keys.publicKey, authenticator: 'synthetic-windows-hello', deviceBound: true }; },
  };
}

/** An ES256 COSE key: {1: 2, 3: -7, -1: 1, -2: x, -3: y}. */
function cose(publicKey) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(x, 'base64url'), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(y, 'base64url')]);
}

const refused = (fn, pattern) => assert.throws(fn, (e) => e instanceof EnrolmentRefused && pattern.test(e.message));

function enrolFirst(m, a = authenticator()) {
  const { code, registrationChallenge } = m.start(owner);
  const { trialChallenge } = m.register(code, a.register(registrationChallenge));
  const second = m.trial(a.assert(trialChallenge));
  return { a, code, result: m.trial(a.assert(second.trialChallenge), { askedAgainForPin: true }) };
}

test('a first Windows Hello key passes two trials and would be enrolled, with nothing stored (T4231)', () => {
  const m = new EnrolmentMachine('alice', [], clock(), random);
  const { a, result } = enrolFirst(m);
  assert.equal(result.stored, false); assert.equal(result.aaguid, HELLO); assert.equal(result.credential.id, a.id); assert.equal(m.state(), 'confirmed');
  assert.deepEqual(m.audit().map((e) => `${e.step}:${e.outcome}`), ['start:ok', 'register:ok', 'trial-1:ok', 'trial-2:ok']);
});

test('only the human, in their own terminal, without a relay or --approved-by-human, may start (T4231)', () => {
  const m = new EnrolmentMachine('alice', [], clock(), random);
  refused(() => m.start({ ...owner, terminal: false }), /own terminal/);
  refused(() => m.start({ ...owner, relayed: true }), /relay/);
  refused(() => m.start({ ...owner, approvedByHuman: true }), /approved-by-human/);
  refused(() => m.start({ ...owner, actor: 'assistant' }), /any identity but the human's own/);
  refused(() => m.start({ ...owner, terminal: 'false' }), /not well formed/);
  refused(() => m.start({ ...owner, relayed: undefined }), /not well formed/);
  assert.equal(m.state(), 'none');
});

test('the code works once, for five minutes, and a wrong one discards the attempt (T4231)', () => {
  const c = clock(), m = new EnrolmentMachine('alice', [], c, random), a = authenticator();
  const { code, registrationChallenge } = m.start(owner);
  c.advance(ENROLMENT_TTL_MS);
  refused(() => m.register(code, a.register(registrationChallenge)), /expired/);
  assert.equal(m.state(), 'expired');
  const again = m.start(owner);
  m.register(again.code, a.register(again.registrationChallenge));
  refused(() => m.register(again.code, a.register(again.registrationChallenge)), /enrolment is trial-1/);
  const n = new EnrolmentMachine('alice', [], clock(), random), s = n.start(owner);
  refused(() => n.register('not-the-code', a.register(s.registrationChallenge)), /code is wrong/);
  assert.equal(n.state(), 'discarded');
  refused(() => n.register(s.code, a.register(s.registrationChallenge)), /enrolment is discarded/);
});

test('a second key needs the first key\'s confirmation, not another human\'s key (T4231)', () => {
  const first = authenticator(), other = authenticator(), next = authenticator();
  const m = new EnrolmentMachine('alice', [first.credential(), other.credential('bob')], clock(), random);
  const s = m.start(owner);
  assert.equal(s.registrationChallenge, undefined);
  // Skipping the existing key's confirmation ends the attempt.
  refused(() => m.register(s.code, next.register('anything')), /enrolment is awaiting-existing/);
  assert.equal(m.state(), 'discarded');
  const s2 = m.start(owner);
  refused(() => m.confirmExisting(other.assert(s2.existingChallenge)), /not made with a key of this human/);
  const t = m.start(owner);
  refused(() => m.confirmExisting(first.assert(t.existingChallenge, { flags: 0x01 })), /did not confirm/);
  const u = m.start(owner);
  const { registrationChallenge } = m.confirmExisting(first.assert(u.existingChallenge));
  const { trialChallenge } = m.register(u.code, next.register(registrationChallenge));
  assert.ok(trialChallenge);
  // A replayed confirmation out of order ends the attempt.
  refused(() => m.confirmExisting(first.assert(u.existingChallenge)), /enrolment is trial-1/);
  assert.equal(m.state(), 'discarded');
  const again = new EnrolmentMachine('alice', [first.credential()], clock(), random), v = again.start(owner);
  const r = again.confirmExisting(first.assert(v.existingChallenge));
  refused(() => again.register(v.code, first.register(r.registrationChallenge)), /enrolled already/);
});

test('only Windows Hello: zero, unknown and 1Password identifiers, synced keys, roaming keys and missing verification are refused (T4231)', () => {
  const cases = [
    [{ aaguid: ZERO }, {}, /all-zero/], [{ aaguid: UNKNOWN }, {}, /^The authenticator is not Windows Hello$/], [{ aaguid: ONE_PASSWORD }, {}, /1Password/],
    [{}, { flags: 0x45 | 0x08 }, /synced key/], [{}, { flags: 0x45 | 0x18 }, /synced key/], [{}, { flags: 0x47 }, /not exactly/], [{}, { flags: 0x65 }, /not exactly/], [{}, { attachment: 'cross-platform' }, /platform attachment/],
    [{}, { flags: 0x41 }, /presence and verification/], [{}, { flags: 0x05 }, /attested credential data/], [{}, { flags: 0xc5 }, /extensions/],
    [{}, { origin: 'http://localhost:8301' }, /challenge and origin/], [{}, { type: 'webauthn.get' }, /challenge and origin/], [{}, { rp: 'example.test' }, /not for localhost/],
  ];
  for (const [who, how, pattern] of cases) {
    const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator(who), s = m.start(owner);
    refused(() => m.register(s.code, a.register(s.registrationChallenge, how)), pattern);
    assert.equal(m.state(), 'discarded', String(pattern));
  }
  assert.deepEqual([...WINDOWS_HELLO_AAGUIDS].sort(), ['08987058-cadc-4b81-b6e1-30de50dcbe96', '6028b017-b1d4-4c02-b4b3-afcdafc96bb2', '9ddd1817-af5a-4672-a2b9-3e3dd95000a9']);
});

test('the trials: a replayed, unverified or synced confirmation discards; the second must ask again for the PIN (T4231)', () => {
  const setup = () => { const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator(), s = m.start(owner); return { m, a, ...m.register(s.code, a.register(s.registrationChallenge)) }; };
  { const { m, a, trialChallenge } = setup(); const second = m.trial(a.assert(trialChallenge));
    refused(() => m.trial(a.assert(trialChallenge), { askedAgainForPin: true }), /trial confirmation failed/); assert.equal(m.state(), 'discarded'); assert.ok(second.trialChallenge); }
  { const { m, a, trialChallenge } = setup(); refused(() => m.trial(a.assert(trialChallenge, { flags: 0x01 })), /trial confirmation failed/); assert.equal(m.state(), 'discarded'); }
  { const { m, a, trialChallenge } = setup(); refused(() => m.trial(a.assert(trialChallenge, { flags: 0x1d })), /trial confirmation failed/); }
  { const { m, a, trialChallenge } = setup(); refused(() => m.trial(authenticator().assert(trialChallenge)), /trial confirmation failed/); assert.equal(m.state(), 'discarded'); }
  { const { m, a, trialChallenge } = setup(); const { trialChallenge: t2 } = m.trial(a.assert(trialChallenge));
    // The user-verification flag is set, but the human says no PIN was asked: not enrolled.
    refused(() => m.trial(a.assert(t2)), /did not ask again for the PIN/); assert.equal(m.state(), 'discarded');
    refused(() => m.trial(a.assert(t2), { askedAgainForPin: true }), /enrolment is discarded/); }
});

test('cancel and a new start end an attempt; nothing in the audit is a secret (T4231)', () => {
  const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator();
  const s = m.start(owner); m.cancel();
  refused(() => m.register(s.code, a.register(s.registrationChallenge)), /enrolment is cancelled/);
  refused(() => m.cancel(), /Nothing to cancel/);
  const t = m.start(owner), u = m.start(owner);
  refused(() => m.register(t.code, a.register(t.registrationChallenge)), /code is wrong|challenge/);
  const v = m.start(owner); const { result } = { result: m.register(v.code, a.register(v.registrationChallenge)) };
  const audit = JSON.stringify(m.audit());
  for (const secret of [s.code, t.code, u.code, v.code, s.registrationChallenge, v.registrationChallenge, result.trialChallenge, a.id]) assert.ok(!audit.includes(secret), 'audit leaks a secret');
  assert.ok(m.audit().every((e) => e.keys === 0 && typeof e.at === 'string'));
});

test('the registered key is the one in the authenticator data: another key, a truncated or wrong COSE key is refused (T4231)', () => {
  const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey, rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
  const cases = [
    [{ publicKey: stranger }, /differs from the one in the authenticator data/],
    [{ key: Buffer.from([0xa5, 0x01, 0x02]) }, /not an ES256 COSE key/],
    [{ key: Buffer.concat([cose(stranger).subarray(0, 4), Buffer.from([0x39]), cose(stranger).subarray(5)]) }, /not an ES256 COSE key/],
    [{ key: Buffer.concat([cose(stranger), Buffer.from([0x00])]) }, /not an ES256 COSE key/],
    [{ publicKey: rsa }, /differs from the one in the authenticator data/],
  ];
  for (const [how, pattern] of cases) {
    const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator(), s = m.start(owner);
    refused(() => m.register(s.code, a.register(s.registrationChallenge, how)), pattern);
    assert.equal(m.state(), 'discarded', String(pattern));
  }
  // A key enrolled from one authenticator's data cannot be confirmed by a key the browser named instead.
  const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator(), b = authenticator(), s = m.start(owner);
  refused(() => m.register(s.code, a.register(s.registrationChallenge, { publicKey: b.keys.publicKey })), /differs/);
});

test('the audit holds fixed reasons only, whatever the caller sends (T4231)', () => {
  const m = new EnrolmentMachine('alice', [], clock(), random), hostile = 'secret-token-ABC123';
  refused(() => m.start({ ...owner, actor: hostile }), /identity/);
  const s = m.start(owner), a = authenticator();
  const { trialChallenge } = m.register(s.code, a.register(s.registrationChallenge));
  const bad = a.assert(trialChallenge); bad.clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: hostile, origin: hostile })).toString('base64url');
  refused(() => m.trial(bad), /^The trial confirmation failed$/);
  assert.ok(!JSON.stringify(m.audit()).includes(hostile));
});

test('a malformed answer about the PIN discards the attempt, and its confirmation cannot be replayed (T4231)', () => {
  for (const human of [null, 'yes', { askedAgainForPin: 'true' }]) {
    const m = new EnrolmentMachine('alice', [], clock(), random), a = authenticator(), s = m.start(owner);
    const { trialChallenge } = m.register(s.code, a.register(s.registrationChallenge));
    const { trialChallenge: t2 } = m.trial(a.assert(trialChallenge));
    refused(() => m.trial(a.assert(t2), human), /did not ask again for the PIN/);
    assert.equal(m.state(), 'discarded');
    refused(() => m.trial(a.assert(t2), { askedAgainForPin: true }), /enrolment is discarded/);
  }
  const m = new EnrolmentMachine('alice', [], clock(), random), s = m.start(owner);
  refused(() => m.register(s.code, authenticator({ aaguid: 'deadbeef-0000-0000-0000-00000000c0de' }).register(s.registrationChallenge)), /not Windows Hello/);
  assert.ok(!JSON.stringify(m.audit()).includes('deadbeef'));
});
