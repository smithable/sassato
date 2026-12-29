// T2426: `supervise status` per supervised role, read from sassato and process information only.
import type { Row, Store } from './storage.js';
import { sessions, sessionState } from './coordination.js';
import { workspaceSettings } from './workspace-settings.js';
import { blockedRole } from './supervisor-successor.js';
import { openStart, START } from './supervisor-start.js';

export function roleStatus(s: Store, logPath: string): Row[] {
  return s.snapshot(() => {
    const settings = workspaceSettings(s), running = sessions(s);
    // T6711: the newest heartbeat of every role in one reading: the role stands in the text of the event, where no index finds it.
    const beats = new Map(s.all("SELECT json_extract(detail,'$.role') AS role,max(id) AS id,created_at FROM events WHERE workspace_id=? AND entity='session' AND action='heartbeat' GROUP BY 1", s.ws).map((b) => [b.role, b.created_at]));
    return (settings.supervised_roles ?? []).map((role) => {
      const worker = s.get('SELECT id,generation,state FROM managed_workers WHERE workspace_id=? AND role=?', s.ws, role);
      const session = running.find((r) => r.role === role);
      const act = s.get("SELECT entity,action,created_at,detail FROM events WHERE workspace_id=? AND entity IN ('supervisor-start','supervisor-replace','supervisor') AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
      const outcome = s.get("SELECT action,created_at,json_extract(detail,'$.reason') AS reason FROM events_all WHERE workspace_id=? AND entity=? AND entity_id=? AND action IN ('started','refused') ORDER BY id DESC LIMIT 1", s.ws, START, role);
      return {
        role,
        generation: worker ? { number: worker.generation, state: worker.state } : null,
        process: session ? { pid: session.pid ?? null, state: sessionState(session) } : null,
        last_heartbeat: beats.get(role) ?? null,
        last_action: act ? { what: `${act.entity} ${act.action}`, at: act.created_at } : null,
        last_start_outcome: outcome ? { action: outcome.action, at: outcome.created_at, reason: outcome.reason } : null,
        start_asked: !!openStart(s, role),
        blocked: blockedRole(s, role),
        enrolled_for_real: !!settings.real_roles?.includes(role),
        log: logPath,
      };
    });
  });
}
