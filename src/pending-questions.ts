// What waits on one human, for a local page that a viewer role reads (T3787).
import { createHash } from 'node:crypto';
import { type Store, type Row } from './storage.js';
import { check } from './errors.js';
import { shellCommands } from './relay-approval.js';
import { ownRole } from './said.js';
import { shown } from './said-replies.js';
import { humanQueue } from './tasks.js';
import { workspaceSettings } from './workspace-settings.js';

/** How many commands a yes may approve. This page gives no command's words, so it must not hide that there are some (T6226). */
const commandCount = (command: string | null): number => { let unread = 0; const read = command === null ? 0 : shellCommands(command, () => { unread++; }).length; return read + unread; };

function questionCard(row: Row, human: string, commands: boolean): Row {
  const title = shown(row.title), question = shown(row.question), options = (row.options as string[]).map(shown), recommendation = row.recommendation === null ? null : shown(row.recommendation), command = commands && row.command ? shown(row.command) : null;
  const withheld = [question, ...options, ...(recommendation ? [recommendation] : []), ...(command ? [command] : [])].some((each) => each.withheld);
  return {
    id: row.id, task_id: row.task_id, title: title.text, withheld,
    question: withheld ? null : question.text, options: withheld ? [] : options.map((each) => each.text), recommendation: withheld ? null : recommendation?.text ?? null,
    // Recorded as asked by the human themself, as an import of old questions does: nobody waits for it.
    asked_by_self: row.asked_by === human,
    ...(commands ? { asked_by: row.asked_by, command: withheld ? null : command?.text ?? null } : { commands: commandCount(row.command) }),
  };
}

/** Names a question exactly as the server's page showed it to this human, so that an answer to other words is refused. */
const shownMark = (s: Store, human: string, card: Row): string => createHash('sha256')
  .update(JSON.stringify([s.workspace, human, card.id, card.task_id, card.title, card.asked_by, card.question, card.options, card.recommendation, card.command, card.rule])).digest('base64url');

/** `rule`: it decides a rule proposal, whose task any answer closes (tasks.ts). */
const answerCard = (s: Store, row: Row, human: string): Row => { const card = { ...questionCard(row, human, true), rule: !!s.get('SELECT 1 FROM rule_proposals WHERE workspace_id=? AND question_id=?', s.ws, Number(String(row.id).slice(1))) }; return { ...card, shown: shownMark(s, human, card) }; };

/** One pending question of this human, as the server's page shows it now. */
export function questionFor(s: Store, human: string, ref: string): Row | undefined {
  const row = humanQueue(s, { forRole: human }).find((each) => each.kind === 'question' && each.id === ref);
  return row && answerCard(s, row, human);
}

export function questionsFor(s: Store, human: string): Row[] {
  return humanQueue(s, { forRole: human }).filter((row) => row.kind === 'question').map((row) => questionCard(row, human, false));
}

/** Match the Tasks page's work-only visibility. Expose just the title and ID of a human's work. */
export function questionQueueFor(s: Store, human: string, commands = false): Row[] {
  return humanQueue(s, { forRole: human, workTasksOnly: true }).map((row) => row.kind === 'question'
    ? { kind: 'question', ...(commands ? answerCard(s, row, human) : questionCard(row, human, false)) }
    : { kind: 'task', id: row.id, title: shown(row.title).text });
}

/** 'pending-questions --for HUMAN': that human's pending questions, highest task priority first. Only a viewer role that a
 * human named for this very human reads it, and the refusal is the same whether the human exists or not. No task of theirs,
 * no answer, no asker and no command's words are in it, only how many a yes may approve; a question with a text that may hold a secret comes without its words. */
export function pendingQuestions(s: Store, human: string, includeTasks = false): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor(), settings = workspaceSettings(s), grants = settings.question_viewers ?? {};
    check(s.role(reader).viewer === 1 && Object.hasOwn(grants, reader) && grants[reader].includes(human), 'These questions are read only by a viewer role a human named for this person with workspace set --question-viewers', 3);
    const line = settings.answer_line;
    return { for: human, ...(line === undefined ? {} : { answer_line: line }),
      ...(includeTasks ? { items: questionQueueFor(s, human) } : { questions: questionsFor(s, human) }) };
  });
}

export function renderPendingQuestions(result: Row): string {
  const items = (result.items ?? result.questions) as Row[];
  return items.length
    ? items.map((q) => q.kind === 'task' ? `${q.id} ${q.title ?? '(title withheld)'}`
      : `${q.id} ${q.task_id} ${q.title ?? '(title withheld)'}\n${q.question ?? '(withheld: it may hold a secret)'}${(q.options as string[]).map((o, i) => `\n  ${i + 1}. ${o}`).join('')}${q.recommendation === null ? '' : `\n  Recommended: ${q.recommendation}`}${q.commands ? `\n  Commands a yes may approve, not shown here: ${q.commands}. Read them first: sassato show ${q.id}` : ''}`).join('\n\n')
    : `No ${result.items ? 'question or task' : 'question'} waits on ${result.for}.`;
}
