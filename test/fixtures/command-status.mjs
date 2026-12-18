// Disposable fixtures only. A single literal role-set grammar, never shell input.
// Production needs canonical forms for every command and a mandatory shared ledger
// before any dispatch, even with the page off. No authority for unrecognized text.
import { readArgv } from '../../dist/cli.js';

export function createLedger(s) {
  s.db.exec(`CREATE TABLE IF NOT EXISTS fixture_page_actions(id INTEGER PRIMARY KEY,ws INTEGER,human TEXT,
    question TEXT,command TEXT,proof INTEGER REFERENCES fixture_proofs(id),relay TEXT,exit_code INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS fixture_one_live ON fixture_page_actions(ws,human,question,command)
      WHERE exit_code IS NULL OR exit_code=0`);
}

export function parseCommand(line) {
  const match = /^sas role set (builder|reviewer) --model ([a-z]+)$/.exec(line);
  if (!match || line !== match[0]) return null;
  const [, target, model] = match;
  const argv = ['role', 'set', target, '--model', model];
  return { argv, args: [target], name: 'role set', options: { model } };
}

// Called inside the caller's writer transaction. Chat history can predate the ledger.
// Unattributed raw attempts conservatively cover every question with the same mutation.
export function commandStatus(s, human, question, line) {
  if (line === null) return null;
  const cmd = parseCommand(line);
  if (!cmd) return 'unsupported';
  const page = s.get(`SELECT exit_code FROM fixture_page_actions WHERE ws=? AND human=? AND question=?
    AND command=? AND (exit_code IS NULL OR exit_code=0)`, s.ws, human, question, JSON.stringify(cmd.argv));
  if (page?.exit_code === 0) return 'completed';
  let uncertain = Boolean(page);
  const attempts = s.all(`SELECT entry,command,exit_code,json_extract(action,'$[4]') question FROM relay_actions
    WHERE workspace_id=? AND human=? AND (exit_code IS NULL OR exit_code=0)`, s.ws, human);
  for (const prior of attempts) {
    const refs = prior.question ? [prior.question] : s.all(
      "SELECT ref FROM said_links WHERE workspace_id=? AND said_id=? AND kind='question'", s.ws, prior.entry).map(r => r.ref);
    if (refs.length && !refs.includes(question)) continue;
    // Ignore global flags and option order in legacy argv. Unreadable records cannot
    // prove a different action, but must still allow a note with no consent.
    let parsed;
    try { parsed = readArgv(JSON.parse(prior.command)); }
    catch { uncertain = true; continue; }
    if (JSON.stringify(parsed.positionals) !== JSON.stringify(cmd.argv.slice(0, 3)) || parsed.v.model !== cmd.options.model) continue;
    if (prior.exit_code === 0) return 'completed';
    uncertain = true;
  }
  return uncertain ? 'unknown' : 'available';
}
