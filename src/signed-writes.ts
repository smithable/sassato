import { createHash, randomBytes } from 'node:crypto';
import { requestStop, resumeWork, stopStatus } from './control.js';
import { send } from './coordination.js';
import { check, id, integer, text } from './errors.js';
import { questionFor } from './pending-questions.js';
import { registeredPasskey, type Passkey, type ServerState } from './server-state.js';
import type { Row, Store } from './storage.js';
import { addTask, answerQuestion } from './tasks.js';
import { mayHoldSecret, plain } from './withhold.js';
import { verifyAssertion, type Assertion, type RelyingParty } from './webauthn.js';

const FORMAT = 'sassato-signed-write-v1';
const TTL_MS = 5 * 60_000, MAX_PENDING = 20;

/** What a signed-in human does in the web app. Each one is confirmed with the passkey, which signs exactly this. */
export type Action =
  /** `shown` is the mark of the question as the page showed it (pending-questions.ts). */
  | { type: 'answer'; question: string; shown: string; choice?: number; notes?: string; close?: boolean }
  | { type: 'message'; to: string; body: string; urgent?: boolean }
  | { type: 'task'; title: string; body?: string; for?: string }
  | { type: 'key-add'; role: string; machine: string; days?: number }
  | { type: 'machine-stop'; machine: string }
  | { type: 'machine-resume'; machine: string }
  | { type: 'machine-offline'; machine: string; hours: number }
  | { type: 'key-revoke'; key: string }
  | { type: 'passkey-invite' }
  | { type: 'passkey-revoke'; passkey: string };

const FIELDS: Record<Action['type'], Record<string, 'string' | 'number' | 'boolean'>> = {
  answer: { question: 'string', shown: 'string', choice: 'number', notes: 'string', close: 'boolean' },
  message: { to: 'string', body: 'string', urgent: 'boolean' },
  task: { title: 'string', body: 'string', for: 'string' },
  'key-add': { role: 'string', machine: 'string', days: 'number' },
  'machine-stop': { machine: 'string' }, 'machine-resume': { machine: 'string' }, 'machine-offline': { machine: 'string', hours: 'number' },
  'key-revoke': { key: 'string' }, 'passkey-invite': {}, 'passkey-revoke': { passkey: 'string' },
};
const REQUIRED: Record<Action['type'], string[]> = { answer: ['question', 'shown'], message: ['to', 'body'], task: ['title'], 'key-add': ['role', 'machine'], 'machine-stop': ['machine'], 'machine-resume': ['machine'], 'machine-offline': ['machine', 'hours'], 'key-revoke': ['key'], 'passkey-invite': [], 'passkey-revoke': ['passkey'] };

export function parseAction(input: unknown): Action {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Invalid request');
  const given = input as Record<string, unknown>, type = given.type as Action['type'];
  check(typeof type === 'string' && Object.hasOwn(FIELDS, type), 'Unknown action');
  const fields = FIELDS[type];
  for (const [key, value] of Object.entries(given)) check(key === 'type' || Object.hasOwn(fields, key) && typeof value === fields[key], `Invalid ${type}`);
  for (const key of REQUIRED[type]) check(given[key] !== undefined && given[key] !== '', `Fill in ${key}`);
  return given as unknown as Action;
}

/** An API key acts for a working role; people sign in. */
export function keyRole(s: Store, role: string): void {
  const row = s.role(role);
  check(row.kind === 'agent' && !row.viewer, `${role} is not a working agent role; a human signs in with a passkey instead`, 3);
}

function answerOf(options: string[], action: Action & { type: 'answer' }): string {
  const choice = action.choice === undefined ? '' : `${integer(action.choice, 'option number', 1, options.length)}: ${options[action.choice - 1]}`;
  const answer = [choice, action.notes?.trim()].filter(Boolean).join('\n');
  check(answer, 'Choose an option or write a note');
  text(answer, 'answer');
  check(plain(answer) === answer, 'Your notes have characters that cannot be seen, such as the joiners in some emoji or marks from a copied text. Write them again without those');
  return answer;
}

const CHANGED = 'The question changed after you opened it; read it again';

/** The state the signature depends on: the decision as the page showed it, which must still be what is asked. */
function bound(s: Store, human: string, action: Action): unknown {
  if (action.type === 'answer') {
    const q = s.get('SELECT q.* FROM questions q JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id WHERE q.workspace_id=? AND q.id=? AND b.waiting_on=?', s.ws, id(action.question, 'H'), human);
    check(q, 'Question not found among yours', 3);
    check(q.status === 'pending', `The question is already ${q.status}`, 4);
    const card = questionFor(s, human, action.question);
    check(card, 'The question does not wait for you any more', 4);
    check(card.shown === action.shown, CHANGED, 4);
    const options = JSON.parse(q.options) as string[];
    check([q.question, q.recommendation, q.command, ...options].every((part) => part === null || plain(part) === part && !mayHoldSecret(part)), 'The question has text the page cannot show as it is; answer it in a terminal', 3);
    check(!card.rule || action.close !== false, 'An answer to a rule proposal always closes its task');
    return { task: card.task_id, title: card.title, asked_by: card.asked_by, question: q.question, options, recommendation: q.recommendation, command: q.command, answer: answerOf(options, action), closes: card.rule || action.close === true };
  }
  if (action.type === 'key-add') { keyRole(s, action.role); if (action.days !== undefined) integer(action.days, 'days', 1, 3650); }
  return null;
}

/** Stops every role that has a key on the machine. A role that was stopped before stays a stop of its own. */
export function stopMachine(s: Store, state: ServerState, human: string, machine: string): string[] {
  const roles = state.rolesOn(s.workspace, machine);
  check(!state.machine(s.workspace, machine)!.stopped_at, `${machine} is stopped already`, 4);
  const before = new Set(stopStatus(s).map((stop) => stop.id)), stops = (roles.length ? requestStop(s, roles) : []).map((stop) => stop.id).filter((stop) => !before.has(stop));
  state.setStopped(s.workspace, machine, human, stops);
  s.event('machine', machine, 'stopped', { roles, stops });
  return stops;
}
export function resumeMachine(s: Store, state: ServerState, machine: string): string[] {
  const row = state.machine(s.workspace, machine);
  check(row, `No machine ${machine}`, 3);
  check(row.stopped_at, `${machine} is not stopped`, 4);
  const own = new Set(JSON.parse(row.stops) as string[]), roles = stopStatus(s).filter((stop) => own.has(stop.id)).map((stop) => stop.role);
  const stops = roles.length ? resumeWork(s, roles).map((stop) => stop.id) : [];
  state.setStopped(s.workspace, machine, null, []);
  s.event('machine', machine, 'resumed', { roles, stops });
  return stops;
}

interface Made { id: string; row: Row }
function perform(s: Store, state: ServerState, human: string, action: Action, expected: unknown): Made {
  switch (action.type) {
    case 'answer': {
      const answer = (expected as { answer: string }).answer, only = action.choice !== undefined && !action.notes?.trim();
      const row = answerQuestion(s, action.question, only ? String(action.choice) : answer, { close: action.close });
      check(row.answer === answer, 'A note that is only a number reads as an option; write some words', 4);
      return { id: action.question, row };
    }
    case 'message': {
      const to = action.to.split(',').map((role) => role.trim()).filter(Boolean);
      const row = send(s, to.length === 1 && to[0] === 'all' ? 'all' : to, action.body, { urgent: action.urgent, guard: true });
      return { id: row.id, row };
    }
    case 'task': { const row = addTask(s, { title: action.title, body: action.body || undefined, forRole: action.for || undefined }); return { id: row.id, row }; }
    case 'key-add': {
      const row = state.addKey(s.workspace, action.role, human, { machine: action.machine, days: action.days });
      s.event('api-key', row.id, 'added', { role: action.role, machine: action.machine, expires_at: row.expires_at });
      return { id: row.id, row };
    }
    case 'key-revoke': state.revokeKey(s.workspace, action.key); s.event('api-key', action.key, 'revoked', {}); return { id: action.key, row: {} };
    case 'machine-stop': return { id: action.machine, row: { stops: stopMachine(s, state, human, action.machine) } };
    case 'machine-resume': return { id: action.machine, row: { stops: resumeMachine(s, state, action.machine) } };
    case 'machine-offline': state.setOffline(s.workspace, action.machine, action.hours); s.event('machine', action.machine, 'offline-hours', { hours: action.hours }); return { id: action.machine, row: {} };
    case 'passkey-invite': s.event('passkey', human, 'invited', {}); return { id: human, row: { code: state.invite(s.workspace, human) } };
    case 'passkey-revoke': {
      const own = state.passkeys(s.workspace, human).filter((key) => !key.revoked_at).map((key) => key.id);
      check(own.includes(action.passkey), 'That is not an active passkey of yours', 3);
      check(own.length > 1, 'This is your only passkey; add another one first', 4);
      state.revokePasskey(s.workspace, action.passkey); s.event('passkey', human, 'revoked', { passkey: action.passkey });
      return { id: action.passkey, row: {} };
    }
  }
}

interface Pending { session: string; human: string; action: Action; payload: string; expires: number }

export class SignedWrites {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly rp: RelyingParty, private readonly state: ServerState, private readonly clock: () => number = Date.now) {}

  /** The challenge is the hash of the whole request, so the passkey signs what is recorded. The page shows the request itself. */
  begin(s: Store, session: string, human: string, input: unknown): { challenge: string; payload: string } {
    const action = parseAction(input), at = this.clock();
    for (const [key, each] of this.pending) if (each.expires <= at) this.pending.delete(key);
    check([...this.pending.values()].filter((each) => each.human === human).length < MAX_PENDING, 'Too many unfinished confirmations; wait a few minutes', 4);
    const expires = at + TTL_MS, nonce = randomBytes(16).toString('hex');
    const payload = JSON.stringify([FORMAT, this.rp.origin, s.workspace, human, nonce, expires, action, bound(s, human, action)]);
    const challenge = createHash('sha256').update(payload).digest('base64url');
    this.pending.set(challenge, { session, human, action, payload, expires });
    return { challenge, payload };
  }

  finish(s: Store, session: string, human: string, challenge: unknown, assertion: Assertion, accept: (synced: boolean) => void): Row {
    const pending = typeof challenge === 'string' ? this.pending.get(challenge) : undefined;
    if (pending) this.pending.delete(challenge as string);
    check(pending && pending.session === session && pending.human === human && this.clock() < pending.expires, 'This confirmation expired or was already used; try again', 4);
    const key = this.state.passkey(s.workspace, assertion?.credentialId);
    check(key && key.human === human, 'Confirm with your own passkey', 3);
    const used = verifyAssertion(this.rp, assertion, challenge as string, key);
    accept(used.synced);
    this.state.usedPasskey(key.id, used.signCount);
    return this.state.recorded(s, () => {
      check(s.requireHuman() === human, 'Not signed in as this human', 3);
      const expected = JSON.parse(pending.payload)[7];
      check(JSON.stringify(bound(s, human, pending.action)) === JSON.stringify(expected), CHANGED, 4);
      const { id: made, row } = perform(s, this.state, human, pending.action, expected);
      const proof = s.event('signed-write', made, 'verified', proofDetail(pending.payload, assertion, key));
      return { ...row, id: made, proof: `E${proof}` };
    });
  }

  /**
   * Ends a confirmation of an answer and says whether it was recorded. Only a confirmation kept here can be finished, so once
   * it is gone the reply is certain: also when the save's own reply was lost, when the save arrives later, or after a restart.
   */
  settle(s: Store, human: string, question: unknown, challenge: unknown): { saved: boolean; proof?: string } {
    check(typeof question === 'string' && typeof challenge === 'string', 'Invalid request');
    const ref = `H${id(question, 'H')}`, pending = this.pending.get(challenge);
    check(!pending || pending.human === human, 'This confirmation is not yours', 3);
    this.pending.delete(challenge);
    const made = s.all("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='signed-write' AND entity_id=? AND action='verified' AND actor=? ORDER BY id DESC", s.ws, ref, human)
      .find((event) => createHash('sha256').update(String(JSON.parse(event.detail).payload)).digest('base64url') === challenge);
    return made ? { saved: true, proof: `E${made.id}` } : { saved: false };
  }
}

// Plain base64: its letters never form the prefixes that the secret check refuses.
const standard = (value: string): string => Buffer.from(value, 'base64url').toString('base64');
const url = (value: string): string => Buffer.from(value, 'base64').toString('base64url');
function proofDetail(payload: string, assertion: Assertion, key: Passkey): Row {
  return { passkey: key.id, algorithm: key.algorithm, spki: key.spki, payload,
    client: standard(assertion.clientDataJSON), data: standard(assertion.authenticatorData), signature: standard(assertion.signature) };
}

/**
 * Whether a human's passkey signed this record as it stands now; undefined when none did. The signature is checked again
 * at each read, with the passkey the server registered. `valid` is null where that cannot be asked: on a machine's copy, which
 * every agent there can write, and in a database with no server's state beside it.
 */
export function verifiedBy(s: Store, ref: string): Row | undefined {
  const event = s.get("SELECT id,actor,detail,created_at FROM events_all WHERE workspace_id=? AND entity='signed-write' AND entity_id=? AND action='verified' ORDER BY id DESC LIMIT 1", s.ws, ref);
  if (!event) return undefined;
  const unchecked = { valid: null, claims: event.actor, proof: `E${event.id}`, reason: 'Signatures are checked on the server only; until then this counts as unsigned' };
  if (process.env.SASSATO_ON_COPY) return unchecked;
  const base = { by: event.actor, method: 'passkey', at: event.created_at, proof: `E${event.id}` };
  try {
    const detail = JSON.parse(event.detail), key = registeredPasskey(s.path, s.workspace, detail.passkey);
    if (key === null) return unchecked;
    check(key && key.human === event.actor && key.spki === detail.spki && key.algorithm === detail.algorithm && !(key.revoked_at && Date.parse(event.created_at) > Date.parse(key.revoked_at)), 'Not a passkey of this human');
    const [format, origin, workspace, human, , , action, expected] = JSON.parse(detail.payload);
    check(format === FORMAT && workspace === s.workspace && human === event.actor, 'Not this record');
    verifyAssertion({ origin, id: new URL(origin).hostname }, { credentialId: '', clientDataJSON: url(detail.client), authenticatorData: url(detail.data), signature: url(detail.signature) },
      createHash('sha256').update(detail.payload).digest('base64url'), { spki: key.spki, algorithm: key.algorithm });
    if (!unchanged(s, ref, human, action, expected)) {
      // A task goes on being edited, by whoever may; mail and answers do not.
      check(action.type === 'task' && s.get('SELECT creator FROM tasks WHERE workspace_id=? AND id=?', s.ws, Number(ref.slice(1)))?.creator === human, 'Changed since');
      return { valid: false, edited: true, reason: 'It was edited after it was signed, so what it says now is not signed', ...base };
    }
    return { valid: true, passkey: detail.passkey, ...base };
  } catch { return { valid: false, reason: 'The record or its signature is not as it was signed', ...base }; }
}
function unchanged(s: Store, ref: string, human: string, action: Action, expected: any): boolean {
  const number = Number(ref.slice(1));
  if (action.type === 'answer') {
    // All that was decided on, not the answer alone: a "yes" is worth nothing beside another command or other choices.
    const q = s.get('SELECT task_id,question,options,recommendation,command,answer,answered_by FROM questions WHERE workspace_id=? AND id=?', s.ws, number);
    return action.question === ref && q?.answered_by === human && `T${q.task_id}` === expected.task && JSON.stringify(JSON.parse(q.options)) === JSON.stringify(expected.options)
      && (['question', 'recommendation', 'command', 'answer'] as const).every((part) => q[part] === expected[part]);
  }
  if (action.type === 'message') {
    const m = s.get('SELECT sender,body FROM messages WHERE workspace_id=? AND id=?', s.ws, number) ?? s.get('SELECT sender,body FROM archive_messages WHERE workspace_id=? AND id=?', s.ws, number);
    return m?.sender === human && m?.body === action.body;
  }
  if (action.type === 'task') {
    const t = s.get('SELECT title,body,creator FROM tasks WHERE workspace_id=? AND id=?', s.ws, number);
    return t?.creator === human && t?.title === action.title && t?.body === (action.body ?? '');
  }
  return false;
}
/** For a line of text: who signed it, or a warning when the signature no longer fits. */
export function verifiedLine(s: Store, ref: string): string | undefined {
  const verified = verifiedBy(s, ref);
  if (!verified) return undefined;
  if (verified.valid === null) return `Said to be signed by ${verified.claims}, which only the server can check: take it as unsigned until then (${verified.proof}).`;
  if (verified.edited) return `Edited after ${verified.by} signed it: what it says now is not signed (${verified.proof}).`;
  return verified.valid ? `Signed with ${verified.by}'s passkey (${verified.proof}).` : `Signature of ${verified.by} NOT valid for this record (${verified.proof}).`;
}
