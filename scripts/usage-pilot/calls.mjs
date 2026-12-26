import { PROVIDER_EFFORTS } from '../../dist/role-options.js';

const phases = new Set([
  'discovery', 'locate-files', 'edit', 'write-tests', 'run-tests', 'inspect-results', 'review', 'repair',
]);
const tools = new Set(['read', 'search', 'edit', 'test', 'review', 'other']);
const providers = new Set(['claude', 'codex']);
const count = value => Number.isSafeInteger(value) && value >= 0;
const modelId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(value);
const runId = value => typeof value === 'string' && /^synthetic-[A-Za-z0-9_-]{1,60}$/.test(value);
const eventId = value => typeof value === 'string' && /^E[1-9]\d*$/.test(value);
const sessionId = value => typeof value === 'string' && /^S[1-9]\d*$/.test(value);

function exact(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function normalize(provider, usage) {
  if (provider === 'claude') {
    const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
    if (!exact(usage, fields) || !fields.every(field => count(usage[field]))) return null;
    const [input, read, write, output] = fields.map(field => usage[field]);
    if (!count(input + read + write)) return null;
    return { input: input + read + write, cache_read: read, cache_write: write, output };
  }
  const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens'];
  if (!exact(usage, fields) || !fields.every(field => count(usage[field]))) return null;
  const [input, read, output] = fields.map(field => usage[field]);
  if (read > input) return null;
  return { input, cache_read: read, cache_write: null, output };
}

function readCall(row) {
  const fields = ['record', 'provider', 'response', 'run', 'session', 'phase', 'tool',
    'observed_model', 'observed_effort', 'repair_of', 'usage'];
  if (!exact(row, fields) || row.record !== 'call' || !providers.has(row.provider) || !runId(row.response) ||
    (row.run !== null && !runId(row.run)) || (row.session !== null && !sessionId(row.session)) ||
    (row.phase !== null && !phases.has(row.phase)) || (row.tool !== null && !tools.has(row.tool)) ||
    (row.observed_model !== null && !modelId(row.observed_model)) ||
    (row.observed_effort !== null && !PROVIDER_EFFORTS[row.provider].includes(row.observed_effort)) ||
    (row.repair_of !== null && (row.phase !== 'repair' || !eventId(row.repair_of)))) return null;
  // Keep the response identity even when a counter is invalid. Another reading of the same call must not hide that gap.
  const { record, usage, ...context } = row;
  return { context, fingerprint: JSON.stringify(fields.slice(1, -1).map(field => row[field])), usage: normalize(row.provider, usage) };
}

/** Count only stable responses. A retry with a new response ID is a separate billed call. */
export function uniqueCalls(records) {
  const coverage = { records: records.length, session_totals_ignored: 0, invalid_records: 0,
    response_ids: 0, repeated_records: 0, conflicting_calls: 0, calls_without_usage: 0 };
  const calls = new Map();
  for (const row of records) {
    const totalFields = ['record', 'provider', 'input_tokens', 'output_tokens'];
    if (exact(row, totalFields) && row.record === 'session-total' && row.provider === 'codex' &&
      count(row.input_tokens) && count(row.output_tokens)) {
      coverage.session_totals_ignored++;
      continue;
    }
    const call = readCall(row);
    if (!call) {
      coverage.invalid_records++;
      continue;
    }
    const key = `${row.provider}:${row.response}`;
    const previous = calls.get(key);
    if (!previous) {
      calls.set(key, { ...call, invalid: call.usage === null, conflicting: false, snapshots: new Map() });
    } else {
      coverage.repeated_records++;
      previous.invalid ||= call.usage === null;
      previous.conflicting ||= previous.fingerprint !== call.fingerprint;
    }
    if (!call.usage) continue;
    const entry = calls.get(key);
    // Claude repeats a growing answer. The greatest output count matches the existing synthetic token totals.
    // Divergent counts at the same output position are ambiguous even when a later snapshot exists.
    const position = row.provider === 'claude' ? call.usage.output : 0;
    const signature = JSON.stringify(call.usage);
    const seen = entry.snapshots.get(position);
    entry.conflicting ||= seen !== undefined && seen !== signature;
    entry.snapshots.set(position, signature);
    if (!entry.usage || (row.provider === 'claude' && call.usage.output > entry.usage.output)) entry.usage = call.usage;
  }
  coverage.response_ids = calls.size;
  const unique = [];
  for (const entry of calls.values()) {
    if (entry.conflicting) coverage.conflicting_calls++;
    else if (entry.invalid) coverage.calls_without_usage++;
    else unique.push({ ...entry.context, usage: entry.usage });
  }
  return { unique, coverage };
}
