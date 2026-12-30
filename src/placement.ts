// Placement checks (T4154; design: docs/placement.md). Before a task is routed, taken, offered or
// read, sassato checks the role against the task as the write would leave it. A finding warns or
// refuses: a refusal stops every agent, the orchestrator too, and nothing is written; a human gets
// every finding as a warning. Rules are approved sassato rules whose key starts with `placement.`;
// what a check reads of history is recorded (snapshots in events) or rebuilt from events, never
// taken from a role's row as it is today.
import { currentPrincipal } from './principal-history.js';
import { processIdentity } from './coordination.js';
import { AppError, check } from './errors.js';
import { modelKey } from './merges.js';
import { geminiModelRefusal, isFableScope, isGeminiModel, isModelTier, isOpus56, isTopReader, isUiSpecialistWork, modelTier, TASK_SCOPES } from './model-needs.js';
import { once } from './look.js';
import { type Row, type Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';
import { assertTakes, CATEGORIES, NEEDS, TYPES } from './tasks.js';
import { effortForTask, isCritical, recordedEffort } from './task-effort.js';
import { raisable, raisedFor } from './effort-change.js';
import { levelOf, levelText, meets, mustOf, isPreferred, taskLevels, type Runs } from './task-levels.js';
import { readyRows } from './pick.js';
import { slotOf } from './kinds.js';
import { levelSaid, withLevel } from './category-levels.js';

export { isCritical };

export const ACTS = ['route', 'take', 'read'] as const;
export type Act = typeof ACTS[number];
export const UI_STAGES = ['draft', 'change', 'complex-change', 'final-look'];
export const SCOPES: readonly string[] = TASK_SCOPES;
const BUILD_CATEGORIES = ['engine', 'studio', 'service'];
const NOT_BUILD_TYPES = ['research', 'design', 'review', 'decision'];
const STALE_MINUTES = 30;
export const RULE_PREFIX = 'placement.';

export interface Finding { level: 'warn' | 'refuse'; rule: string; text: string; report?: boolean }
export interface Snapshot { principal_id?: string; incarnation?: number; generation?: number; alias?: string; model: string | null; advisor: string | null; family: string | null; advisor_family: string | null; session: string | null; effort?: string | null }
/** advisor_unknown: no record says whether there was an advisor (advisor_family is then null, and not "none"). */
export interface Who { family: string | null; advisor_family: string | null; advisor_unknown?: boolean; provider?: string | null; model?: string | null; effort?: string | null }
interface Author extends Who { role: string | null; session: string | null; at: string; source: string }

/** A model's family: claude-opus-5-5 is opus, gpt-6.3-astra is astra, a bare family word is itself; anything else is unknown (null). */
export function familyOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let key: string;
  try { key = modelKey(value); } catch { return null; }
  const claude = /^claude-(opus|sonnet|haiku|fable)(?:-|$)/.exec(key), gpt = /^gpt-[0-9.]+-([a-z]+)$/.exec(key);
  if (claude) return claude[1];
  if (gpt && gpt[1] !== 'gemini') return gpt[1];
  if (isGeminiModel(key)) return 'gemini';
  return /^(opus|sonnet|haiku|fable|astra|sol|terra)$/.test(key) ? key : null;
}

const settingsAdvisor = (settings: Row | undefined, role: string): string | null =>
  settings?.advisor && Object.hasOwn(settings.advisor, role) ? String(settings.advisor[role]) : null;

function runningConfiguration(s: Store, role: string): { model?: string; advisor?: string | null; effort: string | null } | undefined {
  const w = s.get("SELECT id,generation,pid,process_start,context FROM managed_workers WHERE workspace_id=? AND role=? AND state IN ('running','draining')", s.ws, role);
  if (!w?.pid || !w.process_start || processIdentity(w.pid) !== w.process_start) return undefined;
  const config = JSON.parse(String(w.context)).configuration;
  const args: string[] | undefined = config?.argv_template, at = args?.indexOf('--advisor') ?? -1;
  return { model: config?.model,
    ...(args ? { advisor: at < 0 ? null : args[at + 1] } : {}),
    effort: config?.model ? recordedEffort(s, role, { worker_id: w.id, generation: w.generation })?.effort ?? null : null };
}

/** The actor's model and advisor now, as a write records it in its event. */
export function snapshotOf(s: Store, role: string): Snapshot {
  const r = s.role(role);
  const p = role.startsWith('@') ? currentPrincipal(s,role) : undefined;
  const running = r.provider === 'claude' || r.provider === 'codex' ? runningConfiguration(s, role) : undefined;
  const advisor = p ? p.advisor : running?.advisor === undefined ? settingsAdvisor(workspaceSettings(s) as unknown as Row, role) : running.advisor;
  const model = p ? p.model : running?.model ?? r.model ?? null;
  if (p) check(familyOf(model) && (!advisor || familyOf(advisor)), 'Unknown worker or advisor family', 4);
  const session = s.get('SELECT id FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role);
  return { ...(p ? { principal_id:p.principal_id, incarnation:p.incarnation, generation:p.generation, alias:p.alias } : {}),
    model, advisor, family: familyOf(model), advisor_family: familyOf(advisor), session: session ? `S${session.id}` : null,
    ...(running ? { effort: running.effort } : {}) };
}

const parse = (detail: string): Row => { try { return JSON.parse(detail); } catch { return {}; } };
/**
 * A role's model and advisor at an instant, from events only: the last change at or before it, or,
 * when none, the value the first change after it replaced. With no record either side, the value is
 * unknown: never today's row or setting. The model and the advisor are known or unknown each on its own,
 * so what is known still counts when the other is not.
 */
export function modelAt(s: Store, role: string, at: string): Who & { model: string | null } {
  const events = s.all("SELECT action,created_at,detail FROM events_all WHERE workspace_id=? AND entity='role' AND entity_id=? AND action IN ('created','updated') ORDER BY created_at,id", s.ws, role)
    .map(e => ({ action: e.action as string, at: e.created_at as string, detail: parse(e.detail) }));
  let model: string | null = null;
  const before = events.filter(e => e.at <= at), after = events.filter(e => e.at > at);
  if (before.length) model = before.at(-1)!.detail.after?.model ?? null;
  else if (after.length && after[0].action !== 'created' && after[0].detail.before) model = after[0].detail.before.model ?? null;
  const settings = s.all("SELECT created_at,detail FROM events_all WHERE workspace_id=? AND entity='workspace' AND entity_id=? AND action='settings-updated' ORDER BY created_at,id", s.ws, s.workspace)
    .map(e => ({ at: e.created_at as string, detail: parse(e.detail) }));
  const last = settings.filter(e => e.at <= at).at(-1), next = settings.find(e => e.at > at);
  const advisor = last ? settingsAdvisor(last.detail.settings, role) : next ? settingsAdvisor(next.detail.before, role) : null;
  return { model, family: familyOf(model), advisor_family: familyOf(advisor), advisor_unknown: !last && !next };
}

const recorded = (detail: Row, role: string | null, at: string, s: Store): Who & { session: string | null } => {
  const snap = detail.actor_model as Snapshot | undefined;
  if (snap && typeof snap === 'object') return { model: snap.model, effort: snap.effort, family: snap.family ?? familyOf(snap.model), advisor_family: snap.advisor_family ?? familyOf(snap.advisor), session: snap.session ?? null };
  return role ? { ...modelAt(s, role, at), session: null } : { family: null, advisor_family: null, advisor_unknown: true, session: null };
};

/** Who wrote the task's work: the models in its merges' trailers (with the merging role's advisor then), then the roles that submitted it, then the pending submitter. */
export function authorsOf(s: Store, task: Row, pending?: string): Author[] {
  const out: Author[] = [];
  for (const m of s.all(`SELECT a.model,a.effort,a.role,g.merged_at,g.repository,g.number FROM merge_tasks t JOIN merges g ON g.id=t.merge_id JOIN merge_authors a ON a.merge_id=g.id
    WHERE t.workspace_id=? AND t.task_id=? ORDER BY g.merged_at`, s.ws, task.id)) {
    const role = m.role ? String(m.role) : null, then = role ? recordedAt(s, `${m.repository}#${m.number}`, role, m.merged_at) : undefined;
    out.push({ role, model: m.model, effort: m.effort, family: familyOf(m.model), advisor_family: then?.advisor_family ?? null, advisor_unknown: role ? then?.advisor_unknown : true, session: then?.session ?? null, at: m.merged_at, source: `merge ${m.repository}#${m.number}` });
  }
  for (const e of s.all("SELECT actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id", s.ws, `T${task.id}`)) {
    const who = recorded(parse(e.detail), e.actor, e.created_at, s);
    out.push({ role: e.actor, ...who, at: e.created_at, source: 'submitted' });
  }
  if (pending) { const snap = snapshotOf(s, pending); out.push({ role: pending, ...snap, at: new Date().toISOString(), source: 'submitting' }); }
  return out;
}
// The snapshot the merge's record kept for an author role, else the history rebuilt at the merge.
function recordedAt(s: Store, pull: string, role: string, at: string): Who & { session: string | null } {
  const e = s.get("SELECT detail FROM events_all WHERE workspace_id=? AND entity='merge' AND entity_id=? AND action IN ('recorded','updated') ORDER BY id LIMIT 1", s.ws, pull);
  const snap = e ? parse(e.detail).author_models?.[role] : undefined;
  return snap ? { family: snap.family ?? null, advisor_family: snap.advisor_family ?? null, session: snap.session ?? null } : { ...modelAt(s, role, at), session: null };
}

/**
 * The families a reader counts as its own (C2): its family and advisor now, and around every change
 * of its model it made itself since the span began, the family before and after. A change a human
 * or a launch made replaces the old model and is not counted.
 */
export function readerFamilies(s: Store, role: string, since: string): Set<string> {
  const now = snapshotOf(s, role), out = new Set<string>([now.family, now.advisor_family].filter((f): f is string => !!f));
  if (role.startsWith('@')) {
    // A replacement cannot erase a previous generation's family or advisor.
    for (const g of s.all('SELECT model,advisor FROM principal_generations WHERE principal_id=?',now.principal_id!)) {
      for (const model of [g.model,g.advisor]) if (model !== null) {
        const family = familyOf(model);
        check(family, 'Unknown historical worker or advisor family', 4);
        out.add(family);
      }
    }
    return out;
  }
  // Only the changes since the last trusted reset count: a change made by another role (a human), or the start of the reader's current session.
  // A reset is ordered by the event's id, not its time: two changes in the same millisecond keep their order.
  const reset = s.get("SELECT max(id) AS id FROM events_all WHERE workspace_id=? AND entity='role' AND entity_id=? AND action IN ('created','updated') AND actor<>?", s.ws, role, role)?.id ?? 0;
  const started = s.get('SELECT started_at FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role)?.started_at;
  const from = [since, started].filter((x): x is string => !!x).sort().at(-1)!;
  for (const e of s.all("SELECT actor,detail FROM events_all WHERE workspace_id=? AND entity='role' AND entity_id=? AND action='updated' AND actor=? AND id>? AND created_at>=? ORDER BY id", s.ws, role, role, reset, from)) {
    const d = parse(e.detail);
    for (const f of [familyOf(d.before?.model), familyOf(d.after?.model)]) if (f) out.add(f);
  }
  return out;
}

export interface Clause {
  act: Act[]; level: 'warn' | 'refuse'; mode: 'enforce' | 'report'; from?: string; until?: string; held_before?: 'keep';
  match: Record<string, unknown>; allow?: Entry[]; deny?: Entry[]; supersedes?: string[]; source?: string; text?: string;
}
interface Entry { family?: string; advisor?: string; role?: string; when?: Record<string, unknown> }
// Each key's type: true or false, or a list of words from a fixed set (null: any one word).
const FLAG_KEYS = ['build', 'critical', 'author_mixed', 'author_unknown'];
const WORD = /^[a-z][a-z0-9._-]{0,63}$/;
const LIST_KEYS = (): Record<string, readonly string[] | null> => ({ category: CATEGORIES, work_type: TYPES, ui: UI_STAGES, scope: SCOPES, needs: NEEDS, author_family: null, role: null });
const MATCH_KEYS = [...FLAG_KEYS, 'category', 'work_type', 'ui', 'scope', 'needs', 'author_family', 'role'];
const word = (v: unknown, label: string): string => { check(typeof v === 'string' && WORD.test(v), `${label} is one lowercase word`, 2); return v as string; };
const instant = (v: unknown, label: string): string => { check(typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /Z$/.test(v), `${label} must be an exact UTC instant such as 2026-12-23T17:40:00Z`, 2); return new Date(v).toISOString(); };
function entries(v: unknown, label: string): Entry[] | undefined {
  if (v === undefined) return undefined;
  check(Array.isArray(v) && v.length > 0 && v.length <= 20, `${label} must be a list of entries`, 2);
  return v.map(e => {
    const x = typeof e === 'string' ? { family: e } : e;
    check(x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every(k => ['family', 'advisor', 'role', 'when'].includes(k)) && (x.family !== undefined || x.role !== undefined), `${label} entries name a family or a role, with advisor and when optional`, 2);
    const out: Entry = {};
    if (x.family !== undefined) out.family = word(x.family, `${label}.family`);
    if (x.advisor !== undefined) out.advisor = word(x.advisor, `${label}.advisor`);
    if (x.role !== undefined) out.role = word(x.role, `${label}.role`);
    if (x.when !== undefined) out.when = matchOf(x.when, `${label}.when`);
    return out;
  });
}
function matchOf(v: unknown, label: string): Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v), `${label} must be an object`, 2);
  const out: Record<string, unknown> = {}, lists = LIST_KEYS();
  for (const [k, x] of Object.entries(v as Row)) {
    const key = k.replace(/^not_/, '');
    check(MATCH_KEYS.includes(key), `${label}.${k} is not one of: ${MATCH_KEYS.join(', ')} (each also as not_…)`, 2);
    if (FLAG_KEYS.includes(key)) { check(typeof x === 'boolean', `${label}.${k} is true or false`, 2); out[k] = x; continue; }
    const allowed = lists[key];
    check(Array.isArray(x) && x.length > 0 && x.length <= 50, `${label}.${k} is a list of words`, 2);
    out[k] = (x as unknown[]).map(y => { const w = word(y, `${label}.${k}`); check(!allowed || allowed.includes(w), `${label}.${k}: ${w} is not one of ${allowed?.join(', ')}`, 2); return w; });
  }
  return out;
}
/** A placement rule's text: a JSON clause, checked when it is proposed and when it is read. */
export function parseClause(textValue: string): Clause {
  let raw: Row;
  try { raw = JSON.parse(textValue); } catch { throw new AppError('A placement rule is a JSON clause; see docs/placement.md', 2); }
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'A placement rule is a JSON object', 2);
  const known = ['act', 'level', 'mode', 'from', 'until', 'held_before', 'match', 'allow', 'deny', 'supersedes', 'source', 'text'];
  const extra = Object.keys(raw).filter(k => !known.includes(k)); check(!extra.length, `Unknown placement key ${extra.join(', ')}`, 2);
  const act = Array.isArray(raw.act) ? raw.act : [raw.act];
  check(act.length && act.every((a: unknown) => (ACTS as readonly unknown[]).includes(a)), `act is one or more of: ${ACTS.join(', ')}`, 2);
  check(['warn', 'refuse'].includes(raw.level), 'level is warn or refuse', 2);
  check(raw.mode === undefined || ['enforce', 'report'].includes(raw.mode), 'mode is enforce or report', 2);
  check(raw.held_before === undefined || raw.held_before === 'keep', 'held_before is keep', 2);
  check(raw.supersedes === undefined || (Array.isArray(raw.supersedes) && raw.supersedes.every((k: unknown) => typeof k === 'string' && k.startsWith(RULE_PREFIX))), `supersedes lists rule keys starting with ${RULE_PREFIX}`, 2);
  const allow = entries(raw.allow, 'allow'), deny = entries(raw.deny, 'deny');
  check(!(allow && deny), 'A rule has allow or deny, not both', 2);
  return { act, level: raw.level, mode: raw.mode ?? 'enforce', ...(raw.from ? { from: instant(raw.from, 'from') } : {}), ...(raw.until ? { until: instant(raw.until, 'until') } : {}),
    ...(raw.held_before ? { held_before: 'keep' } : {}), match: raw.match === undefined ? {} : matchOf(raw.match, 'match'), ...(allow ? { allow } : {}), ...(deny ? { deny } : {}),
    ...(raw.supersedes ? { supersedes: raw.supersedes } : {}), ...(raw.source ? { source: String(raw.source).slice(0, 500) } : {}), ...(raw.text ? { text: String(raw.text).slice(0, 500) } : {}) };
}
interface Rule { key: string; version: number; clause: Clause }
/** The placement rules in force; one whose text no longer parses is skipped with a warning finding. */
const rulesNow = (s: Store): { rules: Rule[]; broken: Finding[] } => once(s, ['placement-rules'], () => { const broken: Finding[] = []; return { rules: rulesInForce(s, broken), broken }; });
function rulesInForce(s: Store, broken: Finding[]): Rule[] {
  const rows = s.all(`SELECT v.key,v.version,v.text FROM rule_versions v WHERE v.workspace_id=? AND v.status='in-force' AND v.key LIKE 'placement.%'
    AND v.version=(SELECT max(w.version) FROM rule_versions w WHERE w.workspace_id=v.workspace_id AND w.key=v.key) ORDER BY v.key`, s.ws);
  const out: Rule[] = [];
  for (const r of rows) { try { out.push({ key: r.key, version: r.version, clause: parseClause(r.text) }); } catch (e) { broken.push({ level: 'warn', rule: r.key, text: `rule ${r.key} v${r.version} cannot be read: ${(e as Error).message}` }); } }
  return out;
}
/** Refuses a clause that would make a cycle of supersedes with the rules in force. */
export function checkNoCycle(s: Store, key: string, clause: Clause): void {
  const graph = new Map<string, string[]>(rulesInForce(s, []).map(r => [r.key, r.clause.supersedes ?? []]));
  graph.set(key, clause.supersedes ?? []);
  const seen = new Set<string>(), walk = (k: string, path: string[]): void => {
    check(!path.includes(k), `supersedes would make a cycle: ${[...path, k].join(' → ')}`, 2);
    if (seen.has(k)) return; seen.add(k);
    for (const n of graph.get(k) ?? []) walk(n, [...path, k]);
  };
  walk(key, []);
}

export interface Facts { task: Row; build: boolean | null; critical: boolean; authors: Author[]; families: string[]; mixed: boolean; unknown: boolean }
const words = (row: Row, key: string): string[] => {
  if (key === 'ui') return row.ui ? [row.ui] : [];
  if (key === 'scope') return row.scope ? [row.scope] : [];
  if (key === 'needs') return [row.needs ?? 'opus'];
  if (key === 'work_type') return row.work_type ? [row.work_type] : [];
  if (key === 'category') return row.category ? [row.category] : [];
  return [];
};
/** Building: a build category and a type that is not research, design, review or decision; null when a build category says no type. */
export function isBuild(row: Row): boolean | null {
  if (!BUILD_CATEGORIES.includes(row.category)) return false;
  return row.work_type ? !NOT_BUILD_TYPES.includes(row.work_type) : null;
}
function holds(m: Record<string, unknown>, f: Facts, role: string | null): boolean {
  for (const [k, want] of Object.entries(m)) {
    const negate = k.startsWith('not_'), key = k.replace(/^not_/, '');
    let ok: boolean;
    if (key === 'build') ok = f.build === want;
    else if (key === 'critical') ok = f.critical === want;
    else if (key === 'author_mixed') ok = f.mixed === want;
    else if (key === 'author_unknown') ok = f.unknown === want;
    else if (key === 'author_family') ok = (want as string[]).some(w => f.families.includes(w));
    else if (key === 'role') ok = !!role && (want as string[]).includes(role);
    else ok = typeof want === 'boolean' ? words(f.task, key).length > 0 === want : (want as string[]).some(w => words(f.task, key).includes(w));
    if (ok === negate) return false;
  }
  return true;
}
const fits = (e: Entry, who: Who & { role: string }, f: Facts): boolean =>
  (!e.role || e.role === who.role) && (!e.family || e.family === who.family) && (!e.advisor || e.advisor === who.advisor_family) && (!e.when || holds(e.when, f, who.role));

/** A new launch is checked with its planned effort. Live claims and verdicts use the generation's recorded effort. */
/** `canStart`: for a choice of a fresh start, which other ready tasks could be started now; tier-1 among them goes first. */
export interface CheckInput { act: Act; role: string; task: Row; pending?: string; subject?: Who; starting?: boolean; canStart?: (row: Row) => boolean; /** The level the asking session's own command shows (T6227). */ ran?: string }

/** A running generation or a session: else the role is judged by its next start (T6615). */
export const roleRuns = (s: Store, role: string): boolean => once(s, ['runs', role], () => !!s.get(`SELECT 1 FROM managed_workers WHERE workspace_id=? AND role=? AND state='running'
  UNION ALL SELECT 1 FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL`, s.ws, role, s.ws, role));

export function startSubject(s: Store, role: string, task: Row, read = false): Who {
  const r = once(s, ['role', role], () => s.role(role));
  const advisor = settingsAdvisor(workspaceSettings(s) as unknown as Row, role);
  let effort: string | null = null;
  try { effort = effortForTask(read ? task : withLevel(s, task), { ...r, advisor }, read).effort; } catch { /* Start admission reports provider effort errors. */ }
  return { provider: r.provider, family: familyOf(r.model), model: r.model, advisor_family: familyOf(advisor), effort };
}

/** Tier-1 work takes precedence for an Opus slot only when that slot can actually take it. */
export function waitingTierOne(rows: Row[], role: string | undefined, eligible: (row: Row) => boolean): Row | undefined {
  return rows.find(row => row.needs === 'tier-1' && (!row.owner || row.owner === role) &&
    (!row.for_role || row.for_role === role) && eligible(row));
}
/** The ready tier-1 task this running role could take now: a list asks it for every tier-2 row, so once in a look. */
const tierOneFor = (s: Store, role: string): Row | undefined => once(s, ['tier-one', role], () => waitingTierOne(readyRows(s).rows, role, candidate => {
  try { assertTakes(s, candidate, role); } catch (error) {
    if (error instanceof AppError) return false;
    throw error;
  }
  return !placementCheck(s, { act: 'take', role, task: candidate }).some(finding => finding.level === 'refuse');
}));
/** The one a fresh start of the role should take first. */
const tierOneToStart = (s: Store, role: string, canStart: (row: Row) => boolean): Row | undefined => waitingTierOne(readyRows(s).rows, role, candidate =>
  canStart(candidate) && (!candidate.for_kind || !!slotOf(s, role, candidate.for_kind)) &&
  !placementCheck(s, { act: 'take', role, task: candidate, starting: true }).some(finding => finding.level === 'refuse'));
/** When a placement rule next begins or ends by the clock, which writes no event; undefined for never. */
export function nextRuleChange(s: Store, at = new Date().toISOString()): string | undefined {
  return rulesNow(s).rules.flatMap(x => [x.clause.from, x.clause.until]).filter((x): x is string => !!x && x > at).sort()[0];
}
/** Whether a fresh start of the role on this tier-2 task would be a tier-1 worker: ready tier-1 work then goes first. */
export function startsAboveTier(s: Store, role: string, task: Row): boolean {
  const { family = null, advisor_family = null, model = null, effort = null, provider = null } = startSubject(s, role, task);
  return task.needs === 'tier-2' && family === 'opus' && modelTier(provider, family, advisor_family, model, effort) === 'tier-1';
}
/** T6227: a take that waits for a higher effort is judged at that effort, and so is a task given to the role for its next take. */
const atTake = (s: Store, { act, role, task, ran }: CheckInput, now: Snapshot): Snapshot => {
  const effort = act === 'take' || act === 'route' ? raisedFor(s, role, task, now.effort, { assigned: act === 'route', ran }) : undefined;
  return effort ? { ...now, effort } : now;
};
/** The findings for a role and a task as the write would leave it. Reads only. */
export function placementCheck(s: Store, input: CheckInput): Finding[] {
  const { act, role } = input, task = act === 'read' ? input.task : withLevel(s, input.task), r = input.subject ? { kind: 'agent', provider: null, model: null } as Row : once(s, ['role', role], () => s.role(role)), out: Finding[] = [];
  if (r.kind === 'human') return out;
  const at = new Date().toISOString();
  const authors = act === 'read' ? authorsOf(s, task, input.pending) : [];
  const primary = new Set(authors.map(a => a.family).filter((x): x is string => !!x));
  const families = [...new Set(authors.flatMap(a => [a.family, a.advisor_family]).filter((x): x is string => !!x))];
  const f: Facts = { task, build: isBuild(task), critical: isCritical(task), authors, families, mixed: primary.size > 1, unknown: act === 'read' && (!authors.length || authors.some(a => !a.family || a.advisor_unknown)) };
  // One that runs is judged by what its generation was started with.
  const plan = input.starting || ((act === 'route' || input.pending) && !input.subject && !roleRuns(s, role));
  const subject = input.subject ?? (plan ? startSubject(s, role, task, act === 'read') : undefined);
  const me = subject ? { ...subject, session: null, advisor: null } : atTake(s, { ...input, task }, once(s, ['snapshot', role], () => snapshotOf(s, role))), who = { role, family: me.family, advisor_family: me.advisor_family };
  const provider = subject ? subject.provider : r.provider;
  const geminiModel = provider === 'gemini' ? me.model ?? null : null;
  if (me.family === 'gemini' && provider && provider !== 'gemini')
    out.push({ level: 'refuse', rule: 'gemini-model', text: 'A Gemini model requires the Gemini provider' });
  if (provider === 'gemini') {
    const why = geminiModelRefusal(geminiModel);
    if (why) out.push({ level: 'refuse', rule: 'gemini-model', text: why });
    if (act === 'take' && task.for_role !== role)
      out.push({ level: 'refuse', rule: 'gemini-manual', text: 'Gemini requires a named assignment' });
    if (act === 'read' && f.critical)
      out.push({ level: 'refuse', rule: 'gemini-critical', text: 'Gemini cannot provide the required read for critical or core work' });
  }
  const fable = me.family === 'fable', must = act === 'read' ? undefined : mustOf(task);
  // Gemini's launcher gives a worker the task's own effort, and records none.
  const level = levelOf({ provider: provider ?? null, family: me.family, advisor: me.advisor_family, model: me.model ?? null, effort: me.effort ?? (provider === 'gemini' ? task.effort ?? task.must_effort ?? null : null) });
  if (me.advisor_family === 'fable') out.push({ level: 'refuse', rule: 'fable-advisor', text: 'Fable does not advise another model' });
  if (fable) {
    const named = !task.for_kind && (task.for_role === role || (task.owner === role &&
      (act === 'route' || s.get('SELECT 1 FROM tasks WHERE workspace_id=? AND id=? AND owner=?', s.ws, task.id, role))));
    const privileged = act !== 'route' || !!s.actor && (s.acts(s.actor) || workspaceSettings(s).orchestrator === s.actor);
    if (act === 'read' || task.work_type === 'review' || task.category === 'review')
      out.push({ level: 'refuse', rule: 'fable-review', text: 'Fable does not review work' });
    else if (provider !== 'claude' || (must ? !meets(level, must) : isModelTier(task.needs)) || !isFableScope(task.scope) || !named || !privileged)
      out.push({ level: 'refuse', rule: 'fable-scope', text: 'Fable requires a named assignment by a human or the orchestrator for business or whole-setup architecture work, without a tier or with a MUST it meets' });
  }
  if (isModelTier(task.needs)) {
    const tier = modelTier(provider ?? null, me.family, me.advisor_family, me.model ?? null, me.effort ?? null);
    if (must && !meets(level, must))
      out.push({ level: 'refuse', rule: 'must', text: `${role} (${me.family ?? 'unknown'}${me.advisor_family ? ` with ${me.advisor_family}` : ''} at ${me.effort ?? 'an effort not recorded'}, ${levelText(level)}) is below T${task.id}'s MUST ${levelText(must)}${levelSaid(task)}` });
    else if (must && act === 'take' && !input.subject && !isPreferredBy(task, me.model ?? null, me.advisor ?? me.advisor_family))
      out.push({ level: 'warn', rule: 'should', text: `T${task.id}'s SHOULD is ${taskLevels(task).should.model}, and ${role} runs on ${me.model ?? 'an unknown model'}` });
    if (!must && act !== 'read' && tier !== task.needs && !(me.family === 'opus' && tier === 'tier-1' && task.needs === 'tier-2')) {
      out.push({ level: 'refuse', rule: 'model-tier', text: `${role} (${(provider === 'gemini' ? me.model : me.family) ?? 'unknown'}${me.advisor_family ? ` with ${me.advisor_family}` : ''}) does not fit ${task.needs}` });
    }
    if (act === 'take' && !input.subject && me.family === 'opus' && tier === 'tier-1' && task.needs === 'tier-2') {
      const higher = !subject ? tierOneFor(s, role) : input.canStart && tierOneToStart(s, role, input.canStart);
      // What is the role's already was given to it, by a start above all: only new work waits for tier-1.
      if (higher && !s.get('SELECT 1 FROM tasks WHERE workspace_id=? AND id=? AND owner=?', s.ws, task.id, role)) out.push({ level: 'refuse', rule: 'opus-priority', text: `Tier-1 task T${higher.id} is ready for ${role}` });
    }
  }
  if (task.ui === 'final-look' && task.work_type !== 'review')
    out.push({ level: 'warn', rule: 'final-look', text: 'A final look is a review task of its own (--type review --ui final-look); this task gets an ordinary read, which a look by Opus is not' });
  if (act !== 'read' && isUiSpecialistWork(task.ui, task.work_type) &&
      (provider !== 'claude' || !isOpus56(me.model ?? null) || me.effort !== 'high')) {
    out.push({ level: 'refuse', rule: 'tier-ui', text: 'UI drafts and final look are reserved for Opus 5.6 at high effort' });
  }
  if (act !== 'read' && isFableScope(task.scope) && !fable) {
    out.push({ level: 'refuse', rule: 'tier-decision', text: `${task.scope} decisions are reserved for Fable` });
  }
  // Built-in: own work. The same session that contributed, or a family (an advisor's too) it counts as its own.
  if (act === 'read' && authors.length) {
    const since = authors.map(a => a.at).sort()[0];
    const mine = subject ? new Set([me.family, me.advisor_family].filter((x): x is string => !!x)) : readerFamilies(s, role, since), shared = families.filter(x => mine.has(x));
    const sameSession = me.session && authors.some(a => a.session === me.session);
    if (sameSession) out.push({ level: 'refuse', rule: 'own-work', text: `${role} in ${me.session} contributed to T${task.id} and cannot read it` });
    else if (shared.length) out.push({ level: 'refuse', rule: 'own-work', text: `${role} counts ${shared.join(', ')} as its own, and T${task.id}'s authors include it: a model does not read its own work` });
  }
  if (act === 'read' && f.critical && !fable && provider !== 'gemini' &&
      !isTopReader(provider ?? null, me.family, me.model ?? null, me.effort ?? null))
    out.push({ level: 'refuse', rule: 'critical-reader', text: 'Critical reviews require recorded high effort for Astra or recorded high or xhigh effort for Opus 5.6' });
  if (act === 'read' && f.unknown) out.push({ level: 'warn', rule: 'authors-unknown', text: `who wrote T${task.id} is not fully known (no merge or submission with a known model and advisor); the read is checked against what is known` });
  if (act === 'read' && !me.family) out.push({ level: 'warn', rule: 'model-unknown', text: `${role}'s model ${r.model ?? '(unset)'} has no known family` });
  // Role state is about a role something is routed to: a taker is the one acting, so it is not asked about itself.
  if (act === 'route' && !input.subject) out.push(...roleState(s, role, r));
  const { rules, broken } = rulesNow(s); out.push(...broken);
  const live = rules.filter(x => x.clause.act.includes(act) && (!x.clause.from || x.clause.from <= at) && (!x.clause.until || at < x.clause.until) && holds(x.clause.match, f, role));
  if (rules.some(x => 'build' in x.clause.match || 'not_build' in x.clause.match) && f.build === null && act !== 'read')
    out.push({ level: 'warn', rule: 'build-unsaid', text: `T${task.id} is ${task.category} with no type: say whether this is building (--type)` });
  if (rules.some(x => 'ui' in x.clause.match || 'not_ui' in x.clause.match) && !task.ui && (['studio', 'design'].includes(task.category) || String(task.area ?? '').includes(',ui,')))
    out.push({ level: 'warn', rule: 'ui-unsaid', text: `T${task.id} looks like UI work with no stage: say it (--ui ${UI_STAGES.join('|')})` });
  // A rule in report mode never sets aside an enforced one.
  // A rule in a cycle of supersedes (two proposals approved apart) sets nothing aside.
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => from === to || (!seen.has(from) && (seen.add(from), (rules.find(y => y.key === from)?.clause.supersedes ?? []).some(n => reaches(n, to, seen))));
  const dropped = new Set(live.flatMap(x => (x.clause.supersedes ?? []).filter(k => (x.clause.mode === 'enforce' || live.find(y => y.key === k)?.clause.mode === 'report') && !reaches(k, x.key))));
  for (const x of live.filter(y => !dropped.has(y.key))) {
    if (x.clause.held_before === 'keep' && x.clause.from && heldSince(s, task, role, x.clause.from)) continue;
    const allowed = x.clause.allow ? x.clause.allow.some(e => fits(e, who, f)) : x.clause.deny ? !x.clause.deny.some(e => fits(e, who, f)) : false;
    if (allowed) continue;
    const said = `${x.key} v${x.version}${x.clause.source ? ` (${x.clause.source})` : ''}: ${x.clause.text ?? `${role} (${me.family ?? 'unknown'}${me.advisor_family ? ` with ${me.advisor_family}` : ''}) does not fit`}`;
    out.push(x.clause.mode === 'report' ? { level: 'warn', rule: x.key, text: `would ${x.clause.level}: ${said}`, report: true } : { level: x.clause.level, rule: x.key, text: said });
  }
  if (act !== 'read' && !input.subject && !isModelTier(task.needs)) {
    const classes = classesFor(r.provider, r.model, me.advisor), needs = task.needs ?? 'opus';
    // T4315 (from T4280): a body that names the role, or its kind (sol for sol-2), has assigned it on purpose.
    const word = (w: string) => w.length >= 3 && new RegExp(`(^|[^a-z0-9])${w.replace(/[^a-z0-9]/gi, '\\$&')}($|[^a-z0-9])`, 'i').test(String(task.body ?? ''));
    const named = word(role) || word(role.replace(/-?[0-9]+$/, ''));
    if (classes.length && !classes.includes(needs) && !named) out.push({ level: 'warn', rule: 'needs', text: `T${task.id} needs ${needs}; ${role} is ${classes.join('/')}` });
  }
  return out;
}
/** Preserve every legacy class and add the explicitly requested tier where it fits. */
export function classesFor(provider: string | null, model: string | null, advisor: string | null = null, effort: string | null = null): string[] {
  const legacy = provider === 'codex' ? ['review'] : provider === 'claude' && /sonnet/.test(model ?? '') ? ['sonnet'] :
    provider === 'claude' && /opus/.test(model ?? '') ? ['opus', 'core'] : [];
  const family = familyOf(model), tier = modelTier(provider, family, familyOf(advisor), model, effort);
  if (tier === 'tier-1' && family === 'opus') return [...legacy, tier, 'tier-2'];
  return tier ? [...legacy, tier] : legacy;
}

export const isPreferredBy = (task: Row, model: string | null, advisor: string | null): boolean => isPreferred(task, model, advisor, familyOf, modelKey);
/** Whether a model does the task: it meets the MUST of a marked one, else the task's needs is among its classes. */
export function doesTask(task: Row, runs: Omit<Runs, 'family'>): boolean {
  const must = mustOf(task);
  return must ? meets(levelOf({ ...runs, family: familyOf(runs.model), advisor: familyOf(runs.advisor) }), must)
    : classesFor(runs.provider, runs.model, runs.advisor, runs.effort).includes(task.needs ?? 'opus');
}

export function roleClasses(s: Store, role: string, starting = false): string[] {
  const r = s.role(role), { model, advisor, effort } = snapshotOf(s, role);
  return starting || raisable(s, role) ? classesFor(r.provider, r.model, advisor, isOpus56(r.model) ? 'high' : null)
    : classesFor(r.provider, model, advisor, effort);
}

/** Inventory and proposals only. Legacy core/read obligations and named work stay visible for manual decisions. */
export function tierMap(s: Store, limit: number): Row {
  return s.snapshot(() => {
    const rows = s.all("SELECT id,version,needs,owner,for_role,for_kind,human_only,ui,scope,status FROM tasks WHERE workspace_id=? AND kind='work' AND status NOT IN ('done','dropped') ORDER BY id", s.ws);
    return {
      total: rows.length, omitted: Math.max(0, rows.length - limit),
      tasks: rows.slice(0, limit).map(row => {
        const base = { task: `T${row.id}`, version: row.version, needs: row.needs, proposed: null };
        if (row.owner || row.for_role || row.for_kind || row.human_only || row.status !== 'open')
          return { ...base, reason: 'Existing route, human-only or non-open task' };
        if (isModelTier(row.needs)) return { ...base, reason: 'Already marked with a tier' };
        if (row.needs === 'opus' && !row.ui && !['architecture', 'business'].includes(row.scope))
          return { ...base, proposed: 'tier-2', reason: 'Explicit Opus class. Check the broader eligibility before retagging.' };
        return { ...base, reason: row.needs === null ? 'Unset legacy default' : 'Review the model, advisor and any specialist requirements' };
      }),
    };
  });
}
// Held before the rule began: the role took or was handed the task before `from`, and holds it still.
function heldSince(s: Store, task: Row, role: string, from: string): boolean {
  if (task.owner !== role) return false;
  const e = s.get("SELECT action,created_at,actor,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action IN ('claimed','handed-off','released') ORDER BY id DESC LIMIT 1", s.ws, `T${task.id}`);
  if (!e || e.action === 'released') return false;
  const d = parse(e.detail);
  return e.created_at < from && (e.action === 'claimed' ? e.actor === role : d.after?.owner === role);
}
// Role state: warnings only (no record says a role is dead; an approved rule naming it refuses).
function roleState(s: Store, role: string, r: Row): Finding[] {
  const out: Finding[] = [], session = s.get('SELECT id,last_seen_at FROM sessions WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role);
  if (!session) out.push({ level: 'warn', rule: 'not-running', text: `${role} has no live session` });
  else if (Date.now() - Date.parse(session.last_seen_at) > STALE_MINUTES * 60_000 && !s.get('SELECT id FROM supervisor_waiters WHERE workspace_id=? AND role=? AND ended_at IS NULL', s.ws, role))
    out.push({ level: 'warn', rule: 'stale', text: `${role} was last seen ${session.last_seen_at} and has no armed waiter` });
  const held = Number(s.get("SELECT count(*) AS n FROM tasks WHERE workspace_id=? AND owner=? AND status IN ('doing','review')", s.ws, role)!.n);
  if (held >= 2) out.push({ level: 'warn', rule: 'busy', text: `${role} holds ${held} tasks in doing or review` });
  if (r.usage_until && Date.parse(r.usage_until) > Date.now()) out.push({ level: 'warn', rule: 'usage', text: `${role} is at a usage limit until ${r.usage_until}` });
  return out;
}

/**
 * Runs the check inside a write's transaction and decides it: an agent is refused on any refusal
 * (exit 3, nothing written, the reason changes nothing); otherwise the findings, and a reason
 * given for warnings, go into the write's event detail.
 */
// The findings of the writes that went ahead in this process, for the command line to say (drained per command).
let reported: string[] = [];
export function drainReported(): string[] { const out = reported; reported = []; return out; }
/** A line for the command line to say beside the placement findings (T4155: a named slot without context). */
export function reportLine(line: string): void { reported.push(line); }
export function enforcePlacement(s: Store, input: CheckInput, reason?: string, allowHumanOverride = true): Row | undefined {
  const findings = placementCheck(s, input), refusals = findings.filter(x => x.level === 'refuse');
  if (refusals.length && (refusals.some(finding => finding.rule === 'fable-scope' || finding.rule === 'fable-review') ||
      !(allowHumanOverride && s.acts(s.requireActor())))) {
    const why = refusals.map(x => x.text).join('; ');
    throw new AppError(`Placement refused (${input.act} T${input.task.id} for ${input.role}): ${why}. A refusal has no override; a human decides, or the task goes to a role that fits (sassato placement check T${input.task.id} ROLE).`, 3, `placement ${input.act} T${input.task.id} ${input.role}: ${refusals.map(x => x.rule).join(', ')}`);
  }
  if (reason !== undefined) check(typeof reason === 'string' && reason.trim().length >= 15 && reason.length <= 2000, '--placement-reason is at least 15 characters', 2);
  if (!findings.length) return reason ? { reason } : undefined;
  for (const x of findings) reported.push(`placement ${input.act} T${input.task.id} for ${input.role}: ${refusals.includes(x) ? 'refuse (a human goes ahead)' : x.report ? 'report' : x.level}: ${x.text}`);
  return { act: input.act, role: input.role, findings: findings.map(x => ({ level: refusals.includes(x) ? 'refuse (human)' : x.level, rule: x.rule, text: x.text })), ...(reason ? { reason } : {}) };
}

/** Whether placement refuses the role this task as things stand (enforcePlacement's own findings; writes nothing). */
export function takeRefused(s: Store, task: Row, role: string): boolean {
  return placementCheck(s, { act: 'take', role, task: { ...task, owner: role, status: 'doing' } }).some(x => x.level === 'refuse');
}

/** The kinds of worker a new worker for a task could be: the family and advisor of each agent role of the task's class. */
export const newWorkerKinds = (s: Store, row: Row, task = withLevel(s, row)): Who[] => once(s, ['worker-kinds', task.needs, task.effort, task.must_effort, task.ui, task.work_type], () => workerKinds(s, task));
function workerKinds(s: Store, task: Row): Who[] {
  const settings = workspaceSettings(s) as unknown as Row, seen = new Map<string, Who>();
  for (const r of s.all("SELECT name,provider,model,reasoning_effort FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0 AND name NOT GLOB '@*' ORDER BY name", s.ws)) {
    const advisor = settingsAdvisor(settings, r.name);
    let effort: string | null;
    try { effort = effortForTask(task, { ...r, advisor }).effort; } catch { continue; }
    if (!doesTask(task, { provider: r.provider, model: r.model, advisor, effort })) continue;
    const who = { provider: r.provider, family: familyOf(r.model), advisor_family: familyOf(advisor), model: r.model, effort };
    seen.set(`${who.provider}/${who.model}/${who.advisor_family}/${who.effort}`, who);
  }
  return [...seen.values()];
}

/** T4554: what a take of the row by the role finds. A take is refused for more than the placement rules, by the same questions here as there; it asks them again when it writes. */
export function takeFindings(s: Store, row: Row, role: string): Finding[] {
  const claim: Finding[] = [];
  let taken = row;
  try { taken = { ...row, ...assertTakes(s, row, role).patch }; }
  catch (error) { if (!(error instanceof AppError)) throw error; claim.push({ level: 'refuse', rule: 'claim', text: error.message }); }
  return [...claim, ...placementCheck(s, { act: 'take', role, task: taken })];
}

/** `placement check T1 ROLE [--act]`: the findings for a role on a task as it is now (a read act counts the role's own work). Writes nothing. */
export function checkCommand(s: Store, task: string, role: string, act: string = 'route'): Row {
  check((ACTS as readonly string[]).includes(act), `--act takes ${ACTS.join(', ')}`, 2);
  return s.snapshot(() => {
    const row = s.task(task); s.role(role);
    const findings = act === 'take' ? takeFindings(s, row, role) : placementCheck(s, { act: act as Act, role, task: row });
    return { task, role, act, refused: findings.some(f => f.level === 'refuse'), findings };
  });
}
/** `placement overrides [--since DATE]`: the writes that went ahead on warnings with a reason given, newest first. */
export function overrides(s: Store, options: { since?: string; limit?: number } = {}): Row[] {
  const since = options.since ?? '1970-01-01', limit = Math.min(Math.max(Number(options.limit ?? 50), 1), 500);
  check(!Number.isNaN(Date.parse(since)), '--since takes a date or time', 2);
  return s.all(`SELECT id,entity_id,actor,action,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND created_at>=? AND detail LIKE '%"reason"%' AND detail LIKE '%"placement"%' ORDER BY id DESC LIMIT ?`,
    s.ws, new Date(since).toISOString(), limit * 4).flatMap(e => {
    const p = parse(e.detail).placement, list = (Array.isArray(p) ? p : p ? [p] : []).filter((x: Row) => x?.reason);
    return list.map((x: Row) => ({ event: `E${e.id}`, task: e.entity_id, action: e.action, actor: e.actor, at: e.created_at, role: x.role ?? null, reason: x.reason, findings: x.findings ?? [] }));
  }).slice(0, limit);
}
