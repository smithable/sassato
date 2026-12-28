import { addAbortSignal, type Readable, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { check } from './errors.js';
import type { WorkerProfile } from './gemini-worker-profile.js';
import { stageGeminiWorkerTools, type GeminiWorkerFileActivity } from './gemini-worker-tools.js';

const protocolVersion = '2025-11-25';
export const geminiWorkerMcpName = 'sassato-worker-files';
const maxFrame = 512 * 1024;
type RequestId = string | number | null;
type ToolSession = ReturnType<typeof stageGeminiWorkerTools>;

interface Channel {
  input: Readable;
  output: Writable;
  signal: AbortSignal;
  canRun(): boolean;
  reportActivity?(activity: GeminiWorkerFileActivity): void;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const reply = (id: RequestId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const error = (id: RequestId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

const operations = new Map<string, 'read' | 'create' | 'replace'>([
  ['read_file', 'read'], ['create_file', 'create'], ['replace_file', 'replace'],
]);
export const geminiWorkerMcpTools = Object.freeze([...operations.keys()]);

function fileTools(purpose: WorkerProfile['purpose']) {
  return Array.from(operations, ([name, operation]) => {
    const root = { type: 'string', enum: operation !== 'read' && purpose === 'reviewer' ? ['scratch'] : ['worktree', 'scratch'] };
    const path = { type: 'string', description: 'A relative path inside the selected root.' };
    const properties = {
      root, path,
      ...(operation !== 'read' ? { text: { type: 'string' } } : {}),
      ...(operation === 'replace' ? { expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } } : {}),
    };
    const description = operation === 'read' ? 'Read a UTF-8 file and return its content digest.' : operation === 'create' ?
      'Create a new UTF-8 file without overwriting an existing file.' : 'Replace a UTF-8 file whose current content matches the expected digest.';
    return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) } };
  });
}

function protocol(profile: Readonly<WorkerProfile>, session: ToolSession, mayUseTools: () => boolean) {
  const tools = fileTools(profile.purpose);
  const decode = new TextDecoder('utf-8', { fatal: true });
  let state: 'initial' | 'initializing' | 'ready' = 'initial';

  return (line: Buffer) => {
    let request: unknown;
    try { request = JSON.parse(decode.decode(line)); }
    catch { return error(null, -32700, 'Invalid JSON'); }
    if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return error(null, -32600, 'Invalid request');
    }
    const { id, method, params } = request;
    if (!Object.hasOwn(request, 'id')) {
      if (method === 'notifications/initialized' && state === 'initializing') state = 'ready';
      return;
    }
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id))) {
      return error(null, -32600, 'Invalid request ID');
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'initialize') {
      if (state !== 'initial' || !record(params) || typeof params.protocolVersion !== 'string' ||
        !record(params.capabilities) || !record(params.clientInfo) ||
        typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return error(id, -32602, 'Invalid initialization');
      }
      state = 'initializing';
      return reply(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: geminiWorkerMcpName, version: '1' } });
    }
    if (state !== 'ready') return error(id, -32002, 'Tool session is not initialized');
    if (method === 'tools/list') return reply(id, { tools });
    if (method !== 'tools/call') return error(id, -32601, 'Unknown method');
    if (!record(params) || typeof params.name !== 'string' || !record(params.arguments) || Object.hasOwn(params.arguments, 'operation')) {
      return error(id, -32602, 'Invalid tool parameters');
    }
    const operation = operations.get(params.name);
    if (!operation) return error(id, -32602, 'Unknown tool');
    let result;
    try {
      result = mayUseTools() ? session.run({ ...params.arguments, operation }) : { status: 'denied' } as const;
    } catch { result = { status: 'unavailable' } as const; }
    return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status !== 'ok' });
  };
}

/** Serve the pinned Gemini worker's MCP file tools on one launcher-supplied channel. */
export async function serveGeminiWorkerMcp(profile: Readonly<WorkerProfile>, python: string, channel: Channel) {
  channel.signal.throwIfAborted();
  const mayUseTools = () => !channel.signal.aborted && channel.canRun() === true;
  const session = stageGeminiWorkerTools(profile, python, mayUseTools);
  try {
    const frame = Buffer.alloc(maxFrame);
    const handle = protocol(profile, session, mayUseTools);
    const input = addAbortSignal(channel.signal, channel.input);
    const output = addAbortSignal(channel.signal, channel.output);
    const outputFinished = finished(output, { readable: false, cleanup: true });
    void outputFinished.catch(() => { input.destroy(); });
    let length = 0;
    try {
      for await (const chunk of input) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let start = 0; start < bytes.length;) {
          channel.signal.throwIfAborted();
          const newline = bytes.indexOf(10, start);
          const end = newline < 0 ? bytes.length : newline;
          check(length + end - start <= maxFrame, 'Gemini worker tool message is too large', 4);
          bytes.copy(frame, length, start, end);
          length += end - start;
          start = newline < 0 ? end : end + 1;
          if (newline < 0) continue;
          const response = handle(frame.subarray(0, length));
          length = 0;
          if (response) {
            await new Promise<void>((resolve, reject) => {
              output.write(JSON.stringify(response) + '\n', failure => failure ? reject(failure) : resolve());
            });
          }
        }
      }
      check(length === 0, 'Gemini worker tool channel ended with an incomplete message', 4);
      output.end();
      await outputFinished;
    } catch (failure) {
      input.destroy();
      output.destroy();
      throw failure;
    }
  } finally {
    try { session.close(); }
    finally { channel.reportActivity?.(session.activity()); }
  }
}
