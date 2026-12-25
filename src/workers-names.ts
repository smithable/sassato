// T4728: workers per model (docs/workers-per-model.md), build step 4: a human moves names under the workers setting and back.
// For each name it says what the supervisor may do with it now and what it may do after, and it cancels what was stored or
// asked for under the rules the name leaves. The eight lists stay as they are, so a name moved back is run by them again.
import type { Row, Store } from './storage.js';
import { check, name } from './errors.js';
import { withdrawHandover } from './supervisor-handover.js';
import { idleBlocker, idleRequest } from './supervisor-idle.js';
import { returnPicked } from './supervisor-next.js';
import { cancelNext, nextSettings } from './role-next.js';
import { openStart, START, type Asked } from './supervisor-start.js';
import { intentOf } from './supervisor-successor.js';
import { countOf, keyOf, label, nameFits, placesOf, same, type Model } from './workers.js';
import { roleAdvisor, setWorkspaceSettings, underWorkers, validateSettings, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

/** A start that goes on with work a session left when it died or the service stopped has its own switch, on both sides. The same
 * routes also start a name on a task that is only assigned to it: that is new work, which the move takes back. */
const goesOn = (s: Store, asked: Asked & { by?: string }): boolean =>
  ['restart', 'service-start'].includes(asked.by ?? '') && ['doing', 'review'].includes(s.task(asked.task).status);
const flag = (key: string): string => `--${{ supervised_roles: 'supervised' }[key] ?? key.replaceAll('_', '-')}`;
const RUN = ['supervised_roles', 'replace_roles', 'actuate_roles', 'real_roles'] as const;

/** What the lists let the supervisor do with a name by itself, when it is not under the setting. */
function byLists(settings: WorkspaceSettings, role: string): string[] {
  const on = (key: keyof WorkspaceSettings): boolean => !!(settings[key] as string[] | undefined)?.includes(role);
  const placed = on('placement_roles');
  return [
    on('finish_roles') ? 'ended when it has no work left (--finish-roles)' : 'never ended for having no work (not in --finish-roles)',
    ...(placed ? [`offered ready tasks (--placement-roles)${on('placement_start_roles') ? ' and started for one (--placement-start-roles)' : ', not started for one'}`]
      : on('pick_start_roles') ? ['started again for a ready task after it ends (--pick-start-roles)'] : ['given no ready task and not started for one']),
  ];
}

/** What the numbers do with a name under the setting, as they are now. */
function byNumbers(s: Store, settings: WorkspaceSettings, role: string, runs: Model | undefined): string[] {
  const places = placesOf(s), entries = settings.workers ?? [], fits = entries.filter((e) => nameFits(s, role, e));
  const said = (e: { model: string; advisor: string | null; number: number; reviews_only?: boolean }): string => `${label(e)} ${countOf(places, e)} of ${e.number}${e.reviews_only ? ', reviews only' : ''}`;
  const number = runs && (entries.find((e) => same(e, runs))?.number ?? 0);
  return [
    fits.length ? `started for a read or a ready task on an entry that fits its name, when one has a free place: ${fits.map(said).join('; ')}` : 'started for nothing: no entry of the setting fits its name',
    ...(runs ? [countOf(places, runs) > number! ? `its session ends at its next task boundary: ${label(runs)} has ${countOf(places, runs)} places taken of ${number}`
      : `its session is offered a task on the same files at its next task boundary, or ends: ${label(runs)} has ${countOf(places, runs)} places taken of ${number}`] : []),
    'a parked task stays the name\'s and no longer keeps its session',
  ];
}

interface Moved { role: string; model: string; session: string | null; today: string[]; then: string[]; cancelled: string[]; kept: string[] }

function describe(s: Store, role: string, under: boolean): Moved & { start?: Asked; finish?: string } {
  const settings = workspaceSettings(s), place = placesOf(s).find((p) => p.role === role), w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  const model = place ?? { model: keyOf(s.role(role).model) ?? 'no model', advisor: keyOf(roleAdvisor(settings, role)) };
  const missing = RUN.filter((key) => !settings[key]?.includes(role)).map(flag);
  const cannot = missing.length ? [`not started or replaced by the supervisor at all: not in ${missing.join(', ')}`] : [];
  const lists = [...cannot, ...byLists(settings, role)], numbers = [...cannot, ...byNumbers(s, settings, role, w ? place : undefined)];
  const cancelled: string[] = [], kept: string[] = [], stored = nextSettings(s, role), asked = openStart(s, role) as (Asked & { by?: string }) | undefined;
  if (stored) cancelled.push(`the change stored for its next start: ${Object.entries(stored.change).map(([key, value]) => `${key} ${value ?? 'none'}`).join(', ')}`);
  let start: Asked | undefined, finish: string | undefined;
  if (asked) {
    const what = `the start asked for ${asked.task} (E${asked.id})`;
    if (goesOn(s, asked)) kept.push(`${what}: it goes on with work in progress, which has its own switch`);
    else if (intentOf(s, role, asked)) kept.push(`${what}: it is being made already`);
    else { start = asked; cancelled.push(what); }
  }
  // Back in the lists, a name outside finish_roles is not ended for being idle, so a finish the setting asked for has no ground.
  if (!under && w?.state === 'running' && !settings.finish_roles?.includes(role)) finish = idleRequest(s, w)?.message as string | undefined;
  if (finish) cancelled.push(`the request to finish (${finish})`);
  if (['restart_roles', 'end_silent_roles'].some((key) => (settings[key as keyof WorkspaceSettings] as string[] | undefined)?.includes(role))) kept.push('its restart and silent-ending switches');
  return { role, model: label(model), session: w ? String(w.state) : null, today: under ? lists : numbers, then: under ? numbers : [...lists, `it keeps ${label(model)}, as the setting left it, until a human sets another`], cancelled, kept, ...(start ? { start } : {}), ...(finish ? { finish } : {}) };
}

/**
 * Moves names under the setting, or back, in one transaction: all of them or none. A human only; `dryRun` says the same and
 * writes nothing, for anyone. What runs goes on: a session is touched at its next task boundary, not here.
 */
export function moveNames(s: Store, given: string, { back = false, dryRun = false } = {}): Row {
  const roles = given.split(',').map((r) => name(r.trim()));
  check(new Set(roles).size === roles.length, 'Name each role once', 2);
  const move = (): Row => {
    if (!dryRun) s.requireHuman();
    const before = workspaceSettings(s).workers_names ?? [];
    for (const role of roles) {
      s.role(role);
      check(underWorkers(s, role) === back, `${role} is ${back ? 'not under the workers setting' : 'under the workers setting already'} (sassato workers)`, 3);
    }
    const after = back ? before.filter((r) => !roles.includes(r)) : [...before, ...roles], rows = roles.map((role) => describe(s, role, !back));
    if (!dryRun) {
      for (const { role, start, session, finish } of rows) {
        // First: a stored change is refused for a name under the setting, and a start is read again at its commit.
        if (nextSettings(s, role)) cancelNext(s, role);
        const reason = `${role} was moved ${back ? 'out from under' : 'under'} the workers setting before the start was made`;
        if (start) { s.event(START, role, 'refused', { request: start.id, reason, cancelled: true }); returnPicked(s, role, start, reason); }
        if (finish && session === 'running') withdrawHandover(s, role, `${role} was moved out from under the workers setting`, finish);
      }
      setWorkspaceSettings(s, { workers_names: after });
    } else validateSettings(s, { ...workspaceSettings(s), workers_names: after });
    return { moved: back ? 'back' : 'under', ...(dryRun ? { dry_run: true } : {}), names: rows.map(({ start, finish, ...row }) => row), workers_names: after };
  };
  return dryRun ? s.snapshot(move) : s.tx(move);
}

/** For a reader at a terminal; --json has the same. */
export function renderMoved(r: Row): string {
  const part = (title: string, lines: string[]): string[] => lines.length ? [`  ${title}`, ...lines.map((x) => `    - ${x}`)] : [];
  return [
    r.dry_run ? `Nothing is changed. Moving ${r.moved === 'back' ? 'back from' : 'under'} the workers setting would mean:` : `Moved ${r.moved === 'back' ? 'back from' : 'under'} the workers setting:`,
    ...r.names.flatMap((n: Moved) => [`${n.role} (${n.model}, ${n.session ? `session ${n.session}` : 'no session'})`, ...part(r.dry_run ? 'today' : 'before', n.today), ...part(r.dry_run ? 'then' : 'now', n.then), ...part(r.dry_run ? 'would be cancelled' : 'cancelled', n.cancelled), ...part('goes on', n.kept)]),
    `Under the setting${r.dry_run ? ' then' : ''}: ${r.workers_names.join(', ') || 'none'}`,
  ].join('\n');
}
