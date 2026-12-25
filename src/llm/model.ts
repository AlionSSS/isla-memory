import { postJson } from './transport.js';
import { requiredText } from '../common/text.js';
import type { ExtractorConfig, ExtractorRequest } from '../types.js';

const reasoningEfforts = new Set<unknown>(['none', 'low', 'medium', 'high']);
const serviceTiers = new Set<unknown>(['auto', 'flex']);
// Providers that do not know `service_tier` answer with one of these; the call is then retried on the default tier.
const tierFallbackStatuses = new Set([400, 404, 422, 501]);

export function modelEndpoint(baseUrl: string, path: 'chat/completions' | 'embeddings' = 'chat/completions'): URL {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Model baseUrl must be an HTTP(S) base URL without credentials, query or fragment');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path}`;
  return url;
}

export function isLoopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export function checkModel(config: ExtractorConfig, allowExternal: boolean): void {
  if (config.mode === 'disabled') return;
  if (config.mode === 'openai_compatible') {
    requiredText(config.model, 256, 'model');
    if (config.apiKey !== undefined && (typeof config.apiKey !== 'string' || /[\r\n]/.test(config.apiKey))) {
      throw new TypeError('Invalid model API key');
    }
    if (config.temperature !== undefined && (typeof config.temperature !== 'number' ||
        !Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2)) {
      throw new RangeError('Invalid model temperature');
    }
    if (config.reasoningEffort !== undefined && !reasoningEfforts.has(config.reasoningEffort)) {
      throw new TypeError('Invalid reasoningEffort');
    }
    if (config.serviceTier !== undefined && !serviceTiers.has(config.serviceTier)) {
      throw new TypeError('Invalid serviceTier');
    }
    if (config.useStrictJsonSchema !== undefined && typeof config.useStrictJsonSchema !== 'boolean') {
      throw new TypeError('Invalid useStrictJsonSchema');
    }
    const url = modelEndpoint(config.baseUrl);
    if (isLoopback(url)) return;
    if (allowExternal && url.protocol === 'https:') return;
  } else {
    throw new TypeError('Unknown extractor mode');
  }
  throw new Error('External extractor requires explicit permission and HTTPS for HTTP endpoints');
}

/**
 * A text-only request keeps the plain string body every provider accepts. Attached images switch the
 * user turn to content parts, each image preceded by the message it belongs to so the model can cite it.
 */
function userContent(request: ExtractorRequest): unknown {
  const images = request.images ?? [];
  if (images.length === 0) return request.userPrompt;
  return [
    { type: 'text', text: request.userPrompt },
    ...images.flatMap((image) => [
      { type: 'text', text: `Image from message ${image.messageId} (sha256:${image.sha256}).` },
      {
        type: 'image_url',
        image_url: { url: `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}` },
      },
    ]),
  ];
}

function completionBody(
  config: Extract<ExtractorConfig, { mode: 'openai_compatible' }>,
  request: ExtractorRequest,
  withServiceTier: boolean,
): Record<string, unknown> {
  const reasoning = config.reasoningEffort;
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [{ role: 'system', content: request.systemPrompt }, { role: 'user', content: userContent(request) }],
    response_format: config.useStrictJsonSchema === true && request.jsonSchema !== undefined
      ? { type: 'json_schema', json_schema: { name: 'memory_extraction', strict: true, schema: request.jsonSchema } }
      : { type: 'json_object' },
  };
  if (reasoning !== undefined) body.reasoning_effort = reasoning;
  // An active reasoning budget rejects `temperature` on several providers, so it is omitted there.
  if (config.temperature !== undefined && (reasoning === undefined || reasoning === 'none')) {
    body.temperature = config.temperature;
  }
  if (withServiceTier && config.serviceTier !== undefined) body.service_tier = config.serviceTier;
  return body;
}

export async function invokeModel(config: Exclude<ExtractorConfig, { mode: 'disabled' }>, request: ExtractorRequest): Promise<string> {
  const preferred = config.serviceTier !== undefined;
  const payload = await postJson({
    url: modelEndpoint(config.baseUrl),
    headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : undefined,
    body: completionBody(config, request, preferred),
    signal: request.signal,
    maxBytes: 512_000,
    label: 'Extractor',
    respond: preferred
      ? async (response, send) => {
        if (response.ok || !tierFallbackStatuses.has(response.status)) return response;
        await response.body?.cancel();
        return send(completionBody(config, request, false));
      }
      : undefined,
  }) as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> };
  const choice = payload?.choices?.[0];
  if (choice?.finish_reason === 'length' || typeof choice?.message?.content !== 'string') {
    throw new Error('Missing or truncated extractor completion');
  }
  return choice.message.content;
}
