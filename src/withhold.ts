// What is not kept or shown because it may hold a secret (T3649). Wider than errors.ts `safe`, which refuses a command:
// here a wrong hit only hides a text, so doubt hides. A pattern misses some: 'said remove' is for those.
import { stripVTControlCharacters } from 'node:util';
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
/** "password: x", "Password for the db = x", "| password | x |": whatever stands there is taken for one, a plain word too. */
const ASSIGNED = /(?:pass(?:word|wd|phrase|code)s?|lösenord(?:et)?|pwd|\bpin(?:[ _-]?code)?|_pass|secrets?|token|(?:api|access|private|client|signing)[ _-]?keys?|credentials?)["'`*_]{0,4}(?:[ \t]{1,3}[^\s:=|][^\n:=|]{0,40}|[ \t]{0,3}\([^\n:=|]{0,40}\))?["'`*_]{0,4}\s{0,3}[:=|][=>]?["'`*_]{0,4}\s{0,3}["'`*_]{0,4}[^\s"'`*_|-]/i;
/** "the password is x", unless x is a word such a sentence goes on with. */
const STATED = /(?:pass(?:word|wd|phrase|code)|lösenord(?:et)?|\bpwd|\bpin(?:[ _-]?code)?|secret|token|(?:api|access|private|client|signing)[ _-]?key|credential)["'`*_]{0,4}\s{1,3}(?:is|was|är|var)\s{1,3}(?:(?:now|still|just|nu)\s{1,3})?["'`*_]{0,4}([^\s"'`*]{1,200})/gi;
const GOES_ON = new Set(('a an the not no in on at for from to of with by as if it its that this what where when why how who only also already always never now still just too very so there here '
  + 'kept stored saved set changed wrong right correct missing needed required expired invalid valid empty hidden shown asked read written sent given used unused gone lost safe old new same different ready '
  + 'inte i på en ett den det fel rätt sparat satt borta kvar').split(' '));

const mixed = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/** Without the marks that show nothing, which could also hide a key from the patterns. */
export const plain = (value: string): string => value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, '');

/** Judged as it is, as it is shown, and with letters of another width made plain. Every place that keeps or shows asks here. */
export const mayHoldSecret = (value: string): boolean => [...new Set([value, plain(value), plain(value).normalize('NFKC')])].some(judged);

function judged(value: string): boolean {
  try { safe(value); } catch (error) { if (error instanceof AppError) return true; throw error; }
  if (SHAPES.some((shape) => shape.test(value))) return true;
  if (ASSIGNED.test(value)) return true;
  for (const found of value.matchAll(STATED)) if (!GOES_ON.has(found[1].toLowerCase().replace(/[.,;:!?)]+$/, ''))) return true;
  // A long run with small letters, capitals and digits is a key. A commit has no capitals, a path has more signs.
  for (const [run] of value.matchAll(/[A-Za-z0-9]{32,}/g)) if (mixed(run)) return true;
  for (const [run] of value.matchAll(/(?<![A-Za-z0-9/+_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+_.-])/g)) if (mixed(run)) return true;
  return false;
}

const TAIL_LINES = 8, LINE_LENGTH = 240;
/** An address with a scheme (a file's own is left: a stack trace names it), one that begins with a host, or a mail address. */
const ADDRESS = /\b(?!file:)[a-z][a-z0-9+.-]{1,20}:\/\/\S+|(?<![\w./@-])(?:[\w-]{1,63}\.){1,8}[a-z]{2,24}\/\S*|[\w.+-]{1,64}@(?:[\w-]{1,63}\.){1,8}[a-z]{2,24}\b/gi;

/** A step of a stack trace: a crash ends with a dozen of them, and what went wrong stands above. */
const FRAME = /^at .*(?::\d+:\d+\)?|\((?:<anonymous>|native)\))$/;

/** The last lines another program wrote, to be shown when it failed: few, short, and without what may be a key or an address
 *  to sign in at. Each line is judged whole, before it is cut, and with the line before it: a value may stand below its name. */
export function lastWords(written: string): string[] {
  const text = plain(stripVTControlCharacters(written));
  if (/PRIVATE KEY/.test(text)) return ['[left out: it holds a private key]'];
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line) && !FRAME.test(line)).slice(-TAIL_LINES - 1);
  return lines.map((line, n) => {
    if (mayHoldSecret(line) || (n > 0 && mayHoldSecret(`${lines[n - 1]}\n${line}`))) return '[a line left out: it may hold a key or a password]';
    const shown = line.replace(ADDRESS, '[address]').replace(/\b[0-9a-f]{32,}\b/gi, '[long value]');
    return shown.length > LINE_LENGTH ? `${shown.slice(0, LINE_LENGTH)}…` : shown;
  }).slice(-TAIL_LINES);
}
