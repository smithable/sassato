// T7350: who gives a task its level (level_setters), and the task that waits until it has one (levels_required). Both are a human's
// settings and off until set. A task waits when it is work for an agent, has no MUST and no category that gives one, and nobody has
// begun it: no list, offer, start or take gives it out, and the orchestrator is shown it to place.
import { categoryLevel, ruled } from './category-levels.js';
import { contextLine } from './context-brief.js';
import { check } from './errors.js';
import { inLook, once } from './look.js';
import type { Row, Store } from './storage.js';
import { mustOf } from './task-levels.js';
import { coordinators, workspaceSettings } from './workspace-settings.js';

const SHOWN = 5;
/** The orchestrator hears once of a task of this priority or more that has waited this long. */
const LATE_PRIORITY = 50, LATE_MS = 60 * 60_000;

const required = (s: Store): boolean => once(s, ['levels-required'], () => !!workspaceSettings(s).levels_required);
const setters = (s: Store): string[] => workspaceSettings(s).level_setters ?? [];
const maySet = (s: Store): boolean => { const who = setters(s), actor = s.requireActor(); return !who.length || s.acts(actor) || who.includes(actor); };

/** With level_setters set, only those roles and a human give a task a MUST, a SHOULD, a needs or an effort, or take one away. */
export function assertSetsLevel(s: Store): void {
  check(maySet(s), `Only ${setters(s).join(', ')} or a human sets --must, --should, --needs and --effort: leave it out, the orchestrator sets it`, 3);
}

const assistants = (s: Store): string[] => once(s, ['coordinators'], () => coordinators(workspaceSettings(s).orchestrator));
/** A human's task, or one for the human assistant or another coordinator: no worker is given it. */
const apart = (s: Store, row: Row): boolean => {
  const who = row.owner ?? row.for_role;
  return !!who && (assistants(s).includes(who) || once(s, ['role', who], () => s.role(who)).kind === 'human');
};
/** The tasks a worker or a human has taken that were not released since: they go on, also when they are handed to another. A take by who was a coordinator then begins no worker's task, whoever is the orchestrator now. */
const begun = (s: Store): Set<number> => once(s, ['begun'], () => {
  const settings = s.all(`SELECT id,json_extract(detail,'$.settings.orchestrator') AS role FROM events_all WHERE workspace_id=? AND entity='workspace' AND action IN ('created','settings-updated') ORDER BY id DESC`, s.ws);
  const coordinator = (e: Row): boolean => coordinators(settings.find((set) => set.id < e.id)?.role).includes(String(e.actor)), taken = new Set<number>();
  // Each table by its own index, from the few tasks to their events: the view of both may be read whole.
  const events = ['archive_events', 'events'].flatMap((table) => s.all(`SELECT t.id AS task,e.id,e.action,e.actor FROM tasks t CROSS JOIN ${table} e ON e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id
    WHERE t.workspace_id=? AND t.status NOT IN ('done','dropped') AND t.kind='work' AND t.owner IS NOT NULL AND e.action IN ('claimed','gemini-worker-claimed','gemini-review-claimed','released')`, s.ws));
  for (const e of events.sort((a, b) => a.id - b.id)) if (e.action === 'released') taken.delete(Number(e.task)); else if (!coordinator(e)) taken.add(Number(e.task));
  return taken;
});
const held = (s: Store, row: Row): boolean => !!row.owner && (['doing', 'review'].includes(String(row.status)) || begun(s).has(Number(row.id)));
/** With levels_required: work that is asked for a level and has none, whoever it is for. */
const unlevelled = (s: Store, row: Row): boolean => !mustOf(row) && ruled(row) && required(s) && !categoryLevel(s, row);

/** Whether the task waits for its level. Never without the setting. */
export const waitsForLevel = (s: Store, row: Row): boolean => unlevelled(s, row) && !apart(s, row) && !held(s, row);
/** The rows without those that wait; what is the same for all of them is read once. */
export const withoutWaiting = (s: Store, rows: Row[]): Row[] => required(s) ? inLook(s, () => rows.filter((row) => !waitsForLevel(s, row))) : rows;
/** For a take or a start: refuses the task that waits, and says who ends the wait. */
export function assertHasLevel(s: Store, row: Row): void {
  check(!waitsForLevel(s, row), `T${row.id} waits for its level: ${setters(s).join(', ') || workspaceSettings(s).orchestrator || 'the orchestrator'} or a human gives it one (sassato reassign T${row.id} --must TIER/EFFORT --reason TEXT --expect ${row.version}), and until then nobody is given it`, 4);
}
/**
 * Those who may not give a level do not get round it by what the task is called. Work without a level is not made a review or a feedback
 * note, whoever it is for just then; and a review or a note that somebody has taken is not made work before it is released, by the
 * coordinator it was handed to either, since work that has begun goes on.
 */
export function assertStillWaits(s: Store, before: Row, after: Row): void {
  if (!required(s) || after.human_only || maySet(s)) return;
  const who = `${setters(s).join(', ')} or a human`, taken = () => begun(s).has(Number(after.id)) || !apart(s, after) && held(s, after);
  check(ruled(after) || !unlevelled(s, before), `T${before.id} has no level: only ${who} makes it a review or a feedback note`, 3);
  check(ruled(before) || !unlevelled(s, after) || !taken(), `T${before.id} would be work without a level, and it is taken: release it first (sassato release T${before.id}), and it waits for its level, or ask ${who}`, 3);
}

const openRows = (s: Store): Row[] => inLook(s, () => once(s, ['open-without-level'], () => s.all(`SELECT id,version,kind,title,category,work_type,human_only,needs,must_effort,owner,for_role,status,priority,created_at,
    (t.not_before IS NULL OR t.not_before<=?) AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done') AS free
  FROM tasks t WHERE t.workspace_id=? AND t.status='open' AND t.kind='work' AND t.human_only=0 ORDER BY t.priority DESC,t.id`, new Date().toISOString(), s.ws).filter((row) => waitsForLevel(s, row))));
/** For a list of tasks `t`: the condition that leaves out those that wait for a level. */
export function levelSql(s: Store): string {
  const waiting = required(s) ? openRows(s) : [];
  return waiting.length ? `t.id NOT IN (${waiting.map((row) => Number(row.id)).join(',')})` : '1=1';
}
/** The tasks that only their level holds back, the highest priority first. */
export const toPlace = (s: Store): Row[] => required(s) ? openRows(s).filter((row) => row.free) : [];

/** What the orchestrator's brief and wake say of them; undefined for every other role, and when there are none. */
export function toPlaceText(s: Store, role: string): string | undefined {
  if (!required(s) || workspaceSettings(s).orchestrator !== role) return undefined;
  const rows = toPlace(s);
  return rows.length ? [`To place: ${rows.length}. Nobody is given them before they have a level: sassato reassign T1 --must TIER/EFFORT --reason TEXT --expect VERSION`, ...rows.slice(0, SHOWN).map(placeLine),
    ...(rows.length > SHOWN ? [`  and ${rows.length - SHOWN} more: sassato tasks --no-level`] : [])].join('\n') : undefined;
}
export const placeLine = (row: Row): string => `  T${row.id} (version ${row.version}, priority ${row.priority}): ${contextLine(String(row.title), 100)}`;

const levelled = (s: Store, row: Row): boolean => !!mustOf(row) || !!categoryLevel(s, row);
const change = (s: Store, row: Row, { before = {}, after = {} }: Row): number => Number(levelled(s, { ...row, ...after })) - Number(levelled(s, { ...row, ...before }));
/** With levels_required: whether this event of a task, at this time, gave it a level, so that it is ready from then on. A level its category was given since came from the setting, which wakes nobody. */
export const gaveLevel = (s: Store, id: string, action: string, at: string, detail: Row): boolean => required(s) && ['updated', 'reassigned'].includes(action) && change(s, s.task(id), detail) > 0
  && (!!mustOf({ ...s.task(id), ...detail.after }) || floorsChanged(s) <= Date.parse(at));
/** What a task's level is read from. */
const LEVEL_KEYS = ['needs', 'must_effort', 'category', 'work_type', 'title', 'human_only'];
/** With levels_required: when something the task's level is read from last changed, in the task, in the levels of the categories or in who the orchestrator is; 0 when nothing did. So a wait is never counted from too early. */
export function levelChanged(s: Store, id: string): number {
  if (!required(s)) return 0;
  const own = s.get(`SELECT max(created_at) AS at FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('updated','reassigned')
    AND (${LEVEL_KEYS.map((key) => `instr(detail,'"${key}"')`).join(' OR ')})`, s.ws, id)?.at;
  return Math.max(Date.parse(String(own ?? 0)) || 0, mustOf(s.task(id)) ? 0 : Math.max(floorsChanged(s), changed(s, 'orchestrator')));
}
/** When a human last changed this setting. */
const changed = (s: Store, key: 'category_levels' | 'orchestrator'): number => once(s, ['setting-changed', key], () => Date.parse(String(s.get(`SELECT max(created_at) AS at FROM events_all WHERE workspace_id=? AND entity='workspace'
  AND action='settings-updated' AND json_extract(detail,'$.before.${key}') IS NOT json_extract(detail,'$.settings.${key}')`, s.ws)?.at ?? 0)) || 0);
const floorsChanged = (s: Store): number => changed(s, 'category_levels');

/** When levels_required was last switched on. */
const switchedOn = (s: Store): number => Date.parse(String(s.get(`SELECT max(created_at) at FROM events_all WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'
  AND json_extract(detail,'$.settings.levels_required')=1 AND json_extract(detail,'$.before.levels_required') IS NOT 1`, s.ws)?.at ?? 0)) || 0;
/** Those of them that have waited too long and were never told of. `ready` is when a task became ready. */
export function lateToPlace(s: Store, now: number, ready: (id: string) => number): Row[] {
  const rows = toPlace(s).filter((row) => row.priority >= LATE_PRIORITY
    && !s.get("SELECT 1 FROM events_all WHERE workspace_id=? AND entity='to-place' AND entity_id=? AND action='told' LIMIT 1", s.ws, `T${row.id}`)), on = rows.length ? switchedOn(s) : 0;
  return rows.filter((row) => now - Math.max(on, ready(`T${row.id}`)) >= LATE_MS);
}
