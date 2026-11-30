import { check, now } from './errors.js';
import type { Store } from './storage.js';

/** The words of a fact's --guard list (T1959): comma separated, lower case; 'none' clears. */
export function guardWords(value: string): string | null {
  if (value.trim() === 'none') return null;
  const words = [...new Set(value.split(',').map((word) => word.trim().toLowerCase()).filter(Boolean))];
  check(words.length > 0 && words.length <= 10 && words.every((word) => word.length >= 3 && word.length <= 40 && !/[\x00-\x1f\x7f]/.test(word)),
    "--guard takes 1 to 10 words of 3 to 40 characters, separated by commas, or 'none'");
  return JSON.stringify(words);
}

// Composed first, and a combining mark counts as part of a word: an accented letter is one however it was typed.
const holds = (text: string, word: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${word.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{M}\\p{N}_])`, 'iu').test(text.normalize('NFC'));

/** Facts in force that guard a word the text holds, less those the writer named as read. */
export function guardedFacts(s: Store, text: string, seen: string[] = []): { key: string; line: string }[] {
  return s.all('SELECT key,body,checked_at,guards FROM facts WHERE workspace_id=? AND guards IS NOT NULL AND (expires_at IS NULL OR expires_at>=?) ORDER BY id', s.ws, now())
    .filter((row) => !seen.includes(String(row.key)) && (JSON.parse(String(row.guards)) as string[]).some((word) => holds(text, word)))
    .map((row) => ({ key: String(row.key), line: `${row.key} (${String(row.checked_at).slice(0, 10)}): ${Array.from(String(row.body).split('\n')[0]).slice(0, 200).join('')}` }));
}

export const guardReason = (facts: { line: string }[]): string =>
  `a recorded fact guards a word of this text. Read it first (sassato fact get KEY).\n  ${facts.map((fact) => fact.line).join('\n  ')}`;
