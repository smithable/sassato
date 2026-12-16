import { check, name } from './errors.js';
import { ownRole } from './said.js';
import { type Row, type Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

// T3822: which session had which role on one day, for a local count of tokens per role. Session ids, role names and times only.
/** What a human allowed: one agent role, one day in one time zone, until a time. session_files says that the human also allows
 * that role's local count to read that day's session files: sassato never reads them, it only keeps and gives the answer. */
export interface SessionRoleGrant { role: string; day: string; time_zone: string; until: string; session_files: boolean }
const MOST_DAYS = 7, DAY_MS = 86_400_000;

/** Midnight to midnight of the day in the zone; undefined when the date or the zone does not exist. */
export function dayIn(day: string, zone: string): { from: string; to: string } | undefined {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!parts) return undefined;
  const utc = Date.UTC(+parts[1]!, +parts[2]! - 1, +parts[3]!);
  if (new Date(utc).toISOString().slice(0, 10) !== day) return undefined;
  try {
    const form = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' });
    const local = (time: number) => Date.parse(`${form.format(time).replace(' ', 'T')}Z`);
    const midnight = (wall: number) => { let time = wall; for (let i = 0; i < 3; i++) time += wall - local(time); return local(time) === wall ? time : undefined; };
    const from = midnight(utc), to = midnight(utc + DAY_MS);
    return from === undefined || to === undefined ? undefined : { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  } catch { return undefined; }
}

/** The form of the kept setting, for workspaceSettings. */
export function sessionRoleGrant(s: Store, value: unknown): SessionRoleGrant | undefined {
  if (value === undefined || value === null) return undefined;
  const g = value as SessionRoleGrant, role = s.role(name(g.role));
  check(role.kind !== 'human' && role.viewer !== 1, 'session_role_grant names an agent role that is no viewer');
  check(typeof g.day === 'string' && typeof g.time_zone === 'string' && dayIn(g.day, g.time_zone), 'session_role_grant names a date and a time zone, such as 2026-11-22 Europe/Helsinki');
  check(typeof g.until === 'string' && !Number.isNaN(Date.parse(g.until)) && typeof g.session_files === 'boolean', 'session_role_grant needs until and session_files');
  return { role: g.role, day: g.day, time_zone: g.time_zone, until: g.until, session_files: g.session_files };
}

/** 'workspace set --session-role-grant "ROLE DAY ZONE DAYS [session-files]"': the grant ends by itself after 1 to 7 days. */
export function parseSessionRoleGrant(text: string, now = new Date()): SessionRoleGrant | undefined {
  if (text === 'none') return undefined;
  const [role, day, zone, days, files, ...rest] = text.trim().split(/\s+/);
  check(role && day && zone && /^[1-7]$/.test(days ?? '') && (files === undefined || files === 'session-files') && !rest.length, `--session-role-grant takes "ROLE DAY ZONE DAYS [session-files]", with DAYS from 1 to ${MOST_DAYS}, or none`, 2);
  return { role: role!, day: day!, time_zone: zone!, until: new Date(now.getTime() + Number(days) * DAY_MS).toISOString(), session_files: files === 'session-files' };
}

/** 'session-roles --day DATE': the granted day, once it is over. A hold that crosses its edge is cut there. */
export function sessionRoles(s: Store, day: string, now = new Date()): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor(), grant = workspaceSettings(s).session_role_grant;
    check(s.role(reader).viewer !== 1 && grant?.role === reader && grant.day === day && now.getTime() < Date.parse(grant.until),
      'The session ids of a day are read only by the agent role a human named for that day with workspace set --session-role-grant, until it ends', 3);
    const { from, to } = dayIn(day, grant!.time_zone)!;
    check(now.toISOString() >= to, `${day} is not over yet`, 2);
    const rows = s.all('SELECT role,external_id,started_at,ended_at FROM sessions WHERE workspace_id=? AND started_at<? AND (ended_at IS NULL OR ended_at>?) ORDER BY role,started_at,id', s.ws, to, from);
    const named = rows.filter(r => r.external_id);
    return { workspace: s.get('SELECT name FROM workspaces WHERE id=?', s.ws)?.name, role: reader, day, time_zone: grant!.time_zone, until: grant!.until, session_files: grant!.session_files, from, to, without_id: rows.length - named.length,
      sessions: named.map(r => ({ session: r.external_id, role: r.role, from: r.started_at > from ? r.started_at : from, to: r.ended_at && r.ended_at < to ? r.ended_at : to })) };
  });
}
