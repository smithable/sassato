import { check, integer, now, safe } from './errors.js';
import { type Row, type Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

const DAY = 24 * 60 * 60 * 1000;

function approvalRows(s: Store, reference: string): Row[] {
  if (/^#?[1-9][0-9]{0,11}$/.test(reference)) {
    return s.all('SELECT * FROM said WHERE workspace_id=? AND id=?', s.ws, Number(reference.replace(/^#/, '')));
  }
  const parsed = /^([HF])([1-9][0-9]{0,11})$/.exec(reference);
  check(parsed, 'Use --approved-by-human with a said entry number or a linked H/F reference');
  const [, kind, number] = parsed;
  // An answer or fact is a lookup only. The underlying hook entry gives the attestation.
  return s.all(`SELECT said.* FROM said JOIN said_links l ON l.said_id=said.id AND l.workspace_id=said.workspace_id
    WHERE l.workspace_id=? AND l.ref=? AND ${kind === 'H'
      ? "l.kind='question' AND EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=l.workspace_id AND q.id=? AND q.status='answered' AND q.answered_by=said.human)"
      : "l.kind='fact' AND EXISTS (SELECT 1 FROM facts f WHERE f.workspace_id=l.workspace_id AND f.id=? AND f.version=l.fact_version)"}`, s.ws, reference, Number(number));
}

/** Reserve the attestation before running a command, even when the command performs I/O outside SQLite. */
export function beginRelayAction(s: Store, reference: string, command: string[], session: string | undefined): number {
  const approval = s.tx(() => {
    const human = s.requireHuman(true), relay = s.relay;
    check(relay && relay === session, 'Only a named relay in its own session may use a recorded approval', 3);
    const role = s.role(relay);
    check(role.kind === 'agent' && !role.viewer
      && (workspaceSettings(s).human_relays[human] ?? []).includes(relay), 'Only a named relay in its own session may use a recorded approval', 3);
    const at = now(), invoked = Date.parse(at);
    const fresh = (date: string): boolean => {
      const age = invoked - Date.parse(date);
      return age >= 0 && age <= DAY;
    };
    const entries = approvalRows(s, reference).filter(entry => entry.human === human && entry.relayed_by === relay
      && entry.from_hook === 1 && entry.removed_at === null && fresh(entry.said_at) && fresh(entry.recorded_at));
    check(entries.length, 'Approval must be a recent, unremoved chat-hook entry for this human and relay', 3);
    check(entries.length === 1, 'The reference matches several approval entries; give the exact said entry number', 3);
    const entry = entries[0];
    check(!s.get('SELECT 1 FROM relay_actions WHERE entry=?', entry.id), `Said entry #${entry.id} has already been used for an action`, 4);
    safe(command);
    s.run('INSERT INTO relay_actions(entry,workspace_id,human,relay,command,invoked_at) VALUES(?,?,?,?,?,?)', entry.id, s.ws, human, relay, JSON.stringify(command), at);
    return { workspace: s.ws, human, relay, entry: Number(entry.id), words: String(entry.text) };
  });
  s.relayApproval = approval;
  return approval.entry;
}

export function endRelayAction(s: Store, entry: number, status: number): void {
  s.run('UPDATE relay_actions SET finished_at=?,exit_code=? WHERE entry=?', now(), status, entry);
}

export function relayActions(s: Store, limit = 50): Row[] {
  const human = s.requireHuman();
  return s.all(`SELECT a.entry,a.relay,a.command,a.invoked_at,a.finished_at,a.exit_code,said.text AS words
    FROM relay_actions a JOIN said ON said.id=a.entry WHERE a.workspace_id=? AND a.human=?
    ORDER BY a.invoked_at DESC,a.entry DESC LIMIT ?`, s.ws, human, integer(limit, 'limit', 1, 1000))
    .map(row => ({ ...row, command: ['sassato', ...JSON.parse(row.command)] }));
}

export function renderRelayActions(rows: Row[]): string {
  if (!rows.length) return 'No relayed actions.';
  return rows.map(row => `${row.invoked_at} · ${row.relay} · #${row.entry} · ${row.finished_at === null ? 'outcome unrecorded' : `exit ${row.exit_code}`}\n`
    + `  Command ${JSON.stringify(row.command)}\n  Words ${JSON.stringify(row.words)}`).join('\n');
}
