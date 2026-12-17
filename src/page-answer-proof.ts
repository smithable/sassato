import { createHash, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

export const answerOrigin = 'http://localhost:8300';
const rpHash = sha256('localhost');

export interface AnswerAssertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

// Supplied by trusted synthetic setup. No enrollment or credential selection is exposed here.
export interface AnswerCredential {
  id: string;
  human: string;
  publicKey: KeyObject;
  authenticator: 'synthetic-windows-hello';
  deviceBound: boolean;
}

function sha256(value: string | Buffer): Buffer {
  return createHash('sha256').update(value).digest();
}

function decode(value: string, limit: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(limit * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid answer assertion encoding');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length > limit || decoded.toString('base64url') !== value) throw new Error('Invalid answer assertion encoding');
  return decoded;
}

/** W3C WebAuthn §7.2, limited to ES256 assertions without extensions for the synthetic phase. */
export function verifyAnswerAssertion(assertion: AnswerAssertion, credential: AnswerCredential, challenge: string): void {
  if (assertion.credentialId !== credential.id || credential.authenticator !== 'synthetic-windows-hello' ||
    !credential.deviceBound || credential.publicKey.type !== 'public' ||
    credential.publicKey.asymmetricKeyType !== 'ec' || credential.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Answer credential is not accepted');
  }
  const client = decode(assertion.clientDataJSON, 4096);
  const data = decode(assertion.authenticatorData, 37);
  const signature = decode(assertion.signature, 80);
  const fields: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(client));
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Invalid answer client data');
  const { type, origin, crossOrigin, topOrigin, challenge: signedChallenge } = fields as Record<string, unknown>;
  if (type !== 'webauthn.get' || origin !== answerOrigin || signedChallenge !== challenge ||
    (crossOrigin !== undefined && crossOrigin !== false) || topOrigin !== undefined) {
    throw new Error('Answer assertion does not match the challenge and origin');
  }
  // The only flags permitted are user present and verified. Backup eligibility, backup state,
  // attested credential data and extension data are outside this assertion profile.
  if (data.length !== 37 || data[32] !== 0x05 || !timingSafeEqual(data.subarray(0, 32), rpHash)) {
    throw new Error('Answer assertion lacks the required device and user verification');
  }
  if (!verify('sha256', Buffer.concat([data, sha256(client)]), credential.publicKey, signature)) {
    throw new Error('Invalid answer assertion signature');
  }
}
