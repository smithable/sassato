import type { Store } from './storage.js';
import { getNotificationProgress } from './notification-progress.js';
import { roleNudged, workspaceSettings } from './workspace-settings.js';

const MINUTE = 60_000;
/** How long after a wake ended a role may work before it is told it has no waiter. */
export const WAITER_GAP = 10 * MINUTE;
/** What is not the role at work: the waiters', watchers' and hooks' own records, and what only starts or ends a session. */
const WORK = `entity NOT IN ('session','waiter','nudge','stall','escalation','supervisor','check','report','supervisor-ping','wake-enrollment','wake-delivery','watch-dispatch','stop')
  AND NOT (entity='message' AND action IN ('read','done')) AND NOT (entity='task' AND action='renewed')`;

export const lastEvent = (s: Store): number => Number(s.get('SELECT coalesce(max(id),0) AS id FROM events')!.id);

/**
 * Told to a role whose wake ended and that has worked on without arming another (T1958). No waiter is there to
 * carry it, so it rides the role's own write: the line is returned when the command that began after event `mark`
 * wrote something, once in each nudge interval, and never for a role that is stopped, not nudged or watched.
 */
export function waiterGap(s: Store, mark: number, now = Date.now()): string | undefined {
  const actor = s.actor;
  if (!actor || s.role(actor).kind === 'human') return;
  if (!s.get(`SELECT 1 FROM events WHERE id>? AND workspace_id=? AND actor=? AND ${WORK} LIMIT 1`, mark, s.ws, actor)) return;
  const settings = workspaceSettings(s);
  if (!settings.nudge_minutes || !roleNudged(settings, actor)) return;
  const own = (where: string) => s.get(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity_id=? AND ${where} ORDER BY id DESC LIMIT 1`, s.ws, actor);
  const ended = own("entity='waiter' AND action IN ('armed','ended')");
  if (ended?.action !== 'ended' || JSON.parse(ended.detail).reason === 'stop' || now - Date.parse(ended.created_at) < WAITER_GAP) return;
  if (s.get('SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL', s.ws, actor)) return;
  // A launcher that does the role's waiting arms no waiter.
  if (own("entity='wake-enrollment'")?.action === 'opened') return;
  const told = own("entity='waiter' AND action='missed'");
  if (told && told.id > ended.id && now - Date.parse(told.created_at) < settings.nudge_minutes * MINUTE) return;
  const progress = getNotificationProgress(s);
  if (!progress) return;
  const armed = own("entity='waiter' AND action='armed'");
  const idle: unknown = armed ? JSON.parse(armed.detail).idle_minutes : null;
  s.tx(() => s.event('waiter', actor, 'missed', { ended: `E${ended.id}` }));
  return `sassato: you have had no waiter for ${Math.floor((now - Date.parse(ended.created_at)) / MINUTE)} minutes, so nothing wakes you. Start one now as a background task: sassato wake --since ${progress.cursor}${typeof idle === 'number' ? ` --idle-minutes ${idle}` : ''} --as ${actor} --workspace ${s.workspace}`;
}
