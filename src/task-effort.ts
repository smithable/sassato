// T3133: the effort a supervised start passes to its provider. The task's effort wins over the role's (a human, via HA,
// decided on T3133); below medium it is not passed and the role's is used (decisions.effort-medium-default: medium
// unless there is a reason to raise it, never lowered). No effort on either passes nothing, as before. An effort the
// provider does not know is refused at the start, before anything is launched.
import type { Row, Store } from './storage.js';
import { check } from './errors.js';
import { isAstra, isOpus56, isUiSpecialistWork } from './model-needs.js';
import { PROVIDER_EFFORTS } from './role-options.js';
import { effortRank, leastEffort, mustOf } from './task-levels.js';
import { familyOf } from './placement.js';
import { withLevel } from './category-levels.js';
import { roleAdvisor, workspaceSettings } from './workspace-settings.js';

const FLOOR = effortRank('medium');

export interface StartEffort { effort: string | null; source: string }

export const isCritical = (row: Row): boolean => Number(row.critical) === 1 || row.category === 'sassato' || row.needs === 'core';

/** The effort for a start of `role` on `task` (the task it holds at that moment), and where it came from. */
export function startEffort(s: Store, role: string, task: string | null | undefined, r = s.role(role), read = false): StartEffort {
  const row = task ? s.task(task) : undefined;
  return effortForTask(read ? row : withLevel(s, row), { advisor: roleAdvisor(workspaceSettings(s), role), ...r }, read);
}

export function effortForTask(t: Row | undefined, r: Row, read = false): StartEffort {
  const own: string | null = r.reasoning_effort ?? null;
  const wanted: string | null = t?.effort ?? null, id = t ? `T${t.id}` : '';
  const opus = r.provider === 'claude' && /^(?:claude-)?opus(?:-|$)/.test(r.model ?? '');
  const must = t && !read ? mustOf(t) : undefined;
  if (read && t && isCritical(t) && r.provider === 'codex' && isAstra(r.model))
    return { effort: 'high', source: 'critical Astra review' };
  if (t && !read && opus && isOpus56(r.model) && isUiSpecialistWork(t.ui, t.work_type))
    return { effort: 'high', source: 'Opus UI specialist' };
  // T6781: a marked task starts at its SHOULD's effort, or the role's, raised to the least at which this model meets the MUST.
  if (must) {
    const least = leastEffort({ provider: r.provider ?? null, family: familyOf(r.model), advisor: familyOf(r.advisor), model: r.model ?? null }, must) ?? must.effort;
    const known = PROVIDER_EFFORTS[r.provider as string] ?? [], asked = wanted ?? own;
    return asked && known.includes(asked) && effortRank(asked) >= effortRank(least) ? { effort: asked, source: wanted ? `${id}'s SHOULD` : 'role' } : { effort: least, source: `${id}'s MUST` };
  }
  if (opus && isOpus56(r.model) && (read ? t && isCritical(t) : t?.needs === 'tier-1'))
    return { effort: read && own === 'xhigh' ? 'xhigh' : 'high', source: read ? 'critical Opus review' : 'Opus tier-1' };
  const opusTier2 = opus && !read && t?.needs === 'tier-2';
  if (!wanted && opusTier2) return { effort: 'medium', source: 'Opus tier-2' };
  if (!wanted) return own ? { effort: own, source: 'role' } : { effort: null, source: 'none' };
  const known = PROVIDER_EFFORTS[r.provider as string] ?? [];
  check(known.includes(wanted), `${id}'s effort ${wanted} is not one ${r.provider ?? 'this provider'} knows (${known.join(', ') || 'none'}): nothing was started; set the task's effort again (sassato update ${id} --effort LEVEL)`, 4);
  if (opusTier2 || effortRank(wanted) >= FLOOR) return { effort: wanted, source: `task ${id}` };
  return { effort: own, source: own ? `role (${id}'s ${wanted} is below medium)` : `none (${id}'s ${wanted} is below medium)` };
}

/**
 * T6781: the effort a model prefers for the task, and the lowest that usage may bring it down to; undefined when the model
 * meets the task's MUST at no effort. The one answer for a start, a change of a running session and an estimate.
 */
export function effortRange(t: Row, r: Row): { lowest: string; preferred: string } | undefined {
  const must = mustOf(t), { effort, source } = effortForTask(t, r), preferred = effort ?? 'medium';
  if (!must) return { preferred, lowest: t.needs !== 'tier-1' && /^(?:role|none)\b/.test(source) && effortRank(preferred) > FLOOR ? 'medium' : preferred };
  const least = leastEffort({ provider: r.provider ?? null, family: familyOf(r.model), advisor: familyOf(r.advisor), model: r.model ?? null }, must);
  if (!least) return undefined;
  // UI drafts and final looks are done at high, whatever the MUST allows.
  return { preferred, lowest: source === 'Opus UI specialist' ? preferred : least };
}

/** The arguments with `effort` in the provider's own form, in place of the role's; null leaves them as they were. */
export function withEffort(provider: string, args: string[], effort: string | null): string[] {
  if (!effort) return args;
  if (provider === 'claude') {
    const at = args.indexOf('--effort');
    return at >= 0 ? [...args.slice(0, at), '--effort', effort, ...args.slice(at + 2)] : [...args, '--effort', effort];
  }
  const value = `model_reasoning_effort=${JSON.stringify(effort)}`, at = args.findIndex((a, i) => i > 0 && /^model_reasoning_effort=/.test(a) && ['-c', '--config'].includes(args[i - 1]));
  return at >= 0 ? [...args.slice(0, at), value, ...args.slice(at + 1)] : [...args, '-c', value];
}

/** Kept for the generation it was decided for, so the bootstrap launches with what was logged before the intent or the signal. */
export function recordEffort(s: Store, role: string, generation: { worker_id: string; generation: number }, decided: StartEffort): void {
  s.tx(() => { s.event('supervisor-replace', role, 'effort', { worker_id: generation.worker_id, generation: generation.generation, effort: decided.effort, source: decided.source }); });
}

/** What this exact generation runs at: the level a change since its launch left (T6227), else the launch's decision. Never inferred from current settings. */
export function recordedEffort(s: Store, role: string, generation: { worker_id: string; generation: number }): StartEffort | undefined {
  const kept = effortRecord(s, role, generation);
  if (!kept) return undefined;
  const d = JSON.parse(kept.detail as string) as { effort: string | null; source: string };
  return { effort: d.effort ?? null, source: d.source };
}
/** The event that says so. */
export function effortRecord(s: Store, role: string, generation: { worker_id: string; generation: number }): Row | undefined {
  const of = (entity: string, action: string) => s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity=? AND entity_id=? AND action=? AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=? ORDER BY id DESC LIMIT 1", s.ws, entity, role, action, generation.worker_id, generation.generation);
  return of('supervisor-effort', 'level') ?? of('supervisor-replace', 'effort');
}

/** Older ordinary launches may use the bootstrap fallback. A required specialist effort needs a record. */
export function launchEffort(s: Store, role: string, generation: { worker_id: string; generation: number },
  task: string | null | undefined, read = false, r = s.role(role)): StartEffort {
  const kept = recordedEffort(s, role, generation);
  const t = task ? s.task(task) : undefined;
  if (t && read && isCritical(t) && r.provider === 'codex' && isAstra(r.model)) {
    check(kept?.effort === 'high', 'No recorded high launch effort for the critical Astra reviewer', 4);
  } else if (t && r.provider === 'claude' && isOpus56(r.model)) {
    if (!read && mustOf(t)) check(kept, 'No recorded launch effort for a task with a MUST', 4);
    else if (!read && (isUiSpecialistWork(t.ui, t.work_type) || t.needs === 'tier-1'))
      check(kept?.effort === 'high', 'No recorded high launch effort for the Opus tier-1 or UI worker', 4);
    else if (read && isCritical(t))
      check(kept?.effort === 'high' || kept?.effort === 'xhigh', 'No recorded high or xhigh launch effort for the critical Opus reviewer', 4);
  }
  if (kept) return kept;
  const now = effortForTask(t, r, read);
  return { effort: now.effort, source: `${now.source}, decided at the bootstrap` };
}
