// Codex as a session program.
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { check } from '../../errors.js';
import { type SessionProgram, withOption } from '../../session-program.js';
import { codexWatcher } from './watcher.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The newest saved Codex session that sassato launched for this role: Codex keeps each session as
 * sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl under CODEX_HOME, starting with its metadata (id,
 * working directory) and then the launch prompt as the first user message beginning "You are the".
 * Roles may share a working directory, so the prompt's role decides, not the directory alone.
 */
export function savedCodexSession(workspace:string,role:string,cwd:string,home=process.env.CODEX_HOME??join(homedir(),'.codex')):string|null {
  const marker=`You are the ${workspace} worker role ${role}. `,files:string[]=[];
  const walk=(directory:string,depth:number):void=>{
    let entries;try {entries=readdirSync(directory,{withFileTypes:true});} catch {return;}
    for(const entry of entries) {
      const path=join(directory,entry.name);
      if(entry.isDirectory()&&depth<3)walk(path,depth+1);
      else if(entry.isFile()&&/^rollout-.*\.jsonl$/.test(entry.name))files.push(path);
    }
  };
  walk(join(home,'sessions'),0);
  files.sort((a,b)=>basename(b).localeCompare(basename(a))); // the name starts with the session's start time
  for(const file of files.slice(0,200)) { // the newest 200: a role with no match never reads much
    let head:string;
    // The first MB: the prompt comes about 120 KB in, after Codex's own instructions.
    try {const fd=openSync(file,'r');try {const buffer=Buffer.alloc(1<<20);head=buffer.subarray(0,readSync(fd,buffer,0,buffer.length,0)).toString('utf8');} finally {closeSync(fd);}} catch {continue;}
    let meta:{id?:unknown,cwd?:unknown}|null=null,prompt:string|null=null;
    for(const line of head.split('\n')) {
      let record;try {record=JSON.parse(line);} catch {continue;}
      if(record?.type==='session_meta') meta=record.payload??null;
      else if(record?.type==='response_item'&&record.payload?.type==='message'&&record.payload.role==='user') {
        const content=record.payload.content,said=(Array.isArray(content)?content:[]).map((part:{text?:unknown})=>typeof part?.text==='string'?part.text:'').join('');
        if(said.startsWith('You are the ')) {prompt=said;break;}
      }
    }
    if(meta&&meta.cwd===cwd&&typeof meta.id==='string'&&uuid.test(meta.id)&&prompt?.startsWith(marker))return meta.id;
  }
  return null;
}
/** The oldest Codex CLI launch and launch-watch start on (T664); any newer one starts silently, without a list to
 * pass (T1193, decisions.codex-version-policy). */
export const MIN_CODEX_VERSION='0.167.0';
const versionParts=(version:string)=>version.split('.').map(Number);
const atLeast=(version:string,floor:string)=>{
  const a=versionParts(version),b=versionParts(floor);
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
  return true;
};
/** Reads a Codex CLI's --version output: one older than MIN_CODEX_VERSION is refused, any other starts. codex_versions
 * stays a record of the versions a human marked tested; it no longer gates or warns (T1193). */
export function checkCodexVersion(output:string):{version:string} {
  // A prerelease or build suffix (0.172.0-alpha.1, 0.171.0+abc) is kept in the name; the floor reads the three numbers.
  const [,version,core]=/^codex(?:-cli)? (([0-9]+\.[0-9]+\.[0-9]+)(?:[-+][0-9A-Za-z.+-]{1,64})?)$/.exec(output.trim())??[];
  check(version!==undefined,`Cannot read the Codex CLI version from "${output.trim().slice(0,80)}"`,4);
  check(atLeast(core!,MIN_CODEX_VERSION),`Codex CLI ${version} is older than ${MIN_CODEX_VERSION}, the oldest sassato starts`,4);
  return {version:version!};
}
const EFFORT = 'model_reasoning_effort=';
export const codexSession: SessionProgram = {
  title: 'Codex', command: 'codex', aliases: ['codex-cli'],
  efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  options: { sandbox_mode: ['read-only', 'workspace-write', 'danger-full-access'], approval_policy: ['on-request', 'never'] },
  advisor: false, autocompact: false, waits: 'beside', watcher: codexWatcher,
  args: (_role, config, { watched }) => [
    ...(config.model ? ['--model', String(config.model)] : []),
    ...(config.reasoning_effort ? ['--config', EFFORT + JSON.stringify(config.reasoning_effort)] : []),
    ...(config.sandbox_mode ? ['--sandbox', String(config.sandbox_mode)] : []),
    ...(config.approval_policy ? ['--ask-for-approval', String(config.approval_policy)] : []),
    // Codex otherwise hands the session to its shared background server, which updates and fails on its own (a lost
    // socket stops every new window). A watched role has its own app server, reached with --remote, and none of these.
    ...(watched ? [] : ['--no-daemon']),
  ],
  resume: (session) => ['resume', session],
  saved: savedCodexSession,
  withEffort(args, effort) {
    const value = EFFORT + JSON.stringify(effort), at = args.findIndex((a, i) => i > 0 && a.startsWith(EFFORT) && ['-c', '--config'].includes(args[i - 1]));
    return at >= 0 ? [...args.slice(0, at), value, ...args.slice(at + 1)] : [...args, '-c', value];
  },
  withChange: (args, { model, effort }) => withOption(withOption(args, '--model', model), '--config', effort && EFFORT + JSON.stringify(effort), (value) => value.startsWith(EFFORT)),
  checkVersion: checkCodexVersion,
  release: /^(?:codex-cli )?(\d{1,9}(?:\.\d{1,9}){1,5})$/,
  releasePath: /^(.*\/\.?codex\/packages\/standalone\/releases\/)([^/-]+)(-[a-zA-Z0-9_-]+\/bin\/codex)$/,
};
