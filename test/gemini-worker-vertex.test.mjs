import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeminiWorkerVertexInference } from '../dist/gemini-worker-vertex.js';

const scope = { project: 'fixture-project', location: 'us-central1', model: 'gemini-helium' };
const path = '/v1/projects/fixture-project/locations/us-central1/publishers/google/models/gemini-helium:streamGenerateContent?alt=sse';
const contents = [{ role: 'user', parts: [{ text: 'Read the fixture.' }] }];
const request = { method: 'POST', path, body: JSON.stringify({ contents }) };
const fixtureToken = 'synthetic_launcher_fixture';
const signal = new AbortController().signal;
const stream = () => new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

test('Vertex inference adds launcher authorization only to the scoped POST', async () => {
  const sent = [];
  const workerRequest = { ...request, headers: { authorization: 'worker value', 'x-goog-user-project': 'other' } };
  const forward = createGeminiWorkerVertexInference(scope, {
    canRun: () => true,
    accessToken: async () => fixtureToken,
    send: async (url, init) => { sent.push({ url, init }); return stream(); },
  });
  const response = await forward(workerRequest, signal);
  assert.equal(await response.text(), 'data: {}\n\n');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url.href, 'https://us-central1-aiplatform.googleapis.com' + path);
  assert.equal(sent[0].init.redirect, 'error');
  assert.deepEqual(sent[0].init.headers, {
    authorization: 'Bearer ' + fixtureToken, 'content-type': 'application/json', accept: 'text/event-stream',
  });
  assert.deepEqual(JSON.parse(sent[0].init.body), { contents });
  assert.equal(workerRequest.headers.authorization, 'worker value');
});

test('Vertex inference refuses other routes, provider tools and file references before obtaining a token', async () => {
  const forward = createGeminiWorkerVertexInference(scope, {
    canRun: () => true,
    accessToken: async () => assert.fail('requested a token for an invalid worker request'),
    send: async () => assert.fail('dispatched an invalid worker request'),
  });
  for (const invalid of [
    { ...request, method: 'GET' },
    { ...request, path: path.replace('gemini-helium', 'other-model') },
    { ...request, path: 'https://elsewhere.invalid' + path },
    { ...request, path: path + '&extra=value' },
  ]) await assert.rejects(forward(invalid, signal), /outside the approved inference scope/);
  await assert.rejects(forward({ ...request, body: JSON.stringify({ contents, tools: [{ googleSearch: {} }] }) }, signal),
    /only the launcher MCP function declarations/);
  await assert.rejects(forward({ ...request, body: JSON.stringify({ contents: [{ parts: [{ fileData: { fileUri: 'gs://fixture/item' } }] }] }) }, signal),
    /requires text and local tool results/);
});

test('Vertex inference rechecks authorization before sending and before accepting a stream', async () => {
  let allowed = true;
  const revokeDuringAuth = createGeminiWorkerVertexInference(scope, {
    canRun: () => allowed,
    accessToken: async () => { allowed = false; return fixtureToken; },
    send: async () => assert.fail('dispatched after authorization ended'),
  });
  await assert.rejects(revokeDuringAuth(request, signal), /inference was refused or unavailable/);

  allowed = true;
  const response = stream();
  const revokeDuringSend = createGeminiWorkerVertexInference(scope, {
    canRun: () => allowed,
    accessToken: async () => fixtureToken,
    send: async () => { allowed = false; return response; },
  });
  await assert.rejects(revokeDuringSend(request, signal), /inference was refused or unavailable/);
  assert.equal(response.bodyUsed, true);
});

test('Vertex inference accepts local function declarations and returns a fixed error on transport failure', async () => {
  const body = JSON.stringify({ contents, tools: [{ functionDeclarations: [{ name: 'mcp_sassato-worker-files_read_file' }] }] });
  let target;
  const forward = createGeminiWorkerVertexInference({ ...scope, location: 'global' }, {
    canRun: () => true,
    accessToken: async () => fixtureToken,
    send: async url => {
      target = url;
      throw new Error('fixture diagnostic ' + fixtureToken);
    },
  });
  await assert.rejects(forward({ ...request, path: path.replace('us-central1', 'global'), body }, signal),
    error => !error.message.includes(fixtureToken) && error.message === 'Gemini worker Vertex inference was refused or unavailable');
  assert.equal(target?.host, 'aiplatform.googleapis.com');
});

function eventResponse(chunks, headers = {}) {
  const bytes = chunks.map(chunk => Buffer.from(chunk));
  return new Response(new ReadableStream({
    pull(controller) {
      if (bytes.length) controller.enqueue(bytes.shift());
      else controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream', ...headers } });
}

test('Vertex inference streams only rebuilt event data and discards upstream headers', async () => {
  const content = Buffer.from('data: {\r\ndata: "value": "fîxture"}\r\n\r');
  const split = content.indexOf(Buffer.from('î')) + 1;
  const forward = createGeminiWorkerVertexInference(scope, {
    canRun: () => true,
    accessToken: async () => fixtureToken,
    send: async () => eventResponse([
      ': comment\r', '\n\r\n', content.subarray(0, split), content.subarray(split), '\ndata: [DONE]\n\n',
    ], { 'x-upstream-diagnostic': fixtureToken, 'set-cookie': 'fixture=' + fixtureToken }),
  });
  const response = await forward(request, signal);
  assert.equal(await response.text(), 'data: {"value":"fîxture"}\n\ndata: [DONE]\n\n');
  assert.deepEqual(Object.fromEntries(response.headers), {
    'cache-control': 'no-store', 'content-type': 'text/event-stream',
  });
});

test('Vertex inference refuses to emit a credential split across chunks or escaped in JSON', async () => {
  for (const suffix of [fixtureToken.slice(10), '\\u' + fixtureToken.charCodeAt(10).toString(16).padStart(4, '0') + fixtureToken.slice(11)]) {
    const forward = createGeminiWorkerVertexInference(scope, {
      canRun: () => true,
      accessToken: async () => fixtureToken,
      send: async () => eventResponse(['data: {"visible":true}\n\n', 'data: {"value":"' + fixtureToken.slice(0, 10), suffix + '"}\n\n']),
    });
    const response = await forward(request, signal);
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: {"visible":true}\n\n');
    await assert.rejects(reader.read(), error =>
      error.message === 'Gemini worker Vertex event stream was refused or unavailable' && !error.message.includes(fixtureToken));
  }
});

test('Vertex inference replaces upstream stream errors and rechecks authorization on reads', async () => {
  const eventError = () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('upstream fixture ' + fixtureToken)); },
  }), { headers: { 'content-type': 'text/event-stream' } });
  for (const revoke of [false, true]) {
    let allowed = true;
    const upstream = revoke ? stream() : eventError();
    const forward = createGeminiWorkerVertexInference(scope, {
      canRun: () => allowed,
      accessToken: async () => fixtureToken,
      send: async () => upstream,
    });
    const response = await forward(request, signal);
    if (revoke) allowed = false;
    await assert.rejects(response.text(), error =>
      error.message === 'Gemini worker Vertex event stream was refused or unavailable' && !error.message.includes(fixtureToken));
  }
});

test('Vertex inference refuses oversized and incomplete events', async () => {
  for (const payload of ['data: {}\n', 'data: "' + 'x'.repeat(1024 * 1024) + '"\n\n']) {
    const forward = createGeminiWorkerVertexInference(scope, {
      canRun: () => true,
      accessToken: async () => fixtureToken,
      send: async () => eventResponse([payload]),
    });
    const response = await forward(request, signal);
    await assert.rejects(response.text(), /event stream was refused or unavailable/);
  }
});
