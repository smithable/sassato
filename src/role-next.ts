// T4672: a change of model, advisor or effort for a role whose supervised generation is running. The role itself stays as it
// is, so the generation still matches its record and can hand over or finish; the change is applied in the transaction that
// ends the generation's turn: where the next generation is made, or where the record is retired. Kept as events, latest wins.
import type { Row, Store } from './storage.js';
import { check, name } from './errors.js';
import { normalizeOption, validateRoleOptions } from './role-options.js';
import { FIXTURE, SUPERVISED } from './supervisor-kind.js';
import { roleAdvisor, roleRemoteControl, underWorkers, validAdvisor, workspaceSettings, writeRoleAdvisor } from './workspace-settings.js';
import { effectiveClaude } from './claude-model.js';

const NEXT = 'role-next';
/** null clears the value: no model, advisor or effort is passed. An absent key stays as the role has it. */
export interface NextSettings { model?: string | null; advisor?: string | null; effort?: string | null }
const KEYS = ['model', 'advisor', 'effort'] as const;
type Key = typeof KEYS[number];
export interface Stored { id: number; provider: string; change: NextSettings }
export interface Applied { request: number; from: NextSettings; to: NextSettings }

const current = (s: Store, role: string): Required<NextSettings> => {
  const r = s.role(role);
  return { model: r.model ?? null, advisor: roleAdvisor(workspaceSettings(s), role), effort: r.reasoning_effort ?? null };
};

export function nextSettings(s: Store, role: string): Stored | undefined {
  const last = s.get('SELECT id,action,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? ORDER BY id DESC LIMIT 1', s.ws, NEXT, role);
  return last?.action === 'stored' ? { id: last.id as number, ...JSON.parse(last.detail as string) } : undefined;
}

/** Stores a change for the next start. A human only, and only while a supervised generation has the role. */
export function storeNext(s: Store, roleName: string, change: NextSettings): Row {
  const role = name(roleName);
  return s.tx(() => {
    s.requireHuman();
    check(!underWorkers(s, role), `${role} is under the workers setting, which chooses its model at each start: change the numbers instead (sassato workers set MODEL N)`, 4);
    const worker = s.get('SELECT generation,context FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
    check(worker && [FIXTURE, SUPERVISED].includes(JSON.parse(worker.context as string).evidence_kind), `${role} has no supervised generation to wait for; use role set without --at-next-start`, 3);
    const provider = s.role(role).provider as string, given: NextSettings = {};
    for (const key of KEYS) if (change[key] !== undefined) given[key] = normalizeOption(change[key]) ?? null;
    check(Object.keys(given).length, '--at-next-start takes --model, --advisor or --effort');
    check(given.model == null || validAdvisor(given.model), '--model takes a model name such as claude-opus-5-6 here');
    check(given.advisor == null || provider === 'claude' && validAdvisor(given.advisor), `--advisor takes a model name or off, for a Claude role; ${role} is a ${provider} role`);
    validateRoleOptions(provider, { reasoning_effort: given.effort });
    const stored = { provider, change: { ...nextSettings(s, role)?.change, ...given } };
    // T4624: refused here, where the human who types it sees it and nothing is lost, not when the generation has ended.
    const problems = claudeProblems(s, role, provider, stored.change);
    check(!problems.length, problems.join(' '), 4);
    s.event(NEXT, role, 'stored', stored);
    return { role, generation: worker.generation, now: current(s, role), at_next_start: stored.change };
  });
}

export function cancelNext(s: Store, roleName: string): Row {
  const role = name(roleName);
  return s.tx(() => {
    s.requireHuman();
    const stored = nextSettings(s, role);
    check(stored, `${role} has no change stored for its next start`, 3);
    s.event(NEXT, role, 'cancelled', { request: stored.id });
    return { role, cancelled: stored.change };
  });
}

/** What a human sets on the role directly is the newer word: it is no longer changed at the next start. A role may set its own
 * model too, but that takes nothing out of what a human stored. */
export function forgetNext(s: Store, role: string, keys: Key[]): void {
  s.tx(() => {
    const stored = nextSettings(s, role);
    if (s.role(s.requireActor()).kind !== 'human' || !stored || !keys.some((key) => key in stored.change)) return;
    const change = Object.fromEntries(Object.entries(stored.change).filter(([key]) => !keys.includes(key as Key)));
    s.event(NEXT, role, Object.keys(change).length ? 'stored' : 'cancelled', { request: stored.id, provider: stored.provider, change, set_directly: keys });
  });
}

/** What a Claude role would start on with `change`: a model or advisor that leaves the version to Claude Code (T4624). */
function claudeProblems(s: Store, role: string, provider: string, change: NextSettings | undefined): string[] {
  if (provider !== 'claude') return [];
  const { model, advisor } = { ...current(s, role), ...change };
  return effectiveClaude(role, { model }, advisor).problems;
}

/** The problems the next generation would start with, the stored change included; for a change stored before T4624. */
export function nextStartProblems(s: Store, role: string): string[] {
  const provider = s.role(role).provider as string, stored = nextSettings(s, role);
  return claudeProblems(s, role, provider, stored?.provider === provider ? stored.change : undefined);
}

/** The role as its next generation will have it. */
export function roleAtNextStart(s: Store, role: string): Row {
  const r = s.role(role), stored = nextSettings(s, role), change = stored?.provider === r.provider ? stored?.change : undefined;
  return { ...r, advisor: change?.advisor === undefined ? roleAdvisor(workspaceSettings(s), role) : change.advisor,
    ...(change?.model !== undefined ? { model: change.model } : {}), ...(change?.effort !== undefined ? { reasoning_effort: change.effort } : {}) };
}

/** T4727: the model and advisor of a name with no generation, as the workers setting chose them for the start asked for in the
 * same transaction. The human's word is the setting. Everything that reads the role then reads what the start runs on. */
export function writeChosen(s: Store, role: string, to: { model: string; advisor: string | null }): void {
  const was = current(s, role);
  if (was.model === to.model && was.advisor === to.advisor) return;
  const before = s.role(role);
  if (was.model !== to.model) s.run('UPDATE roles SET model=? WHERE workspace_id=? AND name=?', to.model, s.ws, role);
  if (was.advisor !== to.advisor) writeRoleAdvisor(s, role, to.advisor);
  s.event('role', role, 'updated', { before, after: s.role(role), by_workers: { from: { model: was.model, advisor: was.advisor }, to } });
}

/**
 * Applies the stored change, inside the caller's transaction. The human's word was taken when it was stored, so the
 * supervisor needs none here. A change stored for another provider is dropped: its names mean nothing to this one.
 */
export function applyNext(s: Store, role: string, at: Row): Applied | undefined {
  const stored = nextSettings(s, role);
  if (!stored) return undefined;
  const before = s.role(role);
  if (before.provider !== stored.provider) { s.event(NEXT, role, 'dropped', { request: stored.id, reason: 'The provider changed', ...at }); return undefined; }
  const was = current(s, role), { model, effort, advisor } = { ...was, ...stored.change };
  s.run('UPDATE roles SET model=?,reasoning_effort=? WHERE workspace_id=? AND name=?', model, effort, s.ws, role);
  if (advisor !== was.advisor) writeRoleAdvisor(s, role, advisor);
  const applied: Applied = { request: stored.id, from: was, to: { model, advisor, effort } };
  s.event('role', role, 'updated', { before, after: s.role(role), at_next_start: stored.id });
  s.event(NEXT, role, 'applied', { ...applied, ...at });
  return applied;
}

/** The change this generation was made with, if one was stored for it. */
export function changeOf(s: Store, role: string, workerId: string, generation: number): Pick<Applied, 'from' | 'to'> | undefined {
  const e = s.get(`SELECT detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action='applied'
    AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1`, s.ws, NEXT, role, workerId, generation);
  if (!e) return undefined;
  const { from, to } = JSON.parse(e.detail as string) as Applied;
  return { from, to };
}

/** One option in recorded launch arguments, replaced in its place, added or removed. Every other argument stays. */
function withOption(args: string[], flag: string, value: string | null, own: (value: string) => boolean = () => true): string[] {
  const out: string[] = [];
  let done = value === null;
  for (let i = 0; i < args.length; i++) {
    const paired = args[i].startsWith('--') && i + 1 < args.length && !args[i + 1].startsWith('--');
    if (paired && args[i] === flag && own(args[i + 1])) { if (!done) { out.push(flag, value!); done = true; } }
    else out.push(...args.slice(i, i + (paired ? 2 : 1)));
    if (paired) i++;
  }
  return done ? out : [flag, value!, ...out];
}

/** T5833: a successor starts with Remote Control as the role is set now, not as its predecessor was started. */
export function remoteControlNow(s: Store, role: string, configuration: Row): Row {
  if (configuration.evidence_kind !== SUPERVISED || configuration.provider !== 'claude') return configuration;
  const args = configuration.argv_template as string[], on = roleRemoteControl(workspaceSettings(s), role);
  return on === args.includes('--remote-control') ? configuration : { ...configuration, argv_template: withOption(args, '--remote-control', on ? role : null) };
}

/** The recorded configuration for the generation that takes the applied change; nothing else in it moves. */
export function configurationWith(s: Store, role: string, configuration: Row, { to }: Applied): Row {
  const next: Row = { ...configuration, role_settings: s.role(role) };
  if (configuration.evidence_kind !== SUPERVISED) return next;
  // The next generation's model is held to the same full ids as any Claude start (T4624).
  const problems = configuration.provider === 'claude' ? effectiveClaude(role, { model: to.model ?? null }, to.advisor ?? null).problems : [];
  check(!problems.length, problems.join(' '), 4);
  const effort = to.effort ?? null, key = 'model_reasoning_effort=';
  let args = withOption(configuration.argv_template as string[], '--model', to.model ?? null);
  if (configuration.provider === 'claude') args = withOption(withOption(args, '--advisor', to.advisor ?? null), '--effort', effort);
  else args = withOption(args, '--config', effort && key + JSON.stringify(effort), (value) => value.startsWith(key));
  return { ...next, model: to.model, effort: to.effort, argv_template: args };
}
