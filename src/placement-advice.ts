import { activeStop } from './control.js';
import { holdActive, holdReason } from './install-hold.js';
import { inLook } from './look.js';
import { barredRoles, pick, type PickOptions } from './pick.js';
import { familyOf, newWorkerKinds, placementCheck, roleClasses } from './placement.js';
import { recommend } from './model-recommendation.js';
import { providerOfFamily } from './model-needs.js';
import { mustOf } from './task-levels.js';
import { withLevel } from './category-levels.js';
import type { Row, Store } from './storage.js';
import { liveWorker, startAskedFor } from './supervisor-placement.js';
import { EFFORTS, pendingHandoff } from './tasks.js';
import { advisoryUsageStatus } from './usage-advisory.js';
import { providerHold } from './usage-readings.js';
import { roleAdvisor, workspaceSettings } from './workspace-settings.js';

export type Usage = ReturnType<typeof advisoryUsageStatus>;
type Provider = Usage[number]['provider'];
export interface PlacementAdvice { state: 'ordinary' | 'unknown' | 'preserve' | 'prefer-other' | 'reserve' | 'out'; reason: string; alternate?: { role: string; provider: Provider; model: string } }

// The ordinary STOP lookup accepts role names. For an allocated identity, treat active workspace STOPs conservatively.
export const adviceStop = (s: Store, role: string | null): boolean => activeStop(s, role && !role.startsWith('@') ? [role] : []);

/** A role spends capacity from its primary provider and any provider its advisor uses. */
export function providersAvailable(usage: Usage, provider: string, advisor: string | null, forReview = false): boolean {
  const available = (name: string) => usage.some(entry => entry.provider === name &&
    (forReview ? entry.review !== 'unknown' && entry.placement !== 'out' : entry.placement === 'normal'));
  const advisorProvider = advisor === null ? provider : providerOfFamily(familyOf(advisor));
  return available(provider) && !!advisorProvider && available(advisorProvider);
}

function eligible(s: Store, row: Row, role: Row, now: number): boolean {
  const task = withLevel(s, row);
  return (!!mustOf(task) || roleClasses(s, role.name).includes(task.needs ?? 'opus')) &&
    (!task.effort || !!mustOf(task) || (EFFORTS.includes(role.reasoning_effort) && EFFORTS.indexOf(role.reasoning_effort) >= EFFORTS.indexOf(task.effort))) &&
    !activeStop(s, [role.name]) &&
    !(role.usage_until && Date.parse(role.usage_until) > now) &&
    !providerHold(s, role.provider, now) &&
    !placementCheck(s, { act: 'take', role: role.name, task }).some(f => f.level === 'refuse');
}

function reserved(s: Store, task: Row): boolean {
  return !!pendingHandoff(s, task) ||
    !!s.get('SELECT 1 FROM checkout_bindings WHERE workspace_id=? AND task_id=? AND released_at IS NULL', s.ws, task.id) ||
    !!s.get("SELECT 1 FROM managed_workers WHERE workspace_id=? AND state NOT IN ('exited','stopped') AND json_extract(context,'$.task_id')=?", s.ws, `T${task.id}`) ||
    startAskedFor(s, `T${task.id}`);
}

/** Evaluated on the same read snapshot as the ordinary pick. Advice never goes into a take, reservation or dispatch. */
export function pickWithAdvice(s: Store, options: PickOptions = {}, now = Date.now()) {
  return s.snapshot(() => inLook(s, () => {
    const result = pick(s, options);
    if (!result.picked.length) return result;
    const settings = workspaceSettings(s), barred = new Set(barredRoles(s)), usage = advisoryUsageStatus(s, now);
    const roles = s.all("SELECT * FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0 AND name NOT GLOB '@*' ORDER BY name", s.ws)
      .filter(role => !barred.has(role.name));
    const standDown = holdActive(s), stopped = adviceStop(s, s.actor);
    return {
      ...result,
      picked: result.picked.map(line => {
        const task = s.task(line.task);
        const advice = (): PlacementAdvice => {
          if (standDown || stopped) return { state: 'preserve', reason: standDown ? holdReason(standDown) : 'STOP covers the caller' };
          if (task.owner || task.for_role || task.for_kind || line.to !== 'new worker' || reserved(s, task)) {
            return { state: 'preserve', reason: 'Existing task route, kind or reservation' };
          }
          // Use the ordinary pick's first fitting model class for this line.
          const usual = newWorkerKinds(s, task).find(subject => !placementCheck(s, { act: 'take', role: 'new worker', task, subject }).some(f => f.level === 'refuse'));
          const source = usual ? usage.find(entry => entry.provider === providerOfFamily(usual.family)) : undefined;
          if (!source || source.placement === 'unknown') return { state: 'unknown', reason: 'The usual provider or its headroom is uncertain' };
          if (source.placement === 'normal') return { state: 'ordinary', reason: `${source.provider} has normal headroom` };
          const alternate = roles.find(role => {
            if (role.provider === source.provider || !(settings.placement_roles?.includes(role.name) || settings.workers_names?.includes(role.name))) return false;
            const advisor = roleAdvisor(settings, role.name), advisorProvider = providerOfFamily(familyOf(advisor));
            if (!providersAvailable(usage, role.provider, advisor) || (advisorProvider && providerHold(s, advisorProvider, now))) return false;
            return eligible(s, task, role, now) && !!liveWorker(s, role.name) &&
              !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND (owner=? OR for_role=?) AND status IN ('open','doing','review')", s.ws, role.name, role.name);
          });
          const restriction = source.placement === 'out' ? 'no new starts' : source.placement === 'reserve' ? 'reserve for HA, coordination and required reviews' : 'prefer a healthy provider for new work';
          const reason = `${source.provider}: ${restriction}${alternate ? '' : '. No eligible idle alternative with known headroom'}`;
          return {
            state: source.placement,
            reason,
            ...(alternate ? { alternate: { role: alternate.name, provider: alternate.provider, model: alternate.model } } : {}),
          };
        };
        const usage_advice = advice();
        const recommendation = usage_advice.state === 'preserve' ? undefined : recommend(s, task, roles, settings, usage, now);
        return { ...line, usage_advice, ...(recommendation ? { recommendation } : {}) };
      }),
    };
  }));
}
