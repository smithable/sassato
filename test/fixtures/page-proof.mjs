import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { answerOrigin } from '../../dist/page-answer-proof.js';

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const credential = { id: 'synthetic-credential', human: 'alice', publicKey: keys.publicKey,
  authenticator: 'synthetic-windows-hello', deviceBound: true };

export function assertion(challenge, overrides = {}) {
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
