// T2834: `sassato pick` proposes the next tasks a worker could be started for, with the model class each
// needs. Read-only: it starts no session and changes no task. Candidates follow idleOpenWork's gates.
import { holdActive, holdReason } from './install-hold.js';
import { loadavg } from 'node:os';
import { machine } from './jobs.js';
import { coordinators, takesOpenWork, workspaceSettings } from './workspace-settings.js';
import { more, type ExistingPull } from './existing-work.js';
import type { Row, Store } from './storage.js';
import { classesFor, roleClasses, roleRuns, newWorkerKinds, placementCheck, type Finding } from './placement.js';
import { isFableScope, isModelTier, isUiSpecialistWork, MODEL_TIERS } from './model-needs.js';
import { mustOf } from './task-levels.js';
import { withLevel } from './category-levels.js';
import { toPlace, waitsForLevel } from './level-gate.js';
import { settingRefusal, wouldDecide } from './workers.js';
import { delayText, type TaskDelay } from './task-readiness.js';
import { now } from './errors.js';
import type { Recommendation } from './model-recommendation.js';
import type { PlacementAdvice } from './placement-advice.js';
import { fresh, kindRefusal, kindSubject, slotsOf } from './kinds.js';
import { inLook } from './look.js';

export const PICK_MIN_MB = 3000;
// Daily feedback stays in task listings. Explicit ownership, or routing it to a kind of worker, turns it into work.
export const WAKEABLE_TASK_SQL = "(t.owner IS NOT NULL OR t.for_kind IS NOT NULL OR t.title NOT LIKE 'Feedback%')";
// T3220: what adds almost no load (a read, a document, research, a design note) is still given at a high load, if not heavy.
export const LIGHT_CATEGORIES = ['research', 'review', 'design', 'docs'];
/** `needs`: only tasks of these model classes (T3577); unset on a task reads opus. */
export interface PickOptions { slots?: number; load?: number; mem?: number; needs?: string[]; /** T4154: the role a new-worker line would go to (offeredTask) */ candidate?: string; /** Check a specific candidate for a fresh launch. */ starting?: boolean;
  /** T4155: leave work for a kind out (the supervisor's placement step, which has no kind route yet) */ noKinds?: boolean;
  /** T5100: for a caller that takes the tasks and not their reasons: what the workers setting says of each is not worked out. */ plain?: boolean;
  /** T6615: a line that is not for the caller takes no place, not the one heavy task's either. `holder` is the role it goes to; none for a new worker. */ fits?: (row: Row, holder?: string) => boolean }
export interface PickLine { task: string; title: string; needs: string; effort: string | null; heavy: boolean; to: string; why: string; /** T4155: a new worker of this kind */ kind?: string; open_pulls?: ExistingPull[]; open_pulls_omitted?: number; usage_advice?: PlacementAdvice; recommendation?: Recommendation }
export interface PickResult { picked: PickLine[]; reason: string | null; load: number; cores: number; mem_mb: number; deferred?: TaskDelay[]; /** T7350: the tasks that only a missing level holds back */ waits_for_level?: string[]; pulls_unchecked?: string[]; pulls_unchecked_omitted?: number }

const areas = (row: Row) => String(row.area ?? '').split(',').filter(Boolean);

export { classesFor };

/** An unassigned task must fit this worker and still be offered by the pick.
 * Direct assignments are checked separately, including for coordinators. */
export function offeredTask(s: Store, role: string, room: Pick<PickOptions, 'load' | 'mem'> = {}, ready?: (task: string) => boolean): string | undefined {
  const settings = workspaceSettings(s);
  if (coordinators(settings.orchestrator).includes(role) || !takesOpenWork(settings, role) || settingRefusal(s, role)) return;
  const needs = roleClasses(s, role);
  if (!needs.length) return;
  // A waiter must still deliver STOP and mail if machine capacity is unreadable.
  let capacity: ReturnType<typeof machine>;
  try { capacity = machine(); } catch { return; }
  // T4154: an offer the placement check refuses for this role is passed over; the pick offers nothing new.
  // T4154: the placement check of this very role is applied in the pick, before any slot is counted.
  return pickWithCapacity(s, { ...room, needs, candidate: role, plain: true }, capacity, ready).picked.find(p => p.to === 'new worker' || p.to === `to ${role}`)?.task;
}

export function pick(s: Store, options: PickOptions = {}): PickResult {
  return pickWithCapacity(s, options, machine());
}

/** T6687: one look: what is the same for every ready task is read once. */
const pickWithCapacity = (s: Store, options: PickOptions, m: ReturnType<typeof machine>, ready?: (task: string) => boolean): PickResult =>
  inLook(s, () => pickNow(s, options, m, ready));
function pickNow(s: Store, options: PickOptions, m: ReturnType<typeof machine>, ready?: (task: string) => boolean): PickResult {
  const slots = options.slots ?? 1;
  const load = options.load ?? loadavg()[0], cores = m.cores, mem = options.mem ?? m.availableMb;
  const base = { load, cores, mem_mb: mem };
  // T3102: no worker starts while a new build is installed; said first, whatever the load.
  const held = holdActive(s);
  if (held) return { ...base, picked: [], reason: `nothing picked: ${holdReason(held)}` };
  const high = load >= cores;
  if (mem < PICK_MIN_MB) return { ...base, picked: [], reason: `nothing picked: ${mem} MB available, under ${PICK_MIN_MB} MB` };
  const doing = s.all("SELECT owner,area FROM tasks WHERE workspace_id=? AND status='doing' AND owner IS NOT NULL AND area!='' ORDER BY id", s.ws);
  const heavyRunning = !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1");
  const { rows: all, barred, deferred } = readyRows(s, { heavyRunning, high });
  const eligible = (role: string) => !barred.includes(role);
  // T6781: a MUST is the least that may do the task, so a higher tier may too; the placement check asks for the effort.
  const fitsClass = (row: Row) => !options.needs || options.needs.includes(row.needs ?? 'opus') || !!mustOf(row) && options.needs.some(n => isModelTier(n) && MODEL_TIERS.indexOf(n) < MODEL_TIERS.indexOf(row.needs));
  const rows = all.filter(fitsClass);
  const delays = deferred.filter(fitsClass).slice(0, 3).map(row => ({ task: `T${row.id}`, not_before: row.not_before }));
  const unplaced = options.plain ? [] : toPlace(s).map(row => `T${row.id}`);
  const resultBase = { ...base, ...(delays.length ? { deferred: delays } : {}), ...(unplaced.length ? { waits_for_level: unplaced } : {}) };
  const picked: PickLine[] = [];
  let used = 0, heavyShown = false;
  // T4727: with names under the workers setting, why it starts no worker for a task now.
  const waits = new Map(!options.plain && workspaceSettings(s).workers_names?.length ? (wouldDecide(s) ?? []).filter((x) => x.kind === 'ready' && x.setting === 'wait').map((x) => [Number(x.id.slice(1)), x.reason]) : []);
  const given = new Set<string>(); // one line per existing role: it takes one task at a time
  for (const row of rows) {
    if (ready && !ready(`T${row.id}`)) continue;
    if (options.noKinds && row.for_kind) continue;
    // A task owned by or for a role goes only to that role, never to a new worker.
    const target = (row.owner ?? row.for_role) as string | null;
    const heavy = row.heavy === 1;
    // T4155: work for a kind goes to a fresh slot of it, never to a holder of the same area.
    const kind = row.for_kind && !row.owner ? String(row.for_kind) : undefined;
    const mine = areas(row), checkAffinity = !target;
    let near: Row | undefined, findings: Finding[] | undefined;
    if (!kind && mine.length) {
      for (const held of doing) {
        const role = held.owner;
        if (!eligible(role) || given.has(role) || (target && role !== target) || !areas(held).some(a => mine.includes(a))) continue;
        if (checkAffinity) {
          findings = placedFor(s, row, role);
          if (!findings) continue;
        }
        near = held;
        break;
      }
    }
    const holder = near?.owner ?? target;
    if (holder && given.has(holder)) continue;
    // T4154: placement first, so a refused task takes no slot and no heavy place: a line to a role is checked
    // for that role; a new worker for the role asking (offeredTask), or else for every kind of worker of the
    // task's class, and dropped only when none of them fits. Its warnings are said.
    findings ??= placedFor(s, row, holder ?? options.candidate, options.starting || (!near && !options.candidate && !!target && !roleRuns(s, target)));
    if (!findings) continue;
    if (options.fits && !options.fits(row, holder ?? undefined)) continue;
    if (heavy && heavyShown) continue;
    if (!holder && used >= slots) continue;
    if (holder) given.add(holder);
    const why = [`priority ${row.priority}`, `open since ${String(row.created_at).slice(0, 10)}`];
    if (near) why.push(`${near.owner} holds work in ${areas(near).filter(a => mine.includes(a)).join(',')}`);
    else if (target) why.push(`routed to ${target}`);
    else used++;
    if (heavy) heavyShown = true;
    for (const f of findings) if (!['not-running', 'stale', 'busy', 'usage'].includes(f.rule)) why.push(`placement: ${f.text}`);
    if (waits.has(row.id)) why.push(`the workers setting starts none now: ${waits.get(row.id)}`);
    if (high) why.push(`given at one-minute load ${load} on ${cores} cores because it is ${row.category} and not heavy`);
    if (kind) why.push(`for ${kind}${slotsOf(s, kind).slots.some(r => fresh(s, r)) ? '' : `: no fresh ${kind} slot is live; one starts when a person asks (supervise start) or a finishing slot in pick_start_roles restarts`}`);
    picked.push({ task: `T${row.id}`, title: row.title, needs: row.needs ?? 'opus', effort: row.effort ?? null, heavy, to: holder ? `to ${holder}` : 'new worker', why: why.join('; '), ...(kind ? { kind } : {}) });
  }
  if (high) return { ...resultBase, picked, reason: picked.length ? `one-minute load ${load} is at or above ${cores} cores: only a task that is research, review, design or docs and not heavy is given` : `nothing picked: one-minute load ${load} is at or above ${cores} cores, and no eligible task is research, review, design or docs and not heavy` };
  return { ...resultBase, picked, reason: picked.length ? null : 'nothing picked: no open task fits' };
}

/** Humans, coordinators and roles outside open_work_roles that are not under the workers setting (T6207): no task of theirs is picked, and none goes to them. */
export function barredRoles(s: Store): string[] {
  const settings = workspaceSettings(s);
  const humans = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws).map(r => r.name as string);
  // Decided on T2834: tasks for humans or coordinators are left out.
  return [...new Set([...humans, ...coordinators(settings.orchestrator), ...s.all('SELECT name FROM roles WHERE workspace_id=?', s.ws).map(r => r.name as string).filter(n => !takesOpenWork(settings, n))])];
}

/**
 * T4315 (from T4262): placement_roles that pick bars all of them (humans, coordinators, roles outside open_work_roles) place
 * nothing, with no error anywhere. Said when the setting is made and by each placement round.
 */
export function placementWarning(s: Store): string | undefined {
  const { placement_roles: placed, open_work_roles: open } = workspaceSettings(s);
  if (!placed?.length) return undefined;
  const barred = barredRoles(s);
  if (placed.some(r => !barred.includes(r))) return undefined;
  const outside = open === null ? '' : ` = ${open.length ? open.join(', ') : 'empty: no worker outside the workers setting'}`;
  return `every role in placement_roles (${placed.join(', ')}) is barred by pick (a human, a coordinator, or outside open_work_roles${outside}), so placement gives them nothing: add them to open_work_roles or take them out of placement_roles`;
}

/**
 * The ready rows in the pick's order, before room, area, slots or a role's own placement (T4227: shared by the pick and
 * the supervisor's placement step). `heavyRunning` leaves heavy tasks out; `high` (load at or above the cores) also keeps
 * only light categories. `barred`: humans, coordinators and roles outside open_work_roles, whose tasks are left out.
 */
export function readyRows(s: Store, filters: { heavyRunning?: boolean; high?: boolean } = {}): { rows: Row[]; barred: string[]; deferred: Row[] } {
  const { heavyRunning = false, high = false } = filters, light = LIGHT_CATEGORIES.map(c => `'${c}'`).join(',');
  const barred = barredRoles(s);
  const out = barred.map(() => '?').join(',') || "''";
  // There is no row cap, so delayed rows never hide eligible work.
  const rows = s.all(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.status='open' AND t.kind='work' AND t.spare=0 AND ${WAKEABLE_TASK_SQL} AND t.human_only=0${heavyRunning || high ? ' AND t.heavy=0' : ''}${high ? ` AND t.category IN (${light})` : ''}
    AND (t.owner IS NULL OR t.owner NOT IN (${out})) AND (t.for_role IS NULL OR t.for_role NOT IN (${out})) AND (t.owner IS NULL OR t.for_role IS NULL OR t.owner=t.for_role)
    AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')
    ORDER BY t.priority DESC,t.id`, s.ws, ...barred, ...barred);
  const at = now(), ready: Row[] = [], deferred: Row[] = [];
  for (const row of rows) (row.not_before && row.not_before > at ? deferred : ready).push(withLevel(s, row));
  // T7350: what waits for its level is given out nowhere, and is the orchestrator's to place.
  return { rows: ready.filter((row) => !waitsForLevel(s, row)), barred, deferred };
}

function placedFor(s: Store, row: Row, role: string | undefined, starting = false): Finding[] | undefined {
  const refused = (f: Finding[]) => f.some(x => x.level === 'refuse');
  const kind = row.for_kind && !row.owner ? String(row.for_kind) : undefined;
  if (role) { if (kind && kindRefusal(s, row, role)) return undefined; const f = placementCheck(s, { act: 'take', role, task: row, starting }); return refused(f) ? undefined : f; }
  if (kind) {
    if (isModelTier(row.needs) || isUiSpecialistWork(row.ui, row.work_type)) return slotsOf(s, kind).slots.map(name => placementCheck(s, { act: 'take', role: name, task: row, starting: true }))
      .find(findings => !refused(findings));
    const f = placementCheck(s, { act: 'take', role: 'new worker', task: row, subject: kindSubject(kind) });
    return refused(f) ? undefined : f;
  }
  const kinds = newWorkerKinds(s, row);
  if (!kinds.length) return isModelTier(row.needs) || isFableScope(row.scope) || isUiSpecialistWork(row.ui, row.work_type) ? undefined : [];
  const fits = kinds.map(k => placementCheck(s, { act: 'take', role: 'new worker', task: row, subject: k })).filter(f => !refused(f));
  return fits.length ? fits[0] : undefined;
}

function renderRecommendation(r?: Recommendation): string {
  if (!r) return '';
  const choice = (c: Recommendation['first']) => c ? `${c.model}${c.advisor ? ` with ${c.advisor} advisor` : ''} (usage ${c.usage})` : 'none';
  const constraints = [r.explicit_needs && `--needs ${r.explicit_needs}`, r.explicit_effort && `--effort ${r.explicit_effort}`].filter(Boolean);
  return `; recommendation v${r.version}: first ${choice(r.first)}, alternate ${choice(r.alternate)}, effort ${r.effort} (${[r.reason, ...constraints].join(', ')})`;
}

export function renderPick(r: PickResult): string {
  const waits = r.waits_for_level ?? [], unplaced = waits.length ? `\n${waits.slice(0, 5).join(', ')}${waits.length > 5 ? ` and ${waits.length - 5} more` : ''} ${waits.length > 1 ? 'wait for their' : 'waits for its'} level (sassato tasks --no-level)` : '';
  const delayed = (r.deferred?.length ? `\n${r.deferred.map(delayText).join('\n')}` : '') + unplaced;
  if (!r.picked.length) return (r.reason ?? 'nothing picked') + delayed;
  return (r.reason ? `${r.reason}\n` : '') + r.picked.map(p => `${p.task} ${p.needs}${p.effort ? ` ${p.effort}` : ''}${p.heavy ? ' heavy' : ''} ${p.kind ? `new ${p.kind}` : p.to}: ${p.title} (${p.why})${renderRecommendation(p.recommendation)}${p.usage_advice ? `; advisory: ${p.usage_advice.reason}${p.usage_advice.alternate ? ` → ${p.usage_advice.alternate.role} (${p.usage_advice.alternate.model})` : ''}` : ''}${p.open_pulls?.length ? `; ALREADY OPEN: PR ${p.open_pulls.map(pull => `${pull.pull} (${pull.found})`).join(', ')}${more(p.open_pulls_omitted)}` : ''}`).join('\n')
    + delayed + (r.pulls_unchecked?.length ? `\nOpen pull requests not checked in ${r.pulls_unchecked.join(', ')}${more(r.pulls_unchecked_omitted)}` : '');
}
