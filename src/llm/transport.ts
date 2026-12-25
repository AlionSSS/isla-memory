import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const nullBodyStatuses = new Set([204, 205, 304]);

export interface PostJsonOptions {
  readonly url: string | URL;
  readonly headers?: Record<string, string> | undefined;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly label: string;
  /** Replace the initial response before reading, e.g. retry without an unsupported request field. */
  readonly respond?: ((response: Response, send: (body: unknown) => Promise<Response>) => Promise<Response>) | undefined;
  /** Legacy embeddings contract: a missing body is reported as `returned HTTP <status>`. */
  readonly statusOnMissingBody?: boolean | undefined;
}

function toWebHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function sendJsonRequest(
  url: string | URL,
  headers: Record<string, string> | undefined,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  const parsed = url instanceof URL ? url : new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new TypeError(`Unsupported protocol: ${parsed.protocol}`));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    const req = requestFn(
      parsed,
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.byteLength),
          ...headers,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (redirectStatuses.has(status)) {
          res.resume();
          reject(new TypeError('Redirect responses are not allowed'));
          return;
        }
        const webBody = nullBodyStatuses.has(status)
          ? null
          : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolve(
          new Response(webBody, {
            status,
            statusText: res.statusMessage ?? '',
            headers: toWebHeaders(res.headers),
          }),
        );
      },
    );
    req.setTimeout(0);
    req.on('error', (error) => {
      reject(signal.aborted && signal.reason !== undefined ? signal.reason : error);
    });
    req.end(payload);
  });
}

/**
 * POST JSON over `node:http`/`node:https` so client timeouts are governed solely by `options.signal`
 * (avoiding undici `fetch`'s built-in 300s `headersTimeout` / `bodyTimeout`).
 * Bounds the response size and parses JSON; error text uses `label` verbatim.
 */
export async function postJson(options: PostJsonOptions): Promise<unknown> {
  const send = (body: unknown) => sendJsonRequest(options.url, options.headers, body, options.signal);
  const initial = await send(options.body);
  const response = options.respond ? await options.respond(initial, send) : initial;
  if (!response.ok || (options.statusOnMissingBody === true && !response.body)) {
    await response.body?.cancel();
    throw new Error(`${options.label} returned HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`Missing ${options.label} response body`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > options.maxBytes) throw new Error(`${options.label} response too large`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

/**
 * Runtime guard shared by extraction, consolidation and social semantic completions.
 * `invalidObjectMessage` keeps callers whose domain-specific list rejections use their own wording.
 */
export function parseCompletionObject(
  output: unknown,
  label: string,
  invalidObjectMessage = `Invalid ${label} completion`,
  maxLength = 128_000,
): Record<string, unknown> {
  if (typeof output !== 'string' || output.length > maxLength) throw new TypeError(`Invalid ${label} completion`);
  const parsed: unknown = JSON.parse(output);
  if (!parsed || typeof parsed !== 'object') throw new TypeError(invalidObjectMessage);
  return parsed as Record<string, unknown>;
}
