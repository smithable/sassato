// T2524: one list for the daily read of what went wrong: what sessions reported (sas issue, feedback tasks) and what
// sassato saw by itself. The same thing is counted once, newest first, each with its task. One line each, never a mail's text.
import type { Store } from './storage.js';
import { check } from './errors.js';
import { workspaceSettings } from './workspace-settings.js';

export interface Issue { source: string; role: string | null; task: string | null; line: string; count: number; last: string }
const one = (v: unknown, n = 160): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const tid = (n: unknown): string | null => (n === null || n === undefined ? null : `T${n}`);
const HOUR = 3_600_000;

/** The instant a calendar day begins in an IANA zone. */
function dayStart(day: string, zone: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(guess));
  const got = (k: string) => Number(parts.find(p => p.type === k)!.value);
  return new Date(guess - (Date.UTC(got('year'), got('month') - 1, got('day'), got('hour'), got('minute')) - guess));
}

/** --since DATE is that day's start in the workspace's zone (import_timezone); a full timestamp is taken as given. */
export function listIssues(s: Store, sinceDate: string): { since: string; items: Issue[] } {
  const since = /^\d{4}-\d{2}-\d{2}$/.test(sinceDate) ? dayStart(sinceDate, workspaceSettings(s).import_timezone) : new Date(sinceDate);
  check(!Number.isNaN(since.getTime()), 'Use --since with a date such as 2026-12-07');
  const from = since.toISOString(), items = new Map<string, Issue>();
  const add = (key: string, i: Omit<Issue, 'count'>): void => {
    const old = items.get(key);
    if (old) { old.count += 1; if (i.last > old.last) old.last = i.last; } else items.set(key, { ...i, count: 1 });
  };
  for (const r of s.all("SELECT id,title,creator,created_at FROM tasks WHERE workspace_id=? AND title LIKE 'Feedback (%' AND created_at>=?", s.ws, from))
    add(`reported:${r.id}`, { source: 'reported', role: r.creator, task: tid(r.id), line: one(r.title), last: r.created_at });
  for (const r of s.all('SELECT role,verb,code,task,reason,created_at FROM refusals WHERE workspace_id=? AND created_at>=?', s.ws, from))
    add(`refused:${r.role}:${r.verb}:${r.code}:${one(r.reason, 60)}`, { source: 'refused', role: r.role, task: r.task, line: `${r.verb} refused (exit ${r.code}): ${one(r.reason, 100)}`, last: r.created_at });
  for (const r of s.all("SELECT entity_id,detail,created_at FROM events WHERE workspace_id=? AND ((entity='idle' AND action='reason') OR (entity='nudge' AND action='no-work')) AND created_at>=?", s.ws, from)) {
    let why = ''; try { why = one(JSON.parse(r.detail).reason, 100); } catch { /* an unreadable detail is still one idle */ }
    add(`idle:${r.entity_id}:${why}`, { source: 'idle', role: r.entity_id, task: null, line: `idle: ${why}`, last: r.created_at });
  }
  for (const r of s.all("SELECT entity_id,action,created_at FROM events WHERE workspace_id=? AND entity='nudge' AND action='escalated' AND created_at>=?", s.ws, from))
    add(`nudge:${r.entity_id}`, { source: 'nudge', role: r.entity_id, task: null, line: 'quiet, nudged and escalated', last: r.created_at });
  for (const r of s.all("SELECT entity_id,action,created_at FROM events WHERE workspace_id=? AND entity='stall' AND entity_id NOT LIKE 'look:%' AND created_at>=?", s.ws, from))
    add(`stall:${r.entity_id}:${r.action}`, { source: 'stall', role: null, task: /^T\d+$/.test(r.entity_id) ? r.entity_id : null, line: `${r.action} (${one(r.entity_id, 60)})`, last: r.created_at });
  for (const r of s.all("SELECT entity_id,action,detail,created_at FROM events WHERE workspace_id=? AND created_at>=? AND ((entity='waiter' AND action='missed') OR (entity='waiter' AND action='ended' AND detail LIKE '%\"reason\":\"error\"%') OR (entity='session' AND action='launcher-exited'))", s.ws, from)) {
    let exit: unknown; try { exit = JSON.parse(r.detail).exit_code; } catch { /* unreadable detail */ }
    if (r.action === 'launcher-exited' && (exit === 0 || exit === null || exit === undefined)) continue;
    const what = r.action === 'missed' ? 'a waiter was missed' : r.action === 'ended' ? 'a waiter ended in error' : `a session's launcher exited (code ${exit})`;
    add(`fail:${r.entity_id}:${what}`, { source: 'failure', role: r.action === 'launcher-exited' ? null : r.entity_id, task: null, line: what, last: r.created_at });
  }
  const at = Date.now();
  // A block that is still open counts whatever its start: it is the longest wait.
  for (const r of s.all("SELECT task_id,kind,waiting_on,created_at,resolved_at FROM blockers WHERE workspace_id=? AND kind!='other' AND (created_at>=? OR resolved_at IS NULL)", s.ws, from)) {
    const hours = Math.round(((r.resolved_at ? Date.parse(r.resolved_at) : at) - Date.parse(r.created_at)) / HOUR);
    if (hours >= 1) add(`block:${r.task_id}:${r.created_at}`, { source: 'block', role: r.waiting_on, task: tid(r.task_id), line: `blocked on ${r.kind} ${r.waiting_on} for ${hours} h${r.resolved_at ? '' : ' (still open)'}`, last: r.created_at });
  }
  return { since: from, items: [...items.values()].sort((a, b) => b.last.localeCompare(a.last)) };
}
export const issueLine = (i: Issue): string => `${i.last.slice(0, 16)}Z  ${i.source}${i.role ? ` ${i.role}` : ''}${i.task ? ` ${i.task}` : ''}: ${i.line}${i.count > 1 ? ` (x${i.count})` : ''}`;
