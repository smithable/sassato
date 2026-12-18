// T4252. No transport or viewer wiring. The fixture supplies the trusted loopback
// endpoint and authorized GET context. Only the POST envelope crosses this boundary.
import { createHash, randomBytes } from 'node:crypto';
import { AppError } from '../../dist/errors.js';
import { answerOrigin } from '../../dist/page-answer-proof.js';

const limit = 256 * 1024;
const root = '/questions/save';
const digest = value => createHash('sha256').update(value).digest('base64url');
const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const response = (status, state, extra = {}) => ({
  status, body: { state, ...extra },
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'" },
});
const invalid = () => response(400, 'invalid');
const unknown = () => response(503, 'unknown');
const split = () => response(413, 'split', { message: 'Split the answers into smaller groups.' });

function headers(raw) {
  if (!Array.isArray(raw) || raw.length % 2) return;
  const h = new Map();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i], value = raw[i + 1];
    if (typeof name !== 'string' || !/^[a-zA-Z0-9-]+$/.test(name) ||
        typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return;
    const key = name.toLowerCase();
    if (h.has(key) || /^(forwarded$|x-forwarded-|x-real-ip$|content-encoding$|trailer$|upgrade$)/.test(key)) return;
    h.set(key, value);
  }
  if (h.get('host') !== 'localhost:8300' || h.get('origin') !== answerOrigin ||
      h.get('content-type') !== 'application/json' || h.get('sec-fetch-site') !== 'same-origin' ||
      !opaque(h.get('x-questions-page'))) return;
  const length = h.get('content-length');
  if (h.has('transfer-encoding')) {
    if (length !== undefined || h.get('transfer-encoding') !== 'chunked') return;
  } else if (length === undefined || !/^(0|[1-9][0-9]*)$/.test(length)) return;
  return { capability: h.get('x-questions-page'), length: Number(length) };
}

function strictJSON(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // In valid JSON each colon outside a string introduces exactly one member.
  // JSON.parse collapses duplicate names (including escaped aliases), so count
  // surviving members and compare, without implementing a second JSON grammar.
  let members = 0;
  const value = JSON.parse(text, (_, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) members += Object.keys(v).length;
    if (typeof v === 'string' && !v.isWellFormed()) throw Error();
    return v;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members--;
  }
  if (members !== 0) throw Error();
  return value;
}

function fields(v, required, optional = []) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}
function inputs(items) {
  return Array.isArray(items) && items.length > 0 && items.length <= 20 && items.every(i =>
    fields(i, ['question'], ['choice', 'notes', 'commandTick']) && typeof i.question === 'string' &&
    /^H[1-9][0-9]{0,11}$/.test(i.question) && (i.choice === undefined || Number.isSafeInteger(i.choice)) &&
    (i.notes === undefined || typeof i.notes === 'string') && (i.commandTick === undefined || typeof i.commandTick === 'boolean'));
}
function signed(a) {
  const keys = ['credentialId', 'clientDataJSON', 'authenticatorData', 'signature'];
  if (!fields(a, keys) || !keys.every(k => typeof a[k] === 'string') || a.clientDataJSON.length > 5462) return false;
  try { strictJSON(Buffer.from(a.clientDataJSON, 'base64url')); return true; }
  catch { return false; }
}

export function saveRequest(method, target, raw, chunks, service) {
  if (method !== 'POST' || ![root, root + '/begin', root + '/check'].includes(target)) return response(404, 'unavailable');
  const h = headers(raw);
  if (!h) return invalid();
  let batch;
  try {
    batch = service.page(h.capability, target === root + '/check');
    if (!batch) return response(403, 'unavailable');
    if (batch === 'limited') return response(429, 'limited');
  } catch { return unknown(); }
  if (h.length > limit) return split();
  let data, size = 0;
  try {
    const parts = [];
    for (const chunk of chunks) {
      if (!Buffer.isBuffer(chunk)) return invalid();
      size += chunk.length;
      if (size > limit) return split();
      if (chunk.length) parts.push(chunk);
    }
    if (Number.isFinite(h.length) && size !== h.length) return invalid();
    data = strictJSON(Buffer.concat(parts, size));
  } catch { return invalid(); }
  try {
    if (target === root + '/begin') {
      if (!fields(data, ['inputs'])) return invalid();
      // Leave space to resubmit the same JSON plus the handle and bounded assertion.
      if (size > limit - 8192 || (Array.isArray(data.inputs) && data.inputs.length > 20)) return split();
      if (!inputs(data.inputs)) return invalid();
      const { challenge, display, expires, credentialId } = batch.begin(data.inputs);
      return response(200, 'review', { handle: challenge, display, expires,
        publicKey: { challenge, rpId: 'localhost', userVerification: 'required',
          allowCredentials: [{ type: 'public-key', id: credentialId }] } });
    }
    if (!opaque(data?.handle)) return invalid();
    const handle = data.handle;
    if (target === root + '/check') {
      if (!fields(data, ['handle'])) return invalid();
      const result = batch.check(handle);
      if (result?.proof) return response(200, 'committed');
      return response(200, result === 'closed' ? 'uncommitted' : result);
    }
    if (!fields(data, ['handle', 'inputs', 'assertion']) || !inputs(data.inputs) || !signed(data.assertion)) {
      batch.refuse(handle);
    }
    batch.save(handle, data.inputs, data.assertion);
    return response(200, 'committed');
  } catch (e) {
    if (!(e instanceof AppError)) return unknown();
    if (target === root) {
      // A duplicate or missing handle is never evidence that a previous Save failed.
      try {
        const result = batch.check(data.handle);
        if (result?.proof) return response(200, 'committed');
        if (result !== 'closed') return unknown();
      } catch { return unknown(); }
    }
    return response(409, 'refused');
  }
}

// Synthetic dependencies only. A capability is page routing, never authentication.
// Recreate this service after a restart. Only digests survive on disk.
export function fixtureService(db, admin, subject = 'alice', endpoint = { address: '127.0.0.1', port: 8300 }) {
  const s = admin.s, workspace = s.ws;
  function inScope() {
    return endpoint.address === '127.0.0.1' && endpoint.port === 8300 &&
      s.workspace === 'fiction' && s.ws === workspace;
  }
  s.db.exec(`CREATE TABLE IF NOT EXISTS fixture_pages(digest TEXT PRIMARY KEY,ws INTEGER,human TEXT);
    CREATE TABLE IF NOT EXISTS fixture_rate(ws INTEGER,human TEXT,checking INTEGER,start INTEGER,n INTEGER,
      PRIMARY KEY(ws,human,checking))`);
  const pages = new Map();
  return {
    authorizedGet() {
      if (!inScope()) return;
      const token = randomBytes(32).toString('base64url');
      s.run('INSERT INTO fixture_pages VALUES(?,?,?)', digest(token), s.ws, subject);
      return token;
    },
    page(token, checking) {
      if (!inScope()) return false;
      const id = digest(token);
      const allowed = s.tx(() => {
        if (!s.get('SELECT 1 FROM fixture_pages WHERE digest=? AND ws=? AND human=?', id, s.ws, subject)) return false;
        const now = db.observe(s);
        // Illustrative fixed window per human across tabs. Keep Check independent.
        const bucket = s.get('SELECT * FROM fixture_rate WHERE ws=? AND human=? AND checking=?', s.ws, subject, +checking);
        if (!bucket || now >= bucket.start + 60000) {
          s.run('INSERT OR REPLACE INTO fixture_rate VALUES(?,?,?,?,1)', s.ws, subject, +checking, now);
        } else {
          if (bucket.n >= 96) return 'limited';
          s.run('UPDATE fixture_rate SET n=n+1 WHERE ws=? AND human=? AND checking=?', s.ws, subject, +checking);
        }
        return true;
      });
      if (allowed !== true) return allowed;
      if (!pages.has(id)) pages.set(id, db.connect(token, subject));
      return pages.get(id);
    },
  };
}
