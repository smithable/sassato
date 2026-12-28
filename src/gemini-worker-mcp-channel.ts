import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './errors.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { serveGeminiWorkerMcp } from './gemini-worker-mcp.js';
import { requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import type { GeminiWorkerFileActivity } from './gemini-worker-tools.js';

const relay = fileURLToPath(new URL('./gemini-worker-mcp-relay.js', import.meta.url));
const ticketBytes = 32;

/** Prepare one private MCP connection. The launcher owns the returned channel until it closes. */
export async function openGeminiWorkerMcpChannel(profile: Readonly<WorkerProfile>, python: string, canRun: () => boolean) {
  requireApprovedGeminiWorkerProfile(profile);
  const { toolPolicy, worktree } = profile;
  check(toolPolicy && Date.now() < profile.expiresAt, 'Gemini worker channel requires a current approved tool policy', 4);
  checkGeminiWorkerGuards({ policyRoot: toolPolicy.directory, worktree, guards: toolPolicy.guards });
  const directory = mkdtempSync(join(toolPolicy.directory, 'mcp-'));
  const socketPath = join(directory, 's'), ticketFile = join(directory, 'ticket');
  const proof = randomBytes(ticketBytes);
  const controller = new AbortController();
  const sockets = new Set<Socket>();
  let serving: Promise<void> | undefined;
  let accepted = false;
  let activity: GeminiWorkerFileActivity | undefined;
  let closeTask: Promise<void> | undefined;

  const listener = createServer({ allowHalfOpen: true }, socket => {
    if (accepted || controller.signal.aborted) { socket.destroy(); return; }
    sockets.add(socket);
    const timer = setTimeout(() => socket.destroy(), 2000);
    socket.on('error', () => { socket.destroy(); });
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });

    function verify(): void {
      const presented: Buffer | null = socket.read(ticketBytes);
      if (!presented) return;
      socket.off('readable', verify);
      clearTimeout(timer);
      const matches = !accepted && presented.length === ticketBytes && timingSafeEqual(presented, proof);
      presented.fill(0);
      if (!matches) {
        socket.destroy();
        return;
      }
      accepted = true;
      proof.fill(0);
      listener.close();
      for (const other of sockets) if (other !== socket) other.destroy();
      try { unlinkSync(ticketFile); }
      catch { socket.destroy(); return; }
      serving = serveGeminiWorkerMcp(profile, python, {
        input: socket, output: socket, signal: controller.signal, canRun,
        reportActivity: report => { activity = report; },
      });
      void serving.catch(() => { socket.destroy(); });
    }
    socket.on('readable', verify);
  });
  listener.maxConnections = 4;
  const listenerClosed = new Promise<void>(resolve => { listener.once('close', resolve); });

  function close(): Promise<void> {
    return closeTask ??= (async () => {
      controller.abort();
      proof.fill(0);
      if (listener.listening) listener.close();
      for (const socket of sockets) socket.destroy();
      await listenerClosed;
      try { await serving; }
      catch (failure) { if (!(failure instanceof Error && failure.name === 'AbortError')) throw failure; }
      finally { rmSync(directory, { recursive: true, force: true }); }
    })();
  }

  let listened = false;
  try {
    check(Buffer.byteLength(socketPath) <= 107, 'Gemini worker socket path exceeds the Linux socket bound', 4);
    writeFileSync(ticketFile, proof, { flag: 'wx', mode: 0o400 });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, () => { listener.off('error', reject); resolve(); });
    });
    listened = true;
    chmodSync(socketPath, 0o600);
    return {
      config: { command: '/usr/bin/env', args: ['-i', 'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', process.execPath, relay, socketPath, ticketFile] },
      authenticated: () => accepted,
      activity: () => activity,
      close,
    };
  } catch (failure) {
    if (listened) await close();
    else {
      proof.fill(0);
      rmSync(directory, { recursive: true, force: true });
    }
    throw failure;
  }
}
