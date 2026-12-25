// T4231: the decision logic for enrolling a passkey for page answers (T3740's design verdict and its 2026-12-16 addendum),
// as an isolated state machine. Nothing here reads or writes the database, a key store, the command line or HTTP: a caller
// gives it a clock and a source of random bytes, and it says what may happen. Writes stay off: a key that passes every
// step is returned as one that *would* be enrolled, never stored. Synthetic keys only until a human decides enrolment.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import { answerOrigin, verifyAnswerAssertion, type AnswerAssertion, type AnswerCredential } from './page-answer-proof.js';

/** An enrolment code works once and for this long. */
export const ENROLMENT_TTL_MS = 5 * 60_000;

/**
 * Windows Hello's authenticator identifiers (AAGUIDs), and only those. Source: the community list
 * passkeydeveloper/passkey-authenticator-aaguids, file aaguid.json, commit 22c5ac904d55fcc865192805042591748ba3a62c
 * (2026-10-20), entries named "Windows Hello", read on 2026-12-18. Checked against that file, not written from memory.
 */
export const WINDOWS_HELLO_AAGUIDS: readonly string[] = Object.freeze([
  '08987058-cadc-4b81-b6e1-30de50dcbe96',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2',
]);
/** Named so that its refusal says what it is (same source): a password manager does not hold a device-bound key. */
const ONE_PASSWORD = 'bada5566-a7aa-401f-bd96-45619a55120d';
const ZERO = '00000000-0000-0000-0000-000000000000';

const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40, ED = 0x80;
const rpHash = createHash('sha256').update('localhost').digest();

export interface Clock { now(): number }
export type Random = (bytes: number) => Buffer;

/** What a refusal says. It carries no secret: no code, challenge, key or signature. */
export class EnrolmentRefused extends Error { constructor(message: string) { super(message); this.name = 'EnrolmentRefused'; } }

/** Who asks, and how: the caller reads these facts; the machine decides on them. */
export interface StartRequest {
  /** The role the request comes as. Enrolment is the human's own act: anyone else is the wrong identity. */
  actor: string;
  /** A controlling terminal of the human's own. */
  terminal: boolean;
  /** The request came through a relay session. */
  relayed: boolean;
  /** The request carried --approved-by-human. Refused: no one approves this for the human. */
  approvedByHuman: boolean;
}

/** A browser's registration response, reduced to what the policy needs. The public key is the SPKI form (getPublicKey()). */
export interface Registration {
  credentialId: string; clientDataJSON: string; authenticatorData: string; publicKey: string;
  /** authenticatorAttachment as the browser reports it. */
  attachment: string;
}

export interface AuditEntry { at: string; step: string; outcome: 'ok' | 'refused'; reason?: string; credential?: string; aaguid?: string; keys: number }

type State = 'awaiting-existing' | 'awaiting-registration' | 'trial-1' | 'trial-2' | 'confirmed' | 'discarded' | 'cancelled' | 'expired';
interface Session {
  id: string; codeHash: Buffer; expiresAt: number; state: State;
  existingChallenge?: string; registrationChallenge: string; trialChallenge?: string;
  candidate?: AnswerCredential; aaguid?: string;
}

/** What two good trials give: the key that would be enrolled. Writes are off, so nothing is stored. */
export interface WouldEnrol { human: string; credential: AnswerCredential; aaguid: string; stored: false; reason: string }

const fingerprint = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 12);
const sha = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();

function decode(value: unknown, limit: number, what: string): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(limit * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) throw new EnrolmentRefused(`Invalid ${what} encoding`);
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length > limit || decoded.toString('base64url') !== value) throw new EnrolmentRefused(`Invalid ${what} encoding`);
  return decoded;
}
/**
 * The credential's COSE key (RFC 9053 §7.1.1, EC2), strictly: a map of exactly kty 2, alg -7 (ES256), crv 1 (P-256), and
 * 32-byte x and y, in shortest encodings, and nothing after it. Returns the key as a public KeyObject.
 */
function coseKey(b: Buffer): KeyObject {
  let at = 0;
  const bad = (): never => { throw new EnrolmentRefused('The credential key is not an ES256 COSE key'); };
  const int = (): number => {
    const head = b[at++];
    if (head === undefined) bad();
    if (head <= 0x17) return head;
    if (head >= 0x20 && head <= 0x37) return -1 - (head - 0x20);
    if (head === 0x38) { const v = b[at++]; if (v === undefined || v < 0x18) bad(); return -1 - v; }
    return bad();
  };
  if (b[at++] !== 0xa5) bad();
  const map = new Map<number, number | Buffer>();
  for (let i = 0; i < 5; i += 1) {
    const key = int();
    if (map.has(key)) bad();
    if (key === -2 || key === -3) {
      if (b[at] !== 0x58 || b[at + 1] !== 32 || at + 34 > b.length) bad();
      map.set(key, b.subarray(at + 2, at + 34)); at += 34;
    } else map.set(key, int());
  }
  if (at !== b.length || map.get(1) !== 2 || map.get(3) !== -7 || map.get(-1) !== 1 || !Buffer.isBuffer(map.get(-2)) || !Buffer.isBuffer(map.get(-3))) bad();
  try {
    return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: (map.get(-2) as Buffer).toString('base64url'), y: (map.get(-3) as Buffer).toString('base64url') }, format: 'jwk' });
  } catch { return bad(); }
}

const uuid = (b: Buffer): string => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

/** The registration's own checks: client data, the relying party, flags, the authenticator and the key. */
export function checkRegistration(r: Registration, challenge: string, human: string): { credential: AnswerCredential; aaguid: string } {
  if (!r || typeof r !== 'object') throw new EnrolmentRefused('No registration');
  if (r.attachment !== 'platform') throw new EnrolmentRefused('Only a key held by this computer (platform attachment) is accepted');
  const client = decode(r.clientDataJSON, 4096, 'client data');
  let fields: Record<string, unknown>;
  try { fields = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(client)); } catch { throw new EnrolmentRefused('Invalid client data'); }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new EnrolmentRefused('Invalid client data');
  if (fields.type !== 'webauthn.create' || fields.origin !== answerOrigin || fields.challenge !== challenge
    || (fields.crossOrigin !== undefined && fields.crossOrigin !== false) || fields.topOrigin !== undefined)
    throw new EnrolmentRefused('Registration does not match the challenge and origin');
  const data = decode(r.authenticatorData, 1024, 'authenticator data');
  if (data.length < 55 || !timingSafeEqual(data.subarray(0, 32), rpHash)) throw new EnrolmentRefused('Registration is not for localhost');
  const flags = data[32];
  if (!(flags & UP) || !(flags & UV)) throw new EnrolmentRefused('Registration lacks user presence and verification');
  // A synced (backup-eligible or backed-up) key is refused: the key must stay on this device.
  if (flags & (BE | BS)) throw new EnrolmentRefused('A synced key is refused: the key must be bound to this device');
  if (!(flags & AT) || (flags & ED)) throw new EnrolmentRefused('Registration has no attested credential data, or has extensions');
  // Nothing else: the reserved bits are refused, as the assertion profile refuses them.
  if (flags !== (UP | UV | AT)) throw new EnrolmentRefused('Registration flags are not exactly user present, verified and attested');
  const aaguid = uuid(data.subarray(37, 53));
  if (aaguid === ZERO) throw new EnrolmentRefused('An authenticator that does not name itself (all-zero AAGUID) is refused');
  if (aaguid === ONE_PASSWORD) throw new EnrolmentRefused('1Password is refused: only a key held by Windows Hello is accepted');
  if (!WINDOWS_HELLO_AAGUIDS.includes(aaguid)) throw new EnrolmentRefused('The authenticator is not Windows Hello');
  const length = data.readUInt16BE(53), id = data.subarray(55, 55 + length);
  if (!length || id.length !== length || data.length <= 55 + length) throw new EnrolmentRefused('Registration credential data is incomplete');
  if (id.toString('base64url') !== r.credentialId) throw new EnrolmentRefused('Registration names another credential');
  // The key is the one the authenticator signed into its data; the browser's copy must be the same key.
  const publicKey = coseKey(data.subarray(55 + length));
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  if (!spki.equals(decode(r.publicKey, 512, 'public key'))) throw new EnrolmentRefused('The public key differs from the one in the authenticator data');
  return { credential: { id: r.credentialId, human, publicKey, authenticator: 'synthetic-windows-hello', deviceBound: true }, aaguid };
}

/**
 * One human's enrolment, in memory. Start it in the human's own terminal; a second key first needs the first key's
 * confirmation; register once with the one-time code; then two trial confirmations with nothing saved, the second of which
 * the human says asked again for the PIN. Any failure discards the attempt. The audit has no secrets.
 */
export class EnrolmentMachine {
  private session?: Session;
  private readonly log: AuditEntry[] = [];
  constructor(private readonly human: string, private readonly existing: readonly AnswerCredential[], private readonly clock: Clock, private readonly random: Random = randomBytes) {}

  audit(): AuditEntry[] { return this.log.map((e) => ({ ...e })); }
  state(): State | 'none' { return this.session?.state ?? 'none'; }

  private note(step: string, outcome: 'ok' | 'refused', more: Partial<AuditEntry> = {}): void {
    this.log.push({ at: new Date(this.clock.now()).toISOString(), step, outcome, keys: this.existing.filter((c) => c.human === this.human).length, ...more });
  }
  private refuse(step: string, reason: string, discard = true): never {
    if (discard && this.session && !['confirmed', 'cancelled', 'expired'].includes(this.session.state)) this.session.state = 'discarded';
    this.note(step, 'refused', { reason });
    throw new EnrolmentRefused(reason);
  }
  private token(): string { return this.random(32).toString('base64url'); }
  /** The open session, still in time; an expired one is closed here. */
  private open(step: string, want: State[]): Session {
    const s = this.session;
    // A call out of its order (a replay, a step skipped) ends an attempt still open.
    if (!s || !want.includes(s.state)) this.refuse(step, s ? `The enrolment is ${s.state}` : 'No enrolment was started');
    if (this.clock.now() >= s.expiresAt) { s.state = 'expired'; this.refuse(step, 'The enrolment code expired', false); }
    return s;
  }

  /** Returns the one-time code (shown once to the human) and the first challenge to sign. */
  start(request: StartRequest): { id: string; code: string; expiresAt: string; existingChallenge?: string; registrationChallenge?: string } {
    if (!request || typeof request.terminal !== 'boolean' || typeof request.relayed !== 'boolean' || typeof request.approvedByHuman !== 'boolean' || typeof request.actor !== 'string')
      this.refuse('start', 'The start request is not well formed', false);
    if (!request.terminal) this.refuse('start', 'Enrolment starts only in the human\'s own terminal', false);
    if (request.relayed) this.refuse('start', 'Enrolment is refused through a relay', false);
    if (request.approvedByHuman) this.refuse('start', 'Enrolment is refused with --approved-by-human: it is the human\'s own act', false);
    if (request.actor !== this.human) this.refuse('start', 'Enrolment is refused for any identity but the human\'s own', false);
    // A new start ends an attempt still open: only one code works at a time.
    if (this.session && ['awaiting-existing', 'awaiting-registration', 'trial-1', 'trial-2'].includes(this.session.state)) { this.session.state = 'cancelled'; this.note('start', 'ok', { reason: 'an earlier attempt was cancelled' }); }
    const code = this.token(), mine = this.existing.filter((c) => c.human === this.human);
    const s: Session = { id: fingerprint(this.token()), codeHash: sha(code), expiresAt: this.clock.now() + ENROLMENT_TTL_MS,
      state: mine.length ? 'awaiting-existing' : 'awaiting-registration', registrationChallenge: this.token(), ...(mine.length ? { existingChallenge: this.token() } : {}) };
    this.session = s;
    this.note('start', 'ok');
    return { id: s.id, code, expiresAt: new Date(s.expiresAt).toISOString(), ...(s.existingChallenge ? { existingChallenge: s.existingChallenge } : { registrationChallenge: s.registrationChallenge }) };
  }

  /** A second key: the human confirms with a key already enrolled. Once. */
  confirmExisting(assertion: AnswerAssertion): { registrationChallenge: string } {
    const s = this.open('confirm-existing', ['awaiting-existing']);
    const key = this.existing.find((c) => c.human === this.human && c.id === assertion?.credentialId);
    if (!key) this.refuse('confirm-existing', 'The confirmation is not made with a key of this human');
    try { verifyAnswerAssertion(assertion, key, s.existingChallenge!); } catch { this.refuse('confirm-existing', 'The existing key did not confirm'); }
    s.state = 'awaiting-registration'; s.existingChallenge = undefined;
    this.note('confirm-existing', 'ok', { credential: fingerprint(key.id) });
    return { registrationChallenge: s.registrationChallenge };
  }

  /** The registration, with the one-time code. Returns the first trial's challenge. */
  register(code: string, registration: Registration): { trialChallenge: string } {
    const s = this.open('register', ['awaiting-registration']);
    if (typeof code !== 'string' || !timingSafeEqual(sha(code), s.codeHash)) this.refuse('register', 'The enrolment code is wrong');
    let checked: { credential: AnswerCredential; aaguid: string };
    try { checked = checkRegistration(registration, s.registrationChallenge, this.human); }
    catch (error) { this.refuse('register', error instanceof EnrolmentRefused ? error.message : 'Invalid registration'); }
    if (this.existing.some((c) => c.id === checked.credential.id)) this.refuse('register', 'That key is enrolled already');
    // The code is spent: a second registration with it is refused.
    s.codeHash = sha(this.token()); s.candidate = checked.credential; s.aaguid = checked.aaguid; s.state = 'trial-1'; s.trialChallenge = this.token();
    this.note('register', 'ok', { credential: fingerprint(checked.credential.id), aaguid: checked.aaguid });
    return { trialChallenge: s.trialChallenge };
  }

  /**
   * A trial confirmation, nothing saved. The second needs the human's own word that Windows Hello asked again for the
   * PIN: the user-verification flag alone does not show a fresh prompt.
   */
  trial(assertion: AnswerAssertion, human: { askedAgainForPin?: boolean } = {}): { trialChallenge: string } | WouldEnrol {
    const s = this.open('trial', ['trial-1', 'trial-2']), step = s.state;
    try { verifyAnswerAssertion(assertion, s.candidate!, s.trialChallenge!); }
    catch { this.refuse(step, 'The trial confirmation failed'); }
    if (step === 'trial-1') {
      s.state = 'trial-2'; s.trialChallenge = this.token();
      this.note(step, 'ok', { credential: fingerprint(s.candidate!.id) });
      return { trialChallenge: s.trialChallenge };
    }
    if (human?.askedAgainForPin !== true) this.refuse(step, 'The second confirmation did not ask again for the PIN: the key is not enrolled');
    s.state = 'confirmed'; s.trialChallenge = undefined;
    this.note(step, 'ok', { credential: fingerprint(s.candidate!.id), reason: 'would enrol; writes are off' });
    return { human: this.human, credential: s.candidate!, aaguid: s.aaguid!, stored: false, reason: 'Writes are off: nothing is stored until the human decides enrolment and turns writes on' };
  }

  cancel(): void {
    const s = this.session;
    if (!s || !['awaiting-existing', 'awaiting-registration', 'trial-1', 'trial-2'].includes(s.state)) this.refuse('cancel', 'Nothing to cancel', false);
    s.state = 'cancelled';
    this.note('cancel', 'ok');
  }
}
