// T7055: what a standing grant of kind gemini-build covers: any number of building jobs of one Gemini role, on ordinary tasks,
// until its end date. The profile of each job still binds task, version, commit, folder and assignment, as before.
import { createHash } from 'node:crypto';
import { registeredCheckout } from './checkouts.js';
import { withLevel } from './category-levels.js';
import { check, integer } from './errors.js';
import { parseGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { geminiModelRefusal } from './model-needs.js';
import type { Row, Store } from './storage.js';
import { isCritical } from './task-effort.js';
import { mustOf } from './task-levels.js';
import { workspaceSettings } from './workspace-settings.js';

export interface BuildAction {
  kind: 'gemini-build'; role: string; repository: string; models: string[]; guards: string[];
  /** The Vertex project and account, the pinned CLI and the way it runs, by digest. */
  setup: string; maxProfileMinutes: number;
}

/** What the orchestrator writes in a note on a tier-2 task that Gemini may build. */
export const TIER_TWO_WORD = 'Gemini may build this';

function setupOf(p: Readonly<WorkerProfile>): string {
  const { vertex, toolPolicy } = p, cli = toolPolicy?.cli;
  check(p.purpose === 'builder' && p.claimOpen && vertex && cli && p.assignment,
    'A Gemini build grant needs a builder profile with an open claim, a Vertex scope, a pinned CLI, guards and an assignment', 4);
  return createHash('sha256').update(JSON.stringify([p.runtimeMode, cli.runtime, cli.bundleDigest,
    vertex.project, vertex.location, vertex.serviceAccount, vertex.adc, vertex.adcDigest])).digest('hex');
}
const repositoryOf = (s: Store, p: Readonly<WorkerProfile>): string => String(registeredCheckout(s, p.checkout).repository_id);

/** The grant is made from one job's profile: everything that is not that job's own stays fixed. */
export function parseBuildAction(s: Store, profile: Buffer, models: unknown, minutes: unknown): BuildAction {
  const p = parseGeminiWorkerProfile(profile), role = s.role(p.role), setup = setupOf(p);
  check(p.workspace === s.workspace && role.kind === 'agent' && role.provider === 'gemini', 'A Gemini build grant names a Gemini worker of this workspace', 4);
  check(Array.isArray(models) && models.length >= 1 && models.length <= 8 && new Set(models).size === models.length &&
    models.every(model => typeof model === 'string' && geminiModelRefusal(model, true) === undefined), 'A Gemini build grant lists 1 to 8 distinct models Gemini may run on Vertex', 4);
  return { kind: 'gemini-build', role: p.role, repository: repositoryOf(s, p), models: [...models as string[]],
    guards: p.toolPolicy!.guards.map(guard => guard.digest), setup, maxProfileMinutes: integer(minutes, 'profile lifetime in minutes', 1, 1440) };
}

/** `from`: the time a launch is admitted; without it the job runs already and only its scope is asked again. */
export function coversBuild(s: Store, action: BuildAction, p: Readonly<WorkerProfile>, expiresAt: string | null, from?: number): boolean {
  const guards = p.toolPolicy?.guards.map(guard => guard.digest) ?? [];
  return p.role === action.role && p.workspace === s.workspace && action.models.includes(p.model) && setupOf(p) === action.setup &&
    // Every guard must allow a file, so one more only narrows what the job may do.
    action.guards.every(digest => guards.includes(digest)) && repositoryOf(s, p) === action.repository &&
    (from === undefined || p.expiresAt > from && p.expiresAt <= from + action.maxProfileMinutes * 60_000) &&
    expiresAt !== null && p.expiresAt <= Date.parse(expiresAt);
}

const taskEvents = "FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?";
/** Sassato filled the category in from the task's words (T6660) and nobody has set one since, not even the same one. */
function filledIn(s: Store, key: string): boolean {
  const last = s.get(`SELECT json_extract(detail,'$.category_from') AS filled ${taskEvents}
    AND (action='created' OR json_type(detail,'$.after.category') IS NOT NULL) ORDER BY id DESC LIMIT 1`, s.ws, key);
  return !last || last.filled !== null;
}
/** The orchestrator's or a human's own note, on the task as it stands: later words in its title or body, or another level, undo it. */
function tierTwoAllowed(s: Store, key: string): boolean {
  const orchestrator = workspaceSettings(s).orchestrator;
  const since = s.get(`SELECT max(id) AS id ${taskEvents} AND (action='created' OR json_type(detail,'$.after.title') IS NOT NULL
    OR json_type(detail,'$.after.body') IS NOT NULL OR json_type(detail,'$.after.needs') IS NOT NULL)`, s.ws, key)?.id ?? 0;
  return s.all(`SELECT actor,json_extract(detail,'$.note') AS note ${taskEvents} AND action='note' AND id>?`, s.ws, key, since)
    .some(row => (row.actor === orchestrator || s.role(row.actor).kind === 'human') && String(row.note).toLowerCase().includes(TIER_TWO_WORD.toLowerCase()));
}

/** Nobody is asked for each job, so what a task does not say counts against it. */
export function checkOrdinaryBuild(s: Store, task: Row): void {
  const key = `T${task.id}`, refuse = (ok: unknown, why: string) => check(ok, `A standing grant does not cover building ${key}: ${why}`, 4);
  refuse(task.kind === 'work' && !task.human_only, 'it is not work an agent may do');
  refuse(!isCritical(task), 'it is critical, or work on sassato');
  refuse(task.category, 'it has no category');
  refuse(!filledIn(s, key), 'its category was filled in from its words; somebody has to set it with --category');
  const own = mustOf(task), judged = mustOf(withLevel(s, task));
  refuse(own && judged, 'it has no MUST; set it with --must');
  refuse(judged!.tier === 'tier-3' || judged!.tier === 'tier-2' && tierTwoAllowed(s, key),
    judged!.tier === 'tier-2' ? `it is tier-2 and the orchestrator has not noted "${TIER_TWO_WORD}" on it as it stands` : `it asks for ${judged!.tier}`);
}
