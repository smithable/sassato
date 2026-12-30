// T6660: a work task made without a category gets one filled in, by words a human gave each category: in its title, else in its
// title and body (a repository's name, a folder). The categories are tried in the setting's order and the first that fits is
// taken. One given by hand is kept, and with no fit it stays empty. A guess from fixed words: whoever adds a task is told of it.
import { check } from './errors.js';
import type { Row, Store } from './storage.js';
import { CATEGORIES } from './tasks.js';
import { workspaceSettings } from './workspace-settings.js';

export interface CategorySigns { category: string; title?: string[]; text?: string[] }
const MAX_WORDS = 40;

export function validCategorySigns(value: unknown): CategorySigns[] {
  if (value === undefined || value === null) return [];
  const words = (list: unknown): boolean => list === undefined || Array.isArray(list) && list.length > 0 && list.length <= MAX_WORDS && list.every((w) => typeof w === 'string' && w.length <= 60 && /^[a-z0-9](?:.*[a-z0-9])?$/i.test(w));
  check(Array.isArray(value) && value.every((e) => e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).every((k) => ['category', 'title', 'text'].includes(k)) && (e.title || e.text) && words(e.title) && words(e.text)),
    `category_signs lists a category with title, text or both: each 1 to ${MAX_WORDS} words of at most 60 characters that begin and end with a letter or a digit`);
  const list = value as CategorySigns[], unknown = list.find((e) => !CATEGORIES.includes(e.category));
  check(!unknown, `category_signs: unknown category ${unknown?.category}; use one of ${CATEGORIES.join(', ')}`);
  check(new Set(list.map((e) => e.category)).size === list.length, 'category_signs lists each category once');
  return list.map(({ category, title, text }) => ({ category, ...(title ? { title: [...title] } : {}), ...(text ? { text: [...text] } : {}) }));
}

/** A whole word or phrase, in any case: `pick` is not in `picked`. */
export function hasWord(text: string, word: string): boolean {
  return new RegExp(`(?<![a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(text);
}

/** The category the task's words say, and the word. Not for a human's own task or a feedback note, which is not work yet. */
export function categoryBySigns(s: Store, task: Row): { category: string; category_from: string } | undefined {
  if (task.category || task.human_only || /^Feedback/i.test(String(task.title))) return undefined;
  const signs = workspaceSettings(s).category_signs ?? [], title = String(task.title), whole = `${title}\n${task.body ?? ''}`;
  for (const [part, text] of [['title', title], ['text', whole]] as const) for (const sign of signs) {
    const word = sign[part]?.find((w) => hasWord(text, w));
    if (word) return { category: sign.category, category_from: `${part}: ${word}` };
  }
  return undefined;
}
