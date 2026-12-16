import { type Store } from './storage.js';
import { check, id, integer, name, text } from './errors.js';
import { workspaceSettings } from './workspace-settings.js';

/** Use explicit workspace routing; never infer priority from a person's name. */
export function humanRole(s: Store, requested?: string, choice = '--for NAME'): string {
  if (requested !== undefined) {
    const role = name(requested);
    check(s.role(role).kind === 'human', 'Decision recipient must be a human role', 3);
    return role;
  }
  const humans = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human' ORDER BY name", s.ws);
  const configured=workspaceSettings(s).default_human;
  if(configured!==null) {check(humans.some(r=>r.name===configured),'Configured default human is unavailable; ask a human to update workspace settings',3);return configured;}
  if (humans.length === 1) return humans[0].name;
  if (s.actor && humans.some(r => r.name === s.actor)) return s.actor;
  check(humans.length, 'This workspace needs a human role', 3);
  check(false, `Several human roles are available; choose one with ${choice}`, 2);
}

/**
 * A WIP or checkpoint that says it waits on a human, with no question recorded, hides the wait
 * from the human's queue (T1085). One warning line per field that does; a field that names a
 * question (H12) or points to the humans command is taken as recorded. Never a refusal.
 */
export function humanWaits(s: Store, fields: Record<string, string | undefined>): string[] {
  const humans: string[] = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human' ORDER BY name", s.ws).map(r => r.name);
  const warnings: string[] = [];
  for (const [flag, value] of Object.entries(fields)) {
    if (!value || /\bH[0-9]+\b|\bhumans --for\b/.test(value)) continue;
    // Within one sentence: the separators between words never cross . ! ? ; or a line break.
    const who = humans.find(human => new RegExp(`\\b(?:waiting on|waits on|wait(?:ing)? for)[^\\w'.!?;\\n-]+(?:[\\w'-]+[^\\w'.!?;\\n-]+){0,3}?${human.replace(/[^a-z0-9]/gi, c => `\\${c}`)}(?![\\w-])`, 'i').test(value));
    if (who) warnings.push(`--${flag} names a wait on ${who} with no question recorded: ask it with sas ask-human (--new when it has no task) and point to sas humans --for ${who}`);
  }
  return warnings;
}

/** Explicit agent projection. A human role used by a relay is still a human view. */
export function questionNextSteps(s: Store, question: number, asker?: string) {
  if (!s.actor || (asker !== undefined && s.actor !== asker)) return {};
  const actor = s.role(s.actor);
  if (actor.kind !== 'agent' || actor.viewer) return {};
  const row = s.get(
    'SELECT n.next_steps,n.version FROM question_next_steps n JOIN questions q ON q.id=n.question_id WHERE q.workspace_id=? AND q.id=?',
    s.ws, question,
  );
  return { next_steps: row?.next_steps ?? null, next_steps_version: row?.version ?? 0 };
}

export function checkQuestionNextSteps(s: Store, actor: string, value: string): void {
  check(s.workRole(actor).kind === 'agent', 'Only an agent asker can keep question next steps', 3);
  if (value !== '') text(value, 'question next steps', 5000);
}

/** Update only the separate plan, without touching the question, task or answer. */
export function updateQuestionNextSteps(s: Store, ref: string, value: string, expect: number | string) {
  const actor = s.requireActor();
  checkQuestionNextSteps(s, actor, value);
  const number = id(ref, 'H');
  const expected = integer(expect, 'next steps version');
  return s.tx(() => {
    const question = s.get('SELECT asked_by FROM questions WHERE workspace_id=? AND id=?', s.ws, number);
    check(question, 'Question not found in this workspace', 3);
    check(question.asked_by === actor, 'Only the question’s asker can update its next steps', 3);
    const previous = questionNextSteps(s, number);
    check(previous.next_steps_version === expected,
      `Next steps are at version ${previous.next_steps_version}; read ${ref} and retry with that version`, 4);
    const version = expected + 1;
    const steps = value === '' ? null : value;
    s.run(`INSERT INTO question_next_steps(question_id,next_steps,version) VALUES(?,?,?)
      ON CONFLICT(question_id) DO UPDATE SET next_steps=excluded.next_steps,version=excluded.version`, number, steps, version);
    // Keep an audit record of the update without putting the private text into history or search.
    s.event('question-next-steps', ref, 'updated', { version });
    return { id: ref, next_steps: steps, next_steps_version: version };
  });
}
