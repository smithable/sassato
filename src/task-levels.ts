// T6781: a task's MUST, the least tier and effort that may do it, and its SHOULD, the model and effort preferred.
// `needs` is the MUST's tier and `effort` the SHOULD's effort, as before the marks; `must_effort` and `should_model` say that
// somebody set them on purpose. A task with neither means what needs and effort said before, so nothing changes for it.
import { check } from './errors.js';
import { isModelTier, MODEL_TIERS, modelTier, type ModelTier } from './model-needs.js';
import type { Row } from './storage.js';

export const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const effortRank = (effort: unknown): number => EFFORT_RANK.indexOf(String(effort));
/** The efforts a mark may name: decisions.effort-medium-default never starts work below medium. */
export const MARK_EFFORTS = ['medium', 'high', 'xhigh', 'max'];

export interface Level { tier: ModelTier; effort: string }
/** What a session or a start runs on, as far as its level goes. */
export interface Runs { provider: string | null; family: string | null; advisor: string | null; model: string | null; effort: string | null }
export interface TaskLevels {
  must: { tier: ModelTier | null; effort: string | null };
  /** the model as MODEL[+ADVISOR] */
  should: { model: string | null; effort: string | null };
  /** whether the MUST was set as a tier and an effort, which is then the least that may do the task */
  marked: boolean;
}

export function taskLevels(task: Row): TaskLevels {
  const tier = isModelTier(task.needs) ? task.needs : null, effort: string | null = task.must_effort ?? null;
  return { must: { tier, effort }, should: { model: task.should_model ?? null, effort: task.effort ?? null }, marked: tier !== null && effort !== null };
}
/** The MUST of a marked task; undefined for one whose needs is read the older way. */
export function mustOf(task: Row): Level | undefined {
  const { must, marked } = taskLevels(task);
  return marked ? { tier: must.tier!, effort: must.effort! } : undefined;
}

/**
 * Tier first, then effort within it. Astra, Opus 5.6, Fable and the other tier-1 models are tier-1 at high effort or above and
 * tier-2 below it, so Fable at high stands level with Opus at high. An effort that is not known gives no level.
 */
export function levelOf({ provider, family, advisor, model, effort }: Runs): Level | undefined {
  const high = effortRank(effort) >= effortRank('high');
  if (!effort || effortRank(effort) < 0) return undefined;
  const tier = family === 'fable' ? provider === 'claude' ? 'tier-1' : undefined : modelTier(provider, family, advisor, model, high ? 'high' : effort);
  return tier && { tier: tier === 'tier-1' && !high ? 'tier-2' : tier, effort };
}
export function meets(level: Level | undefined, must: Level): boolean {
  if (!level) return false;
  const above = MODEL_TIERS.indexOf(must.tier) - MODEL_TIERS.indexOf(level.tier);
  return above > 0 || above === 0 && effortRank(level.effort) >= effortRank(must.effort);
}
export const levelText = (level: { tier: string | null; effort: string | null } | undefined): string => level?.tier ? `${level.tier}${level.effort ? `/${level.effort}` : ''}` : 'no known level';

/** Whether a model and its advisor are the ones the SHOULD names; true with no model named. */
export function isPreferred(task: Row, model: string | null, advisor: string | null, familyOf: (value: unknown) => string | null, keyOf: (value: string) => string): boolean {
  const { model: wanted } = taskLevels(task).should;
  if (!wanted) return true;
  const [name, help = null] = wanted.split('+');
  try { return !!model && keyOf(model) === name && familyOf(advisor) === familyOf(help); } catch { return false; }
}

/** The least effort, medium or above, at which the model meets the MUST; undefined when none does. */
export const leastEffort = (runs: Omit<Runs, 'effort'>, must: Level): string | undefined => MARK_EFFORTS.find((effort) => meets(levelOf({ ...runs, effort }), must));

/** TIER/EFFORT, as a MUST is written; a tier-1 alone is tier-1 at high, another tier alone at medium. */
export function parseMust(value: string): Level {
  const [tier, effort = tier === 'tier-1' ? 'high' : 'medium', ...rest] = value.trim().split('/');
  check(isModelTier(tier) && !rest.length && MARK_EFFORTS.includes(effort), `--must takes TIER/EFFORT, such as tier-1/high; tiers ${MODEL_TIERS.join(', ')}, efforts ${MARK_EFFORTS.join(', ')}`, 2);
  check(tier !== 'tier-1' || effort !== 'medium', 'Nothing is tier-1 at medium effort; the least is tier-1/high', 2);
  return { tier, effort };
}
