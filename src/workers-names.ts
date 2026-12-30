// T4728: workers per model (docs/workers-per-model.md), build step 4: a human moves names under the workers setting and back.
// For each name it says what the supervisor may do with it now and what it may do after, and it cancels what was stored or
// asked for under the rules the name leaves. T6717: the one command also gives all that a start of the name needs (the lists that let
// the supervisor act on it, the policy's worker roles, its folder), or changes nothing and says what is missing. The lists the
// setting replaces stay as they are, so a name moved back is run by them again.
import { realpathSync } from 'node:fs';
import type { Row, Store } from './storage.js';
import { CHECKOUT_REBIND, listCheckouts } from './checkouts.js';
import { setRole } from './coordination.js';
import { check, name } from './errors.js';
import { withdrawHandover } from './supervisor-handover.js';
import { insideCheckout } from './repository-identity.js';
import { checkFirstStart } from './supervisor-check.js';
import { idleBlocker, idleRequest } from './supervisor-idle.js';
import { returnPicked } from './supervisor-next.js';
import { lastCheckout, NAME_FOLDER } from './supervisor-placement.js';
import { addSupervisorRoles, getSupervisorPolicy } from './supervisor-policy.js';
import { cancelNext, nextSettings } from './role-next.js';
import { openStart, START, type Asked } from './supervisor-start.js';
import { intentOf } from './supervisor-successor.js';
import { countOf, keyOf, label, nameFits, placesOf, same, type Model } from './workers.js';
import { MAX_SUPERVISED, roleAdvisor, setWorkspaceSettings, underWorkers, validateSettings, withSettings, workspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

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
  const places = placesOf(s), entries = settings.workers ?? [], fits = entries.filter((e) => nameFits(role, e));
  const said = (e: { model: string; advisor: string | null; number: number; reviews_only?: boolean }): string => `${label(e)} ${countOf(places, e)} of ${e.number}${e.reviews_only ? ', reviews only' : ''}`;
  const number = runs && (entries.find((e) => same(e, runs))?.number ?? 0);
  return [
    fits.length ? `started for a read or a ready task on an entry that fits its name, when one has a free place: ${fits.map(said).join('; ')}` : 'started for nothing: no entry of the setting fits its name',
    ...(runs ? [countOf(places, runs) > number! ? `its session ends at its next task boundary: ${label(runs)} has ${countOf(places, runs)} places taken of ${number}`
      : `its session is offered a task on the same files at its next task boundary, or ends: ${label(runs)} has ${countOf(places, runs)} places taken of ${number}`] : []),
    'a parked task stays the name\'s and no longer keeps its session',
    ...(settings.restart_roles?.includes(role) ? [] : ['not started again by itself when its session dies: that is a switch of its own (--restart-roles)']),
  ];
}

interface Moved { role: string; model: string; session: string | null; today: string[]; then: string[]; cancelled: string[]; kept: string[]; /** T6717: what the move gives a start of the name, and what it cannot give, for which it is refused */ added: string[]; missing: string[] }

/** What `supervise check` asks of the name itself. What passes by (a STOP, a full house, a job), what is the machine's or the
 * workspace's, and what the move or the start writes is left out. */
const OF_THE_NAME = ['agent-role', 'provider', 'sandbox', 'approval', 'working-directory', 'registered-checkout', 'checkout-identity', 'policy-repository', 'notification-cursor', 'supervisor-block'];
const noService = { service: () => { throw new Error('not asked here'); }, runtime: undefined };

interface Needs { added: string[]; missing: string[]; policy: boolean; /** what to set and record for a name that has never run; one that has goes back to its last checkout */ folder?: { checkout: string; root: string } }

/** What a start of the name needs and has not: what the move gives it, and what only someone else can. `after`: the settings
 * as the move leaves them. */
function needsOf(s: Store, role: string, after: WorkspaceSettings, given?: string): Needs {
  const before = workspaceSettings(s), policy = getSupervisorPolicy(s), added: string[] = [], missing: string[] = [];
  const lists = RUN.filter((key) => !before[key]?.includes(role)), needs: Needs = { added, missing, policy: !!policy && !policy.worker_roles.includes(role) };
  if (lists.length) added.push(`put in ${lists.map(flag).join(', ')}: the supervisor may start, replace and end it`);
  if (!policy) missing.push('there is no supervisor policy: a human sets one with supervise policy --file FILE');
  else if (needs.policy && policy.worker_roles.length >= MAX_SUPERVISED) missing.push(`a place in the supervisor policy, which names ${MAX_SUPERVISED} worker roles already, the most it takes`);
  else if (needs.policy) added.push(`added to the supervisor policy's worker roles; its limit stays ${policy.maximum_workers} at once`);
  // Its record holds its checkout already.
  if (s.get('SELECT 1 FROM managed_workers WHERE role=?', role)) {
    if (given) missing.push('it has a session of the supervisor, which keeps its folder: leave out --checkout');
    return needs;
  }
  const last = lastCheckout(s, role), registered = listCheckouts(s), directory = s.role(role).working_dir as string | null;
  if (last && given) {
    missing.push(`it has run before and goes back to its last folder, ${registered.find((c) => c.checkout_id === last)?.root ?? last}: leave out --checkout`);
    return needs;
  }
  if (!last) {
    let path = given ?? directory;
    try { if (path) path = realpathSync(path); } catch { /* an ID, or a folder that is gone */ }
    const row = registered.find((c) => c.root === path || !!given && c.checkout_id === given);
    if (!row) {
      missing.push(given ? `no registered checkout is ${given}: any role registers a folder with checkout register --dir DIR`
        : 'a folder of its own: name a registered checkout with --checkout DIR (any role registers one with checkout register --dir DIR)');
      return needs;
    }
    const others = [...s.all("SELECT name,working_dir FROM roles WHERE workspace_id=? AND name<>? AND kind='agent' AND working_dir IS NOT NULL", s.ws, role).filter((r) => insideCheckout(row.root, r.working_dir)).map((r) => String(r.name)),
      ...s.all('SELECT role FROM managed_workers WHERE checkout_id=? UNION SELECT role FROM checkout_bindings WHERE checkout_id=? AND released_at IS NULL AND role<>?', row.checkout_id, row.checkout_id, role).map((r) => String(r.role))];
    if (others.length) {
      missing.push(`a folder of its own: ${row.root} is also that of ${[...new Set(others)].sort().join(', ')}; name another with --checkout DIR`);
      return needs;
    }
    needs.folder = { checkout: row.checkout_id, root: row.root };
    added.push(`${directory === row.root ? 'its folder is where it starts first' : 'given its folder, where it starts first'}: ${row.root}`);
  }
  const { checks } = withSettings(s, after, () => checkFirstStart(s, role, { checkout: needs.folder?.checkout ?? last, directory: needs.folder?.root }, noService));
  const unmet = (condition: string): boolean => checks.some((c) => c.condition === condition && c.state === 'unmet');
  // An open enrollment beside a live session is that session's, and closes with it.
  for (const c of checks) if (c.state === 'unmet' && (OF_THE_NAME.includes(c.condition) || c.condition === 'waiter-enrollment' && !unmet('sessions'))) missing.push(`${c.reason} ${c.fix}`);
  const mode = checks.find((c) => c.condition === 'permission-mode' && c.state === 'warning');
  if (mode) added.push(`its permission mode is left unset. ${mode.reason} ${mode.fix}`);
  return needs;
}

function describe(s: Store, role: string, under: boolean): Omit<Moved, 'added' | 'missing'> & { start?: Asked; finish?: string } {
  const settings = workspaceSettings(s), place = placesOf(s).find((p) => p.role === role), w = s.get('SELECT * FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
  const model = place ?? { model: keyOf(s.role(role).model) ?? 'no model', advisor: keyOf(roleAdvisor(settings, role)) };
  const missing = RUN.filter((key) => !settings[key]?.includes(role)).map(flag);
  const cannot = missing.length ? [`not started or replaced by the supervisor at all: not in ${missing.join(', ')}`] : [];
  const lists = [...cannot, ...byLists(settings, role)], numbers = [...(under ? [] : cannot), ...byNumbers(s, settings, role, w ? place : undefined)];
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
export function moveNames(s: Store, given: string, { back = false, dryRun = false, checkout }: { back?: boolean; dryRun?: boolean; checkout?: string } = {}): Row {
  const roles = given.split(',').map((r) => name(r.trim()));
  check(new Set(roles).size === roles.length, 'Name each role once', 2);
  check(checkout === undefined || !back && roles.length === 1, '--checkout names the folder of one name that is moved under the setting', 2);
  const look = () => {
    const settings = workspaceSettings(s), before = settings.workers_names ?? [];
    for (const role of roles) {
      s.role(role);
      check(underWorkers(s, role) === back, `${role} is ${back ? 'not under the workers setting' : 'under the workers setting already'} (sassato workers)`, 3);
    }
    const after = back ? before.filter((r) => !roles.includes(r)) : [...before, ...roles], patch: Partial<WorkspaceSettings> = { workers_names: after };
    // First the names alone: what they may not be is said by the setting itself, not by a list.
    validateSettings(s, { ...settings, ...patch });
    if (!back) for (const key of RUN) patch[key] = [...new Set([...(settings[key] ?? []), ...roles])];
    return { after, patch, then: validateSettings(s, { ...settings, ...patch }) };
  };
  // What the needs are read from: they start Git and Codex, so they are read before the write and hold while this stands.
  const mark = (): unknown => s.get(`SELECT max(id) id FROM events WHERE workspace_id=? AND entity IN ('workspace','role','checkout','checkout-binding','wake-enrollment','managed-transition','supervisor-policy','supervisor-replace',?)`, s.ws, CHECKOUT_REBIND)?.id;
  if (!dryRun) s.requireHuman();
  const { at, needs } = s.snapshot(() => { const { then } = look(); return { at: mark(), needs: back ? [] : roles.map((role) => needsOf(s, role, then, checkout)) }; });
  const move = (): Row => {
    if (!dryRun) s.requireHuman();
    const { after, patch } = look();
    check(dryRun || back || mark() === at, 'Nothing is moved: a role, the settings or a session changed while the names were checked. Run it again', 4);
    const rows = roles.map((role, i) => ({ ...describe(s, role, !back), added: needs[i]?.added ?? [], missing: needs[i]?.missing ?? [] }));
    if (!dryRun) {
      const missing = rows.filter((r) => r.missing.length).map((r) => `${r.role}: ${r.missing.join('; ')}`);
      check(!missing.length, `Nothing is moved: this command cannot give what is missing (--dry-run says it beforehand). ${missing.join(' ')}`, 4);
      for (const { role, start, session, finish } of rows) {
        // First: a stored change is refused for a name under the setting, and a start is read again at its commit.
        if (nextSettings(s, role)) cancelNext(s, role);
        const reason = `${role} was moved ${back ? 'out from under' : 'under'} the workers setting before the start was made`;
        if (start) { s.event(START, role, 'refused', { request: start.id, reason, cancelled: true }); returnPicked(s, role, start, reason); }
        if (finish && session === 'running') withdrawHandover(s, role, `${role} was moved out from under the workers setting`, finish);
      }
      const joins = roles.filter((_, i) => needs[i]?.policy);
      // The names join and the limit stays: how many run at once is not this command's to change.
      if (joins.length) addSupervisorRoles(s, joins, getSupervisorPolicy(s)!.maximum_workers);
      needs.forEach(({ folder }, i) => {
        if (!folder) return;
        if (s.role(roles[i]).working_dir !== folder.root) setRole(s, roles[i], { working_dir: folder.root });
        s.event(NAME_FOLDER, roles[i], 'folder', folder);
      });
      setWorkspaceSettings(s, patch);
    }
    return { moved: back ? 'back' : 'under', ...(dryRun ? { dry_run: true } : {}), names: rows.map(({ start, finish, ...row }) => row), workers_names: after };
  };
  return dryRun ? s.snapshot(move) : s.tx(move);
}

/** For a reader at a terminal; --json has the same. */
export function renderMoved(r: Row): string {
  const part = (title: string, lines: string[]): string[] => lines.length ? [`  ${title}`, ...lines.map((x) => `    - ${x}`)] : [];
  return [
    r.dry_run ? `Nothing is changed. Moving ${r.moved === 'back' ? 'back from' : 'under'} the workers setting would mean:` : `Moved ${r.moved === 'back' ? 'back from' : 'under'} the workers setting:`,
    ...r.names.flatMap((n: Moved) => [`${n.role} (${n.model}, ${n.session ? `session ${n.session}` : 'no session'})`, ...part(r.dry_run ? 'today' : 'before', n.today), ...part(r.dry_run ? 'then' : 'now', n.then), ...part(r.dry_run ? 'the move also does' : 'also done', n.added), ...part('missing, and the move is refused until it is there', n.missing), ...part(r.dry_run ? 'would be cancelled' : 'cancelled', n.cancelled), ...part('goes on', n.kept)]),
    `Under the setting${r.dry_run ? ' then' : ''}: ${r.workers_names.join(', ') || 'none'}`,
  ].join('\n');
}
