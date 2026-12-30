import { AppError } from './errors.js';
import { isKind, kindsOf } from './kinds.js';
import { placementCheck, takeFindings, type Finding } from './placement.js';
import type { Row, Store } from './storage.js';
import { reachesWorker } from './tasks.js';

// T6525: which tasks a mail asks its reader to take. Narrow on purpose, as review-request.ts: most mail that names an open task only
// speaks of it. A request that is missed meets the take's own refusal; a mail that is held wrongly costs the sender a round.
const TASK = String.raw`(?:the )?(?:task )?(T[1-9]\d*)\b`, SOON = String.raw`(?:(?:now|also|instead|first|next|then|up|on|over|with|in|this|session|here|meanwhile),? )*`;
const ROLE = String.raw`[a-z]+(?:-[a-z]+)*-\d+`;
const ASKS = [
  new RegExp(String.raw`\b(?:take|claim|pick up|start|begin|proceed) ${SOON}${TASK}(?! (?:off|out|away|back|from|or not|(?:is |was )?refused)\b)`, 'gi'),
  // "Next for you: T1", "your next task is T1", "a small task for you while you wait: T1".
  new RegExp(String.raw`\b(?:next|(?:new|work|task|one) for (?:you|${ROLE}))(?: (?:for (?:you|${ROLE})|task|one|now))*(?:,| is|,? [^.:;]{0,60}:|:) ${TASK}`, 'gi'),
  new RegExp(String.raw`\bfor you(?: now| next| meanwhile)?(?::| is) ${TASK}`, 'gi'),
  // "T1 (its subject) is yours", but not yours to place or to close.
  new RegExp(String.raw`\b${TASK}(?: \([^)]{0,200}\))? (?:is (?:now |new and )?(?:yours|(?:next )?for you|your next)(?! (?:as|to (?!take|start|build|do|bring))\b)|needs you)\b`, 'gi'),
];
// "take it", said of the only open task that the mail names or is about.
const IT = /\b(?:please|now|then|and|so|you (?:can|may|could)),? (?:take|claim|pick up|start) (?:it|this|this one|this task|now)\b(?! (?:up with|off|out|away|back|from|easy|that|as|into|over)\b)|^(?:take|claim|pick up|start) (?:it|this|this one|this task)(?= now\b| next\b| if\b| when\b| while\b|[.,;!]|$)/gi;
// Who else takes it, or that nobody should: the words right before the request.
const OTHERS = new RegExp(String.raw`(?:\b(?:not|never|cannot|nor|without|i'll|we'll|will|would|wants?|to|did|(?:if|when|once|before|after|until|unless|since) you|(?:i|we|he|she|they|it|who|whoever|${ROLE})(?: (?:can|could|may|might|should|shall|must))?)|n't|n’t)(?: (?:now|also|then|first))? ?$`, 'i');
// Only the few words before it are read, so a long mail costs no more than its length.
const others = (sentence: string, at: number): boolean => OTHERS.test(sentence.slice(Math.max(0, at - 60), at));
const sentences = (text: string): string[] => text.split(/(?<=[.;!?])\s+|\n+/);

/** The tasks a text asks its reader to take, by number; `it` says that it asks for one without its number ("please take it now"). */
export function takeRequests(text: string): { ids: number[]; it: boolean } {
  const ids = new Set<number>();
  let it = false;
  for (const sentence of sentences(text)) {
    for (const ask of ASKS) for (const m of sentence.matchAll(ask)) if (!others(sentence, m.index)) ids.add(Number(m[1].slice(1)));
    for (const m of sentence.matchAll(IT)) if (!others(sentence, m.index)) it = true;
  }
  return { ids: [...ids], it };
}

const why = (findings: Finding[]): string => [...new Set(findings.filter(f => f.level === 'refuse').map(f => f.text.replace(/\.$/, '')))].join('; ');

/**
 * T6525: a mail that asks one agent to take an open, unowned task is held while that agent's take would be refused, by the take's own
 * questions (placement check --act take); else the refusal comes first when the mail has been read. `named`: the open tasks the mail names
 * or is about. Not asked of a human sender, or for mail to several, to a kind, to a human or a relay, or to yourself.
 */
export function guardTakeRequest(s: Store, text: string, named: Row[], recipients: string[] | 'all', seen: boolean): void {
  if (seen || recipients === 'all' || recipients.length !== 1 || isKind(recipients[0]) || s.acts(s.requireActor())) return;
  const role = recipients[0], open = named.filter(task => task.kind === 'work' && task.status === 'open' && !task.owner && reachesWorker(s, task, recipients));
  if (!open.length) return;
  const { ids, it } = takeRequests(text), asked = open.filter(task => ids.includes(Number(task.id)));
  if (!asked.length && it && open.length === 1) asked.push(open[0]);
  const held = s.snapshot(() => asked.flatMap(task => {
    const refused = why(takeFindings(s, task, role));
    if (!refused) return [];
    const id = `T${task.id}`, byName = { ...task, for_role: role, for_kind: null };
    const still = task.for_role === role ? refused : why([...takeFindings(s, byName, role), ...placementCheck(s, { act: 'route', role, task: byName })]);
    const step = still ? `\n    Placing it by name would not help${still === refused ? '' : `: ${still}`}`
      : `\n    Its creator ${task.creator} or a coordinator places it by name, then the mail goes: sassato update ${id} --for ${role} --expect ${task.version}${kindsOf(s, role).length ? ` --context "what ${role} brings to it"` : ''} --placement-reason "why ${role} takes it"`;
    return [{ id, line: `${id}: ${refused}${step}` }];
  }));
  if (held.length) throw new AppError(`Not sent: this asks ${role} to take ${held.map(h => h.id).join(', ')}, and the take would be refused now.\n  ${held.map(h => h.line).join('\n  ')}\nIf the mail is right as it is, repeat it with --seen-placement`, 4,
    `asks ${role} to take ${held.map(h => h.id).join(', ')}, which it could not`);
}
