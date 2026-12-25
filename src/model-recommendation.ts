import { activeStop } from './control.js';
import { authorsOf, isCritical, placementCheck } from './placement.js';
import type { Usage } from './placement-advice.js';
import type { Row, Store } from './storage.js';
import { EFFORTS } from './tasks.js';
import { providerHold } from './usage-readings.js';
import { roleAdvisor, type WorkspaceSettings, modelsOf } from './workspace-settings.js';
import { classesFor, familyOf, isTop, MODEL_TIERS, type Models, modelTier, namedOnly, needsAdvisor, providerOfFamily } from './models.js';

// F559 v3. Each pair is ordered. A repeated family needs two different eligible workers.
// Only structured task categories are mapped. Never infer a category or author from prose.
export function preference(catalogue: Models, category: string, size: string) {
  const column = ['small', 'medium', 'large'].indexOf(size);
  const models = Object.hasOwn(catalogue.preferences, category) ? catalogue.preferences[category][column] : undefined;
  if (!models) return;
  const high = (size === 'large' && category !== 'docs') || (size === 'medium' && category === 'engine');
  return { models, effort: high ? 'high' : 'medium' };
}

interface Choice { model: string; advisor: string | null; usage: 'normal' | 'unknown' | 'prefer-other' }
export interface Recommendation {
  version: 3; first: Choice | null; alternate: Choice | null; effort: string;
  explicit_needs: string | null; explicit_effort: string | null; reason: string;
}

/** Advice for new work only. Never feed this back into pick, a role offer or the supervisor. */
export function recommend(s: Store, task: Row, roles: Row[], settings: WorkspaceSettings, usage: Usage, now: number): Recommendation | undefined {
  if (!task.category || !task.size) return;
  const catalogue = modelsOf(s), families = Object.keys(catalogue.families);
  const review = task.category === 'review' || task.work_type === 'review';
  const authors = review ? authorsOf(s, task) : [];
  const providers = new Set(authors.map(a => providerOfFamily(catalogue, a.family)));
  const authorTiers = authors.map(a => modelTier(catalogue, providerOfFamily(catalogue, a.family) ?? null, a.family, a.advisor_family));
  const category = review ? `review-${providers.values().next().value}` : task.category;
  const row = preference(catalogue, category, task.size);
  const effort = task.effort ?? row?.effort ?? 'medium';
  const result = (reason: string, choices: Choice[] = []): Recommendation => ({
    version: 3, first: choices[0] ?? null, alternate: choices[1] ?? null, effort,
    explicit_needs: task.needs, explicit_effort: task.effort, reason,
  });
  if (review && (!row || providers.size !== 1 || authorTiers.includes(undefined) || authors.some(a => a.advisor_unknown || (a.advisor_family && !providerOfFamily(catalogue, a.advisor_family))))) {
    return result('Wait for a verified review pairing. Authorship is missing, mixed or unknown.');
  }
  if (!row) return;
  if (effort === 'low') return result('Explicit low effort conflicts with the medium minimum.');
  const tops = families.filter(name => isTop(catalogue, name) && !namedOnly(catalogue, name));
  let models: string[] = row.models, reason = `${category} ${task.size}`;
  if (task.scope === 'business' || task.scope === 'architecture') {
    models = catalogue.reserved.decisions.length ? catalogue.reserved.decisions : tops; reason = `${task.scope} decision`;
  } else if (task.ui === 'draft' || (task.ui === 'final-look' && review)) {
    models = catalogue.reserved.ui.length ? catalogue.reserved.ui : tops; reason = 'UI draft or final look';
  } else if (review && isCritical(s, task)) {
    models = [tops.find(name => !authors.some(a => a.family === name)) ?? tops.at(-1)].filter(name => name !== undefined); reason = 'critical review';
  } else if (!review && task.critical) {
    const core = families.find(name => catalogue.families[name].does?.includes('core'));
    if (core) { models = [core, core]; reason = 'critical implementation'; }
  }

  const used = new Set<string>(), choices: Choice[] = [];
  for (const model of models) {
    for (const role of roles) {
      if (used.has(role.name) || familyOf(catalogue, role.model) !== model || role.provider !== providerOfFamily(catalogue, model)) continue;
      const advisor = roleAdvisor(settings, role.name), family = familyOf(catalogue, advisor);
      if ((advisor && !family) || needsAdvisor(catalogue, model, family)) continue;
      if (task.needs && !classesFor(catalogue, role.provider, role.model, advisor).includes(task.needs)) continue;
      if ((task.effort || role.reasoning_effort) && role.reasoning_effort !== 'ultra' &&
          EFFORTS.indexOf(role.reasoning_effort) < EFFORTS.indexOf(effort)) continue;
      if (activeStop(s, [role.name]) || Date.parse(role.usage_until) > now) continue;
      const sources = new Set([role.provider, family ? providerOfFamily(catalogue, family) : role.provider]);
      if ([...sources].some(p => !p || providerHold(s, p, now))) continue;
      const states = [...sources].map(p => usage.find(u => u.provider === p)?.placement ?? 'unknown');
      if (states.some(state => state === 'out' || state === 'reserve')) continue;
      const subject = { family: model, provider: role.provider, advisor_family: family };
      if (placementCheck(s, { act: 'take', role: 'new worker', task, subject }).some(f => f.level === 'refuse') ||
          placementCheck(s, { act: 'take', role: role.name, task }).some(f => f.level === 'refuse')) continue;
      if (review) {
        const tier = modelTier(catalogue, role.provider, model, family);
        if (!tier || authors.some(a => a.role === role.name)) continue;
        if (authorTiers.some(t => !t || MODEL_TIERS.indexOf(tier) > MODEL_TIERS.indexOf(t))) continue;
        if (placementCheck(s, { act: 'read', role: role.name, task }).some(f => f.level === 'refuse')) continue;
      }
      used.add(role.name);
      choices.push({ model, advisor: family, usage: states.includes('prefer-other') ? 'prefer-other' : states.includes('unknown') ? 'unknown' : 'normal' });
      break;
    }
  }
  if (choices[0]?.usage === 'prefer-other' && choices[1]?.usage === 'normal') {
    choices.reverse();
    reason += ', prefer known headroom';
  }
  if (choices[0] && choices[0].model !== models[0] && choices.length === 1) reason += `, ${models[0]} unavailable`;
  if (!choices.length) reason += ', wait for an eligible worker';
  else if (!choices[1]) reason += ', no eligible alternate';
  return result(reason, choices);
}
