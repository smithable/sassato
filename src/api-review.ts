// The recorder never holds the review tool's private key or acts as the reviewer.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { activeStop } from './control.js';
import { check, name, text } from './errors.js';
import { modelTier } from './model-needs.js';
import { authorsOf, isCritical, placementCheck, snapshotOf } from './placement.js';
import { coordinationIdentity, INSTALL_COMMIT, SASSATO_INSTALL_REPOSITORY } from './standing-install-identity.js';
import type { Row, Store } from './storage.js';

function fields(value: unknown, keys: string): Row {
  const names = keys.split(' ');
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value,k)), 'Unexpected API review fields');
  return value as Row;
}

function digest(value: unknown): string {
  check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'Expected a SHA-256 digest');
  return value;
}

function keyOf(value: unknown) {
  check(typeof value === 'string' && /^[A-Za-z0-9+/]{59}=$/.test(value), 'Expected a public Ed25519 SPKI key');
  const bytes = Buffer.from(value,'base64');
  check(bytes.toString('base64') === value && bytes.subarray(0,12).toString('hex') === '302a300506032b6570032100',
    'Invalid Ed25519 public key');
  return createPublicKey({ format:'der', type:'spki', key:bytes });
}

function identity(s: Store, reviewer: string) {
  const role = s.workRole(name(reviewer)), snap = snapshotOf(s,reviewer);
  const tier = modelTier(role.provider,snap.family);
  check(role.kind === 'agent' && snap.model && !snap.advisor && tier, 'Expected a known independent API model without an advisor',3);
  return { reviewer, provider:role.provider, model:snap.model, family:snap.family, tier };
}

// Trust is opt-in. Rotation always issues a new epoch, including when restoring an older key.
export function setApiTool(s: Store, reviewer: string, raw?: unknown): Row {
  return s.tx(() => {
    s.requireHuman();
    check(!s.relay, 'Only a human directly manages API review trust',3);
    name(reviewer);
    if (raw === undefined) return { revoked:s.event('api-review-tool',reviewer,'revoked') };
    check(!activeStop(s),'STOP prevents API review enrollment',4);
    const config = fields(raw,'publicKey toolDigest model provider install recorder');
    keyOf(config.publicKey);
    const profile = identity(s,reviewer);
    const recorder = name(config.recorder);
    check(recorder !== reviewer && s.workRole(recorder).kind === 'agent','Expected a separate recording agent',3);
    check(config.model === profile.model && config.provider === profile.provider && typeof config.install === 'boolean'
      && (!config.install || profile.tier === 'tier-1'), 'API tool does not match reviewer or install eligibility',3);
    const tool = { ...profile, recorder, publicKey:config.publicKey, toolDigest:digest(config.toolDigest),
      install:config.install, epoch:randomUUID() };
    return { registered:s.event('api-review-tool',reviewer,'registered',tool), ...profile };
  });
}

function trusted(s: Store, reviewer: string): Row {
  const event = s.get("SELECT action,detail FROM events_all WHERE workspace_id=? AND entity='api-review-tool' AND entity_id=? ORDER BY id DESC LIMIT 1",s.ws,reviewer);
  check(event?.action === 'registered','API review tool absent or revoked',3);
  const tool = JSON.parse(event.detail);
  check(Object.entries(identity(s,reviewer)).every(([k,v]) => tool[k] === v),'API reviewer identity changed',3);
  return tool;
}

export function checkApiApproval(s: Store, task: string): void {
  const latest = s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-approved' ORDER BY id DESC LIMIT 1",s.ws,task);
  const api = latest && JSON.parse(latest.detail).api_review;
  if (!api) return;
  const tool = trusted(s,api.reviewer);
  const row = s.task(task);
  check(row.reviewed_by === api.reviewer && (!isCritical(row) || tool.tier === 'tier-1'),
    'API review eligibility changed',4);
  check(tool.epoch === api.epoch && api.database === coordinationIdentity(s.path),'API approval superseded',4);
  eligible(s,row,api.reviewer);
}

function eligible(s: Store, row: Row, reviewer: string) {
  const authors = authorsOf(s,row);
  check(row.owner && row.owner !== reviewer && authors.length && authors.every(a =>
    a.role !== reviewer && a.family && !a.advisor_unknown), 'API review requires known independent authors',3);
  const findings = placementCheck(s,{act:'read',role:reviewer,task:row});
  check(!findings.some(f => f.level === 'refuse'), 'API reviewer refused by placement',3);
  return authors;
}

export function apiScope(raw: unknown) {
  const scope = fields(raw,'inputDigest pull');
  const pull = scope.pull === null ? null : fields(scope.pull,'repository number head tree');
  if (pull) {
    check(typeof pull.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(pull.repository) &&
      Number.isSafeInteger(pull.number) && pull.number > 0 && [pull.head,pull.tree].every(x =>
        typeof x === 'string' && INSTALL_COMMIT.test(x)), 'Invalid API review pull scope');
  }
  return { inputDigest:digest(scope.inputDigest), pull:pull && {repository:pull.repository,number:pull.number,head:pull.head,tree:pull.tree} };
}

function requestFields(s: Store, task: string, version: number, reviewer: string, raw: unknown, install?: Row): Row {
  const row = s.task(task), recorder = s.requireActor();
  check(!s.relay && !s.role(recorder).viewer && !activeStop(s),'STOP, relay or viewer prevents API review',3);
  check(row.version === version && row.status === 'review' && !row.human_only && !row.reviewed_by,
    'Need a pending review at the exact task version',4);
  const tool = trusted(s,reviewer);
  const authors = eligible(s,row,reviewer);
  check(tool.recorder === recorder && recorder !== row.owner && authors.every(a => a.role !== recorder)
    && s.workRole(recorder).kind === 'agent','Only the enrolled non-author recorder may request or deliver a decision',3);
  const scope = apiScope(raw), pull = scope.pull;
  check(!isCritical(row) || tool.tier === 'tier-1','Critical work requires a top-tier API reviewer',3);
  if (install) check(tool.install && pull?.repository === SASSATO_INSTALL_REPOSITORY && pull.number === install.pull &&
    pull.head === install.head && pull.tree === install.tree, 'Install scope does not match API review',3);
  const sub = s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1",s.ws,task);
  check(sub,'Missing review submission',4);
  const submitted = JSON.parse(sub.detail);
  check(submitted.after.version === version && submitted.reviewers?.includes(reviewer) &&
    JSON.stringify(submitted.api_scope) === JSON.stringify(scope),
    'API review requires the named reviewer and exact scope and version from submission',4);
  const rejection = s.get("SELECT id,actor,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='review-rejected' ORDER BY id DESC LIMIT 1",s.ws,task);
  if (rejection) {
    const prior = JSON.parse(rejection.detail).api_review;
    check(sub.id > rejection.id && reviewer === (prior?.reviewer ?? rejection.actor) &&
      (!prior || prior.model === tool.model), 'A rejection requires resubmission and the original reviewer',4);
  }
  return { protocol:'sassato-api-review-v1', database:coordinationIdentity(s.path), workspace:s.workspace,
    task, version, recorder, submission:sub.id, submissionDigest:createHash('sha256').update(sub.detail).digest('hex'),
    rejection:rejection?.id ?? null, authors, ...identity(s,reviewer), epoch:tool.epoch, toolDigest:tool.toolDigest,
    ...scope,
    install:install ?? null };
}

// One challenge per submission. Only the independent recorder receives it.
// The approved service must deliver its first decision directly and idempotently.
export function apiRequest(s: Store, task: string, version: number, reviewer: string, raw: unknown, install?: Row): Row {
  return s.tx(() => {
    const request = requestFields(s,task,version,reviewer,raw,install);
    check(!pendingChallenge(s,task,request.submission),'API review already requested for this submission',4);
    const nonce = randomUUID();
    s.event('api-review',task,'prepared',{nonce, digest:requestDigest(request)});
    return {...request,nonce};
  });
}

function requestDigest(request: Row) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

function pendingChallenge(s: Store, task: string, submission: number) {
  return s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='api-review' AND entity_id=? AND action='prepared' AND id>? ORDER BY id DESC LIMIT 1",s.ws,task,submission);
}

export function preparedRequest(s: Store, task: string, version: number, reviewer: string, raw: unknown, install?: Row): Row {
  const request = requestFields(s,task,version,reviewer,raw,install);
  const event = pendingChallenge(s,task,request.submission);
  const challenge = event && JSON.parse(event.detail);
  check(challenge && challenge.digest === requestDigest(request),'Missing challenge or changed API signature scope',4);
  return {...request,nonce:challenge.nonce};
}

export function verifyApiVerdict(s: Store, request: Row, raw: unknown): Row {
  const proof = fields(raw,'decision note severity unresolved reread signature');
  const {decision,note,severity,unresolved,reread,signature} = proof;
  check((decision === 'approve' || decision === 'reject') && typeof unresolved === 'boolean' &&
    typeof reread === 'boolean' && typeof severity === 'string', 'Invalid API verdict');
  text(note,'API review explanation',8192);
  check(decision !== 'approve' || (!unresolved && !reread && ['none','low'].includes(severity)),
    'Unresolved findings or required reread prevent approval',4);
  const bytes = Buffer.from(JSON.stringify({request,decision,note,severity,unresolved,reread}));
  const key = keyOf(trusted(s,request.reviewer).publicKey);
  check(typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
    Buffer.from(signature,'base64').toString('base64') === signature && verify(null,bytes,key,Buffer.from(signature,'base64')),
    'Invalid API review signature or changed review scope',3);
  return proof;
}
