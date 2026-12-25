/**
 * Zero-import shared configuration defaults, numeric bounds, and range predicates.
 *
 * Kept free of relative imports so Core (NodeNext `.js`), WebUI (Vite bundler `.ts`),
 * and `node --test` (native TypeScript type-stripping) all consume the exact same file.
 */

export const MIN_EMBEDDING_DIMENSIONS = 256;
export const MAX_EMBEDDING_DIMENSIONS = 4_096;
export const ONNX_EMBEDDING_DIMENSIONS = [512, 1024] as const;

export function isValidEmbeddingDimensions(mode: string, dimensions: unknown): dimensions is number {
  if (mode === 'disabled') return true;
  if (mode === 'onnx') {
    return dimensions === 512 || dimensions === 1024;
  }
  return (
    typeof dimensions === 'number'
    && Number.isInteger(dimensions)
    && dimensions >= MIN_EMBEDDING_DIMENSIONS
    && dimensions <= MAX_EMBEDDING_DIMENSIONS
  );
}

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

export const COLLECTION_DEFAULTS = {
  allowExternalCloudModels: true,
} as const;

export const EPISODE_RETENTION_DEFAULTS = {
  maxDays: 90,
  maxRowsPerBot: 50_000,
} as const;

export const EPISODE_RETENTION_LIMITS = {
  maxDays: { min: 1, max: 3_650 },
  maxRowsPerBot: { min: 100, max: 10_000_000 },
} as const;

export const EXTRACTION_DEFAULTS = {
  pollIntervalMs: 5_000,
  recallGracePeriodMs: 180_000,
  extractOverlapMessages: 5,
  privateTurnThreshold: 20,
  groupMsgThreshold: 50,
  privateIdleTimeoutMs: 900_000,
  groupIdleTimeoutMs: 720_000,
  minGroupExtractCooldownMs: 180_000,
  privateMaxBatchMessages: 40,
  groupMaxBatchMessages: 80,
  requestTimeoutMs: 300_000,
  dailyMaxLlmCalls: 0,
} as const;

export const EXTRACTION_IMAGE_DEFAULTS = {
  enabled: false,
  maxPerBatch: 4,
} as const;

export const REFLECTION_DEFAULTS = {
  enabled: true,
  intervalDays: 7,
  maxEpisodesPerChunk: 100,
  pollIntervalMs: 60_000,
} as const;

export const REFLECTION_LIMITS = {
  intervalDays: { min: 1, max: 90 },
  maxEpisodesPerChunk: { min: 10, max: 500 },
  pollIntervalMs: { min: 1_000, max: 86_400_000 },
} as const;

export const INGESTION_DEFAULTS = {
  enabled: true,
  groupMode: 'blocklist' as const,
  groupIds: [] as readonly string[],
  privateMode: 'blocklist' as const,
  privateIds: [] as readonly string[],
} as const;

export const DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS = 60_000;

export const ONEBOT_HEARTBEAT_LIMITS = {
  min: 1_000,
  max: 3_600_000,
} as const;

export function isValidOneBotHeartbeatTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= ONEBOT_HEARTBEAT_LIMITS.min
    && value <= ONEBOT_HEARTBEAT_LIMITS.max
  );
}
