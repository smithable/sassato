import { AppError, check } from './errors.js';

const invalidStream = 'Gemini worker Vertex event stream was refused or unavailable';
const maxEventLength = 1024 * 1024;
const maxResponseBytes = 32 * 1024 * 1024;

function eventData(frame: string, credential: string): string | undefined {
  const lines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    check(line.startsWith('data:'), invalidStream, 4);
    lines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!lines.length) return;
  const value = lines.join('\n');
  const data = value === '[DONE]' ? value : JSON.stringify(JSON.parse(value));
  // Inspect decoded JSON so an escaped character cannot hide part of the credential.
  check(!data.includes(credential), invalidStream, 4);
  return data;
}

/** Rebuild the client's SSE stream inside the launcher, without upstream headers or diagnostics. */
export function filterGeminiVertexEvents(body: ReadableStream<Uint8Array>, credential: string, canRead: () => boolean) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  const boundary = /\r?\n\r?\n/g;
  let pending = '', bytes = 0;

  const cancel = async () => {
    try { await reader.cancel(); }
    catch { /* Upstream diagnostics never cross the launcher. */ }
    finally { reader.releaseLock(); }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          check(canRead() === true, invalidStream, 4);
          const separator = boundary.exec(pending);
          if (separator) {
            check(separator.index <= maxEventLength, invalidStream, 4);
            const data = eventData(pending.slice(0, separator.index), credential);
            pending = pending.slice(separator.index + separator[0].length);
            boundary.lastIndex = 0;
            if (data === undefined) continue;
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            return;
          }
          check(pending.length <= maxEventLength, invalidStream, 4);
          boundary.lastIndex = Math.max(0, pending.length - 3);
          const chunk = await reader.read();
          if (chunk.done) {
            check(canRead() === true && !pending.trim() && !decoder.decode().trim(), invalidStream, 4);
            reader.releaseLock();
            controller.close();
            return;
          }
          bytes += chunk.value.byteLength;
          check(bytes <= maxResponseBytes, invalidStream, 4);
          pending += decoder.decode(chunk.value, { stream: true });
        }
      } catch {
        controller.error(new AppError(invalidStream, 4));
        await cancel();
      }
    },
    cancel,
  }, { highWaterMark: 0 });
}
