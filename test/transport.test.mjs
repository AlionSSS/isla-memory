import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { parseCompletionObject, postJson } from '../dist/llm/transport.js';

async function serve(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/test`,
    close: async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const options = (server, extra) => ({
  url: server.url,
  body: { prompt: 'hello' },
  signal: new AbortController().signal,
  maxBytes: 1_024,
  label: 'Demo',
  ...extra,
});

test('postJson surfaces the label and HTTP status', async t => {
  const server = await serve((_request, response) => response.writeHead(418).end('{}'));
  t.after(server.close);
  await assert.rejects(postJson(options(server)), { name: 'Error', message: 'Demo returned HTTP 418' });
});

test('postJson enforces the byte cap before parsing', async t => {
  const server = await serve((_request, response) => response.writeHead(200).end('x'.repeat(512)));
  t.after(server.close);
  await assert.rejects(postJson(options(server, { maxBytes: 64 })), { name: 'Error', message: 'Demo response too large' });
});

test('postJson parses a successful JSON body', async t => {
  const server = await serve((_request, response) => response.writeHead(200).end('{"ok":1}'));
  t.after(server.close);
  assert.deepEqual(await postJson(options(server)), { ok: 1 });
});

test('postJson lets respond replace the first response and re-send', async t => {
  const bodies = [];
  const server = await serve(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    bodies.push(JSON.parse(Buffer.concat(chunks)));
    if (bodies.length === 1) response.writeHead(400).end('{}');
    else response.writeHead(200).end('{"ok":2}');
  });
  t.after(server.close);
  const result = await postJson(options(server, {
    respond: async (response, send) => {
      if (response.ok) return response;
      await response.body?.cancel();
      return send({ retry: true });
    },
  }));
  assert.deepEqual(result, { ok: 2 });
  assert.deepEqual(bodies, [{ prompt: 'hello' }, { retry: true }]);
});

test('postJson rejects redirects and propagates AbortSignal timeout reason', async t => {
  const redirectServer = await serve((_request, response) => response.writeHead(302, { Location: '/other' }).end());
  t.after(redirectServer.close);
  await assert.rejects(postJson(options(redirectServer)), { name: 'TypeError', message: /Redirect/ });

  const slowServer = await serve((_request, _response) => {
    // intentionally leave response open
  });
  t.after(slowServer.close);
  await assert.rejects(
    postJson(options(slowServer, { signal: AbortSignal.timeout(50) })),
    { name: 'TimeoutError' },
  );
});

test('parseCompletionObject keeps caller-specific messages', () => {
  assert.throws(() => parseCompletionObject(1, 'demo'), { name: 'TypeError', message: 'Invalid demo completion' });
  assert.throws(() => parseCompletionObject('x'.repeat(128_001), 'demo'), { name: 'TypeError', message: 'Invalid demo completion' });
  assert.throws(() => parseCompletionObject('null', 'demo', 'Invalid demo list'), { name: 'TypeError', message: 'Invalid demo list' });
  assert.deepEqual(parseCompletionObject('{"a":1}', 'demo'), { a: 1 });
});
