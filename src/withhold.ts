// What is not kept or shown because it may hold a secret (T3649). Wider than errors.ts `safe`, which refuses a command:
// here a wrong hit only hides a text, so doubt hides. A pattern misses some: 'said remove' is for those.
import { AppError, safe } from './errors.js';

const SHAPES = [
  // Keys and tokens whose maker gives them a known beginning, and signed web tokens.
  /\b(?:xox[a-z]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,}|GOCSPX-[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9_-]{10,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/,
  // The same beginnings the commands refuse, also when cut short or followed by more.
  /\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}|\bA[KS]IA[A-Z0-9]{12,}|-----BEGIN [A-Z ]{0,30}PRIVATE KEY/,
  // A user and password in an address.
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{0,100}:[^\s/@]{1,200}@/i,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/=-]{16,}/i,
];
/** "password: x", "client_secret=x", "the token is x": x holds a digit, so plain words about a password stay. */
const NAMED = /(?:pass(?:word|wd|phrase|code)|lösenord|\bpwd|\bpin(?:[ _-]?code)?|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|credential)s?["'`*]{0,4}(?:\s{0,3}[=:]\s{0,3}|\s{1,3}(?:is|är)\s{1,3})["'`*]{0,4}([^\s"'`*]{4,200})/gi;

const mixed = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

export function mayHoldSecret(value: string): boolean {
  try { safe(value); } catch (error) { if (error instanceof AppError) return true; throw error; }
  if (SHAPES.some((shape) => shape.test(value))) return true;
  for (const found of value.matchAll(NAMED)) if (/[0-9]/.test(found[1])) return true;
  // A long run with small letters, capitals and digits is a key. A commit has no capitals, a path has more signs.
  for (const [run] of value.matchAll(/[A-Za-z0-9]{32,}/g)) if (mixed(run)) return true;
  for (const [run] of value.matchAll(/(?<![A-Za-z0-9/+_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+_.-])/g)) if (mixed(run)) return true;
  return false;
}
