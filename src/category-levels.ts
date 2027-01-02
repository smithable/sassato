// T7025: a human's setting gives a kind of work (a task's category) a lowest level. A task of that category with no MUST, or a
// lower one, counts as having the category's level wherever it is judged: pick, a supervised start, a take, a route and a
// reassignment. The stored task is not changed, so a workspace without the setting works as before.
import { hasWord } from './category-signs.js';
import { check, name } from './errors.js';
import { once } from './look.js';
import { isModelTier } from './model-needs.js';
import type { Row, Store } from './storage.js';
import { levelText, meets, mustOf, parseMust, type Level } from './task-levels.js';
import { CATEGORIES } from './tasks.js';
import { workspaceSettings } from './workspace-settings.js';

/** `levels`: a category, or `none` for a task without one, to TIER/EFFORT. `except`: the agent roles that may set a lower MUST on a task with area ui. */
export interface CategoryLevels { levels: Record<string, string>; except: string[] }
export const NO_CATEGORY = 'none', SETTING = '--category-levels';

export function validCategoryLevels(s: Store, value: unknown): CategoryLevels | undefined {
  if (value === undefined || value === null) return undefined;
  const { levels, except = [], ...rest } = value as Partial<CategoryLevels>;
  check(typeof value === 'object' && !Array.isArray(value) && !Object.keys(rest).length && levels && typeof levels === 'object' && !Array.isArray(levels),
    'category_levels takes levels, and except when some roles may go below them');
  for (const [category, level] of Object.entries(levels)) {
    check(category === NO_CATEGORY || CATEGORIES.includes(category), `category_levels: unknown category ${category}; use one of ${[...CATEGORIES, NO_CATEGORY].join(', ')}`);
    check(typeof level === 'string', `category_levels: ${category} takes TIER/EFFORT, such as tier-1/high`);
  }
  check(Array.isArray(except) && except.length <= 8 && new Set(except).size === except.length, 'category_levels: except lists at most 8 distinct role names');
  for (const role of except) check(s.role(name(role)).kind === 'agent', `category_levels: except names agent roles; a human may always except a task with area ui`);
  return Object.keys(levels).length ? { levels: Object.fromEntries(Object.entries(levels).map(([category, level]) => [category, levelText(parseMust(level))])), except: [...except] } : undefined;
}

const setting = (s: Store): CategoryLevels | undefined => once(s, ['category-levels'], () => workspaceSettings(s).category_levels ?? undefined);
/** A read of others' work builds nothing, and who may read is not decided here. A feedback note without a category is not work yet. */
export const ruled = (row: Row): boolean => !(!row.category && /^Feedback/i.test(String(row.title))) && !row.human_only && row.kind !== 'topic' && row.work_type !== 'review' && row.category !== 'review' && row.needs !== 'review';

/** The lowest level the task's category has, whatever the task itself says. */
export function categoryLevel(s: Store, row: Row): (Level & { category: string }) | undefined {
  const levels = setting(s)?.levels, category = String(row.category ?? NO_CATEGORY);
  return levels && Object.hasOwn(levels, category) && ruled(row) ? { ...parseMust(levels[category]), category } : undefined;
}

export const maySetLower = (s: Store, role: string): boolean => s.role(role).kind === 'human' || !!setting(s)?.except.includes(role);
const SIGNS = ['needs', 'must_effort', 'area', 'category'];
/** Who last set what the exception rests on, and the event of that word: the task's newest that changed one of them, or the one that made it. */
function lastSetter(s: Store, row: Row): { by: string; event: number } | undefined {
  for (const e of s.all("SELECT id,actor,action,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND (action='created' OR json_extract(detail,'$.after') IS NOT NULL) ORDER BY id DESC", s.ws, `T${row.id}`)) {
    if (e.action === 'created') return { by: String(e.actor), event: Number(e.id) };
    const { before = {}, after = {}, asked_by, asked } = JSON.parse(String(e.detail));
    // A reassignment that waited is written by whoever let the task go: it is the word of the one who asked, from when they asked.
    // A reassignment that gives a MUST is a word about it also when it is the one the task had.
    if (e.action === 'reassigned' && 'must_effort' in after || SIGNS.some((key) => key in after && (after[key] ?? null) !== (before[key] ?? null))) return asked_by ? { by: String(asked_by), event: Number(String(asked).slice(1)) } : { by: String(e.actor), event: Number(e.id) };
  }
  return undefined;
}
/** The settings event that gave the category the level it has. */
const levelSince = (s: Store, category: string): number => once(s, ['category-level-since', category], () => {
  const path = `category_levels.levels."${category}"`;
  return Number(s.get(`SELECT max(id) AS id FROM events_all WHERE workspace_id=? AND entity='workspace' AND action IN ('created','settings-updated')
    AND json_extract(detail,'$.before.${path}') IS NOT json_extract(detail,'$.settings.${path}')`, s.ws)?.id ?? 0);
});
/** A lower MUST that stands: set on a task with area ui, by a human or a role the setting names. A lower MUST from before the level is no such word. `level_by` is who writes it now, or asked for it at `level_event`. */
export function excepted(s: Store, row: Row): boolean {
  if (!mustOf(row) || !String(row.area ?? '').includes(',ui,')) return false;
  const set = row.level_by ? { by: String(row.level_by), event: Number(row.level_event ?? Infinity) } : lastSetter(s, row), least = categoryLevel(s, row);
  return !!set && maySetLower(s, set.by) && (!least || set.event > levelSince(s, least.category));
}

/** A write that takes a task out of its category's level (another category, a review's type) is for those who may except one. */
export function assertKeepsLevel(s: Store, before: Row, after: Row, actor: string): void {
  const was = before.category ? categoryLevel(s, before) : undefined, is = categoryLevel(s, after);
  if (!was || after.human_only || is && meets(is, was) || maySetLower(s, actor)) return;
  check(false, `T${before.id} is ${was.category} work, which the workspace's ${SETTING} keeps at ${levelText(was)}: only a human${setting(s)!.except.length ? ` or ${setting(s)!.except.join(', ')}` : ''} takes it out of that`, 3);
}

/** The task as it is judged: with its category's level for a MUST, when its own is missing or lower and no exception stands. */
export function withLevel<T extends Row | undefined>(s: Store, row: T): T {
  const least = row && categoryLevel(s, row);
  if (!least) return row;
  const own = mustOf(row) ?? (isModelTier(row.needs) ? parseMust(row.needs) : undefined);
  if (own && meets(own, least)) return row;
  return excepted(s, row) ? row : { ...row, needs: least.tier, must_effort: least.effort, level_from: least.category };
}

/** `placement levels`: the setting, the open tasks with no category that by title or a named repository are plainly of a category with a level, and the exceptions that stand. Writes nothing. */
export function levelList(s: Store, limit: number): Row {
  return s.snapshot(() => {
    const own = setting(s), kinds = Object.keys(own?.levels ?? {}).filter((c) => c !== NO_CATEGORY);
    const rows = own ? s.all("SELECT * FROM tasks WHERE workspace_id=? AND kind='work' AND human_only=0 AND status NOT IN ('done','dropped') ORDER BY priority DESC,id", s.ws).filter(ruled) : [];
    const repositories = Object.values(workspaceSettings(s).pull_repositories).map(String);
    const plainly = (row: Row): string | undefined => kinds.find((c) => hasWord(String(row.title), c) || repositories.some((r) => r.split('/').at(-1) === c && String(row.body ?? '').toLowerCase().includes(r.toLowerCase())));
    const unsorted = rows.filter((row) => !row.category), found = unsorted.flatMap((row) => { const looks = plainly(row); return looks ? [{ task: `T${row.id}`, title: row.title, looks, status: row.status, owner: row.owner ?? null }] : []; });
    const lower = rows.filter((row) => row.category && categoryLevel(s, row) && !withLevel(s, row).level_from && mustOf(row) && !meets(mustOf(row), categoryLevel(s, row)!));
    return { setting: own ?? null, no_category: unsorted.length, found: found.length, omitted: Math.max(0, found.length - limit), tasks: found.slice(0, limit),
      excepted: lower.map((row) => ({ task: `T${row.id}`, title: row.title, must: levelText(mustOf(row)), by: lastSetter(s, row)?.by ?? null })) };
  });
}

/** For a refusal: where a MUST that the task does not carry itself comes from, and what to do about it. */
export function levelSaid(row: Row): string {
  if (!row.level_from) return '';
  return row.level_from === NO_CATEGORY
    ? `: it has no category, and until it has one the workspace's ${SETTING} holds it at that level. ${row.owner ?? [...new Set([row.creator, row.for_role].filter(Boolean))].join(', ')} or a human gives it one: sassato update T${row.id} --category NAME --expect ${row.version}`
    : ` (the workspace's ${SETTING} asks it of category ${row.level_from}${row.category_from ? `, filled in from its ${row.category_from}; --category NAME gives it another` : ''})`;
}
