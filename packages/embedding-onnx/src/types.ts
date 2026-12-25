import type { OnnxEmbeddingPool } from './pool.js';

export type PoolingStrategy = 'cls' | 'mean';
export type InputDtype = 'int64' | 'int32';

export interface TokenizedBatch {
  readonly batchSize: number;
  readonly seqLen: number;
  readonly inputIds: readonly number[];
  readonly attentionMask: readonly number[];
  readonly tokenTypeIds: readonly number[];
}

export interface OnnxTokenizer {
  readonly tokenizeBatch: (texts: readonly string[], maxSequenceLength: number) => TokenizedBatch;
}

export type OnnxTensorData =
  | Float32Array
  | Float64Array
  | Uint16Array
  | BigInt64Array
  | Int32Array
  | ArrayLike<number>;

export interface OnnxTensorLike {
  readonly dims: readonly number[];
  readonly data: OnnxTensorData;
  readonly type?: string;
}

export interface OnnxSessionOptions {
  readonly executionProviders?: readonly string[];
  readonly intraOpNumThreads?: number;
  readonly interOpNumThreads?: number;
  readonly graphOptimizationLevel?: 'disabled' | 'basic' | 'extended' | 'all';
}

export interface OnnxSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly run: (feeds: Readonly<Record<string, OnnxTensorLike>>) => Promise<Readonly<Record<string, OnnxTensorLike>>>;
  readonly release?: () => Promise<void> | void;
}

export interface OnnxRuntimeLike {
  readonly InferenceSession: {
    readonly create: (modelPath: string, options?: OnnxSessionOptions) => Promise<OnnxSessionLike>;
  };
  readonly Tensor: new (
    type: InputDtype,
    data: BigInt64Array | Int32Array,
    dims: readonly number[],
  ) => OnnxTensorLike;
}

export interface PoolEntryStats {
  readonly key: string;
  readonly modelPath: string;
  readonly loaded: boolean;
  readonly handleCount: number;
  readonly inFlight: number;
  readonly loads: number;
  readonly releases: number;
  readonly idleReleases: number;
  readonly batches: number;
  readonly texts: number;
  readonly lastUsedAt: number | null;
}

export interface PoolEvent {
  readonly type: 'load' | 'release' | 'idle_release' | 'load_error';
  readonly key: string;
  readonly modelPath: string;
  readonly error?: unknown;
}

export interface OnnxEmbeddingProviderOptions {
  readonly modelDir?: string;
  readonly modelPath?: string;
  readonly tokenizerPath?: string;
  readonly tokenizer?: OnnxTokenizer;
  readonly modelId?: string;
  readonly fingerprint?: string;
  readonly dimensions: number;
  readonly pooling?: PoolingStrategy;
  readonly normalize?: boolean;
  readonly maxSequenceLength?: number;
  readonly maxBatchSize?: number;
  readonly inputDtype?: InputDtype;
  readonly outputName?: string;
  readonly executionProviders?: readonly string[];
  readonly intraOpNumThreads?: number;
  readonly interOpNumThreads?: number;
  readonly graphOptimizationLevel?: 'disabled' | 'basic' | 'extended' | 'all';
  readonly idleReleaseMs?: number;
  readonly requestTimeoutMs?: number;
  readonly pool?: OnnxEmbeddingPool;
  readonly runtime?: OnnxRuntimeLike | (() => Promise<OnnxRuntimeLike> | OnnxRuntimeLike);
}

/** Matches isla-memory Core `EmbeddingConfig` (`custom_provider`) verbatim. */
export interface OnnxEmbeddingProvider {
  readonly mode: 'custom_provider';
  readonly fingerprint: string;
  readonly dimensions: number;
  readonly destination: 'local';
  readonly requestTimeoutMs?: number;
  readonly embedBatch: (texts: readonly string[], signal?: AbortSignal) => Promise<Float32Array[]>;
  readonly dispose: () => Promise<void>;
  readonly warmup: (signal?: AbortSignal) => Promise<void>;
  readonly getStats: () => PoolEntryStats;
}
