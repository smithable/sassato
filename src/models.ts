import { check } from './errors.js';

export const MODEL_TIERS = ['tier-1', 'tier-2', 'tier-3'] as const;
/** What a task that says nothing needs. */
export const USUAL_CLASS = 'standard';
/** The names two tags had before, still in rules approved then. */
export const EARLIER_TAGS: Record<string, string> = { sonnet: 'light', opus: 'standard' };
export const TASK_SCOPES = ['single-file', 'architecture', 'business'] as const;
export type ModelTier = typeof MODEL_TIERS[number];
export const isModelTier = (value: unknown): value is ModelTier => MODEL_TIERS.some(tier => value === tier);

export interface Family {
  provider: string;
  /** Its models' names; * stands for any part of one. */
  models: string[];
  /** The tags of the work it does: a task's --needs is one of them, or a tier. */
  does?: string[];
  tier?: ModelTier;
  /** Its tier with an advisor of the family named, for one that has none alone. */
  tier_with?: Record<string, ModelTier>;
  /** Gets only the tasks somebody named it for. */
  named_only?: boolean;
}
export interface Models {
  families: Record<string, Family>;
  /** The families that alone make UI drafts and final looks, and architecture and business decisions. Empty: any that fits. */
  reserved: { ui: string[]; decisions: string[] };
  /** A category's first and second choice for a small, a medium and a large task; review-PROVIDER is for that provider's work. */
  preferences: Record<string, [string, string][]>;
}

/** What a workspace has until a human sets its own: the only place that knows a model by name. */
export const DEFAULT_MODELS: Models = {
  families: {
    astra: { provider: 'codex', models: ['gpt-*-astra'], does: ['review'], tier: 'tier-1' },
    fable: { provider: 'claude', models: ['claude-fable', 'claude-fable-*'], tier: 'tier-1' },
    opus: { provider: 'claude', models: ['claude-opus', 'claude-opus-*'], does: ['standard', 'core'], tier: 'tier-2' },
    sol: { provider: 'codex', models: ['gpt-*-sol'], does: ['review'], tier: 'tier-2' },
    gemini: { provider: 'gemini', models: ['gemini-helium'], tier: 'tier-2', named_only: true },
    sonnet: { provider: 'claude', models: ['claude-sonnet', 'claude-sonnet-*'], does: ['light'], tier_with: { opus: 'tier-3' } },
    terra: { provider: 'codex', models: ['gpt-*-terra'], does: ['review'], tier: 'tier-3' },
    haiku: { provider: 'claude', models: ['claude-haiku', 'claude-haiku-*'] },
  },
  reserved: { ui: ['astra'], decisions: ['fable'] },
  preferences: {
    engine: [['opus', 'sonnet'], ['opus', 'opus'], ['opus', 'opus']],
    studio: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
    service: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
    scripts: [['sonnet', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
    sassato: [['sol', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
    docs: [['sonnet', 'opus'], ['sonnet', 'opus'], ['opus', 'sonnet']],
    'review-claude': [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
    'review-codex': [['opus', 'fable'], ['opus', 'fable'], ['opus', 'fable']],
    diagnosis: [['sol', 'astra'], ['sol', 'astra'], ['astra', 'sol']],
    research: [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
    design: [['astra', 'opus'], ['astra', 'opus'], ['astra', 'opus']],
  },
};

/** A workspace's own part: a family of the same name takes the place of the default, null takes it away; a list or table given is the whole one. */
export interface ModelsSetting { families?: Record<string, Family | null>; reserved?: Partial<Models['reserved']>; preferences?: Models['preferences'] }
export function mergeModels(own?: ModelsSetting): Models {
  if (!own) return DEFAULT_MODELS;
  const families = Object.fromEntries(Object.entries({ ...DEFAULT_MODELS.families, ...own.families }).filter((entry): entry is [string, Family] => entry[1] !== null));
  const known = (names: string[]) => names.filter(name => Object.hasOwn(families, name));
  const reserved = { ...DEFAULT_MODELS.reserved, ...own.reserved }, preferences = own.preferences ?? DEFAULT_MODELS.preferences;
  return { families, reserved: { ui: known(reserved.ui), decisions: known(reserved.decisions) },
    preferences: Object.fromEntries(Object.entries(preferences).filter(([, sizes]) => sizes.flat().every(name => Object.hasOwn(families, name)))) };
}

const NAME = /^[a-z]{1,32}$/, TAG = /^[a-z][a-z0-9-]{0,31}$/, PROVIDER = /^[a-z][a-z0-9-]{0,31}$/, PATTERN = /^[a-z0-9*][a-z0-9*._:/-]{0,99}$/;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function only(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  check(object(value), `${label} is an object`, 2);
  const extra = Object.keys(value).find(key => !keys.includes(key));
  check(extra === undefined, `${label} has no ${extra}: it takes ${keys.join(', ')}`, 2);
}
const list = (value: unknown, fits: (item: string) => boolean): value is string[] =>
  Array.isArray(value) && value.length <= 32 && value.every(item => typeof item === 'string' && fits(item)) && new Set(value).size === value.length;

/** The setting as a human gives it, checked whole: every name used must be a family that is left. */
export function validateModels(value: unknown): ModelsSetting {
  only(value, ['families', 'reserved', 'preferences'], 'models');
  const families = value.families ?? {}; check(object(families) && Object.keys(families).length <= 32, 'models.families maps up to 32 names to families', 2);
  for (const [name, family] of Object.entries(families)) {
    const label = `models.families.${name}`;
    check(NAME.test(name), `${label}: a family's name is one lowercase word`, 2);
    if (family === null) continue;
    only(family, ['provider', 'models', 'does', 'tier', 'tier_with', 'named_only'], label);
    check(typeof family.provider === 'string' && PROVIDER.test(family.provider), `${label}.provider is one lowercase word`, 2);
    check(list(family.models, item => PATTERN.test(item) && /[a-z]/.test(item)) && family.models.length > 0, `${label}.models lists model names, with * for any part`, 2);
    check(family.does === undefined || list(family.does, item => TAG.test(item) && !isModelTier(item) && !Object.hasOwn(EARLIER_TAGS, item)), `${label}.does lists tags: lowercase words such as review or ui-review, no tier`, 2);
    check(family.tier === undefined || isModelTier(family.tier), `${label}.tier is one of ${MODEL_TIERS.join(', ')}`, 2);
    check(family.tier_with === undefined || object(family.tier_with) && Object.values(family.tier_with).every(isModelTier), `${label}.tier_with maps an advisor's family to a tier`, 2);
    check(family.named_only === undefined || typeof family.named_only === 'boolean', `${label}.named_only is true or false`, 2);
  }
  const left = new Set(Object.entries({ ...DEFAULT_MODELS.families, ...families }).filter(([, family]) => family !== null).map(([name]) => name)), known = (name: string) => left.has(name);
  for (const [name, family] of Object.entries(families)) for (const advisor of Object.keys((family as Family | null)?.tier_with ?? {})) check(known(advisor), `models.families.${name}.tier_with: ${advisor} is no family`, 2);
  if (value.reserved !== undefined) {
    only(value.reserved, ['ui', 'decisions'], 'models.reserved');
    for (const [key, names] of Object.entries(value.reserved)) check(list(names, known), `models.reserved.${key} lists families`, 2);
  }
  if (value.preferences !== undefined) {
    check(object(value.preferences) && Object.keys(value.preferences).length <= 64, 'models.preferences maps categories to choices', 2);
    for (const [category, sizes] of Object.entries(value.preferences)) check(Array.isArray(sizes) && sizes.length === 3 && sizes.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(name => typeof name === 'string' && known(name))),
      `models.preferences.${category} has three pairs of families, for small, medium and large`, 2);
  }
  return value as ModelsSetting;
}
export function parseModels(value: string): ModelsSetting {
  check(value.length <= 20_000, '--models takes at most 20000 characters', 2);
  let given: unknown;
  try { given = JSON.parse(value); } catch { check(false, '--models takes JSON, or default; see docs/placement.md', 2); }
  return validateModels(given);
}

/** One spelling per model, so that a commit's trailer and a role's record count together: Claude Opus 5.5 is claude-opus-5-5,
 * Astra 6.3 is gpt-6.3-astra. A family with no version (Opus) keeps its family word; "Claude" alone names no model. */
export function modelKey(value: string): string {
  const words = value.replace(/<[^>]*>/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
  const claude = /^(?:claude )?(opus|sonnet|haiku|fable) (\d+)(?:\.(\d+))?$/.exec(words), gpt = /^(?:gpt )?(astra|sol) (\d+(?:\.\d+)?)$/.exec(words);
  const key = claude ? `claude-${claude[1]}-${claude[2]}${claude[3] ? `-${claude[3]}` : ''}` : gpt ? `gpt-${gpt[2]}-${gpt[1]}` : words.replace(/^claude (?=(?:opus|sonnet|haiku|fable)$)/, '');
  check(key !== 'claude' && /^[a-z0-9][a-z0-9._:/-]{0,99}$/.test(key), `${value.slice(0, 120)} names no model; write it as claude-opus-5-5 or "Claude Opus 5.5"`, 2);
  return key;
}

const matches = (pattern: string, key: string): boolean => new RegExp(`^${pattern.split('*').map(part => part.replace(/[^a-z0-9]/g, '\\$&')).join('.+')}$`).test(key);
/** A model's family: claude-opus-5-5 is opus, gpt-6.3-astra is astra, a bare family word is itself; anything else is unknown (null). */
export function familyOf(models: Models, value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let key: string;
  try { key = modelKey(value); } catch { return null; }
  if (Object.hasOwn(models.families, key)) return key;
  const listed = Object.entries(models.families).find(([, family]) => family.models.some(pattern => matches(pattern, key)))?.[0];
  if (listed) return listed;
  // MAKER-VERSION-WORD that nobody listed still is the family WORD, so that it does not read its own work.
  const word = /^[a-z]+-[0-9.]+-([a-z]+)$/.exec(key)?.[1];
  return word && !Object.hasOwn(models.families, word) ? word : null;
}
const family = (models: Models, name: string | null | undefined): Family | undefined => name && Object.hasOwn(models.families, name) ? models.families[name] : undefined;
export const providerOfFamily = (models: Models, name: string | null | undefined): string | undefined => family(models, name)?.provider;
export const namedOnly = (models: Models, name: string | null | undefined): boolean => family(models, name)?.named_only === true;
/** Whether a family fits no tier without one of its advisors. */
export const needsAdvisor = (models: Models, name: string, advisor: string | null): boolean => {
  const with_ = family(models, name)?.tier_with;
  return Boolean(with_) && !family(models, name)!.tier && !(advisor && Object.hasOwn(with_!, advisor));
};
export function modelTier(models: Models, provider: string | null | undefined, name: string | null, advisor: string | null = null): ModelTier | undefined {
  const found = family(models, name);
  if (!found || found.provider !== provider) return undefined;
  return found.tier ?? (advisor && found.tier_with && Object.hasOwn(found.tier_with, advisor) ? found.tier_with[advisor] : undefined);
}
/** 3 for the strongest tier down to 1; a family with a tier only beside an advisor counts as its lowest; 0 without any. */
export function strength(models: Models, name: string | null): number {
  const found = family(models, name), tiers = found?.tier ? [found.tier] : Object.values(found?.tier_with ?? {});
  return tiers.length ? Math.min(...tiers.map(tier => MODEL_TIERS.length - MODEL_TIERS.indexOf(tier))) : 0;
}
export const isTop = (models: Models, name: string | null): boolean => strength(models, name) === MODEL_TIERS.length;
/** What a task can need in a workspace: every tag one of its families has, and the tiers. */
export const needsOf = (models: Models): string[] => [...new Set([USUAL_CLASS, 'core', ...Object.values(models.families).flatMap(({ does }) => does ?? []), ...MODEL_TIERS])];
/** The tags and the tier of a model. One of no known family of its provider does what all of that provider's do. */
export function classesFor(models: Models, provider: string | null | undefined, model: string | null, advisor: string | null = null): string[] {
  const name = familyOf(models, model), found = family(models, name), own = found?.provider === provider ? found : undefined;
  const siblings = Object.values(models.families).filter(each => each.provider === provider && !each.named_only);
  const does = own ? own.does ?? [] : siblings.length ? (siblings[0].does ?? []).filter(item => siblings.every(each => each.does?.includes(item))) : [];
  const tier = modelTier(models, provider, name, familyOf(models, advisor));
  return tier ? [...does, tier] : [...does];
}
