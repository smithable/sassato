import { check, name } from './errors.js';

export interface NumberRange {
  provider: string;
  model: string;
  advisor: string | null;
  first: number;
  last: number;
}

// The caller supplies the complete machine-wide inventory, including retired
// aliases and legacy history. Reuse requires separate evidence and authority.
export function firstUnusedAlias(range: NumberRange, inventory: readonly string[]): string | null {
  const { provider, model, advisor, first, last } = range;
  check((provider === 'codex' && (model === 'astra' || model === 'sol' || model === 'terra') && advisor === null) ||
    (provider === 'claude' && (model === 'sonnet' || model === 'opus') &&
      (advisor === null || advisor === 'opus' || advisor === 'sonnet')), 'Unsupported worker profile');
  check(Number.isSafeInteger(first) && first > 0 && Number.isSafeInteger(last) && last >= first,
    'Invalid worker number range');
  check(Array.isArray(inventory), 'Missing worker inventory');
  const prefix = advisor === null ? model : model + '-' + advisor;
  const taken = new Set<number>();
  for (const alias of inventory) {
    const match = /^(.*)-([0-9]+)$/.exec(name(alias));
    if (!match) continue;
    // Validate every suffix before narrowing to this profile or rounding to a JS number.
    const suffix = BigInt(match[2]);
    check(suffix <= BigInt(Number.MAX_SAFE_INTEGER), 'Unsafe worker number in inventory');
    if (match[1] === prefix) taken.add(Number(suffix));
  }
  for (let n = first; ; n++) {
    if (!taken.has(n)) return prefix + '-' + n;
    if (n === last) return null;
  }
}
