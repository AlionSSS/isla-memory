import type Database from 'better-sqlite3';
import { collectionDefaults, extractionDefaults } from '../config/config.js';
import { embed, embeddingFingerprint, isEmbeddingEnabled, isEmbeddingPermitted } from '../llm/embedding.js';
import type { EmbeddingProvider } from '../llm/embedding.js';
import type { AccessContext, MemoryCoreConfig, MemoryScopeType, Scope } from '../types.js';

export interface VectorQuery {
  readonly generation: number;
  readonly vectors: readonly Buffer[];
  readonly lifecycle: AbortSignal;
}

export interface VectorIndexOptions {
  readonly shouldDefer?: () => boolean;
  readonly onGenerationCutover?: () => void;
  readonly onProviderRetired?: (provider: EmbeddingProvider) => void;
}

interface IndexRow {
  vecId: number;
  content: string;
  scopeType: MemoryScopeType;
  chatId: string;
  epoch: number;
}

interface VectorJob {
  readonly provider: EmbeddingProvider;
  readonly fingerprint: string;
  readonly generation: number;
  readonly controller: AbortController;
}

type MigrationPlan =
  | { readonly kind: 'active'; readonly generation: number; readonly cutover: boolean }
  | { readonly kind: 'migrate'; readonly activeGen: number; readonly activeFp: string | undefined; readonly targetGen: number };

export function createVectorIndex(db: Database.Database, getConfig: () => MemoryCoreConfig, options: VectorIndexOptions = {}) {
  const meta = db.prepare<[string], string>('SELECT value FROM system_meta WHERE key = ?').pluck();
  const putMeta = db.prepare<[string, string]>(`INSERT INTO system_meta VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const deleteMeta = db.prepare<[string]>('DELETE FROM system_meta WHERE key = ?');
  const hasGenerationRows = db.prepare<[number], number>('SELECT 1 FROM memory_vectors WHERE generation = ? LIMIT 1').pluck();
  const deleteOtherGenerations = db.prepare<[number]>('DELETE FROM memory_vectors WHERE generation <> ?');
  const deleteAllVectors = db.prepare('DELETE FROM memory_vectors');
  const allowed = db.prepare<[Scope, string], number>(`SELECT collect_enabled FROM chat_governance
    WHERE scope = ? AND chat_id = ?`).pluck();
  const select = `SELECT ve.vec_id AS vecId,
      CASE ve.target_type
        WHEN 'episode' THEN CASE WHEN e.topic <> '' THEN e.topic || '：' || e.summary ELSE e.summary END
        ELSE s.content
      END AS content,
      ve.scope_type AS scopeType, ve.chat_id AS chatId,
      coalesce(g.governance_epoch, 0) AS epoch
    FROM vector_entries ve
    LEFT JOIN episodes e ON ve.target_type = 'episode' AND e.id = ve.target_id
    LEFT JOIN semantic_memories s ON ve.target_type = 'semantic' AND s.id = ve.target_id
    LEFT JOIN chat_governance g
      ON g.scope = CASE ve.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END
     AND g.chat_id = ve.chat_id
    WHERE ve.active = 1
      AND coalesce(g.collect_enabled, 1) = 1
      AND ((ve.target_type = 'episode' AND e.deleted = 0)
        OR (ve.target_type = 'semantic' AND s.deleted = 0 AND s.status = 'confirmed'))`;
  const pending = db.prepare<[number], IndexRow>(`${select}
    AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.vec_id = ve.vec_id AND v.generation = ?)
    ORDER BY ve.vec_id LIMIT 16`);
  const current = db.prepare<[number], IndexRow>(`${select} AND ve.vec_id = ?`);
  const insert = db.prepare<[number, number, Buffer]>('INSERT OR IGNORE INTO memory_vectors(vec_id, generation, vec) VALUES (?, ?, ?)');
  const commit = db.transaction((rows: IndexRow[], vectors: Buffer[], generation: number) => {
    for (const [i, row] of rows.entries()) {
      const latest = current.get(row.vecId);
      const vector = vectors[i];
      if (vector && latest && latest.scopeType === row.scopeType && latest.chatId === row.chatId &&
          latest.epoch === row.epoch && latest.content === row.content) {
        insert.run(row.vecId, generation, vector);
      }
    }
  });

  function eligibleRowsMissing(generation: number): IndexRow[] {
    return pending.all(generation);
  }

  function clearPendingMeta(): void {
    deleteMeta.run('pending_vector_generation');
    deleteMeta.run('pending_embedding_fingerprint');
  }

  const prepareMigration = db.transaction((nextFp: string): MigrationPlan => {
    const dbActiveGen = Number(meta.get('active_vector_generation'));
    const dbActiveFp = meta.get('embedding_fingerprint');
    const dbPendingGen = Number(meta.get('pending_vector_generation') ?? 0);
    const dbPendingFp = meta.get('pending_embedding_fingerprint');
    if (dbActiveGen <= 0) {
      deleteAllVectors.run();
      putMeta.run('active_vector_generation', '1');
      putMeta.run('embedding_fingerprint', nextFp);
      clearPendingMeta();
      return { kind: 'active', generation: 1, cutover: true };
    }
    if (nextFp === dbActiveFp) {
      if (dbPendingGen > 0 || dbPendingFp !== undefined) {
        clearPendingMeta();
        deleteOtherGenerations.run(dbActiveGen);
      }
      return { kind: 'active', generation: dbActiveGen, cutover: false };
    }
    if (hasGenerationRows.get(dbActiveGen) === undefined) {
      const nextGen = Math.max(dbActiveGen, dbPendingGen) + 1;
      deleteAllVectors.run();
      putMeta.run('active_vector_generation', String(nextGen));
      putMeta.run('embedding_fingerprint', nextFp);
      clearPendingMeta();
      return { kind: 'active', generation: nextGen, cutover: true };
    }
    const targetGen = dbPendingGen > dbActiveGen && dbPendingFp === nextFp
      ? dbPendingGen
      : Math.max(dbActiveGen, dbPendingGen) + 1;
    if (targetGen !== dbPendingGen || dbPendingFp !== nextFp) {
      deleteOtherGenerations.run(dbActiveGen);
      putMeta.run('pending_vector_generation', String(targetGen));
      putMeta.run('pending_embedding_fingerprint', nextFp);
    }
    if (eligibleRowsMissing(targetGen).length === 0) {
      putMeta.run('active_vector_generation', String(targetGen));
      putMeta.run('embedding_fingerprint', nextFp);
      clearPendingMeta();
      deleteOtherGenerations.run(targetGen);
      return { kind: 'active', generation: targetGen, cutover: true };
    }
    return { kind: 'migrate', activeGen: dbActiveGen, activeFp: dbActiveFp, targetGen };
  });

  const tryCutover = db.transaction((job: VectorJob): boolean => {
    if (Number(meta.get('pending_vector_generation') ?? 0) !== job.generation ||
        meta.get('pending_embedding_fingerprint') !== job.fingerprint) {
      return false;
    }
    if (eligibleRowsMissing(job.generation).length > 0) return false;
    putMeta.run('active_vector_generation', String(job.generation));
    putMeta.run('embedding_fingerprint', job.fingerprint);
    clearPendingMeta();
    deleteOtherGenerations.run(job.generation);
    return true;
  });

  let activeState: VectorJob | undefined;
  let pendingState: VectorJob | undefined;
  let timer: NodeJS.Timeout | undefined;
  let working = false;
  let failures = 0;

  function schedule(delay: number) {
    if ((!activeState && !pendingState) || working || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void run(); }, delay).unref();
  }

  function retireUnused(candidates: readonly (EmbeddingProvider | undefined)[]) {
    const seen = new Set<EmbeddingProvider>();
    for (const provider of candidates) {
      if (!provider || seen.has(provider)) continue;
      seen.add(provider);
      if (provider !== activeState?.provider && provider !== pendingState?.provider) {
        options.onProviderRetired?.(provider);
      }
    }
  }

  async function run() {
    const job = pendingState ?? activeState;
    if (!job) return;
    const isMigration = pendingState === job;
    working = true;
    let delay = getConfig().triggers?.pollIntervalMs ?? extractionDefaults.pollIntervalMs;
    try {
      if (!isMigration && options.shouldDefer?.()) return;
      const rows = eligibleRowsMissing(job.generation);
      if (rows.length) {
        const vectors = await embed(job.provider, rows.map(row => row.content), job.controller.signal);
        if ((isMigration ? pendingState : activeState) === job) commit(rows, vectors, job.generation);
        delay = 0;
      } else if (isMigration) {
        if (tryCutover.immediate(job)) {
          if (pendingState === job) {
            const retired = activeState?.provider;
            activeState?.controller.abort();
            activeState = job;
            pendingState = undefined;
            options.onGenerationCutover?.();
            retireUnused([retired]);
            delay = 0;
          }
        } else if (pendingState === job) {
          delay = 0;
        }
      }
      failures = 0;
    } catch {
      if ((isMigration ? pendingState : activeState) === job) {
        delay = Math.max(delay, Math.min(60_000, 1_000 * 2 ** Math.min(failures++, 6)));
      }
    } finally {
      working = false;
      const currentJob = pendingState ?? activeState;
      schedule(currentJob === job ? delay : 0);
    }
  }

  function stop() {
    activeState?.controller.abort();
    pendingState?.controller.abort();
    activeState = undefined;
    pendingState = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function eligible(ctx: AccessContext) {
    return allowed.get(ctx.messageType, ctx.chatId) !== 0;
  }

  return {
    stop,
    reconfigure() {
      clearTimeout(timer);
      timer = undefined;
      failures = 0;
      const config = getConfig();
      const nextProvider = config.embedding;
      const prevActive = activeState;
      const prevPending = pendingState;
      if (!isEmbeddingEnabled(nextProvider)) {
        prevActive?.controller.abort();
        prevPending?.controller.abort();
        activeState = undefined;
        pendingState = undefined;
        retireUnused([prevActive?.provider, prevPending?.provider]);
        return;
      }
      // mergeConfig resolves declarative `onnx` into a custom provider before this point.
      if (nextProvider.mode === 'onnx') throw new Error('Unresolved ONNX embedding configuration');
      const nextFp = embeddingFingerprint(nextProvider);
      const outcome = prepareMigration.immediate(nextFp);
      if (outcome.kind === 'active') {
        prevPending?.controller.abort();
        prevActive?.controller.abort();
        pendingState = undefined;
        activeState = {
          provider: nextProvider,
          fingerprint: nextFp,
          generation: outcome.generation,
          controller: new AbortController(),
        };
      } else {
        const allowExternal = config.collection?.allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels;
        const keepActive = prevActive !== undefined &&
          prevActive.generation === outcome.activeGen &&
          prevActive.fingerprint === outcome.activeFp &&
          isEmbeddingPermitted(prevActive.provider, allowExternal);
        if (!keepActive) {
          prevActive?.controller.abort();
          activeState = undefined;
        }
        prevPending?.controller.abort();
        pendingState = {
          provider: nextProvider,
          fingerprint: nextFp,
          generation: outcome.targetGen,
          controller: new AbortController(),
        };
      }
      retireUnused([prevActive?.provider, prevPending?.provider]);
      schedule(0);
    },
    hasActive(): boolean {
      return activeState !== undefined;
    },
    activeGeneration(): number | undefined {
      return activeState?.generation;
    },
    activeDimensions(): number | undefined {
      return activeState?.provider.dimensions;
    },
    kick(): void {
      if (!working && (pendingState ?? activeState)) schedule(0);
    },
    status() {
      return {
        activeGeneration: activeState?.generation ?? null,
        pendingGeneration: pendingState?.generation ?? null,
        activeFingerprint: activeState?.fingerprint ?? null,
        pendingFingerprint: pendingState?.fingerprint ?? null,
        working,
        failures,
      };
    },
    async embedForMatch(
      texts: readonly string[],
      signal?: AbortSignal,
    ): Promise<{ readonly generation: number; readonly vectors: readonly Buffer[] } | undefined> {
      const job = activeState;
      if (!job || !texts.length) return undefined;
      const allowExternal = getConfig().collection?.allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels;
      if (!isEmbeddingPermitted(job.provider, allowExternal)) return undefined;
      const lifecycle = job.controller.signal;
      const requestSignal = signal ? AbortSignal.any([lifecycle, signal]) : lifecycle;
      try {
        const vectors = await embed(job.provider, texts, requestSignal);
        if (activeState === job && !requestSignal.aborted && vectors.length === texts.length) {
          return { generation: job.generation, vectors };
        }
      } catch {
        // Fallback to lexical matching when embedding provider is unavailable.
      }
      return undefined;
    },
    isCurrent(ctx: AccessContext, vector: Pick<VectorQuery, 'lifecycle'>): boolean {
      return activeState?.controller.signal === vector.lifecycle && eligible(ctx);
    },
    async query(ctx: AccessContext, texts: readonly string[], hasCandidates: (generation: number) => boolean,
      signal?: AbortSignal): Promise<VectorQuery | undefined> {
      const job = activeState;
      if (!job || !texts.length || !eligible(ctx) || !hasCandidates(job.generation)) return;
      const lifecycle = job.controller.signal;
      const requestSignal = signal ? AbortSignal.any([lifecycle, signal]) : lifecycle;
      try {
        const vectors = await embed(job.provider, texts, requestSignal);
        if (activeState === job && !requestSignal.aborted && eligible(ctx)) return { generation: job.generation, vectors, lifecycle };
      } catch {
        // The caller still has the local FTS path.
      }
    },
  };
}
