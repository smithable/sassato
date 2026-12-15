import { type Row, type Store } from './storage.js';

/**
 * Shared words between texts, no model: so a question is not asked again by someone who did not
 * look, and a human's task an answer has made moot is not left open. Words weigh more the rarer
 * they are among the candidates; the score is the cosine of the two word sets (0 to 1).
 */
const DAYS = 30, SHOWN = 3, SHARED = 4;
// A question refuses at ASKED. A task is only named after an answer; task bodies are long and
// score lower.
const ASKED = 0.25, MOOT = 0.12;
const COMMON = new Set('the and for are was were been being have has had not yes that this these those with from into over about after before then than when where how what which who why should shall may can will would does did done its our your his her their them they you but only just also any all each other out now one two more here there both same new old once never ever still yet'.split(' '));

export function words(text: string): Set<string> {
  const found = new Set<string>();
  for (let word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length < 3 || /^\d+$/.test(word) || COMMON.has(word)) continue;
    const suffix = ['ing', 'es', 'ed', 's'].find(s => word.endsWith(s) && word.length - s.length >= 4);
    if (suffix) word = word.slice(0, -suffix.length);
    found.add(word);
  }
  return found;
}

export interface Match<T> { candidate: T; shared: string[]; score: number }
/** Scores texts against one set of candidates; the candidates' words are read once. */
export function matcher<T>(candidates: T[], textOf: (candidate: T) => string): (text: string, floor: number) => Match<T>[] {
  const sets = candidates.map(c => words(textOf(c))), count = new Map<string, number>();
  for (const set of sets) for (const word of set) count.set(word, (count.get(word) ?? 0) + 1);
  const weight = (word: string) => Math.log(1 + (candidates.length + 1) / (1 + (count.get(word) ?? 0)));
  const total = (set: Iterable<string>) => [...set].reduce((sum, word) => sum + weight(word), 0);
  const totals = sets.map(total);
  return (text, floor) => {
    const own = words(text), ownTotal = total(own);
    return candidates.map((candidate, i) => {
      // The rarest shared words first: they say most about why the two are close.
      const shared = [...own].filter(word => sets[i].has(word)).sort((a, b) => weight(b) - weight(a));
      return { candidate, shared, score: total(shared) / Math.sqrt(ownTotal * totals[i] || 1) };
    }).filter(m => m.shared.length >= SHARED && m.score >= floor).sort((a, b) => b.score - a.score);
  };
}
/** What a text names: tasks (T12), pull requests (PR 12, #12, owner/name#12, a pull link) and commits (7 to 40 hex digits). */
interface Named { tasks: Set<string>; pulls: { repo: string; number: string }[]; commits: string[] }
// "#12" alone is a pull request only with two to five digits (one digit is a rank, six a colour) and not after a
// word that counts or colours, nor in its list: "option #12", "colours #333 and #444".
// The repeats are capped: a text can be 100000 characters.
const COUNTED = 'colou?rs?|background|shade|fill|hex|options?|choices?|alternatives?|variants?|answers?|questions?|steps?|points?|items?|parts?|phases?|rounds?|rows?|lines?|cases?|slots?|attempts?|tries|try|runs?|figures?|pages?|numbers?|no\\.?|nr\\.?|priority|versions?';
const PULLS = [
  /\b(?:PRs?|pull requests?) *#?([1-9]\d{0,6})(?!\w)/gi,
  /github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d{0,6})(?!\w)/gi,
  /(?<![\w./-])(?:[\w.-]+\/)?[\w.-]*[\w]#([1-9]\d{0,6})(?!\w)/g,
  new RegExp(`(?<![\\w./#-])(?<!\\b(?:${COUNTED})(?: (?:is|to|of|as|in|and|or))?[\\s:=(]{0,3}(?:#\\w{1,8}(?:, ?| and | or |, and |, or )){0,8})#([1-9]\\d{1,4})(?!\\w)`, 'gi'),
];
// A hex word is a commit when it mixes digits and letters, or when the text says commit before it. After "#" it is a
// colour, and between hyphens a part of a longer id.
const COMMITS = [/(?<![\w#-])(?=[a-f]*\d)(?=\d*[a-f])([0-9a-f]{7,40})(?![\w-])/g, /\b(?:commit|sha|revision|head) +([0-9a-f]{7,40})(?![\w-])/g];
function named(text: string): Named {
  const repoOf = (whole: string) => (/github\.com\/([\w.-]+\/[\w.-]+)\/pull/i.exec(whole)?.[1] ?? /^([\w./-]+)#/.exec(whole)?.[1] ?? '').toLowerCase();
  return {
    tasks: new Set([...text.matchAll(/(?<![\w-])T([1-9]\d{0,6})(?![\w-])/g)].map(m => m[1])),
    pulls: PULLS.flatMap(form => [...text.matchAll(form)].map(m => ({ repo: repoOf(m[0]), number: m[1] }))),
    commits: COMMITS.flatMap(form => [...text.toLowerCase().matchAll(form)].map(m => m[1])),
  };
}
/** Whether the new text names a task, pull request or commit the earlier one does not. Two ways to write the same one are the same. */
function namesAnother(now: Named, earlier: Named): boolean {
  const sameRepo = (a: string, b: string) => !a || !b || a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
  return [...now.tasks].some(id => !earlier.tasks.has(id))
    || now.pulls.some(p => !earlier.pulls.some(e => e.number === p.number && sameRepo(e.repo, p.repo)))
    || now.commits.some(c => !earlier.commits.some(e => e.startsWith(c) || c.startsWith(e)));
}

/** The candidates that share enough with the text, closest first. */
function closest<T>(text: string, candidates: T[], textOf: (candidate: T) => string, floor: number): T[] {
  return matcher(candidates, textOf)(text, floor).slice(0, SHOWN).map(m => m.candidate);
}

/**
 * Pending questions, and those answered in the last 30 days, that look like the one about to be
 * asked. An answered question on the same task is left out: its asker holds that task and is
 * following it up. So is one that does not name a commit, pull request or task the new one names:
 * the next build's install is a new question (T3069). The asker's own task is no such name, and a
 * pending question, or the same words again, always count.
 */
export function similarQuestions(s: Store, task: { id: number; title: string }, question: string): Row[] {
  const since = new Date(Date.now() - DAYS * 86_400_000).toISOString();
  const rows = s.all("SELECT q.id,q.task_id,q.question,q.status,q.answer,q.created_at,q.answered_at,t.title FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id WHERE q.workspace_id=? AND (q.status='pending' OR (q.status='answered' AND q.answered_at>=? AND q.task_id!=?)) ORDER BY q.id", s.ws, since, task.id);
  // The same question word for word counts however few words it has.
  const plain = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
  const exact = rows.filter(r => plain(r.question) === plain(question));
  const text = `${task.title} ${question}`, now = named(text);
  now.tasks.delete(String(task.id));
  const alike = matcher(rows, r => `${r.title} ${r.question}`)(text, ASKED).map(m => m.candidate)
    .filter(r => !exact.includes(r) && (r.status === 'pending' || !namesAnother(now, named(`T${r.task_id} ${r.title} ${r.question}`))));
  return [...exact, ...alike].slice(0, SHOWN);
}

/**
 * One line for each open human task (with no pending question of its own) that shares words with
 * the answer just recorded to a question: it may be settled or overtaken now. The answer is
 * already saved, so a failure here is a line too, never an error.
 */
export function mootWarnings(s: Store, questionId: string): string[] {
  try { return mootTasks(s, questionId); }
  catch (error) { return [`The answer is recorded; looking for tasks it settles failed: ${(error as Error).message}`]; }
}
function mootTasks(s: Store, questionId: string): string[] {
  const answered = s.get('SELECT q.task_id,q.question,q.answer,t.title FROM questions q JOIN tasks t ON t.workspace_id=q.workspace_id AND t.id=q.task_id WHERE q.workspace_id=? AND q.id=?', s.ws, Number(questionId.slice(1)))!;
  const rows = s.all("SELECT t.id,t.title,t.body,coalesce(t.for_role,t.owner) AS human FROM tasks t WHERE t.workspace_id=? AND t.id!=? AND t.status NOT IN ('done','dropped') AND (t.human_only=1 OR EXISTS (SELECT 1 FROM roles r WHERE r.workspace_id=t.workspace_id AND r.kind='human' AND r.name IN (t.for_role,t.owner))) AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending') ORDER BY t.id", s.ws, answered.task_id);
  return closest(`${answered.title} ${answered.question} ${answered.answer}`, rows, r => `${r.title} ${r.body ?? ''}`, MOOT)
    .map(r => `T${r.id}${r.human ? ` (${r.human})` : ''} is an open human task that shares words with this answer: ${r.title.replace(/\s+/g, ' ')}. If the answer settles it, close or rewrite it.`);
}
