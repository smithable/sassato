import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowed, globalFlags, readArgv, splitCommand } from './cli.js';
import { check } from './errors.js';
import type { Made } from './offline-signature.js';

/**
 * What an agent may run through the server. Left out is what acts on the machine it runs on (launch, supervise, jobs,
 * checkouts), reads or writes the server's files or database (import, backup, archive), or is a human's own act.
 */
const REMOTE = new Set([
  'add|tasks|show|take|renew|note|update|handoff|release|submit|review|done|drop|reopen|confirm|after|unafter|block|blockers',
  'resolve|ask-human|question-next|withdraw|humans|send|wait|wake|inbox|ack|sent|outbox|mail release|busy|free|idle-reason',
  'explain|checks|issue|issues|fact set|fact get|fact history|facts|feedback add|feedback list|feedback close|wip show|wip set',
  'checkpoint show|checkpoint save|progress show|progress save|role-notes show|role-notes set|roles|sessions|session register',
  'session heartbeat|session end|usage|stopped|stop-status|hold show|context|status|search|kinds|topics|topic add|topic from',
  'topic suggest|topic link|topic unlink|topic close|words clear|supersede|schedule list|schedule show|schedule preview',
  'reminder add|reminder list|reminder show|reminder cancel|rule propose|rule retire|rule withdraw|rule get|rule list|rule diff',
  'rule loaded|placement check|placement tier-map|placement overrides|workers|workspace settings|workspace pace|brief save',
  'brief show|merge record|merge show|disclose|prune|forgotten|stats|stats tasks|stats reporting|supervise status',
].join('|').split('|'));

/** Running these again does no harm, so a lost answer is simply asked for again. */
export const READS = new Set([
  'tasks|show|humans|inbox|sent|outbox|checks|fact get|fact history|facts|feedback list|wip show|checkpoint show|progress show',
  'role-notes show|roles|sessions|hold show|context|status|search|kinds|topics|topic suggest|schedule list|schedule show|schedule preview',
  'reminder list|reminder show|rule get|rule list|rule diff|placement check|placement tier-map|placement overrides|workers|blockers',
  'workspace settings|workspace pace|brief show|merge show|forgotten|stats|stats tasks|stats reporting|supervise status|stop-status|busy|free|wait',
].join('|').split('|'));
/** What a role may do on its machine's copy while the server is away; it is carried out on the server afterwards. */
export const OFFLINE = new Set(('add|note|update|take|renew|submit|block|resolve|after|unafter|ask-human|send|ack|issue|feedback add|fact set|wip set|'
  + 'checkpoint save|role-notes set|session register|session end|stopped').split('|'));
/** Marks that matter only on that copy. */
export const COPY_ONLY = new Set(['progress save', 'session heartbeat', 'idle-reason', 'wake']);

/** These name a file or process where the command runs, or carry a human's approval. */
const HERE_ONLY = new Set(['db', 'approved-by-human', 'stop-file', 'log', 'install-evidence', 'pid']);
/** Options whose value is a file on the caller's machine: its content travels with the request. */
export const FILE_OPTIONS: Record<string, string> = { 'role-notes set': 'file', 'rule propose': 'file', 'brief save': 'file', handoff: 'brief-file', 'checkpoint save': 'evidence' };
export const MAX_FILE = 1024 * 1024;

export interface RemoteRequest {
  argv: string[]; role?: string; workspace?: string; files?: Record<string, string>;
  /** The caller's own number for this command: sent again, it is not carried out again. */
  id?: string;
  /** Done on the machine's copy earlier, under the key that signed it. */
  replay?: { role: string; at: string; made: Made; signature: string };
}
export interface Plan { argv: string[]; command: string; cleanup: () => void }

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Rebuilds the command line from what the parser understood, with the identity of the key: nothing of the caller's raw argv is run. */
export function planCommand(request: RemoteRequest, identity: { role: string; workspace: string }): Plan {
  check(request && strings(request.argv) && request.argv.length <= 1000, 'Invalid request');
  const { v, positionals } = readArgv(request.argv);
  check(positionals.length, 'Missing command');
  const { command, rest } = splitCommand(positionals, v.attended === true);
  check(Object.hasOwn(allowed, command), `Unknown command ${command}. Run sassato --help.`);
  check(REMOTE.has(command), `${command} does not run through a server: it belongs on the server's own machine, or to a signed-in human in the web app`, 3);
  for (const [what, asked, own] of [['role', v.as ?? request.role, identity.role], ['workspace', v.workspace ?? request.workspace, identity.workspace]])
    check(asked === undefined || asked === own, `This API key is for ${what} ${own}, not ${asked}`, 3);
  const file = FILE_OPTIONS[command], argv: string[] = [];
  let folder: string | undefined;
  const cleanup = (): void => { if (folder) rmSync(folder, { recursive: true, force: true }); };
  try {
    for (const [key, value] of Object.entries(v)) {
      if (value === undefined || key === 'as' || key === 'workspace') continue;
      check(!HERE_ONLY.has(key), key === 'pid' ? '--pid names a process on your machine, which the server cannot check; leave it out' : `--${key} does not work through a server`, 3);
      check(globalFlags.includes(key) || allowed[command].includes(key), `--${key} does not apply to ${command}. Run sassato --help.`);
      if (key !== file) { argv.push(value === true ? `--${key}` : `--${key}=${value}`); continue; }
      const content = request.files && Object.hasOwn(request.files, key) ? request.files[key] : undefined;
      check(typeof content === 'string' && Buffer.byteLength(content) <= MAX_FILE, `The file for --${key} did not come with the request, or is larger than 1 MiB`);
      folder ??= mkdtempSync(join(tmpdir(), 'sassato-request-'));
      const path = join(folder, 'file');
      writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
      argv.push(`--${key}=${path}`);
    }
  } catch (error) { cleanup(); throw error; }
  return { argv: [...argv, `--as=${identity.role}`, `--workspace=${identity.workspace}`, '--', ...command.split(' '), ...rest], command, cleanup };
}
