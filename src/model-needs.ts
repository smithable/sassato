export const LEGACY_NEEDS = ['sonnet', 'opus', 'core', 'review'] as const;
export const MODEL_TIERS = ['tier-1', 'tier-2', 'tier-3'] as const;
export const TASK_NEEDS: readonly string[] = [...LEGACY_NEEDS, ...MODEL_TIERS];
export const TASK_SCOPES = ['single-file', 'architecture', 'business'] as const;
export type ModelTier = typeof MODEL_TIERS[number];

export const isModelTier = (value: unknown): value is ModelTier => MODEL_TIERS.some(tier => value === tier);
export const isFableScope = (scope: unknown): boolean => scope === 'architecture' || scope === 'business';
export const isOpus56 = (model: string | null): boolean =>
  /^claude-opus-5-6(?:-\d{8})?(?:\[1m\])?$/.test(model ?? '');
export const isAstra = (model: string | null): boolean =>
  /^(?:gpt-[0-9.]+-)?astra$/.test(model ?? '');

/** Work that Opus 5.6 at high effort does: a draft, or a final look, which is a review task of its own. The read of any task follows the ordinary rules. */
export const isUiSpecialistWork = (ui: unknown, workType: unknown): boolean =>
  ui === 'draft' || ui === 'final-look' && workType === 'review';

export function providerOfFamily(family: string | null): 'codex' | 'claude' | 'gemini' | undefined {
  if (family && ['astra', 'sol', 'terra'].includes(family)) return 'codex';
  if (family && ['fable', 'opus', 'sonnet', 'haiku'].includes(family)) return 'claude';
  if (family === 'gemini') return 'gemini';
  return undefined;
}

// A worker's tier comes from an exact model, while Gemini remains one family for reads.
const geminiTiers: ReadonlyMap<string, ModelTier> = new Map([
  ['gemini-4-argon', 'tier-1'], ['gemini-4-neon', 'tier-2'], ['gemini-helium', 'tier-3'],
]);

export function isGeminiModel(model: string | null): boolean {
  // Carbon remains identifiable as an author, but it does not place or launch.
  return model !== null && (geminiTiers.has(model) || model === 'gemini-4-carbon');
}

export function geminiModelRefusal(model: string | null, vertex?: boolean): string | undefined {
  if (model === null || !geminiTiers.has(model)) return `Gemini model ${model ?? '(unset)'} is not eligible`;
  if (model === 'gemini-4-argon' && vertex === false) return 'Gemini Argon requires Vertex AI';
}

export function modelTier(provider: string | null, family: string | null, advisor: string | null = null,
  model: string | null = null, effort: string | null = null): ModelTier | undefined {
  if (!family || advisor === 'fable' || provider !== providerOfFamily(family)) return undefined;
  switch (family) {
    case 'astra': return 'tier-1';
    case 'opus': return isOpus56(model) && effort === 'high' ? 'tier-1' : 'tier-2';
    case 'sol': return 'tier-2';
    case 'gemini': return model === null ? undefined : geminiTiers.get(model);
    case 'terra': return 'tier-3';
    case 'sonnet': return advisor === 'opus' ? 'tier-3' : undefined;
    default: return undefined;
  }
}

export function isTopReader(provider: string | null, family: string | null, model: string | null, effort: string | null): boolean {
  return provider === 'codex' && family === 'astra' && effort === 'high' ||
    provider === 'claude' && family === 'opus' && isOpus56(model) && (effort === 'high' || effort === 'xhigh');
}
