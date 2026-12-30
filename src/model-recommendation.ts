import { activeStop } from './control.js';
import { isFableScope, isUiSpecialistWork, MODEL_TIERS, modelTier, providerOfFamily } from './model-needs.js';
import { authorsOf, doesTask, familyOf, isCritical, placementCheck, startSubject } from './placement.js';
import { withLevel } from './category-levels.js';
import type { Usage } from './placement-advice.js';
import type { Row, Store } from './storage.js';
import { EFFORTS } from './tasks.js';
import { providerHold } from './usage-readings.js';
import { roleAdvisor, type WorkspaceSettings } from './workspace-settings.js';

// F559 v3. Each pair is ordered. A repeated family needs two different eligible workers.
// Only structured task categories are mapped. Never infer a category or author from prose.
const preferences: Record<string, string[][]> = {
  engine: [['opus', 'sonnet'], ['opus', 'opus'], ['opus', 'opus']],
  studio: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
  service: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
  scripts: [['sonnet', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
  sassato: [['sol', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
  docs: [['sonnet', 'opus'], ['sonnet', 'opus'], ['opus', 'sonnet']],
  'review-claude': [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
  'review-codex': [['opus'], ['opus'], ['opus']],
  diagnosis: [['sol', 'astra'], ['sol', 'astra'], ['astra', 'sol']],
  research: [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
  design: [['astra', 'opus'], ['astra', 'opus'], ['astra', 'opus']],
};

export function preference(category: string, size: string) {
  const column = ['small', 'medium', 'large'].indexOf(size);
  const models = preferences[category]?.[column];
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
export function recommend(s: Store, given: Row, roles: Row[], settings: WorkspaceSettings, usage: Usage, now: number): Recommendation | undefined {
  const task = withLevel(s, given);
  if (!task.category || !task.size) return;
  // A final look is work of its own, not the read of a change (T6615).
  const ui = isUiSpecialistWork(task.ui, task.work_type), review = !ui && (task.category === 'review' || task.work_type === 'review');
  const authors = review ? authorsOf(s, task) : [];
  const providers = new Set(authors.map(a => providerOfFamily(a.family)));
  const authorTiers = authors.map(a => modelTier(providerOfFamily(a.family) ?? null, a.family, a.advisor_family, a.model ?? null, a.effort ?? null));
  const category = review ? `review-${providers.values().next().value}` : task.category;
  const row = preference(category, task.size);
  const effort = ui || review && isCritical(task) || task.needs === 'tier-1' ? 'high' : task.effort ?? row?.effort ?? 'medium';
  const result = (reason: string, choices: Choice[] = []): Recommendation => ({
    version: 3, first: choices[0] ?? null, alternate: choices[1] ?? null, effort,
    explicit_needs: task.needs, explicit_effort: task.effort, reason,
  });
  if (review && (!row || providers.size !== 1 || authorTiers.includes(undefined) || authors.some(a => a.advisor_unknown || (a.advisor_family && !providerOfFamily(a.advisor_family))))) {
    return result('Wait for a verified review pairing. Authorship is missing, mixed or unknown.');
  }
  if (!row && !ui) return;
  if (effort === 'low' && task.needs !== 'tier-2') return result('Explicit low effort conflicts with the medium minimum.');
  let models: string[] = row?.models ?? [], reason = `${category} ${task.size}`;
  if (isFableScope(task.scope)) {
    models = review ? [] : ['fable']; reason = `${task.scope} decision with a named assignment`;
  } else if (ui) {
    models = ['opus']; reason = 'UI draft or final look';
  } else if (review && isCritical(task)) {
    models = authors.some(a => a.family === 'opus') ? ['astra'] : ['astra', 'opus']; reason = 'critical review';
  } else if (!review && task.critical) {
    models = ['opus', 'opus']; reason = 'critical implementation';
  }

  const used = new Set<string>(), choices: Choice[] = [];
  for (const model of models) {
    for (const role of roles) {
      if (used.has(role.name) || familyOf(role.model) !== model || role.provider !== providerOfFamily(model)) continue;
      const advisor = roleAdvisor(settings, role.name), family = familyOf(advisor);
      if ((advisor && !family) || (model === 'sonnet' && family !== 'opus')) continue;
      const subject = startSubject(s, role.name, task, review);
      if (task.needs && !doesTask(task, { provider: role.provider, model: role.model, advisor, effort: subject.effort ?? null }) && !(review && isCritical(task))) continue;
      if (!ui && !task.needs?.startsWith('tier-') && !(review && isCritical(task)) && (task.effort || role.reasoning_effort) && role.reasoning_effort !== 'ultra' &&
          EFFORTS.indexOf(role.reasoning_effort) < EFFORTS.indexOf(effort)) continue;
      if (activeStop(s, [role.name]) || Date.parse(role.usage_until) > now) continue;
      const sources = new Set([role.provider, family ? providerOfFamily(family) : role.provider]);
      if ([...sources].some(p => !p || providerHold(s, p, now))) continue;
      const states = [...sources].map(p => usage.find(u => u.provider === p)?.placement ?? 'unknown');
      if (states.some(state => state === 'out' || state === 'reserve')) continue;
      if (!review && placementCheck(s, { act: 'take', role: role.name, task, subject }).some(f => f.level === 'refuse')) continue;
      if (review) {
        const tier = modelTier(role.provider, model, family, role.model, subject.effort);
        if (!tier || authors.some(a => a.role === role.name)) continue;
        if (authorTiers.some(t => !t || MODEL_TIERS.indexOf(tier) > MODEL_TIERS.indexOf(t))) continue;
        if (placementCheck(s, { act: 'read', role: role.name, task, subject }).some(f => f.level === 'refuse')) continue;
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
