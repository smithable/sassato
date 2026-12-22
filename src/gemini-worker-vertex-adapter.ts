import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { geminiWorkerVertexTicketHeader } from './gemini-worker-vertex-channel.js';
import { maxVertexInferenceRequestBytes, type VertexWorkerScope } from './gemini-worker-vertex.js';

const origin = 'https://gemini-worker.invalid';

/** Stage the SDK bridge. Its API key value is a local SDK-mode marker, never a provider credential. */
export function stageGeminiWorkerVertexAdapter(directory: string, scope: Readonly<VertexWorkerScope>,
  channel: { socketPath: string; ticketFile: string }): NodeJS.ProcessEnv {
  const file = join(directory, 'vertex-adapter.mjs');
  const resource = `publishers/google/models/${scope.model}:streamGenerateContent?alt=sse`;
  const sdkUrl = `${origin}/v1beta1/${resource}`;
  const path = `/v1beta1/projects/${scope.project}/locations/${scope.location}/${resource}`;
  writeFileSync(file, `import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { Readable } from 'node:stream';

const ticket = readFileSync(${JSON.stringify(channel.ticketFile)});
if (ticket.length !== 32) throw new Error('Invalid Gemini worker inference ticket');
const unavailable = () => new Error('Gemini worker inference was refused or unavailable');

globalThis.fetch = async (input, init) => {
  const address = input instanceof URL ? input.href : input;
  const body = init?.body;
  if (address !== ${JSON.stringify(sdkUrl)} || init?.method !== 'POST' ||
      typeof body !== 'string' || Buffer.byteLength(body) > ${maxVertexInferenceRequestBytes}) throw unavailable();
  const deadline = AbortSignal.timeout(62_000);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath: ${JSON.stringify(channel.socketPath)}, path: ${JSON.stringify(path)},
      method: 'POST', agent: false, signal,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        ${JSON.stringify(geminiWorkerVertexTicketHeader)}: ticket.toString('hex'),
      },
    }, incoming => {
      if (incoming.statusCode !== 200 || incoming.headers['content-type'] !== 'text/event-stream') {
        incoming.destroy();
        reject(unavailable());
        return;
      }
      const reader = Readable.toWeb(incoming).getReader();
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch { controller.error(unavailable()); }
        },
        cancel() { return reader.cancel().catch(() => {}); },
      }, { highWaterMark: 0 });
      resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
    });
    outgoing.on('error', () => reject(unavailable()));
    outgoing.end(body);
  });
};
`, { mode: 0o400, flag: 'wx' });
  return {
    NODE_OPTIONS: `--import=${pathToFileURL(file).href}`,
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    GOOGLE_GENAI_API_VERSION: 'v1beta1',
    GOOGLE_VERTEX_BASE_URL: origin,
    GOOGLE_API_KEY: 'sassato-local-inference-mode',
  };
}
