// One look at the records (T5100, T6687): what is the same for every ready task is read once for all of them.
import type { Store } from './storage.js';
import { settingsNow, withSettings } from './workspace-settings.js';

/**
 * T5100: what is the same for every ready task (what a slot touched lately, whether it lives, is busy or fresh, a pick) is read once while
 * a round makes its plans, and again after something was placed. The transaction that writes a plan reads everything anew
 * (`look` is unset there), so an answer that no longer holds places nothing.
 */
export type Answers = Map<string, unknown>;
let look: { s: Store; ws: number; answers: Answers } | undefined;
/** Readings that write nothing, each question asked once: with no memory given, for this one call. */
export function readOnce<T>(s: Store, read: () => T, answers: Answers = new Map()): T {
  const before = look;
  look = { s, ws: s.ws, answers };
  try { return withSettings(s, once(s, ['settings'], () => settingsNow(s)), read); } finally { look = before; }
}
/** T6687: a look holds for one store at one workspace; a question about another is read anew. */
const within = (s: Store): Answers | undefined => look?.s === s && look.ws === s.ws ? look.answers : undefined;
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
