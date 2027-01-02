// T7350: who gives a task its level (level_setters), and the task that waits until it has one (levels_required). Both are a human's
// settings and off until set. A task waits when it is work for an agent, has no MUST and no category that gives one, and nobody has
// begun it: no list, offer, start or take gives it out, and the orchestrator is shown it to place.
import { categoryLevel, NO_CATEGORY, ruled } from './category-levels.js';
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
/** The open tasks sassato itself made to carry their owner's question to a human (a rule proposal, a question with no task), still with that text. They build nothing. */
const carriers = (s: Store): Set<number> => once(s, ['question-carriers'], () => new Set(s.all(`SELECT DISTINCT t.id FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id AND t.body=q.question
  WHERE q.workspace_id=? AND q.status!='cancelled' AND t.status NOT IN ('done','dropped') AND t.owner IS NOT NULL AND (EXISTS (SELECT 1 FROM rule_proposals p WHERE p.workspace_id=t.workspace_id AND p.task_id=t.id)
    OR EXISTS (SELECT 1 FROM events_all e WHERE e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id AND e.action='created' AND json_extract(e.detail,'$.carries_question')=1))`, s.ws).map((row) => Number(row.id))));
/** What a task made to carry a question says of it in its record. Only with one of the two settings: without them the record is as before. */
export const carriesMark = (s: Store): Row => required(s) || setters(s).length ? { carries_question: true } : {};
/** The open and blocked tasks somebody has taken that were not released since: they go on, also when they are handed to another. A coordinator's take begins no worker's task. */
const begun = (s: Store): Set<number> => once(s, ['begun'], () => new Set(s.all(`SELECT t.id,(SELECT e.action FROM events_all e WHERE e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id
    AND (e.action='released' OR e.action IN ('claimed','gemini-worker-claimed','gemini-review-claimed') AND e.actor NOT IN (SELECT value FROM json_each(?))) ORDER BY e.id DESC LIMIT 1) AS last
  FROM tasks t WHERE t.workspace_id=? AND t.status IN ('open','blocked') AND t.kind='work' AND t.owner IS NOT NULL`, JSON.stringify(assistants(s)), s.ws).filter((row) => String(row.last).endsWith('claimed')).map((row) => Number(row.id))));
const held = (s: Store, row: Row): boolean => !!row.owner && (['doing', 'review'].includes(String(row.status)) || begun(s).has(Number(row.id)));
/** With levels_required: work that is asked for a level and has none, whoever it is for. */
const unlevelled = (s: Store, row: Row): boolean => !mustOf(row) && ruled(row) && required(s) && !categoryLevel(s, row);

/** Whether the task waits for its level. Never without the setting. */
export const waitsForLevel = (s: Store, row: Row): boolean => unlevelled(s, row) && !apart(s, row) && !held(s, row) && !(row.owner && carriers(s).has(Number(row.id)));
/** The rows without those that wait; what is the same for all of them is read once. */
export const withoutWaiting = (s: Store, rows: Row[]): Row[] => required(s) ? inLook(s, () => rows.filter((row) => !waitsForLevel(s, row))) : rows;
/** For a take or a start: refuses the task that waits, and says who ends the wait. */
export function assertHasLevel(s: Store, row: Row): void {
  check(!waitsForLevel(s, row), `T${row.id} waits for its level: ${setters(s).join(', ') || workspaceSettings(s).orchestrator || 'the orchestrator'} or a human gives it one (sassato reassign T${row.id} --must TIER/EFFORT --reason TEXT --expect ${row.version}), and until then nobody is given it`, 4);
}
/**
 * Those who may not give a level do not get round it by what the task is called. Work without a level is not made a review or a feedback
 * note, whoever it is for just then; and a review, a note or a question's own task that a worker holds is not made work, since held work goes on.
 */
export function assertStillWaits(s: Store, before: Row, after: Row): void {
  if (!required(s) || after.human_only || maySet(s)) return;
  const who = `${setters(s).join(', ')} or a human`, exempt = !ruled(before) || after.body !== before.body && carriers(s).has(Number(before.id));
  check(ruled(after) || !unlevelled(s, before), `T${before.id} has no level: only ${who} makes it a review or a feedback note`, 3);
  check(!exempt || !unlevelled(s, after) || apart(s, after) || !held(s, after), `T${before.id} would be work without a level while ${after.owner} holds it: release it first, and it waits for its level, or ask ${who}`, 3);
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
/** With levels_required: whether this event of a task gave it a level, so that it is ready from then on. */
export const gaveLevel = (s: Store, id: string, action: string, detail: Row): boolean => required(s) && ['updated', 'reassigned'].includes(action) && change(s, s.task(id), detail) > 0;
/** With levels_required: when the task last got a level or lost it; 0 when it never did. */
export function levelChanged(s: Store, id: string): number {
  if (!required(s)) return 0;
  const row = s.task(id), last = s.all(`SELECT detail,created_at FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('updated','reassigned')
    AND (${LEVEL_KEYS.map((key) => `instr(detail,'"${key}"')`).join(' OR ')}) ORDER BY id DESC`, s.ws, id).find((e) => change(s, row, JSON.parse(String(e.detail))) !== 0);
  return Math.max(last ? Date.parse(String(last.created_at)) : 0, mustOf(row) || !ruled(row) ? 0 : floorChanged(s, String(row.category ?? NO_CATEGORY)));
}
/** What a task's level is read from: an update of anything else gives or takes none. */
const LEVEL_KEYS = ['needs', 'must_effort', 'category', 'work_type', 'title', 'human_only'];
/** When the workspace last began or ceased to give a category a lowest level. */
const floorChanged = (s: Store, category: string): number => once(s, ['category-floor-changed', category], () => {
  const path = `category_levels.levels."${category}"`;
  return Date.parse(String(s.get(`SELECT max(created_at) AS at FROM events_all WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'
    AND (json_extract(detail,'$.before.${path}') IS NULL)!=(json_extract(detail,'$.settings.${path}') IS NULL)`, s.ws)?.at ?? 0)) || 0;
});

/** When levels_required was last switched on. */
const switchedOn = (s: Store): number => Date.parse(String(s.get(`SELECT max(created_at) at FROM events_all WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'
  AND json_extract(detail,'$.settings.levels_required')=1 AND json_extract(detail,'$.before.levels_required') IS NOT 1`, s.ws)?.at ?? 0)) || 0;
/** Those of them that have waited too long and were not told of since they began to wait. `ready` is when a task became ready. */
export function lateToPlace(s: Store, now: number, ready: (id: string) => number): Row[] {
  const rows = toPlace(s).filter((row) => row.priority >= LATE_PRIORITY), on = rows.length ? switchedOn(s) : 0;
  return rows.filter((row) => {
    const since = Math.max(on, ready(`T${row.id}`));
    return now - since >= LATE_MS && !s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='to-place' AND entity_id=? AND action='told' AND created_at>=? LIMIT 1", s.ws, `T${row.id}`, new Date(since).toISOString());
  });
}
