import { buildDefaultFingerprint, resolveOfflineModelFiles } from './offline.js';
import { DEFAULT_IDLE_RELEASE_MS, defaultOnnxEmbeddingPool } from './pool.js';
import { createInputFeeds, extractEmbeddings } from './tensor.js';
import type { OnnxEmbeddingProvider, OnnxEmbeddingProviderOptions } from './types.js';

function assertPositiveInt(value: number, label: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label} must be an integer between 1 and ${max}`);
  }
  return value;
}

export function createOnnxEmbeddingProvider(options: OnnxEmbeddingProviderOptions): OnnxEmbeddingProvider {
  if (!options || typeof options !== 'object') {
    throw new TypeError('ONNX embedding provider options are required');
  }
  const dimensions = assertPositiveInt(options.dimensions, 'dimensions', 4096);
  const pooling = options.pooling ?? 'cls';
  if (pooling !== 'cls' && pooling !== 'mean') {
    throw new TypeError(`Unsupported ONNX pooling strategy: ${String(pooling)}`);
  }
  const normalize = options.normalize ?? true;
  const maxSequenceLength = assertPositiveInt(options.maxSequenceLength ?? 512, 'maxSequenceLength', 8192);
  const maxBatchSize = assertPositiveInt(options.maxBatchSize ?? 16, 'maxBatchSize', 512);
  const inputDtype = options.inputDtype ?? 'int64';
  if (inputDtype !== 'int64' && inputDtype !== 'int32') {
    throw new TypeError(`Unsupported ONNX inputDtype: ${String(inputDtype)}`);
  }
  const idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS;
  if (!Number.isInteger(idleReleaseMs) || idleReleaseMs < 0 || idleReleaseMs > 2_147_483_647) {
    throw new RangeError('idleReleaseMs must be an integer between 0 and 2147483647');
  }
  if (options.requestTimeoutMs !== undefined) {
    assertPositiveInt(options.requestTimeoutMs, 'requestTimeoutMs', 2_147_483_647);
  }
  const executionProviders = options.executionProviders ? [...options.executionProviders] : ['cpu'];
  if (executionProviders.length === 0 || executionProviders.some((p) => !p.trim())) {
    throw new TypeError('executionProviders must be a non-empty list of provider names');
  }
  if (options.intraOpNumThreads !== undefined) {
    assertPositiveInt(options.intraOpNumThreads, 'intraOpNumThreads', 1024);
  }
  if (options.interOpNumThreads !== undefined) {
    assertPositiveInt(options.interOpNumThreads, 'interOpNumThreads', 1024);
  }
  const graphOptimizationLevel = options.graphOptimizationLevel ?? 'all';
  if (
    graphOptimizationLevel !== 'disabled' &&
    graphOptimizationLevel !== 'basic' &&
    graphOptimizationLevel !== 'extended' &&
    graphOptimizationLevel !== 'all'
  ) {
    throw new TypeError(`Unsupported graphOptimizationLevel: ${String(graphOptimizationLevel)}`);
  }

  const files = resolveOfflineModelFiles({
    ...(options.modelDir === undefined ? {} : { modelDir: options.modelDir }),
    ...(options.modelPath === undefined ? {} : { modelPath: options.modelPath }),
    ...(options.tokenizerPath === undefined ? {} : { tokenizerPath: options.tokenizerPath }),
    hasCustomTokenizer: options.tokenizer !== undefined,
    ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
  });

  const fingerprint = buildDefaultFingerprint({
    ...(options.fingerprint === undefined ? {} : { explicitFingerprint: options.fingerprint }),
    files,
    pooling,
    normalize,
    maxSequenceLength,
    dimensions,
  });

  const pool = options.pool ?? defaultOnnxEmbeddingPool;
  const handle = pool.attach({
    modelPath: files.modelPath,
    ...(files.tokenizerPath === undefined ? {} : { tokenizerPath: files.tokenizerPath }),
    ...(options.tokenizer === undefined ? {} : { customTokenizer: options.tokenizer }),
    executionProviders,
    ...(options.intraOpNumThreads === undefined ? {} : { intraOpNumThreads: options.intraOpNumThreads }),
    ...(options.interOpNumThreads === undefined ? {} : { interOpNumThreads: options.interOpNumThreads }),
    graphOptimizationLevel,
    idleReleaseMs,
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
  });

  return {
    mode: 'custom_provider',
    fingerprint,
    dimensions,
    destination: 'local',
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    async embedBatch(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
      signal?.throwIfAborted();
      if (texts.length === 0) return [];
      const vectors: Float32Array[] = [];
      for (let start = 0; start < texts.length; start += maxBatchSize) {
        signal?.throwIfAborted();
        const slice = texts.slice(start, start + maxBatchSize);
        const batchVectors = await handle.run(
          slice.length,
          async ({ runtime, session, tokenizer }) => {
            const batch = tokenizer.tokenizeBatch(slice, maxSequenceLength);
            const feeds = createInputFeeds(runtime, session.inputNames, batch, inputDtype);
            const outputs = await session.run(feeds);
            return extractEmbeddings(outputs, session.outputNames, batch, {
              dimensions,
              pooling,
              normalize,
              ...(options.outputName === undefined ? {} : { outputName: options.outputName }),
            });
          },
          signal,
        );
        vectors.push(...batchVectors);
      }
      return vectors;
    },
    dispose: () => handle.dispose(),
    warmup: (signal?: AbortSignal) => handle.warmup(signal),
    getStats: () => handle.getStats(),
  };
}
