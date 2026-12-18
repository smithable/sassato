// A cooperative idle shutdown applies only to the generation that has finished or transferred its work.
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';
import { terminal } from './tasks.js';
import { send } from './coordination.js';
import { lastTarget } from './kinds.js';

export function idleRequest(s: Store, w: Row): Row | undefined {
  return s.get(`SELECT e.id FROM events e
    WHERE e.workspace_id=? AND e.entity='supervisor-idle' AND e.entity_id=? AND e.action='requested'
      AND json_extract(e.detail,'$.worker_id')=? AND json_extract(e.detail,'$.generation')=?
      AND NOT EXISTS (SELECT 1 FROM events x WHERE x.workspace_id=e.workspace_id AND x.entity='message'
        AND x.entity_id=json_extract(e.detail,'$.message') AND x.action='handover-withdrawn')
    ORDER BY e.id DESC LIMIT 1`, s.ws,w.role,w.id,w.generation);
}

export function idleWorkFinished(s: Store, w: Row): boolean {
  if (!workspaceSettings(s).finish_roles?.includes(w.role)) return false;
  const context = JSON.parse(w.context);
  if (context.evidence_kind !== 'supervised') return false;
  const launch = s.task(context.task_id);
  // A handoff moves both fields. A blocker, a pending handoff or a release alone does not.
  const transferred = launch.owner && launch.owner !== w.role && launch.for_role === launch.owner
    // T4155: handed back to its kind, by a handoff (a release alone keeps the same fields and does not count).
    || !launch.owner && launch.for_kind && lastTarget(s, `T${launch.id}`)?.action === 'handed-off';
  if (!terminal(launch) && !transferred) return false;
  return !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND (owner=? OR (owner IS NULL AND for_role=?)) AND status NOT IN ('done','dropped') LIMIT 1", s.ws,w.role,w.role)
    && !s.get("SELECT 1 FROM receipts WHERE workspace_id=? AND recipient=? AND state!='done' LIMIT 1", s.ws,w.role)
    && !s.get("SELECT 1 FROM jobs WHERE workspace_id=? AND role=? AND status IN ('waiting','running') LIMIT 1", s.ws,w.role);
}

export function requestIdleShutdown(s: Store, w: Row): void {
  if (w.state !== 'running' || idleAlreadyAsked(s,w) || !idleWorkFinished(s,w)) return;
  const mail = send(s,[w.role],'Your assigned work is complete. Check for new work, save your checkpoint and declare ready for idle shutdown. If work arrived, finish it first.',{handover:true});
  s.event('supervisor-idle',w.role,'requested',{worker_id:w.id,generation:w.generation,message:mail.id});
}

export function idleAlreadyAsked(s: Store, w: Row): boolean {
  return !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='supervisor-idle' AND entity_id=? AND action='requested' AND json_extract(detail,'$.worker_id')=? AND json_extract(detail,'$.generation')=?", s.ws,w.role,w.id,w.generation);
}
