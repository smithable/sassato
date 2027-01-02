// T7055: what a standing grant of kind gemini-build covers: any number of building jobs of one Gemini role, on ordinary tasks,
// until its end date. The profile of each job still binds task, version, commit, folder and assignment, as before.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { registeredCheckout } from './checkouts.js';
import { withLevel } from './category-levels.js';
import { check, integer } from './errors.js';
import { parseGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { geminiModelRefusal } from './model-needs.js';
import { SASSATO_INSTALL_REPOSITORY } from './standing-install-identity.js';
import type { Row, Store } from './storage.js';
import { isCritical } from './task-effort.js';
import { mustOf } from './task-levels.js';
import { workspaceSettings } from './workspace-settings.js';

export interface BuildAction {
  kind: 'gemini-build'; role: string; repository: string;
  /** The one folder the jobs run in, and its registered checkout. */
  checkout: string; worktree: string;
  /** The repository's name on GitHub, for whoever says yes. */
  origin: string; models: string[]; guards: string[];
  /** The Vertex project and account, the pinned CLI and the way it runs, by digest. */
  setup: string; maxProfileMinutes: number;
}

/** The line of its own that the orchestrator writes in a note on a tier-2 task that Gemini may build. */
export const TIER_TWO_WORD = 'Gemini may build this';

function setupOf(p: Readonly<WorkerProfile>): string {
  const { vertex, toolPolicy } = p, cli = toolPolicy?.cli;
  check(p.purpose === 'builder' && p.claimOpen && vertex && cli && p.assignment,
    'A Gemini build grant needs a builder profile with an open claim, a Vertex scope, a pinned CLI, guards and an assignment', 4);
  return createHash('sha256').update(JSON.stringify([p.runtimeMode, cli.runtime, cli.bundleDigest,
    vertex.project, vertex.location, vertex.serviceAccount, vertex.adc, vertex.adcDigest])).digest('hex');
}
const repositoryOf = (s: Store, p: Readonly<WorkerProfile>): string => String(registeredCheckout(s, p.checkout).repository_id);
/** Sorted, each as often as it is named: two lists are the same or they are not. */
const guardsOf = (p: Readonly<WorkerProfile>): string[] => (p.toolPolicy?.guards ?? []).map(guard => guard.digest).sort();
/** Asked when a grant is made and at each launch, never in the checks of a running job: it asks Git. Sassato is never built so. */
export function buildOrigin(s: Store, p: Readonly<WorkerProfile>): string {
  const git = (...args: string[]) => execFileSync('git', ['-C', String(registeredCheckout(s, p.checkout).root), ...args],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  let url = '', named: unknown;
  try { url = git('remote', 'get-url', 'origin').trim(); } catch { /* refused below */ }
  const origin = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1];
  check(origin, 'A Gemini build grant needs a repository whose origin is on GitHub', 4);
  try { named = JSON.parse(git('cat-file', 'blob', `${p.head}:package.json`)).name; } catch { /* most repositories have none at their root */ }
  check(origin.toLowerCase() !== SASSATO_INSTALL_REPOSITORY && named !== 'sassato', 'No standing grant covers building Sassato', 4);
  return origin;
}

/** The grant is made from one job's profile: everything that is not that job's own stays fixed. */
export function parseBuildAction(s: Store, profile: Buffer, models: unknown, minutes: unknown): BuildAction {
  const p = parseGeminiWorkerProfile(profile), role = s.role(p.role), setup = setupOf(p);
  check(p.workspace === s.workspace && role.kind === 'agent' && role.provider === 'gemini', 'A Gemini build grant names a Gemini worker of this workspace', 4);
  check(registeredCheckout(s, p.checkout).root === p.worktree, 'A Gemini build grant needs the folder of the registered checkout', 4);
  check(Array.isArray(models) && models.length >= 1 && models.length <= 8 && new Set(models).size === models.length &&
    models.every(model => typeof model === 'string' && geminiModelRefusal(model, true) === undefined), 'A Gemini build grant lists 1 to 8 distinct models Gemini may run on Vertex', 4);
  return { kind: 'gemini-build', role: p.role, repository: repositoryOf(s, p), checkout: p.checkout, worktree: p.worktree, origin: buildOrigin(s, p), models: [...models as string[]],
    guards: guardsOf(p), setup, maxProfileMinutes: integer(minutes, 'profile lifetime in minutes', 1, 1440) };
}

/** `from`: the time a launch is admitted; without it the job runs already and only its scope is asked again. */
export function coversBuild(s: Store, action: BuildAction, p: Readonly<WorkerProfile>, expiresAt: string | null, from?: number): boolean {
  const guards = guardsOf(p);
  return p.role === action.role && p.workspace === s.workspace && p.checkout === action.checkout && p.worktree === action.worktree && action.models.includes(p.model) && setupOf(p) === action.setup &&
    // A guard is a program the launcher runs, so the set is the approved one, no more and no less.
    guards.length === action.guards.length && action.guards.every((digest, index) => guards[index] === digest) && repositoryOf(s, p) === action.repository &&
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
/** Who was the orchestrator when an event was written. */
const orchestratorAt = (s: Store, event: number): unknown => s.get(`SELECT json_extract(detail,'$.settings.orchestrator') AS role FROM events_all
  WHERE workspace_id=? AND entity='workspace' AND action IN ('created','settings-updated') AND id<? ORDER BY id DESC LIMIT 1`, s.ws, event)?.role;
/**
 * The last note of the orchestrator or a human that speaks of Gemini has the word as a line of its own: a later one without it takes
 * it back. An agent speaks as the orchestrator only in what it wrote as one. The word holds for the task as it stood: another
 * title, body, level or category, or other levels for categories, undo it.
 */
function tierTwoAllowed(s: Store, key: string): boolean {
  const orchestrator = workspaceSettings(s).orchestrator;
  const since = s.get(`SELECT max(id) AS id ${taskEvents} AND (action='created' OR json_type(detail,'$.after.title') IS NOT NULL
    OR json_type(detail,'$.after.body') IS NOT NULL OR json_type(detail,'$.after.needs') IS NOT NULL OR json_type(detail,'$.after.category') IS NOT NULL)`,
  s.ws, key)?.id ?? 0;
  const levels = s.get(`SELECT max(id) AS id FROM events_all WHERE workspace_id=? AND entity='workspace' AND action='settings-updated'
    AND json_extract(detail,'$.before.category_levels') IS NOT json_extract(detail,'$.settings.category_levels')`, s.ws)?.id ?? 0;
  const last = s.all(`SELECT id,actor,json_extract(detail,'$.note') AS note ${taskEvents} AND action='note' AND id>? ORDER BY id DESC`, s.ws, key, Math.max(since, levels))
    .find(row => (row.actor === orchestrator && orchestratorAt(s, row.id) === row.actor || s.role(row.actor).kind === 'human') && /gemini/i.test(String(row.note)));
  return !!last && String(last.note).split('\n').some(line => line.trim().replace(/\.$/, '').toLowerCase() === TIER_TWO_WORD.toLowerCase());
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
    judged!.tier === 'tier-2' ? `it is tier-2 and the orchestrator has not noted "${TIER_TWO_WORD}", on a line of its own, on it as it stands` : `it asks for ${judged!.tier}`);
}
