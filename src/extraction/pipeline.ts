import type Database from 'better-sqlite3';
import { defaultTimeZone } from '../common/time-format.js';
import {
  collectionDefaults, extractionDefaults, reflectionDefaults,
  resolveEpisodeModel, resolveReflectionModel, resolveSemanticModel,
} from '../config/config.js';
import { createBackgroundJob, createRetryBackoff } from '../llm/background-job.js';
import { createDailyLlmQuota } from '../llm/daily-quota.js';
import type { DailyLlmQuota } from '../llm/daily-quota.js';
import { checkModel } from '../llm/model.js';
import { createMemoryStore } from '../storage/memory-store.js';
import type { MemoryStore } from '../storage/memory-store.js';
import type { ExtractorConfig, MemoryCoreConfig } from '../types.js';
import type { VectorEngine } from '../vectors/index.js';
import {
  createEpisodeBatchSelector, createEpisodeProcessor,
  type CommitEpisodeStats,
} from './episode-extraction.js';
import {
  createReflectionBatchSelector, createReflectionProcessor,
  type ReflectChunkStats,
} from './global-reflection.js';
import {
  createSemanticBatchSelector, createSemanticProcessor,
  type ProcessEpisodeStats, type SemanticVectorMatcher,
} from './semantic-extraction.js';

export type ExtractionStage = 'episode' | 'semantic' | 'reflection';

export interface ExtractionStageRunOptions {
  readonly bypassBudget?: boolean;
  readonly forceDue?: boolean;
}

export interface ExtractionStageRetryEntry {
  readonly key: string;
  readonly attempts: number;
  readonly after: number;
}

export interface ExtractionStageStatus {
  readonly running: boolean;
  readonly stopped: boolean;
  readonly retries: readonly ExtractionStageRetryEntry[];
}

export interface ExtractionPipelineStatus {
  readonly episode: ExtractionStageStatus;
  readonly semantic: ExtractionStageStatus;
  readonly reflection: ExtractionStageStatus;
}

export interface ExtractionPipelineDeps {
  readonly db: Database.Database;
  readonly getConfig: () => MemoryCoreConfig;
  readonly store?: MemoryStore;
  readonly quota?: DailyLlmQuota;
  readonly botSelfId?: string;
  readonly sweepRaw?: (now?: number) => void;
  readonly vectors?: Pick<VectorEngine, 'activeGeneration' | 'embedForMatch'>;
}

export interface ExtractionPipeline {
  start(): void;
  reconfigure(): void;
  stop(): void;
  runStage(
    stage: 'episode',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<CommitEpisodeStats | undefined>;
  runStage(
    stage: 'semantic',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<ProcessEpisodeStats | undefined>;
  runStage(
    stage: 'reflection',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<ReflectChunkStats | undefined>;
  runStage(
    stage: ExtractionStage,
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<CommitEpisodeStats | ProcessEpisodeStats | ReflectChunkStats | undefined>;
  status(): ExtractionPipelineStatus;
}

interface StageWork<TItem> {
  readonly key: string;
  readonly item: TItem;
}

interface StageExecutionContext {
  readonly config: MemoryCoreConfig;
  readonly model: Exclude<ExtractorConfig, { mode: 'disabled' }>;
  readonly timeZone: string;
  readonly signal: AbortSignal;
  readonly now: number;
  readonly takeBudget: () => boolean;
}

interface StageRunnerSpec<TItem, TResult> {
  readonly label: string;
  readonly resolveModel: (config: MemoryCoreConfig) => ExtractorConfig | undefined;
  readonly isEnabled?: (config: MemoryCoreConfig, options?: ExtractionStageRunOptions) => boolean;
  readonly intervalMs: (config: MemoryCoreConfig) => number;
  readonly beforeSelect?: (now: number) => void;
  readonly select: (
    config: MemoryCoreConfig,
    now: number,
    isReady: (key: string) => boolean,
    options?: ExtractionStageRunOptions,
  ) => StageWork<TItem> | undefined;
  readonly execute: (
    item: TItem,
    ctx: StageExecutionContext,
  ) => Promise<{ readonly result: TResult | undefined; readonly resetRetry: boolean }>;
}

interface StageRunner<TResult> {
  start(): void;
  reconfigure(): void;
  stop(): void;
  runOnce(
    controllerSignal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<TResult | undefined>;
  status(): ExtractionStageStatus;
}

export function createExtractionPipeline(deps: ExtractionPipelineDeps): ExtractionPipeline {
  const { db, getConfig, botSelfId } = deps;
  const store = deps.store ?? createMemoryStore(db);
  const quota = deps.quota ?? createDailyLlmQuota(db);
  const sweepRaw = deps.sweepRaw ?? (() => {});
  const vectorMatcher: SemanticVectorMatcher | undefined = deps.vectors
    ? {
        activeGeneration: () => deps.vectors!.activeGeneration(),
        embedForMatch: (texts, signal) => deps.vectors!.embedForMatch(texts, signal),
      }
    : undefined;

  function createStageRunner<TItem, TResult>(spec: StageRunnerSpec<TItem, TResult>): StageRunner<TResult> {
    const retries = createRetryBackoff();
    let activeRuns = 0;

    async function runOnce(
      controllerSignal: AbortSignal,
      now = Date.now(),
      options?: ExtractionStageRunOptions,
    ): Promise<TResult | undefined> {
      const config = getConfig();
      if (spec.isEnabled && !spec.isEnabled(config, options)) return undefined;
      const model = spec.resolveModel(config);
      if (!model || model.mode === 'disabled') return undefined;

      const dailyCap = config.triggers?.dailyMaxLlmCalls ?? extractionDefaults.dailyMaxLlmCalls;
      const bypassBudget = options?.bypassBudget === true;
      if (!bypassBudget && !quota.canTake(now, dailyCap)) return undefined;

      activeRuns += 1;
      let work: StageWork<TItem> | undefined;
      try {
        spec.beforeSelect?.(now);
        work = spec.select(config, now, (key) => retries.ready(key, now), options);
        if (!work) return undefined;

        checkModel(model, config.collection?.allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels);
        const signal = AbortSignal.any([
          controllerSignal,
          AbortSignal.timeout(config.triggers?.requestTimeoutMs ?? extractionDefaults.requestTimeoutMs),
        ]);
        const outcome = await spec.execute(work.item, {
          config,
          model,
          timeZone: config.timeZone ?? defaultTimeZone,
          signal,
          now,
          takeBudget: () => (bypassBudget ? true : quota.take(now, dailyCap)),
        });
        if (outcome.resetRetry) retries.reset(work.key);
        return outcome.result;
      } catch (error) {
        if (!controllerSignal.aborted) {
          process.emitWarning(`${spec.label} failed: ${String(error)}`);
          if (work && getConfig() === config) {
            retries.fail(work.key, Date.now());
          }
        }
        return undefined;
      } finally {
        activeRuns -= 1;
      }
    }

    const job = createBackgroundJob({
      enabled: () => {
        const config = getConfig();
        if (spec.isEnabled && !spec.isEnabled(config)) return false;
        const model = spec.resolveModel(config);
        return model !== undefined && model.mode !== 'disabled';
      },
      intervalMs: () => spec.intervalMs(getConfig()),
      run: async (controllerSignal) => {
        await runOnce(controllerSignal);
      },
      label: spec.label,
    });

    return {
      start: job.start,
      reconfigure() {
        retries.clear();
        job.restart();
      },
      stop: job.stop,
      runOnce,
      status() {
        return {
          running: job.running || activeRuns > 0,
          stopped: job.stopped,
          retries: retries.list().map(([key, entry]) => ({ key, ...entry })),
        };
      },
    };
  }

  const episodeSelector = createEpisodeBatchSelector(db);
  const episodeProcessor = createEpisodeProcessor(db, store);
  const episodeStage = createStageRunner({
    label: 'Episode extractor worker',
    resolveModel: resolveEpisodeModel,
    intervalMs: (config) => config.triggers?.pollIntervalMs ?? extractionDefaults.pollIntervalMs,
    beforeSelect: (now) => sweepRaw(now),
    select: (config, now, isReady) => {
      const batch = episodeSelector.choose(config, now, isReady);
      return batch ? { key: episodeSelector.keyOf(batch.cursor), item: batch } : undefined;
    },
    execute: async (batch, ctx) => {
      const drafts = await episodeProcessor.extractBatch(batch, {
        model: ctx.model,
        timeZone: ctx.timeZone,
        signal: ctx.signal,
        extractionImages: ctx.config.extractionImages,
        botSelfId,
        botName: ctx.config.botName,
        takeBudget: ctx.takeBudget,
      });
      if (drafts && !ctx.signal.aborted && getConfig() === ctx.config) {
        sweepRaw();
        const stats = episodeProcessor.commitBatch(batch, drafts, { timeZone: ctx.timeZone });
        return { result: stats, resetRetry: true };
      }
      return { result: undefined, resetRetry: false };
    },
  });

  const semanticSelector = createSemanticBatchSelector(db);
  const semanticProcessor = createSemanticProcessor(db, store);
  const semanticStage = createStageRunner({
    label: 'Semantic extractor worker',
    resolveModel: resolveSemanticModel,
    intervalMs: (config) => config.triggers?.pollIntervalMs ?? extractionDefaults.pollIntervalMs,
    select: (_config, _now, isReady) => {
      const chosen = semanticSelector.choose(isReady);
      return chosen ? { key: chosen.id, item: chosen } : undefined;
    },
    execute: async (chosen, ctx) => {
      const stats = await semanticProcessor.processEpisode(chosen.id, {
        model: ctx.model,
        timeZone: ctx.timeZone,
        signal: ctx.signal,
        ...(botSelfId === undefined ? {} : { botSelfId }),
        takeBudget: ctx.takeBudget,
        ...(vectorMatcher === undefined ? {} : { vectorMatcher }),
      });
      return { result: stats, resetRetry: stats.processed };
    },
  });

  const reflectionSelector = createReflectionBatchSelector(db);
  const reflectionProcessor = createReflectionProcessor(db, store);
  const reflectionStage = createStageRunner({
    label: 'Global reflection worker',
    resolveModel: resolveReflectionModel,
    isEnabled: (config, options) => {
      const refl = { ...reflectionDefaults, ...config.reflection };
      return refl.enabled || options?.forceDue === true;
    },
    intervalMs: (config) => config.reflection?.pollIntervalMs ?? reflectionDefaults.pollIntervalMs,
    select: (config, now, isReady, options) => {
      const refl = { ...reflectionDefaults, ...config.reflection };
      const chosen = reflectionSelector.choose(refl, now, isReady, options?.forceDue === true);
      return chosen ? { key: chosen.key, item: chosen } : undefined;
    },
    execute: async (chosen, ctx) => {
      const refl = { ...reflectionDefaults, ...ctx.config.reflection };
      const batch = reflectionSelector.fetchChunk(chosen, refl.maxEpisodesPerChunk);
      if (!batch) return { result: undefined, resetRetry: false };
      const stats = await reflectionProcessor.reflectChunk(chosen.scopeType, chosen.chatId, batch.chunk, {
        model: ctx.model,
        timeZone: ctx.timeZone,
        signal: ctx.signal,
        referenceNow: ctx.now,
        cycleComplete: !batch.hasMore,
        ...(botSelfId === undefined ? {} : { botSelfId }),
        takeBudget: ctx.takeBudget,
      });
      return { result: stats, resetRetry: stats.reflected };
    },
  });

  function runStage(
    stage: 'episode',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<CommitEpisodeStats | undefined>;
  function runStage(
    stage: 'semantic',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<ProcessEpisodeStats | undefined>;
  function runStage(
    stage: 'reflection',
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<ReflectChunkStats | undefined>;
  function runStage(
    stage: ExtractionStage,
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ): Promise<CommitEpisodeStats | ProcessEpisodeStats | ReflectChunkStats | undefined>;
  function runStage(
    stage: ExtractionStage,
    signal: AbortSignal,
    now?: number,
    options?: ExtractionStageRunOptions,
  ) {
    if (stage === 'episode') return episodeStage.runOnce(signal, now, options);
    if (stage === 'semantic') return semanticStage.runOnce(signal, now, options);
    return reflectionStage.runOnce(signal, now, options);
  }

  return {
    start() {
      episodeStage.start();
      semanticStage.start();
      reflectionStage.start();
    },
    reconfigure() {
      episodeStage.reconfigure();
      semanticStage.reconfigure();
      reflectionStage.reconfigure();
    },
    stop() {
      episodeStage.stop();
      semanticStage.stop();
      reflectionStage.stop();
    },
    runStage,
    status() {
      return {
        episode: episodeStage.status(),
        semantic: semanticStage.status(),
        reflection: reflectionStage.status(),
      };
    },
  };
}
