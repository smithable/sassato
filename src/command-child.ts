// One command, in a process that loaded the CLI before the command came.
import { main } from './cli.js';
import { created } from './storage.js';

let running = false, waits = false;
process.once('message', async ({ argv, role, wait }: { argv: string[]; role: string; wait: boolean }) => {
  running = true; waits = wait;
  process.env.SASSATO_ROLE = role;
  process.channel!.unref();
  await main(argv);
  waits = false;
  if (process.connected) process.send!({ created }, () => { if (process.connected) process.disconnect(); });
});
// The server is gone. A command under way finishes; a waiter would only stand in the way of the next one.
process.once('disconnect', () => { if (!running) process.exit(0); if (waits) process.kill(process.pid, 'SIGTERM'); });
process.send!('ready');
