// T6239: one read of whether the planning and the supervisor do their part (docs/commands.md, "Oversight"). It puts together what the
// records say already and judges nothing anew: what the setting would decide (workers.ts), the pace of the usage
// (usage-advisory.ts), the proposed numbers (worker-proposal.ts) and estimates beside what was measured (task-runtime.ts).
// It writes nothing, and nothing that starts, places or ends a worker reads it. What is not known is said to be unknown.
import type { Row, Store } from './storage.js';
import { activeStop } from './control.js';
import { runningEffort } from './effort-change.js';
import { check } from './errors.js';
import { holdActive, holdReason } from './install-hold.js';
import { kindSubject } from './kinds.js';
import { inLook } from './look.js';
import { isModelTier, providerOfFamily } from './model-needs.js';
import { readyRows, WAKEABLE_TASK_SQL } from './pick.js';
import { familyOf } from './placement.js';
import type { Room } from './supervisor-placement.js';
import { getSupervisorPolicy } from './supervisor-policy.js';
import { readOf, readRefused, readsToPlace } from './supervisor-reads.js';
import { effortForTask } from './task-effort.js';
import { effortRank } from './task-levels.js';
import { taskRuntime } from './task-runtime.js';
import { advisoryUsageStatus, latestUsage, usagePace, usagePaceContext } from './usage-advisory.js';
import { providerHold } from './usage-readings.js';
import { currentProposal } from './worker-proposal.js';
import { countOf, label, nameFits, placesOf, same, today, unfit, wouldDecide, type Would } from './workers.js';
import { coordinators, workspaceSettings, type WorkerEntry } from './workspace-settings.js';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** Finished tasks this far back are compared with their estimates. */
export const ESTIMATE_DAYS = 7;
/** A running supervisor leaves a reading every ten minutes; none for this long is said. */
export const QUIET_MS = 30 * MINUTE;
const DECISIONS = ['supervisor-start', 'supervisor-placement', 'supervisor-idle', 'supervisor-read', 'supervisor-effort', 'supervisor-replace', 'supervisor-recovery', 'supervisor-restart'];
const SIGNS = [...DECISIONS, 'supervisor', 'usage-advisory', 'workers-proposal'];
const PLANNING = ['created', 'updated', 'reassigned', 'reassign-asked', 'dependency-added', 'dependency-removed', 'handed-off'];

const iso = (ms: number): string => new Date(ms).toISOString();
const short = (text: unknown, most = 100): string => { const s = String(text ?? ''); return s.length > most ? `${s.slice(0, most - 1)}…` : s; };
const cut = <T>(rows: T[], limit: number): { rows: T[]; omitted: number } => ({ rows: rows.slice(0, limit), omitted: Math.max(0, rows.length - limit) });

/** The newest event of these entities by this role. Of what it says only a supervisor's own reason is kept, never a note or a mail. */
function newest(s: Store, actor: string, entities: string[], now: number, actions?: string[]): Row | null {
  const found = entities.flatMap((entity) => s.get(`SELECT id,entity,entity_id,action,json_extract(detail,'$.reason') reason,created_at FROM events
    WHERE workspace_id=? AND entity=? AND actor=?${actions ? ` AND action IN (${actions.map(() => '?').join(',')})` : ''} ORDER BY id DESC LIMIT 1`, s.ws, entity, actor, ...(actions ?? [])) ?? []);
  const last = found.sort((a, b) => Number(b.id) - Number(a.id))[0];
  return last ? { event: `E${last.id}`, at: last.created_at, minutes_ago: Math.max(0, Math.round((now - Date.parse(last.created_at)) / MINUTE)), about: last.entity_id, what: entities.length > 1 ? `${last.entity} ${last.action}` : last.action,
    ...(last.entity !== 'task' && last.reason ? { reason: short(last.reason, 300) } : {}) } : null;
}

/** Open, parked and running work without a tier, an effort, a time or a machine demand somebody chose; what is ready first. */
function planning(s: Store, limit: number): Row {
  const ready = new Set(readyRows(s).rows.map((row) => row.id)), missing = { tier: 0, effort: 0, minutes: 0, demand: 0 };
  const tasks = s.all(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.status IN ('open','doing','blocked') AND t.kind='work' AND t.human_only=0 AND t.spare=0 AND ${WAKEABLE_TASK_SQL} ORDER BY t.priority DESC,t.id`, s.ws);
  const lacking = tasks.flatMap((task) => {
    const lacks = ([['tier', !isModelTier(task.needs)], ['effort', !task.effort && !task.must_effort], ['minutes', task.expected_active_minutes == null], ['demand', !task.heavy && !task.expected_machine_demand]] as const).filter(([, no]) => no).map(([what]) => what);
    for (const what of lacks) missing[what]++;
    return lacks.length ? [{ task: `T${task.id}`, status: ready.has(task.id) ? 'ready' : String(task.status), lacks, title: short(task.title) }] : [];
  });
  const order = ['ready', 'doing', 'open', 'blocked'], { rows, omitted } = cut(lacking.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)), limit);
  return { looked_at: tasks.length, incomplete: lacking.length, ready: ready.size, ready_incomplete: lacking.filter((x) => x.status === 'ready').length, missing, tasks: rows, omitted };
}

/** What finished tasks were expected to take when they were begun, beside what was measured. */
function estimates(s: Store, now: number, limit: number): Row {
  const since = iso(now - ESTIMATE_DAYS * DAY), where = `FROM tasks t WHERE t.workspace_id=? AND t.status='done' AND t.kind='work' AND t.human_only=0 AND t.completed_at>=? AND ${WAKEABLE_TASK_SQL}`;
  const finished = Number(s.get(`SELECT count(*) n ${where}`, s.ws, since)!.n);
  const compared = s.all(`SELECT t.* ${where} AND (t.expected_active_minutes IS NOT NULL OR t.expected_machine_demand IS NOT NULL) ORDER BY t.completed_at DESC,t.id DESC`, s.ws, since).flatMap((task) => {
    // The estimate the first attempt began with: one written later says nothing of how well it was planned.
    const run = taskRuntime(s, task), first = run.attempt_count === run.attempts.length ? run.attempts.at(-1) : undefined, from = first?.started_at ? first : task;
    const expected: number | null = from.expected_active_minutes ?? null, demand: string | null = from.expected_machine_demand ?? null, actual: number | null = run.actual_active_minutes;
    if (expected === null && demand === null) return [];
    return [{ task: `T${task.id}`, expected_minutes: expected, actual_minutes: actual === null ? null : Math.round(actual * 10) / 10, ratio: expected && actual !== null ? Math.round(actual / expected * 100) / 100 : null,
      expected_demand: demand, load_at_finish: run.finish_observation?.load_1m ?? null, available_mib_at_finish: run.finish_observation?.available_mib ?? null, title: short(task.title) }];
  });
  const known = compared.filter((x) => x.ratio !== null), sum = (key: 'expected_minutes' | 'actual_minutes') => Math.round(known.reduce((n, x) => n + x[key]!, 0));
  const off = (x: { ratio: number | null }): number => x.ratio === null ? -1 : Math.abs(Math.log(Math.max(x.ratio, 0.01)));
  const { rows, omitted } = cut(compared.sort((a, b) => off(b) - off(a)), limit);
  return { since, finished, estimated: compared.length, measured: known.length, expected_minutes: known.length ? sum('expected_minutes') : null, actual_minutes: known.length ? sum('actual_minutes') : null, tasks: rows, omitted };
}

/** Whether this model may do the task or give the read, whatever its number, the machine and the usage say now. */
function mayDo(s: Store, x: Would, entry: WorkerEntry): boolean {
  if (x.kind === 'ready') {
    const row = s.task(x.id), target: string | null = row.owner ?? row.for_role ?? null;
    return !entry.reviews_only && (!target || nameFits(target, entry)) && !unfit(s, row, entry, !!target, target ?? undefined);
  }
  const read = readsToPlace(s).find((r) => r.task === x.id && r.submission === x.read!.submission && r.kind === x.read!.kind);
  if (!read) return false;
  const kind = read.kind ? kindSubject(read.kind) : undefined, family = familyOf(entry.model);
  if (read.role ? !nameFits(read.role, entry) : kind?.family !== family || !!kind?.advisor_family && kind.advisor_family !== familyOf(entry.advisor)) return false;
  return !readRefused(s, read, read.role ?? 'new reader', { ...entry, effort: effortForTask(read.row, { provider: providerOfFamily(family), model: entry.model }, true).effort });
}

/** Free places beside the ready work that may go to them and why it does not, and the workers that hold no work. */
function places(s: Store, now: number, limit: number, paused: string | undefined, room?: Room): Row {
  const entries = workspaceSettings(s).workers ?? [], taken = placesOf(s);
  const would = paused ? undefined : wouldDecide(s, { now, room });
  const say = (x: Would): Row => ({ ...(x.kind === 'read' ? { read: x.id } : { task: x.id }), setting: x.setting, reason: x.reason, today: today(s, x).text });
  const models = entries.map((entry) => {
    const on = countOf(taken, entry), free = Math.max(0, entry.number - on), fits = free && would ? would.filter((x) => x.kind !== 'finished' && mayDo(s, x, entry)) : [];
    const { rows, omitted } = cut(fits, limit);
    return { model: label(entry), number: entry.number, taken: on, free, held: providerHold(s, providerOfFamily(familyOf(entry.model))!, now) ?? null, ready: would && free ? fits.length : null, work: rows.map(say), omitted };
  });
  return {
    models, ...(would ? {} : { unknown: paused ?? (entries.length ? `a STOP covers ${s.actor}` : 'no number is set (workers set)') }),
    not_listed: taken.filter((p) => !entries.some((e) => same(e, p))).map((p) => ({ role: p.role, model: label(p) })),
    idle: (would ?? []).filter((x) => x.kind === 'finished').map((x) => ({ role: x.id, setting: x.setting, reason: x.reason, today: today(s, x).text })),
  };
}

function usage(s: Store, now: number): Row[] {
  const warned = new Map(usagePaceContext(s, now).map(({ id, text }) => [id, text]));
  return advisoryUsageStatus(s, now).map(({ provider, placement, windows }) => {
    const paces = usagePace(s, provider, now), kept = latestUsage(s, provider);
    return {
      provider, state: placement, held: providerHold(s, provider, now) ?? null, warning: warned.get(provider) ?? null,
      windows: (['short', 'weekly'] as const).map((window) => {
        const { headroom, why } = windows[window], pace = paces.find((p) => p.window === window), read = Date.parse(kept?.windows[window]?.reading?.read_at ?? '');
        const state = !headroom ? 'unknown' : headroom.left_percent <= 0 ? 'out' : pace?.rate === undefined ? 'unknown' : pace.runsOut! < pace.reset ? 'off' : 'lasts';
        return {
          window, left_percent: headroom?.left_percent ?? null, read_at: Number.isFinite(read) ? iso(read) : null, resets_at: headroom?.resets_at ?? null, pace: state,
          points_per_hour: pace?.rate === undefined ? null : Math.round(pace.rate * 100) / 100, runs_out_at: state === 'off' ? iso(pace!.runsOut!) : null,
          ...(state === 'unknown' ? { why: why ?? 'its readings do not span half an hour yet' } : {}),
        };
      }),
    };
  });
}

/** The effort each supervised worker runs at beside the one its task asks for. A worker that reads for another is left out. */
function efforts(s: Store): Row[] {
  return s.all('SELECT * FROM managed_workers WHERE workspace_id=? ORDER BY role', s.ws).filter((w) => !readOf(w)).flatMap((w) =>
    s.all("SELECT * FROM tasks WHERE workspace_id=? AND owner=? AND status='doing' ORDER BY id", s.ws, w.role).map((task) => {
      const runs = runningEffort(s, w.role), at = effortRank(runs?.effort), least = effortRank(task.must_effort), wanted = effortRank(task.effort);
      const compared = at < 0 || least < 0 && wanted < 0 ? 'unknown' : at < least ? 'below the least it must have' : wanted < 0 ? 'enough' : at < wanted ? 'below' : at > wanted ? 'above' : 'as recommended';
      return { role: w.role, task: `T${task.id}`, running: runs?.effort ?? null, source: runs?.source ?? null, recommended: task.effort ?? null, least: task.must_effort ?? null, compared };
    }));
}

/** `sassato oversight`: for a human, a coordinator or a role a human lets set the numbers. */
export function oversight(s: Store, { limit = 10, now = Date.now(), room }: { limit?: number; now?: number; room?: Room } = {}): Row {
  return s.snapshot(() => inLook(s, () => {
    const actor = s.requireActor(), settings = workspaceSettings(s), orchestrator = settings.orchestrator ?? null;
    check(s.role(actor).kind === 'human' || [...coordinators(orchestrator), ...(settings.workers_setters ?? [])].includes(actor), 'Only a human, a coordinator or a role in workers_setters reads the oversight', 3);
    const controller = getSupervisorPolicy(s)?.controller_role ?? null, hold = holdActive(s);
    let stop: boolean | null = null;
    // A stop file that cannot be read is no proof that work may go on.
    try { stop = activeStop(s, controller ? [controller] : []); } catch { /* unknown */ }
    const paused = stop ? 'a STOP covers the supervisor' : stop === null ? 'whether a STOP stands cannot be read' : hold ? holdReason(hold) : undefined;
    const sign = controller ? newest(s, controller, SIGNS, now) : null, proposal = paused ? { none: paused } : currentProposal(s, now);
    return {
      workspace: s.workspace, at: iso(now), paused: paused ?? null,
      stopped_roles: s.all('SELECT role FROM stop_requests WHERE workspace_id=? AND cleared_at IS NULL ORDER BY role', s.ws).map((r) => r.role),
      supervisor: { role: controller, last_decision: controller ? newest(s, controller, DECISIONS, now) : null, last_sign: sign && { at: sign.at, minutes_ago: sign.minutes_ago }, quiet: sign ? now - Date.parse(sign.at) > QUIET_MS : null },
      orchestrator: { role: orchestrator, last_planning: orchestrator ? newest(s, orchestrator, ['task'], now, PLANNING) : null },
      planning: planning(s, limit), estimates: estimates(s, now, limit), places: places(s, now, limit, paused, room), usage: usage(s, now),
      proposal: 'none' in proposal ? proposal : { at: proposal.at, until: proposal.until, numbers: proposal.numbers.map(({ model, number, proposed, why }) => ({ model, number, proposed, why })) },
      effort: efforts(s),
    };
  }));
}

/** For a reader at a terminal; --json has the same and more. */
export function renderOversight(r: Row): string {
  const ago = (e: Row | null): string => e ? `${e.minutes_ago} min ago` : 'none on record', more = (n: number, by = '  '): string[] => n ? [`${by}and ${n} more (--limit)`] : [];
  const event = (e: Row | null): string => e ? `${ago(e)}: ${e.what}, ${e.about}${e.reason ? ` (${e.reason})` : ''}` : ago(e);
  const { supervisor: sup, orchestrator: orch, planning: p, estimates: e, places: at } = r;
  const minutes = (n: number | null): string => n === null ? 'unknown' : `${n} min`;
  const withWork = at.models.filter((m: Row) => m.free && m.ready);
  const pace = (w: Row): string => w.pace === 'off' ? `OFF PACE at ${w.points_per_hour} points an hour, out at ${w.runs_out_at}` : w.pace === 'lasts' ? `lasts at ${w.points_per_hour} points an hour` : w.pace === 'out' ? 'used up' : `pace unknown (${w.why}; last read ${w.read_at ?? 'never'})`;
  return [
    `Oversight of ${r.workspace} at ${r.at}. A read: it changes, starts and sends nothing.`,
    `Paused: ${r.paused ?? 'no'}.${r.stopped_roles.length ? ` STOP asked of ${r.stopped_roles.join(', ')}.` : ''}`,
    sup.role ? `Supervisor (${sup.role}): last decision ${event(sup.last_decision)}. Last sign of it ${ago(sup.last_sign)}${sup.quiet ? ', longer than a running supervisor is quiet' : ''}.` : 'Supervisor: unknown (no policy is set).',
    orch.role ? `Orchestrator (${orch.role}): last planning ${event(orch.last_planning)}.` : 'Orchestrator: unknown (none is set).',
    `Planning: ${p.incomplete} of ${p.looked_at} open, running or parked tasks lack something, ${p.ready_incomplete} of the ${p.ready} ready ones: ${Object.entries(p.missing).map(([what, n]) => `${what} ${n}`).join(', ')}.`,
    ...p.tasks.map((t: Row) => `  ${t.task} (${t.status}) lacks ${t.lacks.join(', ')}: ${t.title}`), ...more(p.omitted),
    `Estimates of the ${e.finished} tasks finished since ${e.since.slice(0, 10)}: ${e.estimated} had one${e.measured ? `, ${e.measured} measured: ${e.expected_minutes} min expected, ${e.actual_minutes} min taken` : ''}.`,
    ...e.tasks.map((t: Row) => `  ${t.task}: expected ${minutes(t.expected_minutes)}, took ${minutes(t.actual_minutes)}${t.ratio === null ? '' : ` (${t.ratio} times)`}; demand ${t.expected_demand ?? 'not given'}, at its end load ${t.load_at_finish ?? 'unknown'} and ${t.available_mib_at_finish ?? 'unknown'} MiB free: ${t.title}`), ...more(e.omitted),
    `Places: ${at.models.map((m: Row) => `${m.model} ${m.taken} of ${m.number}${m.held ? ` (${m.held})` : ''}`).join(', ') || 'none set'}.${at.not_listed.length ? ` Not listed: ${at.not_listed.map((x: Row) => `${x.role} on ${x.model}`).join(', ')}.` : ''}`,
    at.unknown ? `  Empty places and why: unknown (${at.unknown}).` : withWork.length ? '  Empty while work they may do is ready:' : '  None is empty while work it may do is ready.',
    ...withWork.flatMap((m: Row) => [`  ${m.model}, ${m.free} free, ${m.ready} ready:`, ...m.work.map((x: Row) => `    ${x.read ? `${x.read} to read` : x.task}: ${x.setting} (${x.reason}). Today: ${x.today}`), ...more(m.omitted, '    ')]),
    ...at.idle.map((x: Row) => `  ${x.role} holds no work: ${x.setting} (${x.reason}). Today: ${x.today}`),
    'Usage:',
    ...r.usage.map((u: Row) => `  ${u.provider} ${u.state}${u.held ? `, ${u.held}` : ''}: ${u.windows.map((w: Row) => `${w.window} ${w.left_percent === null ? '' : `${Math.round(w.left_percent)}% left until ${w.resets_at}, `}${pace(w)}`).join('; ')}`),
    'none' in r.proposal ? `Proposed numbers: none (${r.proposal.none}).` : `Proposed numbers, good until ${r.proposal.until}: ${r.proposal.numbers.map((n: Row) => `${n.model} ${n.proposed}${n.proposed === n.number ? ' as set' : ` (set: ${n.number}; ${n.why.join('; ')})`}`).join(', ')}.`,
    `Effort of the ${r.effort.length} tasks supervised workers do now:${r.effort.length ? '' : ' none'}`,
    ...r.effort.map((x: Row) => `  ${x.role} on ${x.task}: runs at ${x.running ?? 'unknown'}, recommended ${x.recommended ?? 'not given'}, least ${x.least ?? 'not given'}: ${x.compared}`),
  ].join('\n');
}
