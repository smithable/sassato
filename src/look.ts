// One look at the records (T5100, T6687): what is the same for every ready task is read once for all of them.
import type { Store } from './storage.js';
import { settingsNow, withSettings } from './workspace-settings.js';

/**
 * T5100: what is the same for every ready task (what a slot touched lately, whether it lives, is busy or fresh, a pick) is read once while
 * a round makes its plans, and again after something was placed. The transaction that writes a plan reads everything anew
 * (`look` is unset there), so an answer that no longer holds places nothing.
 */
export type Answers = Map<string, unknown>;
interface Look { s: Store; ws: number; answers: Answers }
let look: Look | undefined;
/** The look a memory was first used for: another store or workspace begins with an empty one. */
const first = new WeakMap<Answers, Look>();
const about = (l: Look | undefined, s: Store): l is Look => l?.s === s && l.ws === s.ws;
/** Readings that write nothing, each question asked once: with no memory given, for this one call. */
export function readOnce<T>(s: Store, read: () => T, answers: Answers = new Map()): T {
  const before = look, kept = first.has(answers) && !about(first.get(answers), s) ? new Map<string, unknown>() : answers;
  look = { s, ws: s.ws, answers: kept };
  first.set(kept, look);
  try { return withSettings(s, once(s, ['settings'], () => settingsNow(s)), read); } finally { look = before; }
}
/** T6687: a look holds for one store at one workspace; a question about another is read anew. */
const within = (s: Store): Answers | undefined => about(look, s) ? look.answers : undefined;
/** The same for a reading that may be part of a larger look: then it shares that one's answers. */
export const inLook = <T>(s: Store, read: () => T): T => within(s) ? read() : readOnce(s, read);
/** The question names everything its answer depends on beside the records, such as a time or a machine given. */
export function once<T>(s: Store, question: unknown[], read: () => T): T {
  const answers = within(s);
  if (!answers) return read();
  const key = JSON.stringify(question);
  if (!answers.has(key)) answers.set(key, read());
  return answers.get(key) as T;
}
