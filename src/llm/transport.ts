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

/** POST JSON, bound the response size, and parse it; error text uses `label` verbatim. */
export async function postJson(options: PostJsonOptions): Promise<unknown> {
  const send = (body: unknown) => fetch(options.url, {
    method: 'POST',
    redirect: 'error',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json', ...options.headers },
    body: JSON.stringify(body),
  });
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
