import { once } from 'node:events';
import { connect } from 'node:net';
import { finished } from 'node:stream/promises';
import { isAbsolute } from 'node:path';
import { check } from './errors.js';
import { readGeminiFile } from './gemini-review-runtime.js';

async function relay(): Promise<void> {
  const [path, ticketFile] = process.argv.slice(2);
  check(path && ticketFile && isAbsolute(path) && isAbsolute(ticketFile), 'Invalid Gemini worker relay settings');
  const ticket = readGeminiFile(ticketFile, 32);
  check(ticket.length === 32, 'Invalid Gemini worker relay ticket');
  const socket = connect({ path, allowHalfOpen: true });
  const closed = finished(socket, { cleanup: true });
  void closed.catch(() => { socket.destroy(); });
  try {
    await once(socket, 'connect');
    await new Promise<void>((resolve, reject) => {
      socket.write(ticket, failure => failure ? reject(failure) : resolve());
    });
    ticket.fill(0);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout, { end: false });
    await closed;
  } finally {
    ticket.fill(0);
    process.stdin.unpipe(socket);
    process.stdin.pause();
    socket.destroy();
  }
}

try { await relay(); }
catch {
  process.stderr.write('Gemini worker tool relay could not connect or complete.\n');
  process.exitCode = 1;
}
