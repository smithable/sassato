export const LEGACY_NEEDS = ['sonnet', 'opus', 'core', 'review'] as const;
export const MODEL_TIERS = ['tier-1', 'tier-2', 'tier-3'] as const;
export const TASK_NEEDS: readonly string[] = [...LEGACY_NEEDS, ...MODEL_TIERS];
export const TASK_SCOPES = ['single-file', 'architecture', 'business'] as const;
export type ModelTier = typeof MODEL_TIERS[number];

export const isModelTier = (value: unknown): value is ModelTier => MODEL_TIERS.some(tier => value === tier);

export function providerOfFamily(family: string | null): 'codex' | 'claude' | 'gemini' | undefined {
  if (family && ['astra', 'sol', 'terra'].includes(family)) return 'codex';
  if (family && ['fable', 'opus', 'sonnet', 'haiku'].includes(family)) return 'claude';
  if (family === 'gemini') return 'gemini';
  return undefined;
}

export function modelTier(provider: string | null, family: string | null, advisor: string | null = null): ModelTier | undefined {
  if (!family || provider !== providerOfFamily(family)) return undefined;
  switch (family) {
    case 'astra': case 'fable': return 'tier-1';
    case 'sol': case 'opus': case 'gemini': return 'tier-2';
    case 'terra': return 'tier-3';
    case 'sonnet': return advisor === 'opus' ? 'tier-3' : undefined;
    default: return undefined;
  }
}
