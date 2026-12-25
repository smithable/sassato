import { assertWorkAllowed } from './control.js';
import { check, id, integer, text } from './errors.js';
import { beginRelayAction, endRelayAction, type Command, type ReadArgv } from './relay-approval.js';
import type { Row, Store } from './storage.js';
import { pendingHandoff, updateTask } from './tasks.js';
import { isModelTier, USUAL_CLASS } from './models.js';

function exclusion(s: Store, task: Row | undefined, expected: number): string | null {
  if (!task) return 'not found in this workspace';
  if (task.version !== expected) return 'stale version';
  if (task.kind !== 'work') return 'not a work task';
  if (task.status !== 'open' || task.owner !== null) return 'not open and unowned';
  if (task.human_only) return 'human-only';
  if (task.for_role !== null || task.for_kind !== null) return 'already routed';
  if ((task.needs ?? USUAL_CLASS) !== USUAL_CLASS) return 'not the standard class';
  if (pendingHandoff(s, task)) return 'pending handoff';
  return null;
}

// Each word is part of the approval. In particular, versions are not --expect
// flags (which ordinary relay approvals deliberately allow to change).
function inspect(s: Store, args: string[]) {
  s.requireActor();
  check(args.length, 'Give an explicit list of T<number>@<version>:tier-1, tier-2 or tier-3 changes');
  const seen = new Set<number>();
  const rows = args.map(word => {
    const parts = /^(T[1-9][0-9]*)@([1-9][0-9]*):(.+)$/.exec(word);
    check(parts && isModelTier(parts[3]), 'Each change must be T<number>@<version>:tier-1, tier-2 or tier-3');
    const [, task, version, tier] = parts, number = id(task, 'T'), expected = integer(version, 'version', 1);
    check(!seen.has(number), `Duplicate task ${task}`);
    seen.add(number);
    const row = s.get('SELECT * FROM tasks WHERE workspace_id=? AND id=?', s.ws, number);
    return { task, expected, actual: row?.version ?? null, before: row ? row.needs ?? USUAL_CLASS : null,
      after: tier, excluded: exclusion(s, row, expected) };
  }).sort((a, b) => id(a.task, 'T') - id(b.task, 'T'));
  const words = rows.map(r => `${r.task}@${r.expected}:${r.after}`);
  const binding = text(`sassato tier-batch --apply --workspace ${s.workspace} ${words.join(' ')}`, 'command', 10_000);
  return { workspace: s.workspace, rows, command: rows.some(r => r.excluded) ? null : binding };
}

export function tierBatch(s: Store, command: Command, reference: string | undefined, session: string | undefined, read: ReadArgv) {
  if (!command.options.apply) return s.snapshot(() => inspect(s, command.args));
  check(reference, 'Applying a tier batch requires --approved-by-human H<number>', 3);
  try {
    return s.tx(() => {
      const plan = inspect(s, command.args);
      const refused = plan.rows.find(r => r.excluded);
      check(plan.command, `${refused?.task}: ${refused?.excluded}. Preview the entire batch again`, 4);
      const action = beginRelayAction(s, reference, command, session, read, plan.command);
      const human = s.requireHuman(), approval = s.approvedRelay();
      check(approval, 'A tier batch requires a named relay with recorded approval', 3);
      assertWorkAllowed(s, human);
      assertWorkAllowed(s, approval.relay);
      for (const row of plan.rows) updateTask(s, row.task, { version: row.expected, needs: row.after }, action);
      endRelayAction(s, action, 0);
      return { ...plan, applied: plan.rows.length, relay_action: action };
    });
  } finally {
    // A rolled-back reservation must not leave the store acting as the human.
    s.relayApproval = null;
  }
}
