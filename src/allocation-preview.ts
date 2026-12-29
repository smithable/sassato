// T4275. A counterfactual on one synthetic snapshot. No Store, probes, clock,
// settings or controller entry point. A proposal conveys no claim on a name.
import { isModelTier, isOpus56, isUiSpecialistWork, modelTier, providerOfFamily, TASK_NEEDS } from './model-needs.js';
type Candidate = {
  role: string;
  // Existing placement's verdict for this demand, including fit, permission,
  // context, queue/offer eligibility and individual start checks.
  disposition: 'live' | 'queue' | 'start' | 'unsuitable' | 'unknown';
  rank: number;
};
export interface AllocationSnapshot {
  synthetic: true;
  workspace: string;
  revision: number;
  complete: boolean;
  task: {
    workspace: string; ready: boolean; humanOnly: boolean; owner: string | null;
    target: string | null; kind: string | null; held: boolean; heavy: boolean;
    needs: string; category: string; ui?: string; scope?: string; workType?: string;
  };
  stopped: boolean;
  candidates: readonly Candidate[];
  template: {
    workspace: string; enabled: boolean; provider: string; model: string;
    advisor: string | null; modelVersion?: string; first: number; last: number;
    placementAllowed: boolean; providerReady: boolean; held: boolean;
  };
  checkout: { workspace: string; registered: boolean; allowed: boolean; free: boolean };
  // Includes legacy and retired names, reserved names and aliases across workspaces.
  unavailable: readonly string[];
  supervised: number;
  policyRoles: number;
  maximumWorkers: number;
  managed: number;
  unanswered: number;
  reserved: number; // additional holds not already in managed or unanswered
  remaining: { host: number; provider: number; template: number; starts: number };
  refusals: number; // demand-wide, across numbers in the current brake window
  failedHolds: number;
  room: { memoryMB: number; highLoad: boolean; heavyBusy: boolean };
}

type Decision = { outcome: 'wait' | 'refused'; reason: string } |
  { outcome: 'existing' | 'proposed'; role: string; reason: string };

const validName = (s: unknown): s is string => typeof s === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const wait = (reason: string): Decision => ({ outcome: 'wait', reason });
const refuse = (reason: string): Decision => ({ outcome: 'refused', reason });

// Only the synthetic families below. Keep parity with pick.classesFor for
// these profiles, without loading the live placement or provider modules.
function fits(model: string, needs: string): boolean {
  switch (model) {
    case 'astra': case 'sol': return needs === 'review';
    case 'opus': return needs === 'opus' || needs === 'core';
    case 'sonnet': return needs === 'sonnet';
    default: return false;
  }
}

export function previewAllocation(s: AllocationSnapshot): Decision {
  if (s?.synthetic !== true || !validName(s.workspace)) return refuse('synthetic workspace required');
  if (s.stopped === true) return refuse('STOP');
  const { task, template, checkout, remaining, room } = s;
  if (!task || !template || !checkout || !remaining || !room || s.complete !== true ||
      s.stopped !== false || !count(s.revision)) return refuse('incomplete snapshot');
  if ([task, template, checkout].some(x => x.workspace !== s.workspace)) return refuse('workspace mismatch');
  if (task.humanOnly !== false) return refuse('human-only or unknown task');
  if (task.ready !== true || task.held !== false) return wait('task unavailable or already held');
  if (task.owner !== null || task.target !== null) return wait('preserve named route');

  if (!TASK_NEEDS.includes(task.needs) ||
      (task.kind !== null && (typeof task.kind !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)?-\*$/.test(task.kind))))
    return refuse('unknown task class or kind');
  if (!Array.isArray(s.candidates) || !Array.isArray(s.unavailable) ||
      ![...s.unavailable].every(validName)) return refuse('incomplete name inventory');
  const names = new Set(s.unavailable);
  const local = new Set<string>();
  for (const c of s.candidates) {
    if (!c || !validName(c.role) || local.has(c.role) || !count(c.rank) ||
        !['live', 'queue', 'start', 'unsuitable'].includes(c.disposition)) return refuse('ambiguous worker state');
    local.add(c.role);
    names.add(c.role);
  }
  const eligible = s.candidates.filter(c => c.disposition !== 'unsuitable');
  // Rank comes from the existing planner. Do not invent a new model preference.
  eligible.sort((a, b) => a.rank - b.rank || (a.role < b.role ? -1 : 1));
  const existing = eligible[0];
  if (existing && task.kind !== null && existing.role.replace(/-[0-9]+$/, '-*') !== task.kind)
    return refuse('inconsistent kind match');
  if (existing?.disposition === 'queue') return { outcome: 'existing', role: existing.role, reason: 'queue' };
  if (!count(room.memoryMB) || typeof room.highLoad !== 'boolean' || typeof room.heavyBusy !== 'boolean' ||
      typeof task.heavy !== 'boolean') return refuse('unknown machine state');
  if (room.memoryMB < 3000 || (task.heavy && room.heavyBusy) ||
      (room.highLoad && (task.heavy || !['research', 'review', 'design', 'docs'].includes(task.category))))
    return wait('machine capacity');
  if (existing?.disposition === 'live') return { outcome: 'existing', role: existing.role, reason: 'live' };

  if (![s.supervised, s.policyRoles, s.maximumWorkers, s.managed, s.unanswered, s.reserved,
    s.refusals, s.failedHolds, remaining.host, remaining.provider, remaining.starts].every(count) ||
      s.supervised > 16 || s.policyRoles > 32 || s.maximumWorkers > s.policyRoles)
    return refuse('unknown or inconsistent limits');
  if (s.refusals >= 2 || s.failedHolds >= 2) return wait('two failed attempts');
  if (s.managed + s.unanswered + s.reserved >= s.maximumWorkers) return wait('worker limit');
  if (template.providerReady !== true || template.held !== false) return wait('provider unavailable');
  if (!remaining.host || !remaining.provider || !remaining.starts) return wait('start budget exhausted');
  if (checkout.registered !== true || checkout.allowed !== true) return refuse('checkout not authorized');
  if (checkout.free !== true) return wait('checkout unavailable');
  if (existing) return { outcome: 'existing', role: existing.role, reason: 'start' };

  if (template.enabled !== true || template.placementAllowed !== true) return refuse('template disabled or barred');
  const { model, provider, advisor, first, last } = template;
  const tier = isModelTier(task.needs);
  const ui = isUiSpecialistWork(task.ui, task.workType, false);
  if (ui && (model !== 'opus' || !isOpus56(template.modelVersion ?? null))) return refuse('UI drafts and final look are reserved for Opus 5.6 at high effort');
  const modelClass = modelTier(provider, model, advisor, template.modelVersion ?? null, task.needs === 'tier-1' || ui ? 'high' : null);
  if (!(tier ? modelClass === task.needs || model === 'opus' && modelClass === 'tier-1' && task.needs === 'tier-2' : fits(model, task.needs)) || provider !== providerOfFamily(model) ||
      (advisor !== null && (provider !== 'claude' || !['opus', 'sonnet'].includes(advisor))))
    return refuse('unsupported model, advisor or task class');
  if (task.scope === 'architecture' || task.scope === 'business') return refuse('Fable decisions need a named assignment');
  const prefix = advisor === null ? model : model + '-' + advisor;
  if (task.kind !== null && task.kind !== prefix + '-*') return refuse('preserve kind route');
  if (s.supervised >= 16 || s.policyRoles >= 32) return wait('enrollment limit');
  if (!count(remaining.template) || !remaining.template) return wait('no template capacity');
  if (!count(first) || first < 1 || !count(last) || last < first) return refuse('invalid number range');
  // Old zero-padded spellings also consume their number. Each skipped number
  // costs an inventory entry, even for an enormous hypothetical range.
  const taken = new Set<number>();
  for (const name of names) {
    const suffix = name.slice(prefix.length + 1);
    if (name.startsWith(prefix + '-') && /^[0-9]+$/.test(suffix)) taken.add(Number(suffix));
  }
  for (let n = first; n <= last; n++) {
    if (!taken.has(n)) return { outcome: 'proposed', role: prefix + '-' + n, reason: 'no existing fit' };
  }
  return wait('no unused number');
}
