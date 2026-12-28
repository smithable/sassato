import { check } from './errors.js';
import { readGeminiAdcSource } from './gemini-review-runtime.js';
import { requireApprovedGeminiWorkerProfile, type WorkerProfile } from './gemini-worker-profile.js';
import { isVertexBearerToken, type VertexLauncherTransport } from './gemini-worker-vertex.js';

const refused = 'Gemini worker Vertex authorization was refused or unavailable';
const maxResponseBytes = 16 * 1024;
const refreshEndpoint = 'https://oauth2.googleapis.com/token';
const iamEndpoint = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';

async function tokenResponse(response: Response, assertAllowed: () => void): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  check(reader, refused, 4);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '', finished = false;
  try {
    assertAllowed();
    check(response.ok && !response.redirected &&
      response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json', refused, 4);
    for (;;) {
      const { done, value } = await reader.read();
      assertAllowed();
      if (done) { finished = true; break; }
      bytes += value.byteLength;
      check(bytes <= maxResponseBytes, refused, 4);
      text += decoder.decode(value, { stream: true });
    }
    const data: Record<string, unknown> | null = JSON.parse(text + decoder.decode());
    check(data && typeof data === 'object' && !Array.isArray(data), refused, 4);
    return data;
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Issue an inference token using only the launcher-approved ADC and fixed Google endpoints. */
export function createGeminiWorkerVertexAuthorization(profile: Readonly<WorkerProfile>,
  canRun: VertexLauncherTransport['canRun'], send: VertexLauncherTransport['send']): VertexLauncherTransport['accessToken'] {
  requireApprovedGeminiWorkerProfile(profile);
  const vertex = profile.vertex;
  check(vertex, 'Gemini worker inference needs an approved Vertex scope', 4);
  const accountEndpoint = iamEndpoint + vertex.serviceAccount + ':generateAccessToken';

  return async signal => {
    const assertAllowed = () => check(!signal.aborted && canRun() === true, refused, 4);
    try {
      assertAllowed();
      const source = readGeminiAdcSource(vertex);
      assertAllowed();
      const refreshed = await tokenResponse(await send(new URL(refreshEndpoint), {
        method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ client_id: source.clientId, client_secret: source.clientSecret,
          refresh_token: source.refreshToken, grant_type: 'refresh_token' }),
      }), assertAllowed);
      const userToken = refreshed.access_token;
      check(typeof refreshed.token_type === 'string' && refreshed.token_type.toLowerCase() === 'bearer' &&
        isVertexBearerToken(userToken) && userToken !== source.refreshToken && userToken !== source.clientSecret, refused, 4);
      assertAllowed();
      const issued = await tokenResponse(await send(new URL(accountEndpoint), {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json', accept: 'application/json',
          'x-goog-user-project': vertex.project },
        body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/aiplatform'], lifetime: '300s' }),
      }), assertAllowed);
      const token = issued.accessToken;
      check(isVertexBearerToken(token) && token !== userToken && token !== source.refreshToken && token !== source.clientSecret &&
        typeof issued.expireTime === 'string' && Date.parse(issued.expireTime) > Date.now(), refused, 4);
      assertAllowed();
      return token;
    } catch { check(false, refused, 4); }
  };
}
