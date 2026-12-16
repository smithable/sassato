// The changelog's new entries, one file per task in changes/, so two branches never edit the same lines (T3821).
//   node scripts/changelog.mjs --check   what npm run lint asks: the files' form, and no hand edit of the unreleased section
//   node scripts/changelog.mjs           at a release (npm run changelog): puts them in CHANGELOG.md and removes the files
//   node scripts/changelog.mjs --seal    after correcting an entry that is already in CHANGELOG.md
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME=/^T(\d+)(?:-[a-z0-9-]+)?\.md$/,SEAL=/^<!-- New entries go in changes\/.* Seal: ([0-9a-f]{12}) -->$/;
const sealLine=body=>`<!-- New entries go in changes/, a file per task (CONTRIBUTING.md), not here. Seal: ${createHash('sha256').update(body).digest('hex').slice(0,12)} -->`;

/** The entries of a text: each starts with "- " at the line's start and runs to the next. */
const entriesOf=text=>text.split(/^(?=- )/m).map(entry=>entry.trimEnd()).filter(Boolean);

/** The files in changes/, by task number and then name, with their entries and what is wrong with them. */
export function changeFiles(root) {
  const dir=join(root,'changes'),errors=[],files=[];
  for(const name of existsSync(dir)?readdirSync(dir).sort():[]) {
    if(name==='README.md')continue;
    const path=join(dir,name),task=name.match(NAME)?.[1];
    if(task===undefined){errors.push(`changes/${name}: name it after its task, T123.md or T123-short-words.md`);continue;}
    const text=readFileSync(path,'utf8').replace(/\r\n/g,'\n'),entries=entriesOf(text);
    if(!entries.length||entries.some(entry=>!/^- \S/.test(entry)))errors.push(`changes/${name}: write each entry as "- **Added:** …" from the line's start, and nothing else`);
    if(/^(?:#|<{7}|={7}|>{7})/m.test(text))errors.push(`changes/${name}: no heading and no merge marker`);
    files.push({path,task:Number(task),name,entries});
  }
  files.sort((a,b)=>a.task-b.task||(a.name<b.name?-1:1));
  return {files,errors};
}

/** CHANGELOG.md around its unreleased section: the text before its entries, its seal, the entries, the rest. */
function readChangelog(root) {
  const text=readFileSync(join(root,'CHANGELOG.md'),'utf8'),at=text.search(/^## .*unreleased$/m);
  if(at<0)throw new Error('CHANGELOG.md has no "## VERSION — unreleased" section');
  const start=text.indexOf('\n',at)+1,next=text.slice(start).search(/^## /m),end=next<0?text.length:start+next;
  const lines=text.slice(start,end).split('\n'),sealed=lines.findIndex(line=>SEAL.test(line));
  const seal=sealed<0?undefined:lines[sealed].match(SEAL)[1];
  if(sealed>=0)lines.splice(sealed,1);
  return {head:text.slice(0,start),seal,body:lines.join('\n').trim(),tail:text.slice(end)};
}
const write=(root,{head,tail},body)=>{
  const path=join(root,'CHANGELOG.md'),next=`${path}.next`;
  writeFileSync(next,`${head}\n${sealLine(body)}\n${body?`\n${body}\n`:''}${tail?`\n${tail}`:''}`);
  renameSync(next,path);
};
const broken=({seal,body})=>seal===sealLine(body).match(SEAL)[1]?undefined:'CHANGELOG.md: its unreleased section was edited by hand. Put a new entry in changes/T123.md; after correcting an old one, run node scripts/changelog.mjs --seal';

export function checkChanges(root) {
  const {errors}=changeFiles(root),hand=broken(readChangelog(root));
  return hand?[...errors,hand]:errors;
}
export function sealChangelog(root) {const log=readChangelog(root);write(root,log,log.body);}

/** Puts every entry on top of the unreleased section and removes the files; an entry that is there already (a run cut off before it removed them) is not put in again. */
export function assembleChanges(root) {
  const {files,errors}=changeFiles(root),log=readChangelog(root),hand=broken(log);
  if(hand)errors.push(hand);
  if(errors.length)throw new Error(errors.join('\n'));
  const there=new Set(entriesOf(log.body)),added=[];
  for(const {entries} of files)for(const entry of entries)if(!there.has(entry)){there.add(entry);added.push(entry);}
  if(added.length)write(root,log,[...added,log.body].filter(Boolean).join('\n'));
  for(const {path} of files)unlinkSync(path);
  return {added:added.length,files:files.length};
}

if(import.meta.main) {
  const root=join(import.meta.dirname,'..'),[flag]=process.argv.slice(2);
  try {
    if(flag==='--check') {
      const errors=checkChanges(root);
      for(const error of errors)console.error(error);
      if(errors.length)process.exitCode=1;
    } else if(flag==='--seal')sealChangelog(root);
    else if(flag===undefined) {const {added,files}=assembleChanges(root);console.log(`CHANGELOG.md: ${added} entries from ${files} files in changes/`);}
    else throw new Error('Usage: node scripts/changelog.mjs [--check | --seal]');
  } catch(error) {console.error(error.message);process.exitCode=1;}
}
