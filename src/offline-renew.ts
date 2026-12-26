// Fetches the machine's copy of the workspace, or what changed in it. Started by commands, which do not wait for it.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acceptCopy, copyAge, copyIn, dropCopy, locked, markOf, type Copy } from './offline-client.js';
import { apiKey, copyFolder, serverAddress } from './server-client.js';
import { PIECE } from './workspace-copy.js';

/** Changes come in bursts: one fetch for all of them. */
const APART_MS = Number(process.env.SASSATO_TEST_COPY_APART ?? 20_000);
const env = process.env, url = serverAddress(env.SASSATO_SERVER!), folder = copyFolder(url, env)!, mark = markOf(folder);

/** Reads the answer as blocks: four bytes of length, then the content. */
async function* blocks(stream: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const part of stream) {
    rest = rest.length ? Buffer.concat([rest, part]) : part;
    while (rest.length >= 4 && rest.length >= 4 + rest.readUInt32BE()) { const size = rest.readUInt32BE(); yield rest.subarray(4, 4 + size); rest = rest.subarray(4 + size); }
  }
  if (rest.length) throw new Error('The answer was cut off');
}

async function renew(): Promise<void> {
  // Opened at once: another fetch may publish its copy and remove this one meanwhile.
  let before = copyIn(folder), old: number | undefined;
  try { if (before) old = openSync(join(folder, before.file), 'r'); } catch { before = undefined; }
  const body = JSON.stringify({ have: before?.pieces ?? [] }), file = join(folder, `copy.db.${process.pid}.part`);
  const answer = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http)(new URL('/api/v1/copy', url), { method: 'POST', agent: false,
      headers: { Authorization: `Bearer ${apiKey(env)}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, resolve);
    req.setTimeout(120_000, () => req.destroy());
    req.on('error', reject);
    req.end(body);
  });
  if (answer.statusCode === 403) { answer.resume(); await dropCopy(folder); return; }
  if (answer.statusCode !== 200) { answer.resume(); return; }
  let copy: Copy | undefined, missing: string[] = [], out: number | undefined;
  const places = new Map<string, number[]>(), buffer = Buffer.alloc(PIECE);
  try {
    for await (const block of blocks(answer)) {
      if (copy) {
        const piece = gunzipSync(block, { maxOutputLength: PIECE });
        for (const place of places.get(missing.shift()!) ?? []) writeSync(out!, piece, 0, piece.length, place * PIECE);
        continue;
      }
      copy = JSON.parse(block.toString()) as Copy;
      copy.pieces.forEach((hash, i) => places.set(hash, [...places.get(hash) ?? [], i]));
      const had = new Map((before?.pieces ?? []).map((hash, i) => [hash, i]));
      missing = [...places.keys()].filter((hash) => !had.has(hash));
      writeFileSync(file, '', { mode: 0o600 });
      out = openSync(file, 'r+');
      for (const [hash, at] of places) if (had.has(hash)) for (const place of at) {
        const n = readSync(old!, buffer, 0, PIECE, had.get(hash)! * PIECE);
        writeSync(out, buffer, 0, n, place * PIECE);
      }
    }
    if (!copy || missing.length) throw new Error('The answer was cut off');
    const { ftruncateSync } = await import('node:fs'), whole = createHash('sha256');
    ftruncateSync(out!, copy.size);
    for (let at = 0; at < copy.size;) { const n = readSync(out!, buffer, 0, PIECE, at); if (!n) break; whole.update(buffer.subarray(0, n)); at += n; }
    if (whole.digest('hex') !== copy.sha256) throw new Error('The copy is damaged');
    fsyncSync(out!);
    await locked(folder, () => acceptCopy(folder, copy!, file));
  } finally { for (const fd of [out, old]) if (fd !== undefined) closeSync(fd); rmSync(file, { force: true }); }
}

mkdirSync(folder, { recursive: true, mode: 0o700 });
writeFileSync(mark, '', { mode: 0o600 });
try {
  const pause = APART_MS - copyAge(folder);
  if (pause > 0) await new Promise((resolve) => { setTimeout(resolve, Math.min(pause, APART_MS)); });
  // Removed first: a change made from here on asks for another fetch.
  rmSync(mark, { force: true });
  if (!existsSync(join(folder, 'offline.json'))) await renew();
} catch (error) { console.error(`sassato: no new copy: ${(error as Error).message}`); process.exitCode = 1; } finally { rmSync(mark, { force: true }); }
