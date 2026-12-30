import { createInterface } from 'node:readline';
import { check, name } from './errors.js';

/** Questions in the terminal, one line each; the end of the input or Ctrl-C ends the whole with `cancelled`. */
export function terminalQuestions(cancelled: string): { ask(prompt: string): Promise<string>; close(): void } {
  const reader = createInterface({input:process.stdin,output:process.stdout,terminal:true});
  const lines = reader[Symbol.asyncIterator]();
  reader.on('SIGINT', () => reader.close());
  return {
    async ask(prompt) {
      reader.setPrompt(prompt);reader.prompt();
      const line = await lines.next();
      check(!line.done, cancelled);
      return line.value.trim();
    },
    close: () => reader.close(),
  };
}

/** Collect all input before opening a database; EOF or Ctrl-C cancels setup. */
export async function promptSetup(workspace?: string): Promise<{workspace:string; humans:string[]; actor:string; machine?:string}> {
  const {ask, close} = terminalQuestions('Setup cancelled; no workspace was created');
  try {
    process.stdout.write('Names use lowercase letters, digits, underscores or hyphens.\n');
    const selected = name(workspace ?? await ask('Workspace name: '));
    const actor = name(await ask('Your human role name: '));
    const others = await ask('Other human role names (comma-separated, blank for none): ');
    const humans = [actor,...(others ? others.split(',').map(value => name(value.trim())) : [])];
    check(new Set(humans).size === humans.length, 'Human role names must be unique');
    const machine = await ask('Name for this machine, put first in agent names (blank for none): ');
    return {workspace:selected,humans,actor,machine:machine ? name(machine) : undefined};
  } finally {close();}
}
