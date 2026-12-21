/** Commands named by two words, the second read from the next positional. */
export const commandGroups = ['mail','placement','workspace','role','role-notes','remote','fact','rule','feedback','topic','schedule','reminder','session','job','hold','checkout','brief','index','codex','said','words','merge','deferred-review','grant'];

/** The command a line names (a group's word and a subcommand joined) and the words left after it. */
export function splitCommand(positionals:string[],attended:boolean):{command:string;rest:string[]} {
  const p=[...positionals];let command=p.shift()!;
  if (command==='task') command=p.shift()??'tasks';
  if (command==='archive') command+=' '+(['check','vacuum'].includes(p[0])?p.shift():'run');
  if (commandGroups.includes(command)) command+=' '+(p.shift()??'');
  if (command==='supervise') command+=' '+(p.shift()??(attended?'attended':'status'));
  if (command==='stats' && ['tasks','import-tokens','reporting','import-evidence'].includes(p[0])) command+=' '+p.shift();
  if (command==='checkpoint' || command==='progress') command+=' '+(p.shift()??'show');
  // wip get is an alias of wip show, which prints the version that wip set --expect takes.
  if (command==='wip') command+=' '+(p[0]==='show'||p[0]==='set'?p.shift():p[0]==='get'?(p.shift(),'show'):'show');
  return {command,rest:p};
}
