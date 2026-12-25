import {
  COLLECTION_DEFAULTS,
  EPISODE_RETENTION_DEFAULTS,
  EPISODE_RETENTION_LIMITS,
  EXTRACTION_DEFAULTS,
  EXTRACTION_IMAGE_DEFAULTS,
  INGESTION_DEFAULTS,
  REFLECTION_DEFAULTS,
  REFLECTION_LIMITS,
} from './constraints.js';
import { id } from '../common/identity.js';
import { normalizeEmbeddingConfig } from '../llm/embedding.js';
import { checkModel } from '../llm/model.js';
import { normalizeRerankerConfig } from '../recall/reranker.js';
import { checkTimeZone, defaultTimeZone } from '../common/time-format.js';
import { requiredText } from '../common/text.js';
import type {
  CollectionPolicy, EpisodeRetentionConfig, ExtractionImageConfig,
  ExtractionTriggers, ExtractorConfig, IngestionListMode, IngestionPolicy, MemoryCoreConfig, ReflectionConfig, Scope,
} from '../types.js';

export const collectionDefaults: Required<CollectionPolicy> = { ...COLLECTION_DEFAULTS };

export const extractionDefaults: Required<ExtractionTriggers> = { ...EXTRACTION_DEFAULTS };

export const extractionImageDefaults: Required<ExtractionImageConfig> = { ...EXTRACTION_IMAGE_DEFAULTS };

export const episodeRetentionDefaults: Required<EpisodeRetentionConfig> = { ...EPISODE_RETENTION_DEFAULTS };

export const reflectionDefaults: Required<ReflectionConfig> = { ...REFLECTION_DEFAULTS };

export const defaultRrfK = 60;

/** Resolves the effective Stage 1 episodic segmentation model (`episodeLlm` with fallback to `extractorLlm`). */
export function resolveEpisodeModel(config: MemoryCoreConfig): ExtractorConfig | undefined {
  return config.episodeLlm ?? config.extractorLlm;
}

/** Resolves the effective Stage 2 real-time semantic model (`semanticLlm` with fallback to `extractorLlm`). */
export function resolveSemanticModel(config: MemoryCoreConfig): ExtractorConfig | undefined {
  return config.semanticLlm ?? config.extractorLlm;
}

/** Resolves the effective Stage 2 periodic reflection model (`reflectionLlm` with fallback to `extractorLlm`). */
export function resolveReflectionModel(config: MemoryCoreConfig): ExtractorConfig | undefined {
  return config.reflectionLlm ?? config.extractorLlm;
}

function normalizeEpisodeRetention(
  base: EpisodeRetentionConfig | undefined,
  patch: EpisodeRetentionConfig | undefined,
): Required<EpisodeRetentionConfig> {
  const merged = { ...episodeRetentionDefaults, ...base, ...patch };
  const checkInt = (name: string, value: unknown, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`Invalid episodeRetention.${name}`);
    }
    return value;
  };
  return {
    maxDays: checkInt('maxDays', merged.maxDays, EPISODE_RETENTION_LIMITS.maxDays.min, EPISODE_RETENTION_LIMITS.maxDays.max),
    maxRowsPerBot: checkInt(
      'maxRowsPerBot',
      merged.maxRowsPerBot,
      EPISODE_RETENTION_LIMITS.maxRowsPerBot.min,
      EPISODE_RETENTION_LIMITS.maxRowsPerBot.max,
    ),
  };
}

function normalizeExtractionImages(
  base: ExtractionImageConfig | undefined,
  patch: ExtractionImageConfig | undefined,
): Required<ExtractionImageConfig> {
  const merged = { ...extractionImageDefaults, ...base, ...patch };
  if (typeof merged.enabled !== 'boolean') throw new TypeError('extractionImages.enabled must be boolean');
  if (!Number.isInteger(merged.maxPerBatch) || merged.maxPerBatch < 1 || merged.maxPerBatch > 8) {
    throw new RangeError('Invalid extractionImages.maxPerBatch');
  }
  return { enabled: merged.enabled, maxPerBatch: merged.maxPerBatch };
}

function normalizeReflection(
  base: ReflectionConfig | undefined,
  patch: ReflectionConfig | undefined,
): Required<ReflectionConfig> {
  const merged = { ...reflectionDefaults, ...base, ...patch };
  if (typeof merged.enabled !== 'boolean') throw new TypeError('reflection.enabled must be boolean');
  const checkInt = (name: string, value: unknown, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`Invalid reflection.${name}`);
    }
    return value;
  };
  return {
    enabled: merged.enabled,
    intervalDays: checkInt('intervalDays', merged.intervalDays, REFLECTION_LIMITS.intervalDays.min, REFLECTION_LIMITS.intervalDays.max),
    maxEpisodesPerChunk: checkInt(
      'maxEpisodesPerChunk',
      merged.maxEpisodesPerChunk,
      REFLECTION_LIMITS.maxEpisodesPerChunk.min,
      REFLECTION_LIMITS.maxEpisodesPerChunk.max,
    ),
    pollIntervalMs: checkInt('pollIntervalMs', merged.pollIntervalMs, REFLECTION_LIMITS.pollIntervalMs.min, REFLECTION_LIMITS.pollIntervalMs.max),
  };
}

export const ingestionDefaults: Required<IngestionPolicy> = {
  enabled: INGESTION_DEFAULTS.enabled,
  groupMode: INGESTION_DEFAULTS.groupMode,
  groupIds: [...INGESTION_DEFAULTS.groupIds],
  privateMode: INGESTION_DEFAULTS.privateMode,
  privateIds: [...INGESTION_DEFAULTS.privateIds],
};

function normalizeIngestionMode(field: 'groupMode' | 'privateMode', value: unknown): IngestionListMode {
  if (value === 'allowlist' || value === 'blocklist') return value;
  throw new TypeError(`ingestion.${field} must be "allowlist" or "blocklist"`);
}

function normalizeIngestion(
  base: IngestionPolicy | undefined,
  patch: IngestionPolicy | undefined,
): Required<IngestionPolicy> {
  const merged = { ...ingestionDefaults, ...base, ...patch };
  if (typeof merged.enabled !== 'boolean') {
    throw new TypeError('ingestion.enabled must be boolean');
  }
  const groupMode = normalizeIngestionMode('groupMode', merged.groupMode);
  const privateMode = normalizeIngestionMode('privateMode', merged.privateMode);
  const groupIds = copyIds(merged.groupIds) ?? [];
  const privateIds = copyIds(merged.privateIds) ?? [];
  return {
    enabled: merged.enabled,
    groupMode,
    groupIds,
    privateMode,
    privateIds,
  };
}

function copyIds(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values)) throw new TypeError('Expected an array of collection IDs');
  return [...new Set([...values].map((value) => id(value, 'collection ID')))];
}

const removedCollectionKeys = new Set(['blockedGroupIds', 'blockedPrivateChatIds']);

export function assertValidCollectionInput(raw: unknown, label?: string): void {
  if (raw === undefined) return;
  const prefix = label ? `${label}: ` : '';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${prefix}collection must be a plain object`);
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (removedCollectionKeys.has(key)) {
      throw new TypeError(
        `${prefix}legacy collection.${key} has been removed; migrate per-bot allow/block lists to "ingestion"`,
      );
    }
    if (key !== 'allowExternalCloudModels') {
      throw new TypeError(`${prefix}Unknown key "collection.${key}"`);
    }
  }
}

export function mergeConfig(
  base: MemoryCoreConfig,
  patch: MemoryCoreConfig,
  options?: { readonly dataDir?: string },
): MemoryCoreConfig {
  assertValidCollectionInput(base.collection);
  assertValidCollectionInput(patch.collection);
  const merged = { ...base, ...patch };
  const collection = { ...base.collection, ...patch.collection };
  const { allowExternalCloudModels } = collection;
  if (allowExternalCloudModels !== undefined && typeof allowExternalCloudModels !== 'boolean') {
    throw new TypeError('allowExternalCloudModels must be boolean');
  }
  const copiedCollection: Required<CollectionPolicy> = {
    allowExternalCloudModels: allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels,
  };
  if (merged.sqliteSynchronous !== undefined && merged.sqliteSynchronous !== 'NORMAL' &&
      merged.sqliteSynchronous !== 'FULL') throw new TypeError('Invalid SQLite synchronous mode');
  if (merged.outboundSource !== undefined && merged.outboundSource !== 'host_hook' &&
      merged.outboundSource !== 'message_sent') throw new TypeError('Invalid outbound source');

  const triggers: Required<ExtractionTriggers> = { ...extractionDefaults, ...base.triggers, ...patch.triggers };
  for (const key of Object.keys(extractionDefaults) as Array<keyof ExtractionTriggers>) {
    const value = triggers[key];
    const min = key === 'pollIntervalMs' || key === 'requestTimeoutMs' ||
      key === 'privateMaxBatchMessages' || key === 'groupMaxBatchMessages' || key.endsWith('Threshold')
      ? 1
      : 0;
    const max = key === 'privateMaxBatchMessages' || key === 'groupMaxBatchMessages'
      ? 200
      : key === 'extractOverlapMessages'
        ? 20
        : 2_147_483_647;
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`Invalid ${key}`);
  }

  const timeZone = checkTimeZone(merged.timeZone ?? defaultTimeZone);
  const botName = merged.botName === undefined ? undefined : requiredText(merged.botName, 256, 'botName');
  const extractorLlm = { ...(merged.extractorLlm ?? { mode: 'disabled' as const }) };
  checkModel(extractorLlm, copiedCollection.allowExternalCloudModels);

  let episodeLlm: ExtractorConfig | undefined;
  if (merged.episodeLlm !== undefined) {
    episodeLlm = { ...merged.episodeLlm };
    checkModel(episodeLlm, copiedCollection.allowExternalCloudModels);
  }

  let semanticLlm: ExtractorConfig | undefined;
  if (merged.semanticLlm !== undefined) {
    semanticLlm = { ...merged.semanticLlm };
    checkModel(semanticLlm, copiedCollection.allowExternalCloudModels);
  }

  let reflectionLlm: ExtractorConfig | undefined;
  if (merged.reflectionLlm !== undefined) {
    reflectionLlm = { ...merged.reflectionLlm };
    checkModel(reflectionLlm, copiedCollection.allowExternalCloudModels);
  }

  const embedding = normalizeEmbeddingConfig(
    merged.embedding ?? { mode: 'disabled' as const },
    copiedCollection.allowExternalCloudModels,
    options?.dataDir,
  );
  const reranker = normalizeRerankerConfig(
    merged.reranker ?? { mode: 'disabled' as const },
    copiedCollection.allowExternalCloudModels,
  );
  const retrieval = { ...base.retrieval, ...patch.retrieval };
  const rrfK = retrieval.rrfK === undefined ? defaultRrfK : retrieval.rrfK;
  if (!Number.isSafeInteger(rrfK) || rrfK < 1 || rrfK > 1_000) throw new RangeError('rrfK must be 1..1000');
  const annIndex = retrieval.annIndex === undefined ? 'enabled' : retrieval.annIndex;
  if (annIndex !== 'disabled' && annIndex !== 'enabled') throw new TypeError('Invalid retrieval.annIndex mode');

  const episodeRetention = normalizeEpisodeRetention(base.episodeRetention, patch.episodeRetention);
  const extractionImages = normalizeExtractionImages(base.extractionImages, patch.extractionImages);
  const reflection = normalizeReflection(base.reflection, patch.reflection);
  const ingestion = normalizeIngestion(base.ingestion, patch.ingestion);

  return {
    ...merged,
    collection: copiedCollection,
    ingestion,
    extractorLlm,
    ...(episodeLlm === undefined ? {} : { episodeLlm }),
    ...(semanticLlm === undefined ? {} : { semanticLlm }),
    ...(reflectionLlm === undefined ? {} : { reflectionLlm }),
    embedding,
    reranker,
    triggers,
    timeZone,
    ...(botName === undefined ? {} : { botName }),
    episodeRetention,
    extractionImages,
    reflection,
    retrieval: { rrfK, annIndex },
  };
}

/**
 * Evaluates whether a chat is collectible:
 * 1. Per-bot `ingestion.enabled === false` stops all collection for this bot.
 * 2. Per-bot mode (`allowlist` | `blocklist`) filters group/private chats;
 *    an empty default blocklist allows all chats.
 */
export function isCollectible(config: MemoryCoreConfig, scope: Scope, chatId: string): boolean {
  const ingestion = config.ingestion;
  if (ingestion === undefined) return true;
  if (ingestion.enabled === false) return false;

  const mode = scope === 'group' ? (ingestion.groupMode ?? 'blocklist') : (ingestion.privateMode ?? 'blocklist');
  const ids = scope === 'group' ? (ingestion.groupIds ?? []) : (ingestion.privateIds ?? []);
  if (mode === 'allowlist') return ids.includes(chatId);
  return !ids.includes(chatId);
}
