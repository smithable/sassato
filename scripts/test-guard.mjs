// Run before `npm test` (the pretest hook): the full suite does not start beside another heavy run
// on the machine, so two full suites never load it at once. Refused while a queue lock is held
// (SASSATO_TEST_BUSY_LOCK, else the shared gate's lock when that file exists) or while another
// process runs this suite (a node --test with more than three test files). A machine with no lock file (hosted CI, a contributor's) is never
// refused; a few test files run directly with `node --test test/<name>.test.mjs` are not asked.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const read=(path)=>{try{return readFileSync(path,'utf8');}catch{return '';}};
const lockHeld=(lock)=>spawnSync('flock',['-n','-E','75',lock,'true']).status===75;

/** This process and those above it. */
function ancestors(proc,pid) {
  const found=new Set();
  for(let next=pid;next>1&&!found.has(next);){
    found.add(next);
    const stat=read(join(proc,String(next),'stat'));
    next=Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[1])||0;
  }
  return found;
}

/** Why the full suite may not start now, or undefined. */
export function busyReason({env=process.env,proc='/proc',self=process.pid}={}) {
  const lock=env.SASSATO_TEST_BUSY_LOCK||'/var/lib/smithable-gate/.gate-lock';
  if(env.SASSATO_TEST_OWN!=='1'&&existsSync(lock)&&lockHeld(lock)) {
    const who=read(`${lock}.who`).trim(),step=read(`${lock}.step`).trim();
    return `a run holds the queue${step?` (step ${step})`:''}${who?`: ${who}`:''}`;
  }
  let names;
  try{names=readdirSync(proc);}catch{return;}
  const own=ancestors(proc,self);
  for(const name of names) {
    if(!/^\d+$/.test(name)||own.has(Number(name)))continue;
    const args=read(join(proc,name,'cmdline')).split('\0');
    // The shell has expanded test/*.test.mjs by the time node starts: more than a few files is the suite.
    const files=args.filter(a=>/(^|\/)test\/(\*|[^/]+)\.test\.mjs$/.test(a));
    if(/(^|\/)node$/.test(args[0]??'')&&args.includes('--test')&&files.length>3)
      return `another full test run is going (pid ${name})`;
  }
}

if(process.argv[1]&&import.meta.url===new URL(`file://${process.argv[1]}`).href) {
  const why=busyReason();
  if(why) {
    console.error(`npm test does not start beside other heavy work (${why}). Never a second full suite: wait for it to end, or run a few files with node --test test/<name>.test.mjs.`);
    process.exit(78);
  }
}
