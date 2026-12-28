import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { check, id, integer, name } from './errors.js';
import { geminiModelRefusal } from './model-needs.js';
import type { VertexProfile } from './gemini-review-runtime.js';

export interface ReviewProfile {
  workspace: string; role: string; task: string; taskVersion: number; worktree: string; checkout: string;
  model: string; expiresAt: number; input: string; inputDigest: string;
  runtime: string; bundleDigest: string; vertex?: VertexProfile; claimOpen?: true; guards: { path: string; digest: string }[];
  runtimeMode?: 'plain';
}

export function isGeminiVertexProfile(input: unknown): input is VertexProfile {
  const vertex = input as Partial<VertexProfile> | null;
  return Boolean(vertex && Object.keys(vertex).length === 5 &&
    typeof vertex.project === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertex.project) &&
    typeof vertex.location === 'string' && /^(?:global|[a-z]+-[a-z]+[0-9])$/.test(vertex.location) &&
    typeof vertex.serviceAccount === 'string' &&
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(vertex.serviceAccount) &&
    typeof vertex.adc === 'string' && isAbsolute(vertex.adc) &&
    typeof vertex.adcDigest === 'string' && /^[0-9a-f]{64}$/.test(vertex.adcDigest));
}

export function parseReviewProfile(body: Buffer, live: boolean): ReviewProfile {
  const value = JSON.parse(body.toString('utf8'));
  const keys = ['version','workspace','role','task','taskVersion','worktree','checkout','model','expiresAt','input','inputDigest','runtime','bundleDigest','guards'];
  if (live) keys.push('vertex');
  if (live && value?.claimOpen === true) keys.push('claimOpen');
  if (live && value?.runtimeMode === 'plain') keys.push('runtimeMode');
  check(value && typeof value === 'object' && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
    value.version === 1, live ? 'Invalid live Gemini review profile' : 'Invalid offline Gemini review profile', 4);
  name(value.workspace); name(value.role); id(value.task, 'T');
  integer(value.taskVersion, 'task version', 1);
  check(typeof value.checkout === 'string' && /^[a-f0-9-]{36}$/.test(value.checkout), 'Invalid Gemini review checkout', 4);
  integer(value.expiresAt, 'profile expiry', 1);
  check(typeof value.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(value.model), 'Invalid Gemini review model', 4);
  // Live advisory profiles require a validated Vertex configuration below; offline preflight runs no hosted model.
  const modelRefusal = geminiModelRefusal(value.model, live ? true : undefined);
  check(!modelRefusal, modelRefusal ?? '', 4);
  for (const key of ['worktree','input','runtime'])
    check(typeof value[key] === 'string' && isAbsolute(value[key]), 'Gemini review paths must be absolute', 4);
  for (const key of ['inputDigest','bundleDigest'])
    check(typeof value[key] === 'string' && /^[0-9a-f]{64}$/.test(value[key]), 'Invalid Gemini review digest', 4);
  check(Array.isArray(value.guards) && value.guards.length >= 1 && value.guards.length <= 16 &&
    value.guards.every((guard: { path?: string; digest?: string }) => guard && Object.keys(guard).length === 2 &&
      typeof guard.path === 'string' && isAbsolute(guard.path) && typeof guard.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(guard.digest)) && new Set(value.guards.map((guard: { path: string }) => guard.path)).size === value.guards.length,
    'Gemini review requires the approved guard scripts', 4);
  if (live) check(isGeminiVertexProfile(value.vertex), 'Invalid private Vertex AI review profile', 4);
  return value;
}

export function profileScopeDigest(p: ReviewProfile): string {
  const vertex = p.vertex;
  // Keep the ordered, effective values fixed. Only the current task version and profile expiry are refreshed.
  const scope = [p.workspace, p.role, p.task, p.worktree, p.checkout, p.model, p.input, p.inputDigest,
    p.runtime, p.bundleDigest, p.guards.map(({ path, digest }) => [path, digest]), p.claimOpen, p.runtimeMode,
    vertex && [vertex.project, vertex.location, vertex.serviceAccount, vertex.adc, vertex.adcDigest]];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
