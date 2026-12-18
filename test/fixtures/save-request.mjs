// T4252. No transport or viewer wiring. The fixture supplies the trusted loopback
// endpoint and authorized GET context. Only the POST envelope crosses this boundary.
import { createHash, randomBytes } from 'node:crypto';
import { InvisibleReviewText } from '../../dist/tasks.js';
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

// Only these public codes cross the boundary. All other errors stay generic.
function refusal(error, items) {
  if (error instanceof InvisibleReviewText && /^H[1-9][0-9]{0,11}$/.test(error.questionId) &&
      items?.some(item => item.question === error.questionId)) {
    return response(409, 'refused', { reason: 'invisible', invisibleQuestion: error.questionId, fixed: error.fixed });
  }
  switch (error.message) {
    case 'Review contains withheld text': return response(409, 'refused', { reason: 'withheld' });
    case 'Pending limit': return response(409, 'refused', { reason: 'pending-limit' });
    case 'Changed':
    case 'Not correctable':
    case 'Unavailable': return response(409, 'refused', { reason: 'changed' });
    default: return response(409, 'refused');
  }
}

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
    batch = service.page(h.capability, target);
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
  // Correlate replies without sending the capability or challenge back in receipts.
  const scope = handle => digest(h.capability + '.' + handle);
  function committed(result) {
    return result?.challenge === data.handle && Number.isSafeInteger(result.proof) && result.proof > 0
      ? response(200, 'committed', { scope: scope(data.handle) }) : unknown();
  }
  try {
    if (target === root + '/begin') {
      if (!fields(data, ['inputs'])) return invalid();
      // Leave space to resubmit the same JSON plus the handle and bounded assertion.
      if (size > limit - 8192 || (Array.isArray(data.inputs) && data.inputs.length > 20)) return split();
      if (!inputs(data.inputs)) return invalid();
      const { challenge, display, expires, credentialId } = batch.begin(data.inputs);
      return response(200, 'review', { handle: challenge, scope: scope(challenge), display, expires,
        publicKey: { challenge, rpId: 'localhost', userVerification: 'required',
          allowCredentials: [{ type: 'public-key', id: credentialId }] } });
    }
    if (!opaque(data?.handle)) return invalid();
    const handle = data.handle;
    if (target === root + '/check') {
      if (!fields(data, ['handle'])) return invalid();
      const result = batch.check(handle);
      if (result?.proof) return committed(result);
      if (result === 'closed') return response(200, 'uncommitted', { scope: scope(handle) });
      return response(200, result === 'pending' ? 'pending' : 'unknown');
    }
    if (!fields(data, ['handle', 'inputs', 'assertion']) || !inputs(data.inputs) || !signed(data.assertion)) {
      batch.refuse(handle);
      return unknown();
    }
    return committed(batch.save(handle, data.inputs, data.assertion));
  } catch (e) {
    if (!(e instanceof AppError)) return unknown();
    if (target === root) {
      // A duplicate or missing handle is never evidence that a previous Save failed.
      try {
        const result = batch.check(data.handle);
        if (result?.proof) return committed(result);
        if (result !== 'closed') return unknown();
      } catch { return unknown(); }
    }
    const reply = refusal(e, data.inputs);
    if (target === root) reply.body.scope = scope(data.handle);
    return reply;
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
  s.db.exec(`CREATE TABLE IF NOT EXISTS fixture_pages(digest TEXT PRIMARY KEY,ws INTEGER,human TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS fixture_rate(ws INTEGER,human TEXT,checking INTEGER,start INTEGER,n INTEGER,
      PRIMARY KEY(ws,human,checking))`);
  // At most eight pages per workspace/subject. The final five minutes are
  // reserved for Save and Check so a last-moment Begin gets its full lifetime.
  const writer = db.connect(undefined, subject);
  const scope = [workspace, subject];
  function lookup(store, id) {
    return store.get('SELECT expires FROM fixture_pages WHERE digest=? AND ws=? AND human=?', id, ...scope);
  }
  function prune(store, now) {
    store.run('DELETE FROM fixture_pages WHERE ws=? AND human=? AND expires<=?', ...scope, now);
  }
  return {
    authorizedGet() {
      if (!inScope()) return;
      return s.tx(() => {
        const now = db.observe(s);
        prune(s, now);
        if (s.get('SELECT count(*) n FROM fixture_pages WHERE ws=? AND human=?', ...scope).n >= 8) {
          // Keep recovery available through the challenge deadline even when
          // the Save has already closed it and its reply was lost.
          const idle = s.get(`SELECT p.digest FROM fixture_pages p WHERE p.ws=? AND p.human=?
            AND NOT EXISTS (SELECT 1 FROM fixture_batches b WHERE b.ws=p.ws AND b.human=p.human
              AND b.session=p.digest AND b.expires>=?)
            ORDER BY p.rowid LIMIT 1`, ...scope, now);
          if (!idle) return;
          s.run('DELETE FROM fixture_pages WHERE digest=? AND ws=? AND human=?', idle.digest, ...scope);
        }
        const token = randomBytes(32).toString('base64url');
        s.run('INSERT INTO fixture_pages VALUES(?,?,?,?)', digest(token), ...scope, now + 900000);
        return token;
      });
    },
    page(token, target) {
      if (!inScope()) return false;
      const id = digest(token);
      if (!lookup(s, id)) return false;
      const checking = target === root + '/check';
      const valid = (store, now) => inScope() &&
        lookup(store, id)?.expires > now + (target === root + '/begin' ? 300000 : 0);
      const allowed = s.tx(() => {
        const now = db.observe(s);
        prune(s, now);
        if (!valid(s, now)) return false;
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
      // Reading the bounded body may take time. Revalidate under the same
      // writer lock as the actual operation, including after a concurrent revoke.
      return writer.forPage(token, now => {
        prune(writer.s, now);
        return valid(writer.s, now);
      });
    },
  };
}
