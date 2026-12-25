import { once } from 'node:events';
import { createServer } from 'node:http';

/**
 * Loopback OpenAI-compatible endpoint for tests. Each `extract()` call registers an independent
 * route, so a file can run an extractor, a consolidator and a reranker side by side without
 * patching global `fetch`. Requests take the same HTTP path production uses.
 *
 * `handler(body, { response })` receives the parsed chat-completion request (and the server response,
 * for connection-lifecycle assertions) and may return
 *
 * - a string: sent as `choices[0].message.content`,
 * - `{ status, body }`: sent verbatim, for failure paths,
 * - a promise that never settles: keeps the request open, for in-flight/abort tests.
 */
export async function modelServer(t) {
  const routes = new Map();
  let seq = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = undefined; }
    const id = request.url.split('/')[1];
    const route = routes.get(id);
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'no fixture' }));
      return;
    }
    route.calls.push(body);
    let result;
    try {
      result = await route.handler(body, { response });
    } catch (error) {
      if (!response.writableEnded && !response.destroyed) {
        response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    if (response.writableEnded || response.destroyed) return;
    if (typeof result === 'object' && result !== null && 'status' in result) {
      response.writeHead(result.status, { 'content-type': 'application/json' }).end(JSON.stringify(result.body ?? {}));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: String(result ?? '') }, finish_reason: 'stop' }],
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  t?.after(close);
  return {
    /** Register one fixture and return the extractor config that points at it. */
    extract(handler, model = 'fixture') {
      const id = `m${++seq}`;
      const calls = [];
      routes.set(id, { handler, calls });
      return { mode: 'openai_compatible', baseUrl: `http://127.0.0.1:${port}/${id}/v1`, model, calls };
    },
    close,
  };
}

/** The prompts Core sent, in either the plain-string or the image-parts message shape. */
export function prompts(body) {
  const content = body?.messages?.[1]?.content;
  return {
    systemPrompt: body?.messages?.[0]?.content ?? '',
    userPrompt: typeof content === 'string' ? content : content?.find((part) => part.type === 'text')?.text ?? '',
    images: Array.isArray(content) ? content.filter((part) => part.type === 'image_url') : [],
  };
}
