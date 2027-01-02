// T4725: workers per model (docs/workers-per-model.md), step 1. The setting `workers` is an ordered list of
// MODEL[+ADVISOR]=N. This file reads it, counts the places taken per model and says what the setting would decide at a task
// boundary. It acts only for the names a human has moved under it (T4727, workers_names): finishBySetting here for a finished
// worker, supervisor-workers.ts for a ready task and a requested read. For every other name it is a report.
import type { Row, Store } from './storage.js';
import { CLAUDE_MODEL_ID } from './claude-model.js';
import { activeStop } from './control.js';
import { check } from './errors.js';
import { holdActive } from './install-hold.js';
import { kindSubject, offersTo, slotOf } from './kinds.js';
import { inLook, once } from './look.js';
import { modelKey } from './merges.js';
import { isModelTier, isOpus56, providerOfFamily } from './model-needs.js';
import { classesFor, doesTask, familyOf, isPreferredBy, placementCheck, waitingTierOne } from './placement.js';
import { levelText, mustOf, taskLevels } from './task-levels.js';
import { levelSaid, withLevel } from './category-levels.js';
import { readyRows } from './pick.js';
import { idleBlocker, keptIdle, requestIdleShutdown, workBlocker } from './supervisor-idle.js';
import { areasClosedLast, releasedAt, SAME_FILES_MS, sendOffer } from './supervisor-next.js';
import { liveWorker, noRoomNow, PLACEMENT, placementRoles, startsAsked, type Room } from './supervisor-placement.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { readOf, readRefused, readsToPlace, startedTwice, type ReadRef } from './supervisor-reads.js';
import { sessionsGone } from './supervisor-sessions.js';
import { openStart, placesTaken, rolesAsked } from './supervisor-start.js';
import { providerHold } from './usage-readings.js';
import { freeName, onOffer, taskHeld } from './supervisor-workers.js';
import { currentProposal, renderProposal } from './worker-proposal.js';
import { effortForTask } from './task-effort.js';
import { coordinators, MAX_WORKERS, roleAdvisor, saveWorkers, underWorkers, workspaceSettings, type WorkerEntry, type WorkerLimits } from './workspace-settings.js';

export type Model = Pick<WorkerEntry, 'model' | 'advisor'>;
export const label = ({ model, advisor }: Model): string => advisor ? `${model}+${advisor}` : model;

/** One spelling per model; a context suffix ([1m]) names the same model. A name that cannot be read stands as it is. */
export function keyOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const plain = value.trim().replace(/\[[^\]]*\]$/, '');
  try { return modelKey(plain); } catch { return plain; }
}

/** MODEL[+ADVISOR], each an exact version: an alias such as opus moves by itself, so no number can hold for it. */
export function parseModel(value: string): Model {
  const [model, advisor = null, ...rest] = value.split('+').map(keyOf);
  check(model && !rest.length && (advisor || !value.includes('+')), `${value} is not MODEL or MODEL+ADVISOR`);
  for (const name of [model, advisor]) check(name === null || CLAUDE_MODEL_ID.test(name) || /^gpt-\d/.test(name) && !!familyOf(name), `${name} is not an exact model; write it as claude-opus-5-6`);
  const provider = providerOfFamily(familyOf(model));
  check(provider === 'claude' || provider === 'codex', `${model}: only Claude and Codex workers run under the supervisor`);
  check(!advisor || provider === 'claude' && providerOfFamily(familyOf(advisor)) === 'claude', 'Only a Claude model has an advisor, a Claude model too');
  check(familyOf(advisor) !== 'fable', `${label({ model, advisor })}: Fable does not advise another model`);
  check(familyOf(model) === 'fable' || classesFor(provider, model, advisor).length, `${label({ model, advisor })} does no class of task`);
  return { model, advisor };
}
export function parseNumber(value: string): number {
  check(/^\d{1,2}$/.test(value) && Number(value) <= MAX_WORKERS, `The number is a whole number from 0 to ${MAX_WORKERS}`);
  return Number(value);
}
/** MODEL[+ADVISOR]=N[:reviews-only],…: the whole list in its order, as a human sets it. */
export function parseWorkers(value: string): WorkerEntry[] {
  return value.split(',').map((part) => {
    const [, model, number, only] = /^([^=]+)=([^=:]*)(:reviews-only)?$/.exec(part.trim()) ?? [];
    check(model && number !== undefined, `${part.trim() || 'An empty entry'} is not MODEL[+ADVISOR]=N or MODEL[+ADVISOR]=N:reviews-only`);
    return { ...parseModel(model), number: parseNumber(number), ...(only ? { reviews_only: true as const } : {}) };
  });
}

export const same = (a: Model, b: Model): boolean => a.model === b.model && a.advisor === b.advisor;

/** MODEL[+ADVISOR]=LEAST-MOST,…: what may be proposed for a model (T6237), as a human sets it. */
export function parseLimits(value: string): WorkerLimits[] {
  return value.split(',').map((part) => {
    const [, model, min, max] = /^([^=]+)=(\d+)-(\d+)$/.exec(part.trim()) ?? [];
    check(model, `${part.trim() || 'An empty entry'} is not MODEL[+ADVISOR]=LEAST-MOST`);
    return { ...parseModel(model), min: parseNumber(min), max: parseNumber(max) };
  });
}

/** One number, by a human or a role in workers_setters. A model not listed yet goes last. Nothing that runs changes. */
export function setWorkers(s: Store, value: string, number: string): Row {
  const model = parseModel(value), n = parseNumber(number);
  return s.tx(() => {
    const before = workspaceSettings(s).workers ?? [], was = before.find((e) => same(e, model))?.number ?? null;
    const after = was === null ? [...before, { ...model, number: n }] : before.map((e) => same(e, model) ? { ...e, number: n } : e);
    saveWorkers(s, after);
    return { model: label(model), was, number: n, taken: countOf(placesOf(s), model) };
  });
}

export interface Place extends Model { role: string; state: string }
/**
 * The places taken: every managed record of a worker, whatever its state, and every start asked for with no outcome.
 * A record goes only when the retirement is verified, and a replacement keeps its record, so it takes no second place.
 * The controller, the orchestrator and the other coordinators are not workers.
 */
export function placesOf(s: Store): Place[] {
  const settings = workspaceSettings(s), out = new Set([...coordinators(settings.orchestrator), getSupervisorPolicy(s)?.controller_role]);
  const at = (role: string): Model => ({ model: keyOf(s.role(role).model) ?? 'unknown', advisor: keyOf(roleAdvisor(settings, role)) });
  const places: Place[] = s.all('SELECT role,state,context FROM managed_workers WHERE workspace_id=? ORDER BY role', s.ws).map((w) => ({ role: String(w.role), state: String(w.state), ...recorded(w) ?? at(w.role) }));
  const held = new Set(places.map((p) => p.role));
  for (const role of rolesAsked(s)) if (!held.has(role)) {
    const asked = openStart(s, role)!;
    places.push({ role, state: 'start asked for', ...at(role), ...(asked.model ? { model: keyOf(asked.model)! } : {}), ...(asked.advisor === undefined ? {} : { advisor: keyOf(asked.advisor) }) });
  }
  return places.filter((p) => !out.has(p.role));
}
/** What a generation runs on, from its own launch record: the role may have been changed under it since. */
function recorded(w: Row): Model | undefined {
  const configuration = JSON.parse(String(w.context)).configuration as Row | undefined, model = keyOf(configuration?.model);
  if (!model) return undefined;
  const args: unknown[] = Array.isArray(configuration!.argv_template) ? configuration!.argv_template : [], i = args.indexOf('--advisor');
  return { model, advisor: i < 0 ? null : keyOf(args[i + 1]) };
}
/** T4727: a name such as opus-2 or sonnet-opus-1 is for the models of its family, with an advisor of its second word. */
export function nameFits(role: string, m: Model): boolean {
  const [, family, advisor = null] = /^([a-z]+)(?:-([a-z]+))?-\d+$/.exec(role) ?? [];
  return family === familyOf(m.model) && advisor === (m.advisor === null ? null : familyOf(m.advisor));
}
export const countOf = (places: Place[], model: Model): number => places.filter((p) => same(p, model)).length;

/** T4727: more places are taken of the role's model than its number, so its worker takes nothing new. */
export function aboveNumber(s: Store, role: string): boolean {
  const places = placesOf(s), mine = places.find((p) => p.role === role);
  return !!mine && countOf(places, mine) > ((workspaceSettings(s).workers ?? []).find((e) => same(e, mine))?.number ?? 0);
}

/** T4727: why a name under the setting takes no open task now, an offered one included: the setting may have changed since the
 * offer. Work that names the role is not asked: it goes on with what is its own. */
export function settingRefusal(s: Store, role: string): string | undefined {
  if (!underWorkers(s, role)) return undefined;
  const w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role), mine = placesOf(s).find((p) => p.role === role);
  const why = !w || !mine ? undefined : readOf(w) ? `${role} was started for a review`
    : aboveNumber(s, role) ? `${label(mine)} has more workers than its number`
    : (workspaceSettings(s).workers ?? []).find((e) => same(e, mine))?.reviews_only ? `${label(mine)} is for reviews only` : undefined;
  return why && `${why}, so it takes no open task (sassato workers). Acknowledge the offer, if there was one; a worker with a free place gets the task`;
}

/** What the setting would decide for one worker or task. `key` names the decision without figures that move each round. */
export interface Would { kind: 'finished' | 'read' | 'ready'; id: string; version?: number; needs?: string; worker?: Row; /** what is read */ read?: ReadRef; /** the entry that starts, and on which name when it is acted on */ start?: WorkerEntry; role?: string; /** T6781: why the task's SHOULD does not start */ left?: string; setting: string; reason: string; key: string }
interface Io { now?: number; room?: Room; /** T4727: decide for the names under the setting only, to act on it */ acting?: boolean; /** when acting: the free name for a start of this model, or why there is none */ nameOf?: (m: Model, kind: string | null, target: string | null, refused?: (role: string) => string | undefined) => { role: string } | { why: string }; /** when acting: a task that is not to be started now */ skip?: (row: Row) => boolean; heavyGiven?: boolean }

/**
 * What the setting would decide now, for every worker at a task boundary and every ready task with no worker. Read only.
 * Undefined with no setting, during a STOP of the caller and during an install hold: nothing starts or ends then.
 * Which names stand under the setting is a human's list (workers-names.ts).
 */
export const wouldDecide = (s: Store, io: Io = {}): Would[] | undefined => inLook(s, () => decide(s, io));
function decide(s: Store, { now = Date.now(), room, acting = false, nameOf, skip, heavyGiven: heavyBefore = false }: Io): Would[] | undefined {
  const { workers: entries = [], workers_names: names = [] } = workspaceSettings(s);
  if (!(acting ? names : entries).length || activeStop(s, [s.requireActor()]) || holdActive(s)) return undefined;
  // With names under the setting a start needs a free one of them, in a report as in a round (which knows of a recovery too).
  if (names.length) nameOf ??= (m, kind, target, refused) => target && !names.includes(target) ? { role: target } : freeName(s, m, kind, target, undefined, refused);
  const places = placesOf(s), rows = readyRows(s).rows, out: Would[] = [], given = new Set<number>();
  const started: Model[] = [], policy = getSupervisorPolicy(s);
  // A heavy task given in this same look counts as the round counts it: one at a time.
  let heavyGiven = heavyBefore;
  const give = (row: Row): void => { given.add(row.id); if (row.heavy === 1) heavyGiven = true; };
  const numberOf = (m: Model): number => entries.find((e) => same(e, m))?.number ?? 0;
  const readsOnly = (m: Model): boolean => !!entries.find((e) => same(e, m))?.reviews_only;
  // T6687: what every row asks of the same records is read once in this look.
  const holdOn = (m: Model): string | undefined => { const provider = providerOfFamily(familyOf(m.model))!; return once(s, ['held', provider, now], () => providerHold(s, provider, now)); };
  const allTaken = (): number => once(s, ['places-taken'], () => placesTaken(s).size);
  const taken = (m: Model): number => countOf(places, m) + started.filter((x) => same(x, m)).length;

  // A worker that finished: above its number it ends; else a task on the same files within eight hours; else it ends.
  for (const place of places) {
    const w = place.state === 'running' ? liveWorker(s, place.role) : undefined;
    if (!w || acting && !names.includes(place.role) || workBlocker(s, w) || activeStop(s, [place.role])) continue;
    const say = (setting: string, reason: string, key: string): void => { out.push({ kind: 'finished', id: place.role, worker: w, setting, reason: `${label(place)}: ${reason}`, key }); };
    const count = countOf(places, place), number = numberOf(place);
    if (count > number) { say('retire', `${count} of ${number}, above its number`, 'above'); continue; }
    if (!(now - releasedAt(s, w) < SAME_FILES_MS)) { say('retire', 'eight hours old or more', 'old'); continue; }
    // A reader ends with its verdict, or when its submission was superseded: it is offered no task.
    if (readOf(w)) { say('retire', 'its read is given, or no longer asked of it', 'read'); continue; }
    const last = areasClosedLast(s, place.role);
    // Not one that is on offer already: that worker has not answered yet.
    const next = rows.find((row) => !given.has(row.id) && !onOffer(s, row, now) && !row.owner && !row.for_role && isPreferredBy(row, place.model, place.advisor) && String(row.area ?? '').split(',').some((a) => a && last.includes(a))
      && !offersTo(s, String(w.role), w).some((o) => o.detail.task === `T${row.id}`) && !readsOnly(place) && !placementCheck(s, { act: 'take', role: place.role, task: row }).some(f => f.level === 'refuse') &&
      !unfit(s, row, place) && !noRoomNow(s, row, room, heavyGiven));
    if (!next) { say('retire', 'no ready task on the same files', 'none'); continue; }
    give(next);
    say(`offer T${next.id}`, 'on the same files', 'offer');
  }

  // T4727: then the reads asked of names under the setting, before any task to do: the first entry in order that may read
  // that author and has a free place. An entry for reviews only counts here like any other.
  for (const read of readsToPlace(s)) {
    if (skip?.(read.row)) continue;
    const { role: target = null, kind = null } = read, waits: { key: string; text: string }[] = [], light = { ...read.row, category: 'review', heavy: 0 };
    let chosen: WorkerEntry | undefined, role = target ?? undefined;
    if (startedTwice(s, read, target ?? undefined, kind ?? undefined)) waits.push({ key: 'twice', text: 'started twice for this submission without a verdict' });
    else for (const entry of entries) {
      const slot = kind ? kindSubject(kind) : undefined, family = familyOf(entry.model);
      if (target ? !nameFits(target, entry) : slot!.family !== family || slot!.advisor_family && slot!.advisor_family !== familyOf(entry.advisor)) continue;
      const why = readRefused(s, read, target ?? 'new reader', { ...entry, effort: effortForTask(read.row, { provider: providerOfFamily(family), model: entry.model }, true).effort }), count = taken(entry), held = holdOn(entry);
      if (why) waits.push({ key: `unfit:${label(entry)}`, text: `${label(entry)} may not read it: ${why}` });
      else if (count >= entry.number) waits.push({ key: `full:${label(entry)}`, text: `${label(entry)} ${count} of ${entry.number}` });
      else if (held) waits.push({ key: `held:${label(entry)}`, text: `${label(entry)} held, ${held}` });
      else {
        const free = nameOf?.(entry, kind, target);
        if (free && 'why' in free) { waits.push({ key: `name:${label(entry)}`, text: `${label(entry)} ${free.why}` }); continue; }
        chosen = entry; role = free?.role ?? role; break;
      }
    }
    const no = chosen && (policy && allTaken() + started.length >= policy.maximum_workers ? `the policy's ${policy.maximum_workers} workers are all in use or asked for` : noRoomNow(s, light, room));
    const base = { kind: 'read' as const, id: read.task, version: Number(read.row.version), read: { submission: read.submission, ...(kind ? { kind } : {}) } }, who = target ?? kind;
    if (chosen && !no) {
      out.push({ ...base, start: chosen, ...(role ? { role } : {}), setting: `start ${label(chosen)}${role ? ` as ${role}` : ''} to read it`, reason: `${taken(chosen)} of ${chosen.number} taken`, key: 'start' });
      started.push(chosen);
    } else out.push({ ...base, setting: 'wait', reason: `asked of ${who}: ${no ?? (waits.map((x) => x.text).join(', ') || 'no model in workers is one')}`, key: no ? 'room' : waits.map((x) => x.key).join(' ') || 'none' });
  }

  // A ready task with no worker: the first entry that may do it and has a free place starts fresh; else it waits.
  const queue = [...rows], behind = new Set<Row>();
  next: for (let turn = 0; turn < queue.length; turn++) {
    const row = queue[turn];
    if (given.has(row.id) || skip?.(row)) continue;
    const target = (row.owner ?? row.for_role) as string | null, needs = String(row.needs ?? 'opus');
    let models: WorkerEntry[] = entries;
    if (target && acting && !names.includes(target)) continue;
    if (target) {
      // Named work is for that name's model. A name the supervisor does not run, or one that is there, is no concern here.
      const named = (): Row => once(s, ['role', target], () => s.role(target));
      if (once(s, ['not-ours', target], () => !policy?.worker_roles.includes(target) || named().kind !== 'agent' || coordinators(workspaceSettings(s).orchestrator).includes(target)
        || !!s.get('SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, target) || !!openStart(s, target)
        || (names.includes(target) ? !sessionsGone(s, target) : !!s.get('SELECT 1 FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, target)))) continue;
      const m = { model: keyOf(named().model) ?? 'unknown', advisor: keyOf(roleAdvisor(workspaceSettings(s), target)) };
      models = [entries.find((e) => same(e, m)) ?? { ...m, number: 0 }];
      // T4727: a name under the setting runs on whichever entry of its family has a place, not on the model it had last.
      if (names.includes(target)) models = entries.filter((e) => nameFits(target, e));
    }
    const waits: { key: string; text: string }[] = [];
    let chosen: WorkerEntry | undefined, role: string | undefined;
    // T6781: the SHOULD's model first; the others that meet the MUST after it, and why it was left is kept.
    const { model: wanted } = taskLevels(row).should, preferred = (m: Model): boolean => isPreferredBy(row, m.model, m.advisor);
    let left = wanted && !models.some(preferred) ? `${wanted} is not in the workers setting for it` : undefined;
    if (wanted) models = [...models.filter(preferred), ...models.filter((m) => !preferred(m))];
    const kept = names.length && (!target || names.includes(target)) ? taskHeld(s, row, now) : undefined;
    if (kept) { waits.push({ key: 'kept', text: kept }); models = []; }
    if (target && once(s, ['stop', target], () => activeStop(s, [target]))) { waits.push({ key: 'stop', text: `a STOP is active for ${target}` }); models = []; }
    for (const entry of models) {
      const why = unfit(s, row, entry, !!target, target ?? undefined);
      if (why) { if (why.rule || target) waits.push({ key: `unfit:${label(entry)}`, text: `${label(entry)} ${why.text}` }); continue; }
      // T4727: what is ready here is a task to do, never a read of someone's work.
      if (entry.reviews_only) { waits.push({ key: `reads:${label(entry)}`, text: `${label(entry)} reviews only` }); continue; }
      const count = taken(entry), held = holdOn(entry);
      if (count >= entry.number) waits.push({ key: `full:${label(entry)}`, text: `${label(entry)} ${count} of ${entry.number}` });
      else if (held) waits.push({ key: `held:${label(entry)}`, text: `${label(entry)} held, ${held}` });
      else {
        const refusedAs = (role: string) => target ? undefined : unfit(s, row, entry, false, role)?.text, free = nameOf?.(entry, row.for_kind, target, refusedAs);
        if (free && 'why' in free) { waits.push({ key: `name:${label(entry)}`, text: `${label(entry)} ${free.why}` }); continue; }
        const slot = free?.role ?? target ?? undefined;
        if (row.needs === 'tier-2' && isOpus56(entry.model) &&
            effortForTask(row, { provider: 'claude', model: entry.model }).effort === 'high') {
          const higher = waitingTierOne(rows, slot, candidate => {
            if (given.has(candidate.id) || skip?.(candidate) || taskHeld(s, candidate, now) || noRoomNow(s, candidate, room, heavyGiven)) return false;
            if (slot && candidate.for_kind && !slotOf(s, slot, candidate.for_kind)) return false;
            // As its own turn above judges it, and as this slot: one that either refuses would not start, and holds nothing back.
            const named = candidate.owner ?? candidate.for_role;
            return !unfit(s, candidate, entry, !!named, named ?? undefined) && !(slot && unfit(s, candidate, entry, !!named, slot));
          });
          if (higher) {
            // T6781: tier-1 work goes first, and the SHOULD has the next place when there is one: it steps behind that task.
            let after = wanted && preferred(entry) ? queue.indexOf(higher, turn + 1) : -1;
            if (after > 0) {
              while (behind.has(queue[after + 1])) after += 1;
              behind.add(row); queue.splice(after + 1, 0, row); continue next;
            }
            waits.push({ key: `tier-1:${label(entry)}`, text: `Tier-1 task T${higher.id} is ready for ${slot ?? label(entry)}` });
            continue;
          }
        }
        chosen = entry; role = free?.role; break;
      }
    }
    if (chosen && wanted && !preferred(chosen)) left ??= waits.find((x) => models.some((m) => preferred(m) && x.key.endsWith(`:${label(m)}`)))?.text ?? `${wanted} does not do it`;
    else left = undefined;
    if (chosen) {
      // The human's ceiling counts every place, coordinators' too, as today's start check does.
      const used = allTaken() + started.length;
      const full = policy && used >= policy.maximum_workers ? `the policy's ${policy.maximum_workers} workers are all in use or asked for` : undefined;
      const no = full ?? noRoomNow(s, row, room, heavyGiven);
      if (no) { waits.push({ key: full ? 'ceiling' : 'room', text: no }); chosen = undefined; }
    }
    const base = { kind: 'ready' as const, id: `T${row.id}`, version: Number(row.version), needs };
    if (chosen) {
      const count = taken(chosen);
      out.push({ ...base, start: chosen, ...(role ? { role } : {}), ...(left ? { left } : {}), setting: `start ${label(chosen)}${role ?? target ? ` as ${role ?? target}` : ''}`,
        reason: `${count} of ${chosen.number} taken${left ? `; its SHOULD is left: ${left}` : ''}`, key: left ? 'start-other' : 'start' });
      started.push(chosen); give(row);
    } else out.push({ ...base, setting: 'wait', reason: `${needs}${levelSaid(row)}: ${waits.map((x) => x.text).join(', ') || 'no model in workers does it'}`, key: waits.map((x) => x.key).join(' ') || 'none' });
  }
  return out;
}

/**
 * T4727: a finished worker whose name is under the setting, in the transaction that asks it: above its number it is asked
 * to finish; else it is offered a ready task on the same files; else it is asked to finish. The caller has checked that
 * the generation may be acted on. Nothing is ended here, and nothing is asked of a worker that holds work.
 */
export function finishBySetting(s: Store, w: Row, io: Io = {}): Would | undefined {
  const x = wouldDecide(s, { ...io, acting: true })?.find((d) => d.kind === 'finished' && d.id === w.role && d.worker!.id === w.id && d.worker!.generation === w.generation);
  if (!x) return undefined;
  if (x.key === 'offer') sendOffer(s, w, x.setting.slice('offer '.length));
  else requestIdleShutdown(s, w);
  return x;
}

/** Why this model may not do the task: its class or kind (`rule` false: another kind of work), or a placement rule. Work
 * named for a role keeps an older class or a kind that does not fit: whoever named it chose so. A tier always holds. */
export function unfit(s: Store, task: Row, m: Model, named = false, role = 'new worker'): { rule: boolean; text: string } | undefined {
  const row = withLevel(s, task);
  const family = familyOf(m.model), advisor_family = familyOf(m.advisor), provider = providerOfFamily(family) ?? null, needs = String(row.needs ?? 'opus');
  const { effort } = effortForTask(row, { provider, model: m.model, advisor: m.advisor }), must = mustOf(row);
  if ((!named || isModelTier(needs)) && !doesTask(row, { provider, model: m.model, advisor: m.advisor, effort })) return { rule: false, text: `does not do ${must ? levelText(must) : needs}` };
  if (row.for_kind && !named) {
    const kind = kindSubject(String(row.for_kind));
    if (kind.family !== family || kind.advisor_family && kind.advisor_family !== advisor_family) return { rule: false, text: `is not ${row.for_kind}` };
  }
  const refused = placementCheck(s, { act: 'take', role, task: row, subject: { provider, family, advisor_family, model: m.model, effort } }).find((f) => f.level === 'refuse');
  return refused ? { rule: true, text: `refused: ${refused.text}` } : undefined;
}

/** What is decided today for the same worker or task, read from the records after the round. */
export function today(s: Store, x: Would): { text: string; key: string } {
  const as = (text: string, key = text) => ({ text, key });
  if (x.kind === 'finished') {
    const w = x.worker!, start = openStart(s, x.id), now = s.get('SELECT generation FROM managed_workers WHERE id=?', w.id);
    if (!now) return as(start ? `retired, and a start asked for ${start.task}` : 'retired');
    if (now.generation !== w.generation) return as('replaced');
    // The latest word on this generation: an offer on the same files, or the request to finish.
    const last = s.get(`SELECT action,detail FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id=? AND action IN ('offered','requested')
      AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1`, s.ws, x.id, w.id, w.generation);
    if (last) return as(last.action === 'offered' ? `offered ${JSON.parse(last.detail).task}` : 'asked to finish');
    const why = idleBlocker(s, w);
    return as(why ? `kept: ${why}` : 'not asked yet');
  }
  const start = startsAsked(s).find((r) => r.task === x.id);
  if (start) return as(`a start asked for ${start.role} (${label(placesOf(s).find((p) => p.role === start.role) ?? { model: 'not a worker', advisor: null })})`, `start ${start.role}`);
  if (x.kind === 'read') return as('waits for its reader', 'waits');
  const placed = s.get(`SELECT action,detail FROM events WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN ('waiting','assigned','queued-next','offered','fresh-start')
    AND json_extract(detail,'$.version')=? ORDER BY id DESC LIMIT 1`, s.ws, PLACEMENT, x.id, x.version ?? null);
  if (placed) {
    const { role, reason } = JSON.parse(placed.detail);
    return placed.action === 'waiting' ? as(`waits: ${reason}`, 'waits') : as(`${placed.action} ${role}`);
  }
  const row = s.task(x.id), named = row.owner ?? row.for_role;
  if (named) return as(`stays with ${named}`);
  return as(placementRoles(s).length ? 'not placed' : 'left to the pick: placement_roles is empty', 'none');
}

/** What was said by this log, so that each thing is said once while the supervisor runs. */
const saidBy = new WeakMap<object, Map<string, Set<string>>>();
type Log = (entry: Row) => void;

/** T5214: the comparison is a quarter of a round's work and decides nothing, so it is made in the first round and every tenth after it. */
const EVERY = 10, rounds = new WeakMap<object, number>();
/** Before the round's own decisions. A failure is logged and leaves the round alone. */
export function workersBefore(s: Store, now: number, io: { log: Log; room?: Room }): Would[] {
  const round = rounds.get(io.log) ?? 0;
  rounds.set(io.log, round + 1);
  if (round % EVERY) return [];
  try { return s.snapshot(() => wouldDecide(s, { now, room: io.room })) ?? []; } catch (error) { failed(io.log, error); return []; }
}
/** After them: a line per worker or task with both decisions, once for each pair while the task's version stands. */
export function workersAfter(s: Store, would: Would[], io: { log: Log }): void {
  if (!would.length) return;
  try {
    const before = saidBy.get(io.log) ?? new Map<string, Set<string>>(), kept = new Map<string, Set<string>>();
    inLook(s, () => { for (const x of would) {
      const now = today(s, x), subject = `${x.kind} ${x.id} ${x.version ?? `${x.worker!.id}/${x.worker!.generation}`}`, key = `${x.setting}|${x.key}|${now.key}`;
      const lines = before.get(subject) ?? new Set<string>();
      kept.set(subject, lines);
      if (lines.has(key)) continue;
      lines.add(key);
      io.log({ event: 'workers', acted: false, ...(x.kind === 'finished' ? { finished: x.id, generation: x.worker!.generation } : x.kind === 'read' ? { read: x.id } : { ready: x.id, needs: x.needs }), setting: x.setting, reason: x.reason, today: now.text });
    } });
    saidBy.set(io.log, kept);
  } catch (error) { failed(io.log, error); }
}
const failed = (log: Log, error: unknown): void => log({ event: 'workers', step: 'skipped', reason: String((error as Error).message ?? error).slice(0, 500) });

/** `sassato workers`: each entry with its number and the sessions on it, and what the setting would decide beside today. */
export function workersReport(s: Store, limit = 50, io: Io = {}): Row {
  return s.snapshot(() => inLook(s, () => {
    const { workers, workers_setters = [], workers_names = [], workers_limits = [] } = workspaceSettings(s), places = placesOf(s), entries = workers ?? [];
    const on = (m: Model) => places.filter((p) => same(p, m)).map(({ role, state }) => ({ role, state }));
    const others = [...new Map(places.filter((p) => !entries.some((e) => same(e, p))).map((p) => [label(p), p])).values()];
    const would = wouldDecide(s, io), lines = (would ?? []).slice(0, limit).map((x) => ({ ...(x.kind === 'finished' ? { finished: x.id } : x.kind === 'read' ? { read: x.id } : { ready: x.id, needs: x.needs }), setting: x.setting, reason: x.reason, today: today(s, x).text }));
    const maximum = getSupervisorPolicy(s)?.maximum_workers ?? null, sum = entries.reduce((n, e) => n + e.number, 0);
    return {
      workers: entries.map((e) => ({ model: label(e), number: e.number, ...(e.reviews_only ? { reviews_only: true } : {}), taken: on(e).length, on: on(e) })),
      not_listed: others.map((m) => ({ model: label(m), number: 0, taken: on(m).length, on: on(m) })),
      sum, maximum_workers: maximum, workers_setters,
      acts: workers_names.length > 0, workers_names,
      ...(entries.length ? { limits: workers_limits.map((l) => ({ model: label(l), least: l.min, most: l.max })), proposal: currentProposal(s, io.now) } : {}),
      // T4844: a worker with no task that is not ended holds its place, so it is named with what keeps it.
      kept: places.flatMap((p) => { const w = p.state === 'running' ? liveWorker(s, p.role) : undefined, reason = w && keptIdle(s, w); return reason ? [{ role: p.role, reason }] : []; }),
      ...(would ? { decisions: lines, omitted: would.length - lines.length } : { decisions: [], none: !entries.length ? 'no number is set' : 'a STOP or an install hold stands: nothing starts or ends' }),
    };
  }));
}

/** For a reader at a terminal; --json has the same. */
export function renderWorkers(r: Row): string {
  const who = (e: Row) => e.on.map((x: Row) => x.state === 'running' ? x.role : `${x.role} (${x.state})`).join(', ');
  const line = (e: Row) => `  ${e.model}  ${e.taken} of ${e.number}${e.reviews_only ? ', reviews only' : ''}${e.on.length ? `: ${who(e)}` : ''}`;
  return [
    `Workers per model (places taken of the number). ${r.acts ? `The setting decides for ${r.workers_names.join(', ')}; for every other name it is a report.` : 'A report: no name is under the setting, so it decides nothing.'}`,
    ...(r.workers.length ? r.workers.map(line) : ['  no number is set']),
    ...(r.not_listed.length ? ['Not listed, so the number is 0:', ...r.not_listed.map(line)] : []),
    ...(r.maximum_workers !== null ? [`The numbers add up to ${r.sum}; the policy allows ${r.maximum_workers} workers.`] : []),
    ...(r.proposal ? renderProposal(r.proposal) : []),
    ...(r.kept.length ? ['With no task, and kept:', ...r.kept.map((k: Row) => `  ${k.role} ${k.reason}`)] : []),
    ...(r.none && r.workers.length ? [`No decision to show: ${r.none}.`] : []),
    ...(r.decisions.length ? ['What the setting would decide, and what is decided today:', ...r.decisions.map((d: Row) => `  ${d.finished ? `${d.finished} finished` : d.read ? `${d.read} to read` : d.ready}: ${d.setting} (${d.reason}). Today: ${d.today}`)] : []),
    ...(r.omitted ? [`  and ${r.omitted} more (--limit)`] : []),
  ].join('\n');
}
