// The snapshot folder, encrypted, in S3. Only what is not there yet is sent, and S3 sees neither content nor piece names.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AppError, check } from './errors.js';
import { bucketFrom, get, put, remove, S3Error, type Bucket } from './s3.js';
import type { Row } from './storage.js';

const AT_ONCE = 8;
interface Keys { content: Buffer; names: Buffer }

export function makeBackupKey(file: string): Row {
  const path = resolve(file);
  check(!existsSync(path), 'That file exists; a new key would make older backups unreadable', 4);
  writeFileSync(path, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  return { path, warning: 'Keep a copy of this key away from the server, in a password manager for example. Without it the backups in S3 cannot be read.' };
}
function keysFrom(file: string): Keys {
  check((statSync(file, { throwIfNoEntry: false })?.mode ?? 0o777) % 0o100 === 0, 'The backup key must be a file that only its owner can read (chmod 600)', 3);
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  check(key.length === 32, 'That is not a backup key; make one with sassato snapshot key FILE');
  const derived = (use: string): Buffer => Buffer.from(hkdfSync('sha256', key, '', `sassato-backup-${use}`, 32));
  return { content: derived('content'), names: derived('names') };
}
/** The name is part of what is sealed: one object cannot be put in another's place. */
function seal(keys: Keys, name: string, content: Buffer): Buffer {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keys.content, nonce).setAAD(Buffer.from(name));
  return Buffer.concat([nonce, cipher.update(content), cipher.final(), cipher.getAuthTag()]);
}
function unseal(keys: Keys, name: string, sealed: Buffer): Buffer {
  try {
    const cipher = createDecipheriv('aes-256-gcm', keys.content, sealed.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(sealed.subarray(-16));
    return Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]);
  } catch { throw new AppError('A backup object does not fit this key, or was changed', 1); }
}
const pieceName = (keys: Keys, hash: string): string => `pieces/${createHmac('sha256', keys.names).update(hash).digest('hex')}`;
async function each<T>(items: T[], act: (item: T) => Promise<void>): Promise<void> {
  const left = [...items], failed: unknown[] = [];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    // After a failure nothing new starts, and what is under way ends before the caller hears of it.
    try { for (let item = left.pop(); item !== undefined; item = left.pop()) await act(item); } catch (error) { failed.push(error); left.length = 0; }
  }));
  if (failed.length) throw failed[0];
}

interface Sent { address: string; pieces: string[]; snapshots: string[]; keeps?: boolean }
const local = (folder: string): { pieces: string[]; snapshots: string[] } => ({
  pieces: readdirSync(join(folder, 'pieces')).flatMap((group) => readdirSync(join(folder, 'pieces', group)).filter((file) => /^[0-9a-f]{64}\.gz$/.test(file)).map((file) => file.slice(0, 64))),
  snapshots: readdirSync(join(folder, 'snapshots')).filter((file) => file.endsWith('.json')).sort(),
});

/** Runs after a snapshot, in the same process, so that nothing is pruned meanwhile. */
export async function sendOffsite(target: string, address: string, keyFile: string, bucket: Bucket = bucketFrom(address)): Promise<Row> {
  const folder = resolve(target), keys = keysFrom(keyFile), list = join(folder, 'offsite.json'), here = local(folder);
  const known = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) as Sent : undefined, before: Sent = known?.address === address ? known : { address, pieces: [], snapshots: [] };
  const pieces = new Set(before.pieces), snapshots = new Set(before.snapshots);
  let bytes = 0, count = 0, keeps = before.keeps;
  const save = (): void => { writeFileSync(`${list}.part`, JSON.stringify({ address, pieces: [...pieces], snapshots: [...snapshots], keeps } satisfies Sent), { mode: 0o600 }); renameSync(`${list}.part`, list); };
  try {
    await each(here.pieces.filter((hash) => !pieces.has(hash)), async (hash) => {
      const name = pieceName(keys, hash), body = seal(keys, name, readFileSync(join(folder, 'pieces', hash.slice(0, 2), `${hash}.gz`)));
      await put(bucket, name, body);
      pieces.add(hash); bytes += body.length;
      if (++count % 500 === 0) save();
    });
    // A snapshot is listed only once all of its pieces are there, and named the latest only after that.
    const fresh = here.snapshots.filter((file) => !snapshots.has(file));
    for (const file of fresh) { await put(bucket, `snapshots/${file}`, seal(keys, `snapshots/${file}`, readFileSync(join(folder, 'snapshots', file)))); snapshots.add(file); }
    if (fresh.length) await put(bucket, 'latest', seal(keys, 'latest', Buffer.from(here.snapshots.at(-1)!)));
    const goneSnapshots = [...snapshots].filter((file) => !here.snapshots.includes(file)), kept = new Set(here.pieces), gonePieces = [...pieces].filter((hash) => !kept.has(hash));
    if (!keeps) try {
      await each(goneSnapshots, async (file) => { await remove(bucket, `snapshots/${file}`); snapshots.delete(file); });
      await each(gonePieces, async (hash) => { await remove(bucket, pieceName(keys, hash)); pieces.delete(hash); });
    } catch (error) {
      // A login that may only add is a fair choice: then nobody on the server can destroy the backups.
      if (!(error instanceof S3Error && error.status === 403)) throw error;
      keeps = true;
    }
  } finally { save(); }
  return { pieces: count, bytes };
}

/** Makes a snapshot folder from S3 again, holding one snapshot. */
export async function fetchOffsite(address: string, target: string, keyFile: string, name?: string, bucket: Bucket = bucketFrom(address)): Promise<Row> {
  const folder = resolve(target), keys = keysFrom(keyFile);
  check(!existsSync(folder), 'Give a new folder; nothing is overwritten', 4);
  check(name === undefined || /^[\w.-]+$/.test(name), 'Give a snapshot ID');
  const fetched = async (key: string): Promise<Buffer> => {
    try { return unseal(keys, key, await get(bucket, key)); }
    catch (error) { if (error instanceof S3Error && error.status === 404) throw new AppError(`${key.startsWith('pieces/') ? 'A piece of this snapshot' : key} is not in ${address}`, 3); throw error; }
  };
  const file = name === undefined ? (await fetched('latest')).toString() : `${name}.json`;
  check(/^[\w.-]+\.json$/.test(file), 'The backup is not readable', 1);
  const manifest = await fetched(`snapshots/${file}`), hashes = new Set((JSON.parse(manifest.toString()).files as { pieces: string[] }[]).flatMap((entry) => entry.pieces));
  check([...hashes].every((hash) => /^[0-9a-f]{64}$/.test(hash)), 'The backup is not readable', 1);
  try {
    await each([...hashes], async (hash) => {
      const path = join(folder, 'pieces', hash.slice(0, 2), `${hash}.gz`), content = await fetched(pieceName(keys, hash));
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, content, { mode: 0o600 });
    });
  } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
  mkdirSync(join(folder, 'snapshots'), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, 'snapshots', file), manifest, { mode: 0o600 });
  return { id: file.slice(0, -5), folder, pieces: hashes.size };
}
