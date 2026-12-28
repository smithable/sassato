import { check } from './errors.js';
import { isKind } from './kinds.js';
import type { Row, Store } from './storage.js';

// T3803: whether a mail asks its reader for a formal review: of a pull request or a head, now. Judged a sentence at a time, and
// narrow on purpose: a request it misses meets review's own refusal, a mail it stops wrongly costs the sender a round.
const ROUND = String.raw`(?:(?:one|own|final|last|delta|fresh|new|next|short|full|sensitive|independent|formal) )*`;
const READ = String.raw`${ROUND}(?:re-?)?(?:read|review)\b`;
const ASKS = [
  new RegExp(String.raw`\bfor (?:your|another|one more) ${READ}`, 'i'),
  new RegExp(String.raw`\bneeds (?:your|another|one more) ${READ}`, 'i'),
  new RegExp(String.raw`\bplease,? (?:(?:also|now) )*(?:re-?)?(?:read|review)\b`, 'i'),
  new RegExp(String.raw`\b(?:please|(?:can|could|would) you) (?:take|do|give) (?:it |this )?(?:the|a|your|another|one more) ${READ}`, 'i'),
  new RegExp(String.raw`\b${READ}(?: [\w#-]+){0,2},? please\b`, 'i'),
];
// What is read: a pull request or a head. "Please read the note" asks for no review.
const SUBJECT = /#\d+|\b(?:pull request|PR) #?\d+|\bhead\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
// A verdict is the answer to a review, and a mail that tells its holder to submit has named the step itself.
const ANSWER = /\bAPPROVED?\b|\bREJECTED\b|\bchanges requested\b/, SUBMITS = /\bsubmit (?:it|this|T\d+)\b/i;
// Not a review of a task: a design before its code, a draft with no pull request, a build before an install, a note. Nor one asked for later.
const OTHER = /\bpre-?(?:code|build)\b|\bdesign (?:note|read|review)\b|\bdecision\b|\bbefore I (?:build|install)\b|\binstalled build\b|\b(?:read|review) (?:my|the|its|your|this) (?:\w+ )?(?:plan|note|comment|mail|task)s?\b/i, DRAFT = /\bdocs\/design\b|\bdraft\b/i, PULL = /#\d+|\bPR \d+/;
const LATER = /\b(?:when|once) (?:it|its|the|a)\b[^.;]*\b(?:comes?|is (?:up|open|pushed)|arrives?)\b/i, UNLESS = /\b(?:if|when|until|unless|before|after|not|never|without|makes|would|asked)\b[^.;:]{0,60}$/i;

// A list of pull requests to read is a round of reads, not the review of one task.
const MANY = /(?:(?<![\w.])#?\d{3,5}\b.*){4}/;

/** The sentence that asks for a review, or null. */
export function reviewRequest(text: string): string | null {
  if (!SUBJECT.test(text) || ANSWER.test(text.slice(0, 300)) || SUBMITS.test(text)) return null;
  for (const sentence of text.split(/(?<=[.;!?])\s+|\n+/)) for (const ask of ASKS) {
    const m = ask.exec(sentence);
    if (m && !UNLESS.test(sentence.slice(0, m.index)) && !OTHER.test(sentence) && !(DRAFT.test(sentence) && !PULL.test(sentence)) && !LATER.test(sentence) && !MANY.test(sentence)) return sentence.trim();
  }
  return null;
}

const named = (text: string): string[] => [...new Set((text.match(/\bT[1-9]\d*\b/g) ?? []))];
/** The tasks a request is about: those its sentence names, else the mail's --re task, else the only one of the mail when it opens with it. */
export function requestedTasks(text: string, sentence: string, re?: string): string[] {
  const own = named(sentence);
  if (own.length) return own;
  if (re) return [re];
  const first = named(text.slice(0, 40));
  return first.length === 1 && named(text).length === 1 ? first : [];
}

const ACTIVE = ['open', 'doing', 'blocked'];
export interface ReviewMail { text: string; re?: string; recipients: string[] | 'all'; flagged: boolean; ledgerRead: boolean }
/**
 * T3803: a mail that asks for the review of a task that is not up for review is not sent: the verdict would be refused after the
 * read was done. Asked only of urgent mail and mail that needs a reply, from an agent to another agent. Returns the text to send:
 * with ledgerRead it ends with how the read of work from outside is recorded.
 */
export function guardReviewRequest(s: Store, mail: ReviewMail): string {
  const sender = s.requireActor(), sentence = reviewRequest(mail.text);
  const wanted = mail.ledgerRead && !sentence ? (mail.re ? [mail.re] : named(mail.text)) : sentence ? requestedTasks(mail.text, sentence, mail.re) : [];
  const tasks: Row[] = [];
  for (const id of wanted) try { const task = s.task(id); if (task.kind === 'work') tasks.push(task); } catch { /* a number that is no task here */ }
  if (mail.ledgerRead) {
    const held = tasks.find((task) => task.status === 'review' || (task.owner && ACTIVE.includes(String(task.status))));
    check(!held, `--ledger-read is for work from outside that no session here submits; T${held?.id} is ${held?.status}, held by ${held?.owner}. ${held?.status === 'review' ? 'It is up for review: send the mail without it.' : held?.status === 'blocked' ? `Its holder submits it once its blocker is resolved (sassato blockers --task T${held.id}).` : 'Its holder submits it.'}`, 4);
    return `${mail.text}\n\nThis read is for the merge ledger only: record it with read-record.sh. ${tasks.length ? `${tasks.map((task) => `T${task.id}`).join(', ')} is not up for review here, so` : 'No task is up for review here, so'} there is no verdict to give with sassato review.`;
  }
  if (!mail.flagged || s.acts(sender) || tasks.some((task) => task.status === 'review')) return mail.text;
  const task = tasks.find((row) => ACTIVE.includes(String(row.status)));
  if (!task) return mail.text;
  // To all: every agent the mail would go to.
  const readers = (mail.recipients === 'all' ? s.all("SELECT name FROM roles WHERE workspace_id=? AND kind<>'human' AND viewer=0", s.ws).map((row) => String(row.name)) : mail.recipients)
    .filter((role) => role !== sender && role !== task.owner && (isKind(role) || s.role(role).kind !== 'human'));
  if (!readers.length) return mail.text;
  const id = `T${task.id}`, submit = `sassato submit ${id} "summary" --reviewer ${mail.recipients === 'all' ? 'ROLE' : readers[0]}`;
  const holder = task.owner === sender ? 'you' : task.owner;
  const step = task.status === 'doing' ? (holder === 'you' ? `Submit it first: ${submit}` : `Its holder ${holder} submits it first: ${submit}`)
    : task.status === 'blocked' ? `First its blocker is resolved (sassato blockers --task ${id}); then ${holder === 'you' ? 'you take it and submit' : holder ? `its holder ${holder} takes it and submits` : 'the session that does the work takes it and submits'} it: sassato take ${id}, then ${submit}`
    : `${holder ? `It belongs to ${holder}, who takes it and submits it first` : 'Nobody holds it: the session that does the work takes it first and submits it'}: sassato take ${id}, then ${submit}`;
  check(false, [
    `Not sent: this asks for a review of ${id}, which is ${task.status}${holder ? `, held by ${holder}` : ''}, not up for review; the verdict would be refused after the read was done.`,
    `  ${step}`,
    '  The submission wakes the reviewer by itself.',
    ...(task.owner ? [] : ["For work from outside that no session here submits (another computer, a person's own pull request), repeat this with --ledger-read: the mail then tells the reader to record the read with read-record.sh only."]),
    `Read as the request: "${sentence!.replace(/[\s\x00-\x1f\x7f]+/g, ' ').slice(0, 160)}". A mail that asks for no review is sent with that sentence in other words, or as ordinary mail.`,
  ].join('\n'), 4);
  return mail.text;
}
