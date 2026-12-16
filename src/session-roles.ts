import { check } from './errors.js';
import { ownRole } from './said.js';
import { type Row, type Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

// T3822: which session had which role on one day, for a local count of tokens per role. Session ids, role names and times only.
/** 'session-roles --day DATE': a finished day in the machine's time zone; a hold that crosses its edge is cut there. */
export function sessionRoles(s: Store, day: string, now = new Date()): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor();
    check(s.role(reader).viewer !== 1 && (workspaceSettings(s).session_role_readers ?? []).includes(reader), 'The session ids are read only by an agent role a human named with workspace set --session-role-readers', 3);
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day), first = parts ? new Date(+parts[1]!, +parts[2]! - 1, +parts[3]!) : undefined;
    check(!!first && first.getFullYear() === +parts![1]! && first.getMonth() === +parts![2]! - 1 && first.getDate() === +parts![3]!, 'Use --day with a date, such as 2026-11-22', 2);
    const end = new Date(first!.getFullYear(), first!.getMonth(), first!.getDate() + 1);
    check(end <= now, `${day} is not over yet`, 2);
    const from = first!.toISOString(), to = end.toISOString();
    const rows = s.all('SELECT role,external_id,started_at,ended_at FROM sessions WHERE workspace_id=? AND started_at<? AND (ended_at IS NULL OR ended_at>?) ORDER BY role,started_at,id', s.ws, to, from);
    const named = rows.filter(r => r.external_id);
    return { day, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, from, to, without_id: rows.length - named.length,
      sessions: named.map(r => ({ session: r.external_id, role: r.role, from: r.started_at > from ? r.started_at : from, to: r.ended_at && r.ended_at < to ? r.ended_at : to })) };
  });
}
