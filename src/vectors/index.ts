import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import type { EmbeddingProvider } from '../llm/embedding.js';
import type { VectorTargetType } from '../storage/memory-store.js';
import type { AccessContext, MemoryCoreConfig, SemanticCategory } from '../types.js';
import {
  ANN_CHECKPOINT_KEY,
  createAnnBuildAdmission,
  createAnnIndex,
} from './ann-index.js';
import type {
  AnnIndex,
  AnnIndexInternalOptions,
  AnnMaintainResult,
  AnnPublicationNotice,
  AnnReclaimNotice,
} from './ann-index.js';
import type { OverlayPressureSnapshot, OverlayThresholds, SourceStamp } from './ann-roll-policy.js';
import {
  buildMatrix,
  loadUsearch,
  primeUsearch,
  rank,
  usearchDiagnostics,
} from './exact-scan.js';
import type { UsearchDiagnostics } from './exact-scan.js';
import { createVectorIndex } from './vector-index.js';
import { dotInt8, int8Norm, scoreVectorCandidates } from './vector-math.js';
import type { Int8Vector, VectorCandidateRow, VectorHit } from './vector-math.js';

export {
  ANN_CHECKPOINT_KEY,
  createAnnBuildAdmission,
  dotInt8,
  int8Norm,
  loadUsearch,
  usearchDiagnostics,
};

export type {
  AnnIndex,
  AnnIndexInternalOptions,
  AnnMaintainResult,
  AnnPublicationNotice,
  AnnReclaimNotice,
  Int8Vector,
  OverlayPressureSnapshot,
  OverlayThresholds,
  SourceStamp,
  UsearchDiagnostics,
  VectorHit,
};

/**
 * Exact-scan ceiling per chat. At or below this many visible vectors the reader ranks every row with
 * the native int8 scan; one row above it, retrieval switches to the ANN base (or FTS when disabled).
 * ADR-0020 raised it from 2_999 once the native scan replaced the JS loop.
 */
export const vectorScanLimit = 10_000;

export interface VectorRetrievalFilters {
  readonly categories?: readonly SemanticCategory[];
  readonly episodeDateRange?: { readonly startDate?: string; readonly endDate?: string };
  readonly semanticTimestampRange?: { readonly minTs?: number; readonly maxTs?: number };
}

export interface VectorRetrievalOptions {
  readonly targetTypes?: readonly VectorTargetType[];
  readonly depth: number;
  readonly now?: number;
  readonly excludeExpired?: boolean;
  readonly minCosine?: number;
  readonly filters?: VectorRetrievalFilters;
  readonly signal?: AbortSignal;
}

export type VectorRetrievalRoute = 'exact_usearch' | 'exact_js' | 'ann' | 'disabled' | 'no_active_vectors' | 'empty';

export interface VectorSearchDiagnostics {
  readonly hits: VectorHit[][];
  readonly route: VectorRetrievalRoute;
  readonly candidateCount: number;
  readonly generation?: number;
  readonly annReason?: string;
}

export interface VectorRetrieval {
  search(ctx: AccessContext, queries: readonly string[], options: VectorRetrievalOptions): Promise<VectorHit[][]>;
  searchWithDiagnostics(
    ctx: AccessContext,
    queries: readonly string[],
    options: VectorRetrievalOptions,
  ): Promise<VectorSearchDiagnostics>;
}

export interface AnnVecSearchOptions {
  readonly targetTypes?: readonly VectorTargetType[];
  readonly minVectorCosine?: number;
  readonly now?: number;
  readonly excludeExpired?: boolean;
  readonly categories?: readonly SemanticCategory[];
  readonly episodeDateRange?: { readonly startDate?: string; readonly endDate?: string };
  readonly semanticTimestampRange?: { readonly minTs?: number; readonly maxTs?: number };
}

export type AnnVecSearchResult =
  | { readonly status: 'ann'; readonly rows: VectorHit[]; readonly file: string; readonly stamp: SourceStamp; readonly deltaKeys: number }
  | { readonly status: 'fallback'; readonly reason: string };

/** Internal evaluation handle handed only to `createAnnEvaluationRegistry` hooks in fault/lifecycle tests. */
export interface AnnEvaluationHandle extends AnnIndex {
  searchVecIds(
    ctx: AccessContext,
    query: Buffer,
    generation: number,
    depth: number,
    options?: AnnVecSearchOptions,
  ): AnnVecSearchResult;
}

export interface VectorEngineParams {
  readonly db: Database.Database;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly botDir?: string;
  readonly scanLimit?: number;
  readonly tryAcquireBuildSlot?: () => (() => void) | undefined;
  readonly annOptions?: AnnIndexInternalOptions;
  readonly onAnnCreated?: (ann: AnnEvaluationHandle) => void;
  readonly onProviderRetired?: (provider: EmbeddingProvider) => void;
}

export interface VectorEngineStatus {
  readonly index: ReturnType<ReturnType<typeof createVectorIndex>['status']>;
  readonly ann: ReturnType<AnnIndex['status']> | null;
  readonly overlayPressure: OverlayPressureSnapshot | null;
  readonly shouldDeferDerivedWrites: boolean;
  readonly usearch: UsearchDiagnostics;
}

export type VectorEngine = ReturnType<typeof createVectorEngine>;

/**
 * Unified per-bot vector engine: owns background embedding & dual-generation cutover,
 * single-source visibility SQL, native/JS exact scan, and ANN immutable base + delta overlay.
 */
export function createVectorEngine(params: VectorEngineParams) {
  const { db, access, getConfig } = params;
  const scanLimit = params.scanLimit ?? vectorScanLimit;

  let ann: AnnIndex | undefined;
  const vectorIndex = createVectorIndex(db, getConfig, {
    shouldDefer: () => ann?.shouldDeferDerivedWrites() ?? false,
    onGenerationCutover: () => ann?.reconfigure(),
    ...(params.onProviderRetired ? { onProviderRetired: params.onProviderRetired } : {}),
  });
  ann = params.botDir
    ? createAnnIndex({
        botDir: params.botDir,
        db,
        getConfig,
        minRowsToBuild: scanLimit + 1,
        activeDimensions: () => vectorIndex.activeDimensions(),
        ...(params.tryAcquireBuildSlot ? { tryAcquireBuildSlot: params.tryAcquireBuildSlot } : {}),
        ...(params.annOptions ? { internal: params.annOptions } : {}),
      })
    : undefined;

  function buildVisibilityWhere(
    ctx: AccessContext,
    targetTypes: readonly VectorTargetType[] | undefined,
    now: number,
    excludeExpired: boolean,
    filters: VectorRetrievalFilters | undefined,
  ) {
    return access.vectorEntriesWhere(ctx, {
      alias: 've',
      ...(targetTypes === undefined ? {} : { targetTypes }),
      ...(excludeExpired ? { excludeExpiredAt: now } : {}),
      ...(filters?.categories === undefined ? {} : { categories: filters.categories }),
      ...(filters?.episodeDateRange === undefined ? {} : { episodeDateRange: filters.episodeDateRange }),
      ...(filters?.semanticTimestampRange === undefined ? {} : { semanticTimestampRange: filters.semanticTimestampRange }),
    });
  }

  function countVisibleVectors(
    ctx: AccessContext,
    generation: number,
    targetTypes: readonly VectorTargetType[] | undefined,
    now: number,
    excludeExpired: boolean,
    filters: VectorRetrievalFilters | undefined,
  ): number {
    const visible = buildVisibilityWhere(ctx, targetTypes, now, excludeExpired, filters);
    return db.prepare<(string | number)[], number>(`
      SELECT count(*) FROM (
        SELECT 1 FROM vector_entries ve
        JOIN memory_vectors v ON v.vec_id = ve.vec_id
        WHERE (${visible.sql}) AND v.generation = ?
        LIMIT ?
      )
    `).pluck().get(...visible.params, generation, scanLimit + 1) ?? 0;
  }

  function searchAnnWithRescore(
    ctx: AccessContext,
    query: Buffer,
    generation: number,
    depth: number,
    now: number,
    excludeExpired: boolean,
    options: Pick<VectorRetrievalOptions, 'targetTypes' | 'minCosine' | 'filters'>,
  ): { readonly status: 'ann'; readonly hits: VectorHit[]; readonly file: string; readonly stamp: SourceStamp; readonly deltaKeys: number }
    | { readonly status: 'fallback'; readonly reason: string } {
    if (!ann) return { status: 'fallback', reason: 'disabled' };
    const visible = buildVisibilityWhere(ctx, options.targetTypes, now, excludeExpired, options.filters);
    const dimensions = query.length;
    const checkVisible = db.prepare<(string | number | bigint)[], number>(`
      SELECT 1 FROM vector_entries ve
      JOIN memory_vectors v ON v.vec_id = ve.vec_id
      WHERE ve.vec_id = ? AND (${visible.sql}) AND v.generation = ? AND length(v.vec) = ?
    `).pluck();
    const isVisible = (vecId: bigint): boolean => {
      const args: Array<string | number | bigint> = [vecId, ...visible.params, generation, dimensions];
      return checkVisible.get(...args) !== undefined;
    };

    const res = ann.searchCandidates(query, generation, depth, { isVisible, now, excludeExpired });
    if (res.status !== 'ann') return res;
    if (res.vecIds.length === 0) {
      return { status: 'ann', hits: [], file: res.file, stamp: res.stamp, deltaKeys: res.deltaKeys };
    }

    // Re-score authoritatively against SQLite int8 vectors to eliminate USearch I8 re-quantization drift.
    const candidateRows = db.prepare<(string | number)[], VectorCandidateRow>(`
      SELECT ve.vec_id AS vecId, ve.target_type AS targetType, ve.target_id AS targetId,
        ve.valid_until AS validUntil, v.vec
      FROM vector_entries ve JOIN memory_vectors v ON v.vec_id = ve.vec_id
      WHERE (${visible.sql}) AND v.generation = ? AND length(v.vec) = ?
        AND ve.vec_id IN (SELECT value FROM json_each(?))
    `).all(...visible.params, generation, dimensions, JSON.stringify(res.vecIds));

    return {
      status: 'ann',
      hits: scoreVectorCandidates(candidateRows, query, {
        depth,
        now,
        excludeExpired,
        ...(options.minCosine === undefined ? {} : { minCosine: options.minCosine }),
      }),
      file: res.file,
      stamp: res.stamp,
      deltaKeys: res.deltaKeys,
    };
  }

  if (ann && params.onAnnCreated) {
    params.onAnnCreated({
      ...ann,
      searchVecIds(ctx, query, generation, depth, options = {}) {
        const now = options.now ?? Date.now();
        const excludeExpired = options.excludeExpired ?? (options.minVectorCosine !== undefined);
        const filters: VectorRetrievalFilters = {
          ...(options.categories === undefined ? {} : { categories: options.categories }),
          ...(options.episodeDateRange === undefined ? {} : { episodeDateRange: options.episodeDateRange }),
          ...(options.semanticTimestampRange === undefined ? {} : { semanticTimestampRange: options.semanticTimestampRange }),
        };
        const res = searchAnnWithRescore(ctx, query, generation, depth, now, excludeExpired, {
          ...(options.targetTypes === undefined ? {} : { targetTypes: options.targetTypes }),
          ...(options.minVectorCosine === undefined ? {} : { minCosine: options.minVectorCosine }),
          filters,
        });
        if (res.status !== 'ann') return res;
        return {
          status: 'ann',
          rows: res.hits,
          file: res.file,
          stamp: res.stamp,
          deltaKeys: res.deltaKeys,
        };
      },
    });
  }

  function exactSearchWithMeta(
    ctx: AccessContext,
    query: Buffer,
    generation: number,
    depth: number,
    now: number,
    excludeExpired: boolean,
    options: Pick<VectorRetrievalOptions, 'targetTypes' | 'minCosine' | 'filters'>,
  ): { hits: VectorHit[]; backend: 'exact_usearch' | 'exact_js' } {
    if (depth === 0 || query.length === 0) return { hits: [], backend: 'exact_js' };
    const visible = buildVisibilityWhere(ctx, options.targetTypes, now, excludeExpired, options.filters);
    const rows = db.prepare<(string | number)[], VectorCandidateRow>(`
      SELECT ve.vec_id AS vecId, ve.target_type AS targetType, ve.target_id AS targetId,
        ve.valid_until AS validUntil, v.vec
      FROM vector_entries ve
      JOIN memory_vectors v ON v.vec_id = ve.vec_id
      WHERE (${visible.sql}) AND v.generation = ? AND length(v.vec) = ?
    `).all(...visible.params, generation, query.length);

    if (rows.length === 0) return { hits: [], backend: 'exact_js' };

    const lib = primeUsearch();
    if (lib !== undefined) {
      const byVecId = new Map<number, VectorCandidateRow>();
      for (const row of rows) byVecId.set(row.vecId, row);
      const matrix = buildMatrix(
        rows.map((r) => ({ rowid: r.vecId, vec: r.vec, expires: r.validUntil })),
        query.length,
      );
      const queryI8 = new Int8Array(query.buffer, query.byteOffset, query.length);
      const outcome = rank(matrix, queryI8, depth, {
        lib,
        metric: 'cos',
        ...(options.minCosine === undefined ? {} : { minCosine: options.minCosine }),
        now,
        excludeExpired,
      });
      if (outcome.status === 'ranked') {
        return {
          backend: 'exact_usearch',
          hits: outcome.rows.map((hit) => {
            const meta = byVecId.get(hit.rowid)!;
            return {
              vecId: hit.rowid,
              targetType: meta.targetType,
              targetId: meta.targetId,
              score: hit.score,
              expired: hit.expired,
            };
          }),
        };
      }
    }

    return {
      backend: 'exact_js',
      hits: scoreVectorCandidates(rows, query, {
        depth,
        now,
        excludeExpired,
        ...(options.minCosine === undefined ? {} : { minCosine: options.minCosine }),
      }),
    };
  }

  async function searchWithDiagnostics(
    ctx: AccessContext,
    queries: readonly string[],
    options: VectorRetrievalOptions,
  ): Promise<VectorSearchDiagnostics> {
    const depth = Number.isSafeInteger(options.depth) && options.depth > 0 ? options.depth : 0;
    if (!vectorIndex.hasActive()) {
      return { hits: [], route: 'no_active_vectors', candidateCount: 0 };
    }
    if (depth === 0 || queries.length === 0 || options.signal?.aborted) {
      return { hits: [], route: 'empty', candidateCount: 0 };
    }

    const now = options.now ?? Date.now();
    const excludeExpired = options.excludeExpired ?? (options.minCosine !== undefined);

    const vectorQuery = await vectorIndex.query(
      ctx,
      queries,
      (generation) => countVisibleVectors(ctx, generation, options.targetTypes, now, excludeExpired, options.filters) > 0,
      options.signal,
    );

    if (options.signal?.aborted || !vectorQuery || !vectorIndex.isCurrent(ctx, vectorQuery)) {
      return { hits: [], route: 'empty', candidateCount: 0 };
    }
    if (vectorQuery.vectors.length !== queries.length) {
      return { hits: [], route: 'empty', candidateCount: 0 };
    }

    const candidateCount = countVisibleVectors(
      ctx,
      vectorQuery.generation,
      options.targetTypes,
      now,
      excludeExpired,
      options.filters,
    );

    const perQueryHits: VectorHit[][] = [];
    let annReason: string | undefined;
    if (candidateCount > 0) {
      let usedAnn = false;
      let usedExact = false;
      let backend: 'exact_usearch' | 'exact_js' = 'exact_js';
      for (const queryVec of vectorQuery.vectors) {
        if (candidateCount > scanLimit) {
          if (ann?.isReady(vectorQuery.generation)) {
            const res = searchAnnWithRescore(ctx, queryVec, vectorQuery.generation, depth, now, excludeExpired, options);
            if (res.status === 'ann') {
              usedAnn = true;
              perQueryHits.push(res.hits);
              continue;
            }
            annReason = res.reason;
          } else if (ann !== undefined) {
            annReason = ann.status().recoveryReason ?? 'unavailable';
          }
        }
        const res = exactSearchWithMeta(ctx, queryVec, vectorQuery.generation, depth, now, excludeExpired, options);
        usedExact = true;
        backend = res.backend;
        perQueryHits.push(res.hits);
      }
      const route: VectorRetrievalRoute = usedAnn && !usedExact ? 'ann' : backend;
      return {
        hits: perQueryHits,
        route,
        candidateCount,
        generation: vectorQuery.generation,
        ...(annReason ? { annReason } : {}),
      };
    }

    return { hits: [], route: 'empty', candidateCount, generation: vectorQuery.generation };
  }

  async function search(
    ctx: AccessContext,
    queries: readonly string[],
    options: VectorRetrievalOptions,
  ): Promise<VectorHit[][]> {
    const result = await searchWithDiagnostics(ctx, queries, options);
    return result.hits;
  }

  return {
    search,
    searchWithDiagnostics,
    embedForMatch: vectorIndex.embedForMatch,
    hasActive: vectorIndex.hasActive,
    activeGeneration: vectorIndex.activeGeneration,
    activeDimensions: vectorIndex.activeDimensions,
    kick: vectorIndex.kick,
    reconfigure() {
      vectorIndex.reconfigure();
      ann?.reconfigure();
    },
    async maintain(
      overrideHooks?: Pick<AnnIndexInternalOptions, 'onSnapshot' | 'onReplayBatch' | 'onPublication' | 'onReclaim'>,
    ): Promise<AnnMaintainResult | undefined> {
      return ann?.maintain(overrideHooks);
    },
    async waitForReady(): Promise<void> {
      await ann?.waitForReady();
    },
    stop(): Promise<void> | undefined {
      vectorIndex.stop();
      return ann?.stop();
    },
    status(): VectorEngineStatus {
      return {
        index: vectorIndex.status(),
        ann: ann?.status() ?? null,
        overlayPressure: ann?.overlayPressure() ?? null,
        shouldDeferDerivedWrites: ann?.shouldDeferDerivedWrites() ?? false,
        usearch: usearchDiagnostics(),
      };
    },
  };
}
