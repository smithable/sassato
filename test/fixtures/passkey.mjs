import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const sha256 = (value) => createHash('sha256').update(value).digest();
const head = (major, length) => length < 24 ? Buffer.from([major << 5 | length]) : length < 256 ? Buffer.from([major << 5 | 24, length]) : Buffer.from([major << 5 | 25, length >> 8, length & 255]);
const byteString = (value) => Buffer.concat([head(2, value.length), value]);

/** A fictional authenticator: ES256 or RS256, with the flags it is told to report. */
export function authenticator({ rsa = false, synced = false } = {}) {
  const { publicKey, privateKey } = rsa ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const id = randomBytes(20), jwk = publicKey.export({ format: 'jwk' }), part = (name) => byteString(Buffer.from(jwk[name], 'base64url'));
  const cose = rsa ? Buffer.concat([Buffer.from([0xa4, 0x01, 0x03, 0x03, 0x39, 0x01, 0x00, 0x20]), part('n'), Buffer.from([0x21]), part('e')])
    : Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), part('x'), Buffer.from([0x22]), part('y')]);
  const backup = synced ? 0x18 : 0, client = (type, challenge, origin, more) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...more }));
  let count = 0;
  const data = (rp, flags, rest = Buffer.alloc(0)) => { const counter = Buffer.alloc(4); counter.writeUInt32BE(count); return Buffer.concat([sha256(rp), Buffer.from([flags]), counter, rest]); };
  const credentialId = id.toString('base64url');
  return {
    credentialId,
    register(challenge, origin, { flags = 0x45 | backup, key = cose, type = 'webauthn.create' } = {}) {
      return { credentialId, clientDataJSON: client(type, challenge, origin).toString('base64url'),
        authenticatorData: data(new URL(origin).hostname, flags, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, key])).toString('base64url') };
    },
    assert(challenge, origin, { flags = 0x05 | backup, rp = new URL(origin).hostname, type = 'webauthn.get', advance = !synced, more } = {}) {
      if (advance) count++;
      const signed = client(type, challenge, origin, more), body = data(rp, flags);
      return { credentialId, clientDataJSON: signed.toString('base64url'), authenticatorData: body.toString('base64url'), signature: sign('sha256', Buffer.concat([body, sha256(signed)]), privateKey).toString('base64url') };
    },
  };
}
