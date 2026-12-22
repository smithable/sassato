import { check } from './errors.js';
import { geminiWorkerMcpName, geminiWorkerMcpTools } from './gemini-worker-mcp.js';
import { filterGeminiVertexEvents } from './gemini-worker-vertex-stream.js';

export interface VertexWorkerScope { project: string; location: string; model: string }
interface VertexInferenceRequest { method: string; path: string; body: string }
export interface VertexLauncherTransport {
  canRun(): boolean;
  accessToken(signal: AbortSignal): Promise<string>;
  send(url: URL, init: RequestInit): Promise<Response>;
}

const requestFields = new Set(['contents', 'systemInstruction', 'generationConfig', 'safetySettings', 'tools', 'toolConfig', 'labels']);
const binaryOrProviderCode = new Set(['fileData', 'inlineData', 'executableCode', 'codeExecutionResult']);
const workerFunctions = new Set(geminiWorkerMcpTools.map(name => `mcp_${geminiWorkerMcpName}_${name}`));
export const maxVertexInferenceRequestBytes = 512 * 1024;
const invalidBody = 'Invalid Gemini worker Vertex inference payload';

export function isVertexBearerToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+\/=-]{1,4096}$/.test(value);
}

function requestBody(body: string): string {
  check(typeof body === 'string' && Buffer.byteLength(body) <= maxVertexInferenceRequestBytes, invalidBody, 4);
  let packet: Record<string, unknown> | null;
  try { packet = JSON.parse(body); }
  catch { check(false, invalidBody, 4); }
  check(packet && Array.isArray(packet.contents) && packet.contents.length &&
    Object.keys(packet).every(key => requestFields.has(key)), invalidBody, 4);
  if (Object.hasOwn(packet, 'tools')) {
    check(Array.isArray(packet.tools) && packet.tools.every(tool => tool && Object.keys(tool).length === 1 &&
      Array.isArray(tool.functionDeclarations) && tool.functionDeclarations.every(
        (declaration: { name?: string }) => declaration?.name && workerFunctions.has(declaration.name))),
    'Gemini worker Vertex inference accepts only the launcher MCP function declarations', 4);
  }
  const pending: unknown[] = [packet];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, nested] of Object.entries(value)) {
      check(!binaryOrProviderCode.has(key), 'Gemini worker Vertex inference requires text and local tool results', 4);
      if (nested && typeof nested === 'object') pending.push(nested);
    }
  }
  try { return JSON.stringify(packet); }
  catch { check(false, invalidBody, 4); }
}

/** The launcher attaches authorization to one Vertex model and exposes only filtered events. */
export function createGeminiWorkerVertexInference(scope: Readonly<VertexWorkerScope>, transport: VertexLauncherTransport) {
  const { project, location, model } = scope;
  check(typeof project === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) &&
    typeof location === 'string' && /^(?:global|[a-z]+-[a-z]+[0-9])$/.test(location) &&
    typeof model === 'string' && /^[a-z0-9][a-z0-9.-]{0,99}$/.test(model), 'Invalid Gemini worker Vertex scope', 4);
  const origin = location === 'global' ? 'https://aiplatform.googleapis.com' : `https://${location}-aiplatform.googleapis.com`;
  const resource = `/projects/${project}/locations/${location}/publishers/google/models/${model}:streamGenerateContent?alt=sse`;

  return async (request: VertexInferenceRequest, signal: AbortSignal): Promise<Response> => {
    const { method, path, body: payload } = request;
    check(method === 'POST' && (path === '/v1' + resource || path === '/v1beta1' + resource),
      'Gemini worker Vertex request is outside the approved inference scope', 4);
    const body = requestBody(payload);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    try {
      check(!requestSignal.aborted && transport.canRun() === true, 'Worker authorization ended');
      const token = await transport.accessToken(requestSignal);
      check(!requestSignal.aborted && transport.canRun() === true && isVertexBearerToken(token),
        'Worker authorization or Vertex token unavailable');
      const response = await transport.send(new URL(path, origin), {
        method: 'POST', redirect: 'error', body, signal: requestSignal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      const format = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (requestSignal.aborted || transport.canRun() !== true || !response.ok || response.redirected ||
        format !== 'text/event-stream' || !response.body) {
        await response.body?.cancel();
        check(false, 'Vertex inference did not return an event stream');
      }
      return new Response(filterGeminiVertexEvents(response.body, token, () => !requestSignal.aborted && transport.canRun() === true), {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
      });
    } catch { check(false, 'Gemini worker Vertex inference was refused or unavailable', 4); }
  };
}
