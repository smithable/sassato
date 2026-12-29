// One look at the records (T5100, T6687): what is the same for every ready task is read once for all of them.
import type { Store } from './storage.js';
import { settingsNow, withSettings } from './workspace-settings.js';

/**
 * T5100: what is the same for every ready task (what a slot touched lately, whether it lives, is busy or fresh, a pick) is read once while
 * a round makes its plans, and again after something was placed. The transaction that writes a plan reads everything anew
 * (`asked` is unset there), so an answer that no longer holds places nothing.
 */
export type Answers = Map<string, unknown>;
let asked: Answers | undefined;
/** Readings that write nothing, each question asked once: with no memory given, for this one call. */
export function readOnce<T>(s: Store, read: () => T, answers: Answers = new Map()): T {
  const before = asked;
  asked = answers;
  try { return withSettings(s, once(['settings'], () => settingsNow(s)), read); } finally { asked = before; }
}
/** T6687: the same for a reading that may be part of a larger look: then it shares that one's answers. */
export const inLook = <T>(s: Store, read: () => T): T => asked ? read() : readOnce(s, read);
export function once<T>(question: unknown[], read: () => T): T {
  if (!asked) return read();
  const key = JSON.stringify(question);
  if (!asked.has(key)) asked.set(key, read());
  return asked.get(key) as T;
}
