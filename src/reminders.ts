import { assertWorkAllowed } from './control.js';
import { check, id, integer, text } from './errors.js';
import { strictInstant } from './instant.js';
import type { Row, Store } from './storage.js';

function ownRole(s: Store): string {
  const role = s.requireActor();
  s.workRole(role);
  check(!s.relay, 'Reminders belong to the requesting role', 3);
  return role;
}

function view(row: Row): Row {
  const { workspace_id: _workspace, ...result } = row;
  return { ...result, id: `N${row.id}` };
}

export function addReminder(s: Store, instant: string, input: string, clock = Date.now): Row {
  const role = ownRole(s);
  const due = strictInstant(instant, '--at');
  check(due.length === 24, '--at needs a four-digit UTC year');
  const body = text(input, 'Reminder text', 1500);
  check(!/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(body), 'Reminder text contains control or direction characters');
  return s.tx(() => {
    assertWorkAllowed(s, role);
    const at = new Date(clock()).toISOString();
    check(due > at, '--at must be in the future', 4);
    const result = s.run('INSERT INTO reminders(workspace_id,role,body,due_at,created_at) VALUES(?,?,?,?,?)', s.ws, role, body, due, at);
    const reminder = `N${result.lastInsertRowid}`;
    s.event('reminder', role, 'added', { reminder, due_at: due }, at);
    return readReminder(s, reminder);
  });
}

export function readReminder(s: Store, reminder: string): Row {
  const role = ownRole(s);
  const row = s.get('SELECT * FROM reminders WHERE workspace_id=? AND role=? AND id=?', s.ws, role, id(reminder, 'N'));
  check(row, `Reminder ${reminder} is not yours in this workspace`, 3);
  return view(row);
}

export function listReminders(s: Store, limit?: number): Row[] {
  return s.all(`SELECT * FROM reminders WHERE workspace_id=? AND role=?
    AND state='pending' ORDER BY due_at,id LIMIT ?`, s.ws, ownRole(s), integer(limit ?? 20, 'limit', 1, 100)).map(view);
}

export function cancelReminder(s: Store, reminder: string): Row {
  return s.tx(() => {
    const row = readReminder(s, reminder);
    check(row.state === 'pending', `Reminder ${reminder} is already ${row.state}`, 4);
    const at = new Date().toISOString();
    s.run("UPDATE reminders SET state='cancelled',settled_at=? WHERE workspace_id=? AND role=? AND id=?", at, s.ws, row.role, id(reminder, 'N'));
    s.event('reminder', row.role, 'cancelled', { reminder }, at);
    return { ...row, state: 'cancelled', settled_at: at };
  });
}

// The owning wake loop alone issues reminders. A role without a live waiter keeps
// its reminders pending across restarts. Only identifiers enter the workspace audit.
export function tickReminders(s: Store, wall: number): void {
  const role = ownRole(s), at = new Date(wall).toISOString();
  const due = `FROM reminders WHERE workspace_id=? AND role=? AND state='pending' AND due_at<=?`;
  if (!s.get(`SELECT 1 ${due} LIMIT 1`, s.ws, role, at)) return;
  s.tx(() => {
    if (s.get('SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL', s.ws, role)) return;
    for (const row of s.all(`SELECT id,due_at ${due} ORDER BY due_at,id LIMIT 100`, s.ws, role, at)) {
      s.run("UPDATE reminders SET state='issued',settled_at=? WHERE workspace_id=? AND role=? AND id=?", at, s.ws, role, row.id);
      s.event('reminder', role, 'due', { reminder: `N${row.id}`, due_at: row.due_at, watcher: true }, at);
    }
  });
}
