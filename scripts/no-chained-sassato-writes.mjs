#!/usr/bin/env node
// PreToolUse hook for Bash (T2528): refuse a command in which a sassato write (add, note, send, done, ask-human,
// answer, fact set) is followed by ';' or a newline and then another sassato write. After a refused write a ';'
// carries on, so the next write runs with an empty id (a mail went out with an empty task number, 2026-12-03).
// Chain writes with && so a refused one stops the rest. Reads the hook JSON on stdin; exit 2 refuses, 0 allows.
import { readFileSync } from 'node:fs';

const WRITE = /(^|\s|\()(?:sassato|sas)\s+(?:(?:--?[\w-]+(?:[= ]\S+)?\s+)*)(?:add|note|send|done|ask-human|answer|fact\s+set)(\s|$)/;

/** Split on ';' and newline outside quotes; returns [{text, sep}] with the separator that ended each piece. */
export function pieces(cmd) {
  const out = []; let cur = '', q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { cur += c; if (c === '\\' && q === '"') cur += cmd[++i] ?? ''; else if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[++i] ?? ''); continue; }
    if (c === ';' || c === '\n') { out.push({ text: cur, sep: c }); cur = ''; continue; }
    cur += c;
  }
  out.push({ text: cur, sep: '' });
  return out;
}

export function refusal(cmd) {
  if (/<<-?\s*['"]?\w+/.test(cmd)) return null; // a heredoc's body is text, not commands: not judged here
  const parts = pieces(cmd);
  for (let i = 0; i < parts.length - 1; i++) {
    if (!parts[i].sep || !WRITE.test(parts[i].text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''"))) continue;
    for (let j = i + 1; j < parts.length; j++) {
      if (WRITE.test(parts[j].text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")))
        return 'Refused: a sassato write followed by another after ";" or a newline. A refused write would not stop the next one. Join them with && (or run them as separate commands).';
    }
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let cmd = '';
  try { cmd = String(JSON.parse(readFileSync(0, 'utf8'))?.tool_input?.command ?? ''); } catch { process.exit(0); }
  const why = refusal(cmd);
  if (why) { process.stderr.write(why + '\n'); process.exit(2); }
}
