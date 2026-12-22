import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { check } from './errors.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { createGeminiWorkerVertexInference, maxVertexInferenceRequestBytes,
  type VertexLauncherTransport } from './gemini-worker-vertex.js';

export const geminiWorkerVertexTicketHeader = 'x-sassato-inference-ticket';
const failure = '{"error":"Gemini worker inference was refused or unavailable"}\n';
const headers = { 'cache-control': 'no-store', connection: 'close' };

function reject(response: ServerResponse, status: number): void {
  if (response.destroyed) return;
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status, { ...headers, 'content-type': 'application/json' }).end(failure);
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    check(Buffer.isBuffer(chunk) && (bytes += chunk.length) <= maxVertexInferenceRequestBytes,
      'Gemini worker inference body exceeded its bound', 4);
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
}

async function* streamBody(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let finished = false;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) { finished = true; return; }
      if (!signal.aborted) yield value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Give one admitted worker a local capability for scoped streaming inference. */
export async function openGeminiWorkerVertexChannel(profile: Readonly<WorkerProfile>,
  transport: VertexLauncherTransport) {
  requireApprovedGeminiWorkerProfile(profile);
  const { toolPolicy, worktree, vertex } = profile;
  check(toolPolicy && Date.now() < profile.expiresAt, 'Gemini worker inference needs a current approved tool policy', 4);
  check(vertex, 'Gemini worker inference needs an approved Vertex scope', 4);
  const scope = Object.freeze({ project: vertex.project, location: vertex.location, model: profile.model });
  checkGeminiWorkerGuards({ policyRoot: toolPolicy.directory, worktree, guards: toolPolicy.guards });
  const lifetime = new AbortController();
  const canRun = () => !lifetime.signal.aborted && Date.now() < profile.expiresAt && transport.canRun() === true;
  const infer = createGeminiWorkerVertexInference(scope, {
    canRun, accessToken: signal => transport.accessToken(signal), send: (url, init) => transport.send(url, init),
  });
  const directory = mkdtempSync(join(toolPolicy.directory, 'vx-'));
  const socketPath = join(directory, 's'), ticketFile = join(directory, 'ticket');
  const ticket = randomBytes(32);
  const sockets = new Set<Socket>(), requests = new Set<Promise<void>>();
  let closeTask: Promise<void> | undefined;

  function matches(value: string | string[] | undefined): boolean {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return false;
    const presented = Buffer.from(value, 'hex');
    try { return timingSafeEqual(ticket, presented); }
    finally { presented.fill(0); }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const client = new AbortController();
    response.once('close', () => { if (!response.writableFinished) client.abort(); });
    const signal = AbortSignal.any([client.signal, lifetime.signal]);
    try {
      if (!matches(request.headers[geminiWorkerVertexTicketHeader]) || !canRun()) {
        reject(response, 403);
        return;
      }
      if (request.method !== 'POST' || !request.url ||
        request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        reject(response, 400);
        return;
      }
      if (Number(request.headers['content-length']) > maxVertexInferenceRequestBytes) {
        reject(response, 413);
        return;
      }
      const body = await requestBody(request);
      const result = await infer({ method: request.method, path: request.url, body }, signal);
      check(result.body, 'Gemini worker inference did not produce an event stream', 4);
      if (signal.aborted || !canRun()) {
        await result.body.cancel();
        reject(response, 403);
        return;
      }
      response.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
      await pipeline(streamBody(result.body, signal), response, { signal });
    } catch { reject(response, 502); }
  }

  const server = createServer({
    maxHeaderSize: 8192, headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000,
  }, (request, response) => {
    const pending = handle(request, response);
    requests.add(pending);
    void pending.finally(() => requests.delete(pending)).catch(() => response.destroy());
  });
  server.maxConnections = 4;
  server.maxRequestsPerSocket = 1;
  server.on('checkContinue', (_request, response) => reject(response, 417));
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  function close(): Promise<void> {
    return closeTask ??= (async () => {
      lifetime.abort();
      ticket.fill(0);
      try {
        const stopped = server.listening ? new Promise<void>((resolve, rejectClose) => {
          server.close(error => error ? rejectClose(error) : resolve());
        }) : undefined;
        for (const socket of sockets) socket.destroy();
        await stopped;
        await Promise.allSettled([...requests]);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    })();
  }

  try {
    check(Buffer.byteLength(socketPath) <= 107, 'Gemini worker inference socket path exceeds the Linux socket bound', 4);
    writeFileSync(ticketFile, ticket, { flag: 'wx', mode: 0o400 });
    await new Promise<void>((resolve, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(socketPath, () => { server.off('error', rejectListen); resolve(); });
    });
    server.on('error', () => { void close().catch(() => {}); });
    chmodSync(socketPath, 0o600);
    return { socketPath, ticketFile, scope, close };
  } catch (error) {
    await close();
    throw error;
  }
}
