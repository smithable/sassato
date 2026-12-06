// Whether the supervisor starts a role clean (a new session, handed over by checkpoint and brief) or resumes it
// (Johan, F531; the rule is Astra's table "Decision and handover", smithable-cloud#813). One function, no side effects:
// every start and restart asks it, logs its answer with the value of each condition, and acts on `mode` alone.
import type { Row, Store } from './storage.js';
import { getCheckpoint } from './checkpoints.js';

export type StartMode = 'clean' | 'resume';
export interface StartEvidence {
  /** The role's last task before this start, when there is one (the caller knows it: an earlier request, the worker being restarted). */
  previous_task: string | null;
  previous_status: string | null;
  previous_owner: string | null;
  task: string;
  checkpoint: 'current' | 'stale' | 'none';
  /** What of the role's is in flight: a merge, a gate, a write, a billed job. */
  in_flight: string[];
}
export interface StartChoice { mode: StartMode; reason: string; conditions: Row }

/**
 * Clean when the earlier task was accepted or handed over, this task is another one, and the checkpoint is current (it
 * agrees with the role's saved work; the head and task versions are checked again by the start itself). Resume when the
 * same deliverable continues, when the earlier task is still the role's, or when the checkpoint is stale (resume and
 * repair it). Never a clean start while anything of the role is in flight: reconcile first. Anything unclear: resume.
 */
export function decideStartMode(e: StartEvidence, role: string): StartChoice {
  const conditions: Row = { ...e };
  const choose = (mode: StartMode, reason: string): StartChoice => ({ mode, reason, conditions });
  if (e.in_flight.length) return choose('resume', `${e.in_flight.join(', ')} in flight: reconcile first`);
  if (!e.previous_task) return choose('clean', 'no earlier session of the role to resume');
  if (e.previous_task === e.task) return choose('resume', 'the same deliverable continues');
  if (e.previous_status === null || e.previous_owner === null) return choose('resume', 'the earlier task cannot be read');
  const settled = ['done', 'dropped'].includes(e.previous_status) || e.previous_owner !== role;
  if (!settled) return choose('resume', 'the earlier task is not accepted or handed over');
  if (e.checkpoint !== 'current') return choose('resume', `the checkpoint is ${e.checkpoint}: resume and repair it`);
  return choose('clean', 'the earlier task is accepted or handed over, this one is independent and the checkpoint is current');
}

/** The evidence for a start of `role` on `task`; `previous` and `inFlight` come from the caller, the rest is read here. */
export function readStartEvidence(s: Store, role: string, task: string, previous: string | null, inFlight: string[]): StartEvidence {
  let before: Row | undefined;
  try { before = previous ? s.task(previous) : undefined; } catch { before = undefined; }
  let checkpoint: StartEvidence['checkpoint'] = 'stale';
  try { const saved = getCheckpoint(s, role); checkpoint = !saved ? 'none' : saved.state === 'current' ? 'current' : 'stale'; } catch { checkpoint = 'stale'; }
  return { previous_task: previous, previous_status: before ? String(before.status) : null, previous_owner: before ? (before.owner as string | null) ?? 'nobody' : null, task, checkpoint, in_flight: inFlight };
}
