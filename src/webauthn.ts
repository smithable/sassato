import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import { AppError, check } from './errors.js';

/** The relying party: the address people open, and the host name their passkeys belong to. */
export interface RelyingParty { origin: string; id: string }
export interface Registration { credentialId: string; clientDataJSON: string; authenticatorData: string }
export interface Assertion { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }
export interface PublicKey { spki: string; algorithm: number }

const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40, ED = 0x80;
/** ES256, and RS256 because Windows Hello may offer nothing else. */
export const ALGORITHMS = [-7, -257];
const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();

export function relyingParty(address: string): RelyingParty {
  const url = URL.parse(address);
  check(url && url.origin !== 'null' && url.pathname === '/' && !url.search && !url.hash && !url.username, '--origin takes the address people open, such as https://sassato.example.com');
  check(url.protocol === 'https:' || url.protocol === 'http:' && url.hostname === 'localhost', 'Passkeys need https, or http://localhost on this machine');
  check(!/^[\d.]+$|:/.test(url.hostname), 'Passkeys need a host name, not an IP address');
  return { origin: url.origin, id: url.hostname };
}

function decode(value: unknown, limit: number): Buffer {
  check(typeof value === 'string' && value.length <= Math.ceil(limit * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value), 'Invalid passkey response', 3);
  return Buffer.from(value, 'base64url');
}

function checkClient(raw: Buffer, type: string, challenge: string, rp: RelyingParty): void {
  let client: Record<string, unknown> | null = null;
  try { client = JSON.parse(raw.toString('utf8')); } catch { /* refused below */ }
  check(client && client.type === type && client.challenge === challenge && client.origin === rp.origin
    && client.crossOrigin !== true && client.topOrigin === undefined, 'The passkey response is for another request or address', 3);
}

/** Every use needs the person: presence alone would accept a key left in a machine. */
function checkFlags(data: Buffer, rp: RelyingParty): number {
  check(data.length >= 37 && timingSafeEqual(data.subarray(0, 32), sha256(rp.id)), 'The passkey belongs to another address', 3);
  const flags = data[32];
  check(flags & UP && flags & UV, 'The passkey did not verify the person (PIN, fingerprint or face)', 3);
  check(!(flags & BS) || flags & BE, 'Invalid passkey flags', 3);
  return flags;
}

/** The COSE key in the registration (RFC 9053), and where it ends. Integer labels, integer or byte-string values only. */
function coseKey(b: Buffer): { key: KeyObject; algorithm: number; end: number } {
  let at = 0;
  const bad = (): never => { throw new AppError('Unsupported passkey type', 3); };
  const head = (): [number, number] => {
    if (at >= b.length) bad();
    const first = b[at++], small = first & 31;
    if (small < 24) return [first >> 5, small];
    const size = small === 24 ? 1 : small === 25 ? 2 : bad();
    if (at + size > b.length) bad();
    const value = b.readUIntBE(at, size);
    at += size;
    return [first >> 5, value];
  };
  const item = (): number | Buffer => {
    const [major, value] = head();
    if (major === 0) return value;
    if (major === 1) return -1 - value;
    if (major !== 2 || at + value > b.length) return bad();
    at += value;
    return b.subarray(at - value, at);
  };
  const [major, count] = head();
  if (major !== 5 || count > 8) bad();
  const map = new Map<number, number | Buffer>();
  for (let i = 0; i < count; i++) {
    const label = item();
    if (typeof label !== 'number' || map.has(label)) return bad();
    map.set(label, item());
  }
  const bytes = (label: number): string => { const value = map.get(label); return Buffer.isBuffer(value) ? value.toString('base64url') : bad(); };
  const algorithm = map.get(3);
  try {
    if (algorithm === -7 && map.get(1) === 2 && map.get(-1) === 1)
      return { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) }, format: 'jwk' }), algorithm, end: at };
    if (algorithm === -257 && map.get(1) === 3)
      return { key: createPublicKey({ key: { kty: 'RSA', n: bytes(-1), e: bytes(-2) }, format: 'jwk' }), algorithm, end: at };
  } catch { /* refused below */ }
  return bad();
}

/** WebAuthn §7.1 without attestation: who made the authenticator is not checked. */
export function verifyRegistration(rp: RelyingParty, given: Registration, challenge: string): PublicKey & { credentialId: string; synced: boolean; signCount: number } {
  checkClient(decode(given?.clientDataJSON, 4096), 'webauthn.create', challenge, rp);
  const data = decode(given.authenticatorData, 4096), flags = checkFlags(data, rp);
  check(flags & AT && data.length > 55, 'Incomplete passkey registration', 3);
  const length = data.readUInt16BE(53), id = data.subarray(55, 55 + length);
  check(length > 0 && length <= 1023 && id.length === length && id.toString('base64url') === given.credentialId, 'Incomplete passkey registration', 3);
  const rest = data.subarray(55 + length), { key, algorithm, end } = coseKey(rest);
  check(end === rest.length || flags & ED, 'Incomplete passkey registration', 3);
  if (algorithm === -257) check((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048, 'Unsupported passkey type', 3);
  return { credentialId: given.credentialId, spki: key.export({ type: 'spki', format: 'der' }).toString('base64'), algorithm, synced: !!(flags & BE), signCount: data.readUInt32BE(33) };
}

/** WebAuthn §7.2. */
export function verifyAssertion(rp: RelyingParty, given: Assertion, challenge: string, key: PublicKey): { synced: boolean; signCount: number } {
  const client = decode(given?.clientDataJSON, 4096), data = decode(given.authenticatorData, 4096), signature = decode(given.signature, 1024);
  checkClient(client, 'webauthn.get', challenge, rp);
  const flags = checkFlags(data, rp);
  check(data.length === 37 || flags & ED, 'Invalid passkey response', 3);
  const publicKey = createPublicKey({ key: Buffer.from(key.spki, 'base64'), type: 'spki', format: 'der' });
  check(publicKey.asymmetricKeyType === (key.algorithm === -7 ? 'ec' : 'rsa') && verify('sha256', Buffer.concat([data, sha256(client)]), publicKey, signature), 'The passkey signature is not valid', 3);
  return { synced: !!(flags & BE), signCount: data.readUInt32BE(33) };
}
