// T3133: the effort a supervised start passes to its provider. The task's effort wins over the role's (Johan via HA,
// decided on T3133); below medium it is not passed and the role's is used (decisions.effort-medium-default: medium
// unless there is a reason to raise it, never lowered). No effort on either passes nothing, as before. An effort the
// provider does not know is refused at the start, before anything is launched.
import type { Store } from './storage.js';
import { check } from './errors.js';
import { PROVIDER_EFFORTS } from './role-options.js';

const RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const FLOOR = RANK.indexOf('medium');

export interface StartEffort { effort: string | null; source: string }

/** The effort for a start of `role` on `task` (the task it holds at that moment), and where it came from. */
export function startEffort(s: Store, role: string, task: string | null | undefined): StartEffort {
  const r = s.role(role), own: string | null = r.reasoning_effort ?? null;
  const t = task ? s.task(task) : undefined, wanted: string | null = t?.effort ?? null, id = t ? `T${t.id}` : '';
  if (!wanted) return own ? { effort: own, source: 'role' } : { effort: null, source: 'none' };
  const known = PROVIDER_EFFORTS[r.provider as string] ?? [];
  check(known.includes(wanted), `${id}'s effort ${wanted} is not one ${r.provider ?? 'this provider'} knows (${known.join(', ') || 'none'}): nothing was started; set the task's effort again (sassato update ${id} --effort LEVEL)`, 4);
  if (RANK.indexOf(wanted) >= FLOOR) return { effort: wanted, source: `task ${id}` };
  return { effort: own, source: own ? `role (${id}'s ${wanted} is below medium)` : `none (${id}'s ${wanted} is below medium)` };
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
