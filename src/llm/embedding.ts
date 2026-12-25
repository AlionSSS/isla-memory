import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import {
  isValidEmbeddingDimensions,
  MAX_EMBEDDING_DIMENSIONS,
  MIN_EMBEDDING_DIMENSIONS,
} from '../config/constraints.js';
import { postJson } from './transport.js';
import { isLoopback, modelEndpoint } from './model.js';
import { requiredText } from '../common/text.js';
import type { EmbeddingConfig } from '../types.js';

export type RuntimeEmbedding = Exclude<EmbeddingConfig, { mode: 'disabled' }>;
export type EmbeddingProvider = Exclude<RuntimeEmbedding, { mode: 'onnx' }>;
type CustomProvider = Extract<EmbeddingConfig, { mode: 'custom_provider' }>;
type OnnxProvider = Extract<EmbeddingConfig, { mode: 'onnx' }>;

const customProviderIdentities = new WeakMap<EmbeddingProvider, object>();

interface LoadedOnnxProvider {
  embedBatch(texts: readonly string[]): Promise<readonly (Float32Array | readonly number[])[]>;
  dispose?(): Promise<void> | void;
}

/**
 * Turns the declarative `onnx` mode into the same runtime contract as `custom_provider`.
 *
 * The optional package is imported on first use, so Core keeps zero ONNX dependencies and
 * a host that never enables local vectors never installs the native runtime. A missing
 * package fails closed instead of silently falling back to FTS-only retrieval.
 */
function onnxProvider(config: OnnxProvider, baseDir?: string): CustomProvider {
  const resolvedModelDir = baseDir !== undefined && !isAbsolute(config.modelDir)
    ? resolve(baseDir, config.modelDir)
    : config.modelDir;
  const resolvedModelPath = config.modelPath !== undefined && baseDir !== undefined && !isAbsolute(config.modelPath)
    ? resolve(baseDir, config.modelPath)
    : config.modelPath;
  let loaded: Promise<LoadedOnnxProvider> | undefined;
  const load = (): Promise<LoadedOnnxProvider> => {
    loaded ??= (async () => {
      const specifier = '@isla-memory/embedding-onnx';
      let module: { createOnnxEmbeddingProvider: (options: Record<string, unknown>) => LoadedOnnxProvider };
      try {
        module = await import(specifier) as typeof module;
      } catch {
        throw new Error('Local ONNX embedding requires the optional @isla-memory/embedding-onnx package');
      }
      return module.createOnnxEmbeddingProvider({
        modelDir: resolvedModelDir,
        dimensions: config.dimensions,
        ...(config.pooling === undefined ? {} : { pooling: config.pooling }),
        ...(config.maxSequenceLength === undefined ? {} : { maxSequenceLength: config.maxSequenceLength }),
        ...(resolvedModelPath === undefined ? {} : { modelPath: resolvedModelPath }),
      });
    })();
    return loaded;
  };
  return {
    mode: 'custom_provider',
    // Keep the configured (possibly relative) path in the fingerprint so moving a portable directory
    // does not invalidate existing vector generations.
    fingerprint: `onnx:${config.modelDir}:${config.modelPath ?? ''}:${config.dimensions}:${config.pooling ?? 'cls'}:${config.maxSequenceLength ?? 512}`,
    dimensions: config.dimensions,
    destination: 'local',
    embedBatch: async (texts) => (await load()).embedBatch([...texts]),
    dispose: async () => {
      const pending = loaded;
      loaded = undefined;
      if (pending === undefined) return;
      const provider = await pending.catch(() => undefined);
      await provider?.dispose?.();
    },
  };
}

export function isEmbeddingEnabled(config: EmbeddingConfig | undefined): config is RuntimeEmbedding {
  return config !== undefined && config.mode !== 'disabled';
}

export function embeddingProviderIdentity(provider: EmbeddingProvider): object | undefined {
  return customProviderIdentities.get(provider);
}

export function isEmbeddingPermitted(provider: EmbeddingProvider, allowExternal: boolean): boolean {
  try {
    checkEmbedding(provider, allowExternal);
    return true;
  } catch {
    return false;
  }
}

export function normalizeEmbeddingConfig(
  config: EmbeddingConfig,
  allowExternal: boolean,
  baseDir?: string,
): EmbeddingConfig {
  checkEmbedding(config, allowExternal);
  if (config.mode === 'disabled') return { mode: 'disabled' };
  if (config.mode === 'cloud') return { ...config };
  if (config.mode === 'onnx') {
    const provider = Object.freeze(onnxProvider(config, baseDir));
    customProviderIdentities.set(provider, config);
    return provider;
  }
  const normalized: CustomProvider = Object.freeze({
    mode: 'custom_provider',
    fingerprint: config.fingerprint.trim(),
    dimensions: config.dimensions,
    destination: config.destination,
    ...(config.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: config.requestTimeoutMs }),
    embedBatch: config.embedBatch.bind(config),
    ...(config.dispose ? { dispose: config.dispose.bind(config) } : {}),
  });
  customProviderIdentities.set(normalized, config);
  return normalized;
}

export function checkEmbedding(config: EmbeddingConfig, allowExternal: boolean): void {
  if (config.mode === 'disabled') return;
  if (config.mode === 'cloud') {
    requiredText(config.model, 300, 'embedding model');
    if (!isValidEmbeddingDimensions(config.mode, config.dimensions)) {
      throw new RangeError(`Invalid embedding dimensions: must be an integer between ${MIN_EMBEDDING_DIMENSIONS} and ${MAX_EMBEDDING_DIMENSIONS}`);
    }
    if ((config.sendDimensionsParam !== undefined && typeof config.sendDimensionsParam !== 'boolean') ||
        (config.requestTimeoutMs !== undefined && (!Number.isInteger(config.requestTimeoutMs) ||
          config.requestTimeoutMs < 1 || config.requestTimeoutMs > 2_147_483_647))) {
      throw new RangeError('Invalid embedding request options');
    }
    const url = modelEndpoint(config.baseUrl, 'embeddings');
    if (!isLoopback(url) && (!allowExternal || url.protocol !== 'https:')) {
      throw new Error('External embedding requires explicit permission and HTTPS');
    }
    return;
  }
  if (config.mode === 'onnx') {
    requiredText(config.modelDir, 1024, 'embedding modelDir');
    if (!isValidEmbeddingDimensions('onnx', config.dimensions)) {
      throw new RangeError('Local ONNX embedding dimensions must be 512 or 1024');
    }
    if (config.pooling !== undefined && config.pooling !== 'cls' && config.pooling !== 'mean') {
      throw new TypeError('Local ONNX pooling must be cls or mean');
    }
    if (config.maxSequenceLength !== undefined &&
        (!Number.isInteger(config.maxSequenceLength) || config.maxSequenceLength < 1 || config.maxSequenceLength > 4096)) {
      throw new RangeError('Invalid ONNX maxSequenceLength');
    }
    if (config.modelPath !== undefined) requiredText(config.modelPath, 1024, 'embedding modelPath');
    return;
  }
  if (config.mode === 'custom_provider') {
    requiredText(config.fingerprint, 300, 'embedding fingerprint');
    if (!isValidEmbeddingDimensions(config.mode, config.dimensions)) {
      throw new RangeError(`Invalid embedding dimensions: must be an integer between ${MIN_EMBEDDING_DIMENSIONS} and ${MAX_EMBEDDING_DIMENSIONS}`);
    }
    if (config.requestTimeoutMs !== undefined && (!Number.isInteger(config.requestTimeoutMs) ||
        config.requestTimeoutMs < 1 || config.requestTimeoutMs > 2_147_483_647)) {
      throw new RangeError('Invalid embedding request options');
    }
    if (config.destination !== 'local' && config.destination !== 'external') {
      throw new TypeError('Custom embedding provider must declare a local or external destination');
    }
    if (typeof config.embedBatch !== 'function') {
      throw new TypeError('Custom embedding provider requires an embedBatch function');
    }
    if (config.dispose !== undefined && typeof config.dispose !== 'function') {
      throw new TypeError('Custom embedding provider dispose must be a function');
    }
    if (config.destination === 'external' && !allowExternal) {
      throw new Error('External embedding requires explicit permission');
    }
    return;
  }
  throw new TypeError('Unknown embedding mode');
}

export function embeddingFingerprint(config: EmbeddingProvider): string {
  if (config.mode === 'custom_provider') {
    return createHash('sha256').update(JSON.stringify([2, config.fingerprint.trim(), config.dimensions])).digest('hex');
  }
  return createHash('sha256').update(JSON.stringify([1, modelEndpoint(config.baseUrl, 'embeddings').href,
    config.model, config.dimensions, config.sendDimensionsParam === true])).digest('hex');
}

function quantize(input: unknown, dimensions: number): Buffer {
  if ((!Array.isArray(input) && !(input instanceof Float32Array)) || input.length !== dimensions) {
    throw new Error('Invalid embedding vector');
  }
  let scale = 0;
  for (let i = 0; i < dimensions; i++) {
    const value = input[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid embedding vector');
    const abs = Math.abs(value);
    if (abs > scale) scale = abs;
  }
  if (scale === 0) throw new Error('Invalid embedding norm');
  let sumSq = 0;
  for (let i = 0; i < dimensions; i++) {
    const scaled = input[i]! / scale;
    sumSq += scaled * scaled;
  }
  const norm = scale * Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid embedding norm');
  const result = Buffer.alloc(dimensions);
  for (let i = 0; i < dimensions; i++) result.writeInt8(Math.round(input[i]! / norm * 127), i);
  return result;
}

async function embedCustom(
  config: CustomProvider,
  inputs: readonly string[],
  lifecycle: AbortSignal,
): Promise<Buffer[]> {
  const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(config.requestTimeoutMs ?? 30_000)]);
  signal.throwIfAborted();
  const pending = Promise.resolve().then(() => config.embedBatch([...inputs], signal));
  // Prevent an unhandled rejection if the caller aborts before the provider settles.
  pending.catch(() => {});
  const batch = await new Promise<readonly (Float32Array | readonly number[])[]>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
  signal.throwIfAborted();
  if (!Array.isArray(batch) || batch.length !== inputs.length) throw new Error('Invalid embedding batch');
  return batch.map(item => quantize(item, config.dimensions));
}

export async function embed(config: EmbeddingProvider, inputs: readonly string[], lifecycle: AbortSignal): Promise<Buffer[]> {
  if (inputs.length === 0) return [];
  if (config.mode === 'custom_provider') return embedCustom(config, inputs, lifecycle);
  const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(config.requestTimeoutMs ?? 10_000)]);
  const payload = await postJson({
    url: modelEndpoint(config.baseUrl, 'embeddings'),
    headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : undefined,
    body: { model: config.model, input: inputs, encoding_format: 'float',
      ...(config.sendDimensionsParam ? { dimensions: config.dimensions } : {}) },
    signal,
    maxBytes: inputs.length * config.dimensions * 32 + 16_384,
    label: 'Embedding',
    statusOnMissingBody: true,
  }) as { data?: Array<{ index: number; embedding: unknown }> } | null;
  if (!Array.isArray(payload?.data) || payload.data.length !== inputs.length) throw new Error('Invalid embedding batch');
  const rows: Buffer[] = [];
  for (const item of payload.data) {
    if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= inputs.length || rows[item.index]) {
      throw new Error('Invalid embedding index');
    }
    rows[item.index] = quantize(item.embedding, config.dimensions);
  }
  return rows;
}
