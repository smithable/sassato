import { check } from './errors.js';
import { programOf } from './providers.js';

/** Null means inherit the provider's own setting. Undefined preserves an existing role value. */
export interface RoleOptions {
  reasoning_effort?: string | null;
  permission_mode?: string | null;
  sandbox_mode?: string | null;
  approval_policy?: string | null;
}
export const ROLE_OPTION_KEYS = ['reasoning_effort','permission_mode','sandbox_mode','approval_policy'] as const;
export function normalizeOption(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '' || value === 'inherit') return null;
  check(typeof value === 'string', 'Role options must be strings or null');
  return value;
}
/** The efforts a provider knows (T3133 reads them for a task's effort too). */
export const effortsOf = (provider: unknown): readonly string[] => programOf(provider)?.efforts ?? [];
export function validateRoleOptions(provider: string | null, options: RoleOptions): void {
  const values = Object.fromEntries(ROLE_OPTION_KEYS.map(key => [key,normalizeOption(options[key])]));
  const program = programOf(provider), allowed: Partial<Record<typeof ROLE_OPTION_KEYS[number], readonly string[]>> = program ? { reasoning_effort: program.efforts, ...program.options } : {};
  for (const key of ROLE_OPTION_KEYS) {
    const value = values[key];
    if (value === null || value === undefined) continue;
    const known = allowed[key];
    check(known, `${key} is not supported for provider ${provider ?? '(unset)'}; clear it with inherit`);
    check(known.includes(value), `Invalid ${key} for ${provider}; choose ${known.join(', ')} or inherit`);
  }
}
