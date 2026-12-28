// What waits on one human, for a local page that a viewer role reads (T3787).
import { type Store, type Row } from './storage.js';
import { check } from './errors.js';
import { shellCommands } from './relay-approval.js';
import { ownRole } from './said.js';
import { shown } from './said-replies.js';
import { humanQueue } from './tasks.js';
import { workspaceSettings } from './workspace-settings.js';

/** How many commands a yes may approve. This page gives no command's words, so it must not hide that there are some (T6226). */
const commandCount = (command: string | null): number => { let unread = 0; const read = command === null ? 0 : shellCommands(command, () => { unread++; }).length; return read + unread; };

/** Also what a signed-in human answers in the web app, there with the command a question asks about. */
export function questionsFor(s: Store, human: string, commands = false): Row[] {
  return humanQueue(s, { forRole: human }).filter((row) => row.kind === 'question').map((row): Row => {
    const title = shown(row.title), question = shown(row.question), options = (row.options as string[]).map(shown), recommendation = row.recommendation === null ? null : shown(row.recommendation), command = commands && row.command ? shown(row.command) : null;
    const withheld = [question, ...options, ...(recommendation ? [recommendation] : []), ...(command ? [command] : [])].some((each) => each.withheld);
    return {
      id: row.id, task_id: row.task_id, title: title.text, withheld,
      question: withheld ? null : question.text, options: withheld ? [] : options.map((each) => each.text), recommendation: withheld ? null : recommendation?.text ?? null,
      // Recorded as asked by the human themself, as an import of old questions does: nobody waits for it.
      asked_by_self: row.asked_by === human,
      ...(commands ? { asked_by: row.asked_by, command: withheld ? null : command?.text ?? null } : { commands: commandCount(row.command) }),
    };
  });
}

/** 'pending-questions --for HUMAN': that human's pending questions, highest task priority first. Only a viewer role that a
 * human named for this very human reads it, and the refusal is the same whether the human exists or not. No task of theirs,
 * no answer, no asker and no command's words are in it, only how many a yes may approve; a question with a text that may hold a secret comes without its words. */
export function pendingQuestions(s: Store, human: string): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor(), grants = workspaceSettings(s).question_viewers ?? {};
    check(s.role(reader).viewer === 1 && Object.hasOwn(grants, reader) && grants[reader].includes(human), 'These questions are read only by a viewer role a human named for this person with workspace set --question-viewers', 3);
    const questions = questionsFor(s, human), line = workspaceSettings(s).answer_line;
    return { for: human, ...(line === undefined ? {} : { answer_line: line }), questions };
  });
}

export const renderPendingQuestions = (result: Row): string => (result.questions as Row[]).length
  ? (result.questions as Row[]).map((q) => `${q.id} ${q.task_id} ${q.title ?? '(title withheld)'}\n${q.question ?? '(withheld: it may hold a secret)'}${(q.options as string[]).map((o, i) => `\n  ${i + 1}. ${o}`).join('')}${q.recommendation === null ? '' : `\n  Recommended: ${q.recommendation}`}${q.commands ? `\n  Commands a yes may approve, not shown here: ${q.commands}. Read them first: sassato show ${q.id}` : ''}`).join('\n\n')
  : `No question waits on ${result.for}.`;
