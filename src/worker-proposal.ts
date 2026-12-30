// T6237: a number of workers proposed for each model beside the number set, with its reasons, the readings it rests on and
// when it ends (docs/workers-per-model.md, "Proposed numbers"). It is a suggestion: this file writes no setting, and nothing
// that starts, ends or places a worker reads it. The supervisor keeps one reading every SAMPLE_MS; `sassato workers` shows the last.
import { loadavg } from 'node:os';
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { holdActive } from './install-hold.js';
import { machine } from './jobs.js';
import { readOnce } from './look.js';
import { providerOfFamily } from './model-needs.js';
import { PICK_MIN_MB } from './pick.js';
import { familyOf } from './placement.js';
import type { Room } from './supervisor-placement.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { readsToPlace } from './supervisor-reads.js';
import { placesTaken } from './supervisor-start.js';
import { freeName } from './supervisor-workers.js';
import { advisoryUsageStatus, usagePace } from './usage-advisory.js';
import { providerHold } from './usage-readings.js';
import { label, placesOf, same, unfit, wouldDecide, type Model, type Would } from './workers.js';
import { workspaceSettings, type WorkerEntry } from './workspace-settings.js';

const MINUTE = 60_000;
export const SAMPLE_MS = 10 * MINUTE, LASTS_MS = 25 * MINUTE;
/** A number someone set stands as the proposal for this long: whoever set it knew more than the readings do. */
export const MANUAL_MS = 4 * 60 * MINUTE;
/** Memory one more worker may need with the checks it runs (a session alone takes about 250 MB). */
const WORKER_MB = 1024;
/** More only under 3/4 of the cores, fewer from 5/4 of them: between the two the numbers stay, so that they do not swing. */
const LOAD_MORE = 0.75, LOAD_FEWER = 1.25;
const ENTITY = 'workers-proposal';
const PROVIDERS = ['claude', 'codex'] as const;
type Provider = typeof PROVIDERS[number];

interface Item { entry: WorkerEntry; provider: Provider; taken: number; min: number; max: number; limited: boolean; manual?: { by: string; until: number }; /** what this moment's readings alone say */ raw: number; why: string[] }
/** `most`: the workers of this provider that its allowance bears; `more`: it is known well enough to add one. */
interface Allowance { most: number; more: boolean; why: string }
interface Box { more: number; fewer: number; why: string; load: number | null; cores: number | null; mem_mb: number | null; heavy_job: boolean }
export interface Proposed { model: string; number: number; proposed: number; raw: number; why: string[] }
export interface Proposal { at: string; until: string; settings: number; numbers: Proposed[]; taken: Record<Provider, number>;
  readings: Pick<Box, 'load' | 'cores' | 'mem_mb' | 'heavy_job'> & { usage: Row[]; waiting: number } }

const iso = (ms: number): string => new Date(ms).toISOString();
const providerOf = (m: Model): Provider => providerOfFamily(familyOf(m.model)) as Provider;
const settingsId = (s: Store): number => Number(s.get("SELECT max(id) id FROM events WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'", s.ws)?.id ?? 0);
function last(s: Store): Proposal | undefined {
  const row = s.get('SELECT detail FROM events WHERE workspace_id=? AND entity=? ORDER BY id DESC LIMIT 1', s.ws, ENTITY);
  return row && JSON.parse(row.detail);
}

/** Who last changed this model's number, while that still stands. */
function setByHand(s: Store, now: number): (m: Model) => Item['manual'] {
  const list = (value: string | null): WorkerEntry[] => value ? JSON.parse(value) : [];
  const changes = s.all(`SELECT actor,created_at,json_extract(detail,'$.before.workers') was,json_extract(detail,'$.settings.workers') became FROM events
    WHERE workspace_id=? AND entity='workspace' AND action='settings-updated' AND created_at>? ORDER BY id DESC`, s.ws, iso(now - MANUAL_MS))
    .map((r) => ({ by: String(r.actor), until: Date.parse(r.created_at) + MANUAL_MS, was: list(r.was), became: list(r.became) }));
  const numberIn = (entries: WorkerEntry[], m: Model): number | undefined => entries.find((e) => same(e, m))?.number;
  return (m) => changes.find((c) => numberIn(c.was, m) !== numberIn(c.became, m));
}

/** What a provider's limit bears at today's pace: one budget for all its models. What is not known never allows more. */
function allowance(s: Store, provider: Provider, taken: number, now: number): Allowance {
  const status = advisoryUsageStatus(s, now).find((u) => u.provider === provider)!, held = providerHold(s, provider, now);
  if (held || status.placement === 'out') return { most: 0, more: false, why: held ?? `${provider} is out of its limit` };
  // The window that is used up first, as a share of the time to its reset.
  const share = (p: { runsOut?: number; reset: number }): number => Math.max(0, (p.runsOut! - now) / (p.reset - now));
  const known = usagePace(s, provider, now).filter((p) => p.rate !== undefined).sort((a, b) => share(a) - share(b)), first = known[0];
  // That pace was made by the workers there were while it was read, which may not be as many as there are now.
  const since = iso(Math.min(now, ...known.map((p) => p.since!)));
  const before = s.all('SELECT detail FROM events WHERE workspace_id=? AND entity=? AND created_at>=? ORDER BY id DESC LIMIT 64', s.ws, ENTITY, since).map((r) => (JSON.parse(r.detail) as Proposal).taken[provider]);
  const had = Math.max(1, [...before, taken].reduce((a, b) => a + b, 0) / (before.length + 1));
  const most = first ? Math.max(1, Math.floor(had * share(first) + 1e-9)) : 0;
  if (first && share(first) < 1) return { most, more: false, why: `${provider}, ${first.window}: at today's pace the ${Math.round(first.left)}% left ends at ${iso(first.runsOut!)}, before the reset at ${iso(first.reset)}, so it bears about ${most} of the ${Number(had.toFixed(1))} workers that made that pace` };
  const unsure = !status.complete ? `${provider}'s usage is not fully known` : status.placement !== 'normal' ? `${provider} has little of its limit left (${status.placement})`
    : known.length < 2 ? `${provider}'s pace is not known yet` : undefined;
  return unsure ? { most: Infinity, more: false, why: unsure } : { most, more: true, why: `${provider} bears ${most} workers at today's pace` };
}

/** Room on the machine for `more` workers, or `fewer` than there are. A machine that cannot be read gives neither. */
function machineRoom(s: Store, room: Room | undefined): Box {
  const heavy_job = !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1");
  let m: ReturnType<typeof machine> | undefined;
  try { m = machine(); } catch { /* unknown, below */ }
  const load = room?.load ?? loadavg()[1], mem = room?.mem ?? m?.availableMb, cores = m?.cores;
  if (!cores || !mem || !Number.isFinite(load)) return { more: 0, fewer: 0, why: 'the load or the memory of the machine cannot be read', load: null, cores: null, mem_mb: null, heavy_job };
  const box = (more: number, fewer: number, why: string): Box => ({ more, fewer, why, load, cores, mem_mb: mem, heavy_job });
  if (mem < PICK_MIN_MB) return box(0, Math.ceil((PICK_MIN_MB - mem) / WORKER_MB), `${mem} MB available, under ${PICK_MIN_MB} MB`);
  if (load >= cores * LOAD_FEWER) return box(0, 1, `load ${load} on ${cores} cores`);
  if (heavy_job) return box(0, 0, 'a heavy job runs');
  if (load >= cores * LOAD_MORE) return box(0, 0, `load ${load} on ${cores} cores`);
  const more = Math.floor((mem - PICK_MIN_MB) / WORKER_MB);
  return box(more, 0, `${mem} MB available has room for ${more} more`);
}

/** Lowers the numbers until they add up to `total`: free places first, then from the end of the list, which is in order of
 * preference. Never under a human's least, and never a number set by hand. */
function lower(items: Item[], total: number, why: string): void {
  for (const least of [(x: Item) => Math.max(x.min, x.taken), (x: Item) => x.min]) for (const x of [...items].reverse()) {
    const to = Math.max(least(x), x.raw - (items.reduce((n, i) => n + i.raw, 0) - total));
    if (x.manual || to >= x.raw) continue;
    x.raw = to;
    if (!x.why.includes(why)) x.why.push(why);
  }
}

/** A free name on which this work could start, as a start would look for one, beside those counted already. */
function freeSlot(s: Store, m: Model, x: Would, used: Set<string>): ReturnType<typeof freeName> {
  const row = s.task(x.id), read = x.kind === 'read' ? readsToPlace(s).find((r) => r.task === x.id && r.submission === x.read!.submission && r.kind === x.read!.kind) : undefined;
  const target = (x.kind === 'read' ? read?.role : row.owner ?? row.for_role) ?? null, kind = (x.kind === 'read' ? read?.kind : row.for_kind) ?? null;
  return freeName(s, m, kind, target, undefined, (role) => used.has(role) ? `${role} is counted for other work` : target || x.kind === 'read' ? undefined : unfit(s, row, m, false, role)?.text);
}

/** What the readings of this moment propose; undefined with no number set, during a STOP or an install hold. Read only. */
export const propose = (s: Store, now: number, room?: Room): Proposal | undefined => s.snapshot(() => readOnce(s, () => {
  const { workers = [], workers_limits: limits = [] } = workspaceSettings(s), would = wouldDecide(s, { now, room });
  if (!workers.length || !would) return undefined;
  const places = placesOf(s), byHand = setByHand(s, now), settings = settingsId(s), before = last(s);
  const items = workers.map((entry): Item => {
    const limit = limits.find((l) => same(l, entry)), manual = byHand(entry), max = limit?.max ?? entry.number;
    const x: Item = { entry, provider: providerOf(entry), taken: places.filter((p) => same(p, entry)).length, min: limit?.min ?? 0, max, limited: !!limit, raw: entry.number, why: [], ...(manual ? { manual } : {}) };
    if (manual) x.why.push(`set by ${manual.by}, so it stands until ${iso(manual.until)}`);
    else if (max < entry.number) { x.raw = max; x.why.push(`a human's limit is ${max}`); }
    return x;
  });
  const unlisted = (p?: Provider): number => places.filter((x) => !workers.some((e) => same(e, x)) && (!p || providerOf(x) === p)).length;
  const taken = Object.fromEntries(PROVIDERS.map((p) => [p, places.filter((x) => providerOf(x) === p).length])) as Record<Provider, number>;
  const usage = Object.fromEntries(PROVIDERS.map((p) => [p, allowance(s, p, taken[p], now)])) as Record<Provider, Allowance>, box = machineRoom(s, room);

  // Fewer: what a provider's limit does not bear over all its models together, then what the machine does not.
  for (const p of PROVIDERS) if (!usage[p].more) lower(items.filter((x) => x.provider === p), Math.max(0, usage[p].most - unlisted(p)), usage[p].why);
  if (box.fewer) lower(items, Math.max(0, places.length - box.fewer - unlisted()), box.why);

  // More: one place for each task or read that waits because its model is full, while every reading allows it.
  const full = would.filter((x) => x.kind !== 'finished' && x.setting === 'wait' && x.key.split(' ').some((k) => k.startsWith('full:')));
  const sum = (p?: Provider): number => items.reduce((n, x) => n + (!p || x.provider === p ? Math.max(x.raw, x.taken) : 0), unlisted(p));
  const policy = getSupervisorPolicy(s), ceiling = policy ? policy.maximum_workers - (placesTaken(s).size - places.length) : 0, used = new Set<string>();
  for (const work of full) for (const x of items) {
    if (x.manual || !work.key.split(' ').includes(`full:${label(x.entry)}`)) continue;
    const to = Math.max(x.raw, x.taken) + 1, p = usage[x.provider];
    const no = to > x.max ? x.limited ? `a human's limit is ${x.max}` : 'with no limits set by a human no more than its number is proposed (workspace set --workers-limits)'
      : !p.more || sum(x.provider) + 1 > p.most ? p.why
      : sum() + 1 > ceiling ? `the policy allows ${policy?.maximum_workers ?? 0} workers`
      : sum() + 1 > places.length + box.more ? box.why : undefined;
    const slot = no ? { why: no } : freeSlot(s, x.entry, work, used);
    if ('role' in slot) { x.raw = to; used.add(slot.role); x.why.push(`${work.id} waits for a place`); break; }
    if (!x.why.some((w) => w.includes(slot.why))) x.why.push(`${work.id} waits for a place, but ${slot.why}`);
  }

  // A change is proposed when two readings in a row say it, and then the smaller of the two.
  const earlier = before && before.settings === settings && Date.parse(before.at) < now && now < Date.parse(before.until) ? before : undefined;
  const numbers = items.map(({ entry, raw, why }): Proposed => {
    const model = label(entry), { number } = entry, was = earlier?.numbers.find((n) => n.model === model)?.raw ?? number;
    const proposed = raw > number ? Math.max(number, Math.min(raw, was)) : Math.min(number, Math.max(raw, was));
    return { model, number, proposed, raw, why: [...why, ...(proposed === raw ? [] : [`this reading says ${raw}, and a change waits until the next one says it too`])] };
  });
  const status = advisoryUsageStatus(s, now).filter((u) => items.some((x) => x.provider === u.provider));
  const ends = [now + LASTS_MS, ...items.flatMap((x) => x.manual ? [x.manual.until] : []), ...status.flatMap((u) => Object.values(u.windows).flatMap((w) => w.headroom ? [Date.parse(w.headroom.resets_at)] : []))];
  const { load, cores, mem_mb, heavy_job } = box;
  return { at: iso(now), until: iso(Math.min(...ends)), settings, numbers, taken, readings: { load, cores, mem_mb, heavy_job, waiting: full.length,
    usage: status.map((u) => ({ provider: u.provider, state: u.placement, windows: Object.entries(u.windows).map(([window, w]) => ({ window, ...(w.headroom ?? { unknown: w.why }) })) })) } };
}));

/** The supervisor's step: a reading every SAMPLE_MS, and at once when a setting changed or the last one ended. */
export function proposalRound(s: Store, now: number, log: (entry: Row) => void, room?: Room): Proposal | undefined {
  const before = last(s), age = before ? now - Date.parse(before.at) : Infinity;
  if (before && age >= 0 && age < SAMPLE_MS && now < Date.parse(before.until) && before.settings === settingsId(s)) return undefined;
  const made = propose(s, now, room);
  // Asked again in the write: a setting, a STOP or a hold may have come since the readings.
  if (!made || !s.tx(() => made.settings === settingsId(s) && !activeStop(s, [s.requireActor()]) && !holdActive(s) && !!s.event(ENTITY, 'all', 'sampled', made, made.at))) return undefined;
  const changes = made.numbers.filter((n) => n.proposed !== n.number);
  if (changes.length) log({ event: 'workers-proposal', acted: false, until: made.until, numbers: changes });
  return made;
}

/** The last proposal while it holds, or why there is none. */
export function currentProposal(s: Store, now = Date.now()): Proposal | { none: string } {
  if (holdActive(s) || activeStop(s, [s.requireActor()])) return { none: 'a STOP or an install hold stands' };
  const made = last(s);
  if (!made) return { none: 'the supervisor has made none yet' };
  if (made.settings !== settingsId(s)) return { none: `a setting changed after the last one, of ${made.at}` };
  return now >= Date.parse(made.at) && now < Date.parse(made.until) ? made : { none: `the last one, of ${made.at}, ended at ${made.until}` };
}

export function renderProposal(p: Proposal | { none: string }): string[] {
  if ('none' in p) return [`Proposed numbers: none (${p.none}).`];
  const { usage, load, cores, mem_mb, heavy_job, waiting } = p.readings;
  const windows = usage.map((u) => `${u.provider} ${u.windows.map((w: Row) => w.unknown ? `${w.window} unknown (${w.unknown})` : `${w.window} ${Math.round(w.left_percent)}% left until ${w.resets_at}`).join(', ')}`);
  return [
    `Proposed numbers, read ${p.at}, good until ${p.until}. Suggestions only: a number changes when someone sets it (sassato workers set).`,
    ...p.numbers.map((n) => `  ${n.model}: ${n.proposed}${n.proposed === n.number ? ', as set' : ` (set: ${n.number})`}${n.why.length ? `. ${n.why.join('; ')}` : ''}`),
    `  From: ${[...windows, load === null ? 'load and memory unknown' : `load ${load} on ${cores} cores, ${mem_mb} MB available`, `${heavy_job ? 'a' : 'no'} heavy job`, `${waiting} waiting for a full model`].join('; ')}`,
  ];
}
