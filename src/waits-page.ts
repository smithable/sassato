// Why a task is stuck and how long a question has waited, for a local page that a viewer role reads (T5041).
import { check } from './errors.js';
import { ownRole } from './said.js';
import { shown } from './said-replies.js';
import { type Row, type Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

const TASKS = 1000, REASON = 300;
const cut = (value: string) => { const letters = [...value.replace(/\s+/g, ' ').trim()]; return letters.length > REASON ? `${letters.slice(0, REASON - 1).join('')}…` : letters.join(''); };

/** 'waits-page': each blocked task with what it waits for, and since when each question has waited. Only a viewer role a human
 * named reads it. A question in a task's way gives its number and never its words, which are pending-questions' to give; so are
 * the questions' times only those of the people whose questions this viewer may read. The words of a security finding, and any
 * that may hold a secret, are withheld. Nothing is read from mail or from what was said. */
export function waitsPage(s: Store): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor(), settings = workspaceSettings(s);
    check(s.role(reader).viewer === 1 && (settings.waits_viewers ?? []).includes(reader), 'What tasks wait for is read only by a viewer role a human named with workspace set --waits-viewers', 3);
    // Whose questions this viewer may read: a question's blocker is as old as the question, so its time is withheld as well.
    const grants = settings.question_viewers ?? {}, humans = Object.hasOwn(grants, reader) ? grants[reader] : [];
    const blocked = s.all("SELECT id,area FROM tasks WHERE workspace_id=? AND status='blocked' ORDER BY id LIMIT ?", s.ws, TASKS + 1);
    const tasks = blocked.slice(0, TASKS).map((task): Row => {
      const finding = String(task.area ?? '').split(',').includes('security') ||
        Boolean(s.get("SELECT 1 FROM events_all WHERE workspace_id=? AND entity='disclosure' AND entity_id=? AND json_extract(detail,'$.value')='security' LIMIT 1", s.ws, `T${task.id}`));
      const waits = s.all(`SELECT b.kind,b.waiting_on,b.body,b.created_at,(SELECT q.id FROM questions q WHERE q.workspace_id=b.workspace_id AND q.blocker_id=b.id) AS question
        FROM blockers b WHERE b.workspace_id=? AND b.task_id=? AND b.status='open' ORDER BY b.id`, s.ws, task.id).map((b): Row => {
        const role = b.kind === 'agent' || b.kind === 'human', since = b.created_at;
        if (b.question !== null) return { since: humans.includes(b.waiting_on) ? since : null, role: b.waiting_on, question: `H${b.question}`, on: null, reason: null, withheld: false };
        const on = role ? null : shown(b.waiting_on), reason = shown(b.body), withheld = finding || reason.withheld || Boolean(on?.withheld);
        return { since, role: role ? b.waiting_on : null, question: null, on: withheld || !on ? null : cut(on.text!), reason: withheld ? null : cut(reason.text!), withheld };
      });
      const after = s.all("SELECT p.id FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=? AND d.task_id=? AND p.status NOT IN ('done','dropped') ORDER BY p.id", s.ws, task.id).map((p) => `T${p.id}`);
      return { id: `T${task.id}`, waits, after };
    });
    const questions = s.all(`SELECT q.id,q.created_at FROM questions q JOIN blockers b ON b.workspace_id=q.workspace_id AND b.id=q.blocker_id
      WHERE q.workspace_id=? AND q.status='pending' AND b.waiting_on IN (SELECT value FROM json_each(?)) ORDER BY q.id`, s.ws, JSON.stringify(humans)).map((q): Row => ({ id: `H${q.id}`, since: q.created_at }));
    return { tasks, more: blocked.length > TASKS, questions };
  });
}

export const renderWaitsPage = (result: Row): string => [
  ...(result.tasks as Row[]).flatMap((task) => [
    ...(task.waits as Row[]).map((w) => `${task.id}${w.since ? ` since ${w.since}` : ''} waits for ${w.question ? `${w.role} to answer ${w.question}` : w.role ?? w.on ?? 'something else'}${w.withheld ? ' (reason withheld)' : w.reason ? `: ${w.reason}` : ''}`),
    ...((task.after as string[]).length ? [`${task.id} waits for ${(task.after as string[]).join(', ')}`] : []),
  ]),
  ...(result.questions as Row[]).map((q) => `${q.id} since ${q.since}`),
  ...(result.more ? ['More tasks are blocked than are shown'] : []),
].join('\n') || 'No task is blocked.';
