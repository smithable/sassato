// How a role signs what it does while the server is away. The key pair comes from its API key: the machine derives the
// private half each time, and the server keeps the public half alone, so nobody who reads the server's files can sign.
import { createHmac, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/** For each temporary number in a command: who made that thing, in which command, and as the how-manyeth of its letter there. */
export type Made = Record<string, [role: string, request: string, place: number]>;
/** One command as it was given, which is what the role signs. */
export interface Offline { id: string; role: string; at: string; argv: string[]; files: Record<string, string>; made: Made }

/** PKCS #8 for an Ed25519 key whose 32 bytes follow. */
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateKey = (secret: string): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8, createHmac('sha256', secret).update('sassato-offline-key-v1').digest()]), format: 'der', type: 'pkcs8' });
const content = ({ id, role, at, argv, files, made }: Offline): Buffer => Buffer.from(JSON.stringify(['sassato-offline-v1', id, role, at, argv, files, made]));

export const verifierOf = (secret: string): string => createPublicKey(privateKey(secret)).export({ format: 'der', type: 'spki' }).toString('base64');
export const signOffline = (secret: string, what: Offline): string => sign(null, content(what), privateKey(secret)).toString('base64');
export function signedOffline(verifier: string, what: Offline, signature: string): boolean {
  return verify(null, content(what), { key: Buffer.from(verifier, 'base64'), format: 'der', type: 'spki' }, Buffer.from(signature, 'base64'));
}
