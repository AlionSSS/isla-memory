// 离线历史全量重跑脚本（Schema v23）
// 遵循 AGENTS.md 灰度破坏式更新流程：停宿主 → 编译部署 → 备份 memory.db → 预览 → --apply → 启动宿主
//
// 用法：
//   node scripts/rebuild-memory.mjs --home <gray home> [--apply] [--resume] [--force] [--delay-ms 0] [--skip-vectors]
//   node scripts/rebuild-memory.mjs --db <path/to/memory.db> [--config <path/to/isla-memory.config.json>] [--apply]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { containsKeyword } from '../dist/common/text.js';
import { defaultTimeZone } from '../dist/common/time-format.js';
import { loadCoreConfigFile } from '../dist/config/config-file.js';
import {
  collectionDefaults, mergeConfig, reflectionDefaults, resolveEpisodeModel, resolveReflectionModel, resolveSemanticModel,
} from '../dist/config/config.js';
import {
  createEpisodeProcessor, resolveWindowPolicy, sliceHistoricalRows,
} from '../dist/extraction/episode-extraction.js';
import { createReflectionProcessor } from '../dist/extraction/global-reflection.js';
import { createSemanticProcessor } from '../dist/extraction/semantic-extraction.js';
import { embed, embeddingFingerprint, isEmbeddingEnabled, isEmbeddingPermitted } from '../dist/llm/embedding.js';
import { SCHEMA_VERSION } from '../dist/storage/db.js';
import { rawColumns } from '../dist/storage/raw-rows.js';
import {
  derivedSchema, derivedSchemaObjects, derivedTables, governanceTriggersDdl, rawImagesDdl, socialGraphBaseDdl,
} from '../dist/storage/schema.js';

const DAY_MS = 86_400_000;

const LEGACY_V22_OBJECTS = [
  'VIEW memories_fts_content',
  'TRIGGER memory_vectors_invalidate',
  'TRIGGER trg_vec_visibility_au',
  'TRIGGER trg_mem_ai', 'TRIGGER trg_mem_au_del', 'TRIGGER trg_mem_au_ins', 'TRIGGER trg_mem_ad',
  'TRIGGER trg_mem_vec_invalidate', 'TRIGGER trg_mem_vec_ad',
  'TRIGGER trg_vec_source_ai', 'TRIGGER trg_vec_source_ad', 'TRIGGER trg_vec_source_au',
  'TRIGGER trg_vec_ai', 'TRIGGER trg_vec_ad', 'TRIGGER trg_vec_au',
  'TABLE memories_fts',
  'TABLE memory_sources',
  'TABLE memory_speakers',
  'TABLE memory_subjects',
  'TABLE memory_citations',
  'TABLE profile_item_grants',
  'TABLE profile_item_sources',
  'TABLE profile_items',
  'TABLE relation_sources',
  'TABLE graph_relations',
  'TABLE semantic_relations',
  'TABLE memories',
];

const V23_BASE_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS member_dm_sync (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, group_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS scope_grants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  source_scope_type TEXT NOT NULL CHECK (source_scope_type IN ('dm', 'group_member')),
  source_group_id TEXT CHECK (
    (source_scope_type = 'dm' AND source_group_id IS NULL)
    OR (source_scope_type = 'group_member' AND source_group_id IS NOT NULL AND source_group_id <> '')
  ),
  sub_category TEXT NOT NULL CHECK (sub_category IN ('*', 'identity', 'personal_fact', 'preference')),
  target_group_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scope_grants_unique
  ON scope_grants(owner_user_id, source_scope_type, coalesce(source_group_id, ''), sub_category, target_group_id);
CREATE INDEX IF NOT EXISTS idx_scope_grants_target ON scope_grants(target_group_id, owner_user_id);

${rawImagesDdl}

CREATE TABLE IF NOT EXISTS raw_retention_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  expired_through INTEGER NOT NULL DEFAULT -1
);

${socialGraphBaseDdl}
`;

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

async function withRetry(label, fn, { maxAttempts = 4, baseDelayMs = 1500, signal, log }) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new Error(`${label} aborted`);
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || signal?.aborted) break;
      const waitMs = baseDelayMs * Math.pow(2, attempt - 1);
      log(`[rebuild] ${label} 第 ${attempt}/${maxAttempts} 次失败（${err instanceof Error ? err.message : String(err)}），${waitMs}ms 后重试...`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

function findDatabase(home, explicitDb) {
  if (explicitDb) return resolve(explicitDb);
  if (!home) throw new Error('缺少 --home <gray home> 或 --db <path>');
  const root = join(home, 'memory', 'bots');
  if (!existsSync(root)) throw new Error(`目录不存在：${root}`);
  const found = [];
  for (const platform of readdirSync(root, { withFileTypes: true })) {
    if (!platform.isDirectory()) continue;
    for (const bot of readdirSync(join(root, platform.name), { withFileTypes: true })) {
      if (!bot.isDirectory()) continue;
      const candidate = join(root, platform.name, bot.name, 'memory.db');
      if (existsSync(candidate)) found.push(candidate);
    }
  }
  if (found.length !== 1) {
    throw new Error(`期望恰好找到 1 个 memory.db，实际找到 ${found.length} 个：${found.join(', ')}`);
  }
  return found[0];
}

function loadConfig(configPath, home, explicitConfig) {
  if (explicitConfig) return explicitConfig;
  if (configPath) {
    const raw = JSON.parse(readFileSync(resolve(configPath), 'utf8'));
    return raw;
  }
  if (home) return loadCoreConfigFile(join(home, 'memory'));
  return {};
}

function upgradeBaseAndRebuildDerived(db) {
  db.transaction(() => {
    const columns = new Set(db.pragma('table_info(raw_episodes)').map((c) => c.name));
    if (!columns.has('sender_role')) {
      db.exec(`ALTER TABLE raw_episodes ADD COLUMN sender_role TEXT DEFAULT NULL CHECK (sender_role IS NULL OR sender_role IN ('owner', 'admin', 'member'))`);
    }
    if (!columns.has('reply_to_id')) {
      db.exec(`ALTER TABLE raw_episodes ADD COLUMN reply_to_id TEXT DEFAULT NULL`);
    }
    if (!columns.has('event_type')) {
      db.exec(`ALTER TABLE raw_episodes ADD COLUMN event_type TEXT NOT NULL DEFAULT 'msg' CHECK (event_type IN ('msg', 'notice'))`);
    }
    if (!columns.has('notice_event')) {
      db.exec(`ALTER TABLE raw_episodes ADD COLUMN notice_event TEXT DEFAULT NULL CHECK (notice_event IS NULL OR notice_event IN ('group_ban', 'group_increase', 'group_decrease', 'group_admin', 'essence', 'poke'))`);
    }

    db.exec(V23_BASE_TABLES_DDL);

    for (const object of LEGACY_V22_OBJECTS) {
      const [kind, ...name] = object.split(' ');
      db.exec(`DROP ${kind} IF EXISTS ${name.join(' ')}`);
    }
    for (const object of derivedSchemaObjects) {
      const [kind, ...name] = object.split(' ');
      db.exec(`DROP ${kind} IF EXISTS ${name.join(' ')}`);
    }
    for (const table of derivedTables) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }

    db.exec(derivedSchema);
    db.exec(governanceTriggersDdl);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    db.prepare(`UPDATE extraction_cursors SET last_extracted_rowid = 0, last_extract_at = 0, skipped_count = 0, updated_at = ?`).run(Date.now());
  })();
}

function groupByHistoricalWindows(episodes, intervalMs, startAnchorTs) {
  if (episodes.length === 0) return [];
  const windows = [];
  let windowStart = startAnchorTs > 0 ? startAnchorTs : episodes[0].endTs;
  let windowEnd = windowStart + intervalMs;
  let current = [];

  for (const ep of episodes) {
    if (ep.endTs > windowEnd && current.length > 0) {
      windows.push({ windowEnd: current[current.length - 1].endTs, episodes: current });
      current = [];
      while (ep.endTs > windowEnd) {
        windowStart = windowEnd;
        windowEnd += intervalMs;
      }
    }
    current.push(ep);
  }
  if (current.length > 0) {
    windows.push({ windowEnd: current[current.length - 1].endTs, episodes: current });
  }
  return windows;
}

async function syncAllVectors(db, config, signal) {
  const provider = config.embedding;
  if (!isEmbeddingEnabled(provider)) return { indexed: 0, skipped: true };
  const allowExternal = config.collection?.allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels;
  if (!isEmbeddingPermitted(provider, allowExternal)) return { indexed: 0, skipped: true };

  const fp = embeddingFingerprint(provider);
  const metaGet = db.prepare('SELECT value FROM system_meta WHERE key = ?').pluck();
  const metaPut = db.prepare('INSERT INTO system_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

  let generation = Number(metaGet.get('active_vector_generation') ?? 0);
  const currentFp = metaGet.get('embedding_fingerprint');
  if (generation <= 0 || currentFp !== fp) {
    generation = Math.max(1, generation + (currentFp && currentFp !== fp ? 1 : 0));
    db.transaction(() => {
      db.prepare('DELETE FROM memory_vectors').run();
      metaPut.run('active_vector_generation', String(generation));
      metaPut.run('embedding_fingerprint', fp);
    })();
  }

  const selectPending = db.prepare(`
    SELECT ve.vec_id AS vecId,
      CASE ve.target_type
        WHEN 'episode' THEN CASE WHEN e.topic <> '' THEN e.topic || '：' || e.summary ELSE e.summary END
        ELSE s.content
      END AS content
    FROM vector_entries ve
    LEFT JOIN episodes e ON ve.target_type = 'episode' AND e.id = ve.target_id
    LEFT JOIN semantic_memories s ON ve.target_type = 'semantic' AND s.id = ve.target_id
    LEFT JOIN chat_governance g
      ON g.scope = CASE ve.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END
     AND g.chat_id = ve.chat_id
    WHERE ve.active = 1
      AND coalesce(g.collect_enabled, 1) = 1
      AND ((ve.target_type = 'episode' AND e.deleted = 0)
        OR (ve.target_type = 'semantic' AND s.deleted = 0 AND s.status = 'confirmed'))
      AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.vec_id = ve.vec_id AND v.generation = ?)
    ORDER BY ve.vec_id LIMIT 16
  `);
  const insertVec = db.prepare('INSERT OR IGNORE INTO memory_vectors(vec_id, generation, vec) VALUES (?, ?, ?)');
  const insertBatch = db.transaction((rows, vectors) => {
    for (let i = 0; i < rows.length; i += 1) {
      if (vectors[i]) insertVec.run(rows[i].vecId, generation, vectors[i]);
    }
  });

  let indexed = 0;
  for (;;) {
    const batch = selectPending.all(generation);
    if (batch.length === 0) break;
    const vectors = await embed(provider, batch.map((r) => r.content), signal);
    insertBatch(batch, vectors);
    indexed += batch.length;
  }
  return { indexed, generation, skipped: false };
}

/**
 * 历史全量重跑核心入口（可被 CLI 或单元测试直接调用）。
 */
export async function runRebuild(options) {
  const {
    home,
    dbPath: explicitDb,
    configPath,
    config: explicitConfig,
    apply = false,
    resume = false,
    force = false,
    delayMs = 0,
    concurrency = 1,
    skipVectors = false,
    botSelfId: explicitSelfId,
    signal = new AbortController().signal,
    log = () => {},
  } = options;

  const dbPath = findDatabase(home, explicitDb);
  const botSelfId = explicitSelfId ?? basename(dirname(dbPath));
  if (apply && existsSync(join(dirname(dbPath), 'core.lock')) && !force) {
    throw new Error('检测到 core.lock：请先停止宿主（stop-gray.cmd）再执行 --apply，或显式传入 --force');
  }

  const rawConfig = loadConfig(configPath, home, explicitConfig);
  const config = await mergeConfig({}, rawConfig);
  const timeZone = config.timeZone ?? defaultTimeZone;
  const reflectionCfg = { ...reflectionDefaults, ...config.reflection };

  const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });
  db.pragma('foreign_keys = ON');
  db.function('contains_keyword', { deterministic: true }, containsKeyword);

  try {
    const schemaVersionBefore = db.pragma('user_version', { simple: true });
    const chats = db.prepare(`
      SELECT r.scope, r.chat_id AS chatId, count(*) AS rows,
        min(r.timestamp) AS firstTs, max(r.timestamp) AS lastTs,
        coalesce(g.collect_enabled, 1) AS collectEnabled
      FROM raw_episodes r
      LEFT JOIN chat_governance g USING (scope, chat_id)
      WHERE r.recalled = 0
      GROUP BY r.scope, r.chat_id
      ORDER BY r.scope, r.chat_id
    `).all();

    const preview = chats.map((chat) => {
      const policy = resolveWindowPolicy(chat.scope, config.triggers);
      const timestamps = db.prepare(`
        SELECT rowid, timestamp FROM raw_episodes
        WHERE scope = ? AND chat_id = ? AND recalled = 0
        ORDER BY rowid ASC
      `).all(chat.scope, chat.chatId);
      const slices = sliceHistoricalRows(timestamps, policy);
      return {
        scope: chat.scope,
        chatId: chat.chatId,
        collectEnabled: chat.collectEnabled === 1,
        rows: chat.rows,
        estimatedSlices: slices.length,
        firstTs: chat.firstTs,
        lastTs: chat.lastTs,
      };
    });

    if (!apply) {
      return {
        mode: 'dry-run',
        dbPath,
        botSelfId,
        schemaVersionBefore,
        targetSchemaVersion: SCHEMA_VERSION,
        chats: preview,
        totalRawRows: preview.reduce((s, c) => s + c.rows, 0),
        totalEstimatedSlices: preview.reduce((s, c) => s + (c.collectEnabled ? c.estimatedSlices : 0), 0),
      };
    }

    const episodeModel = resolveEpisodeModel(config);
    const semanticModel = resolveSemanticModel(config);
    const reflectionModel = resolveReflectionModel(config);
    if (episodeModel.mode === 'disabled' || semanticModel.mode === 'disabled') {
      throw new Error('缺少有效的提炼模型配置（extractorLlm / episodeLlm / semanticLlm），无法执行历史重放');
    }

    if (!resume) {
      log(`[rebuild] 升级基表并重建 v${SCHEMA_VERSION} 派生表...`);
      upgradeBaseAndRebuildDerived(db);
    } else if (schemaVersionBefore !== SCHEMA_VERSION) {
      throw new Error(`--resume 需要数据库已是 schema v${SCHEMA_VERSION}，当前为 v${schemaVersionBefore}`);
    }

    const episodeProcessor = createEpisodeProcessor(db);
    const semanticProcessor = createSemanticProcessor(db);
    const reflectionProcessor = createReflectionProcessor(db);

    const getCursor = db.prepare('SELECT last_extracted_rowid AS lastRowid, last_extract_at AS lastExtractAt FROM extraction_cursors WHERE scope = ? AND chat_id = ?');
    const getPendingRaw = db.prepare(`
      SELECT ${rawColumns()} FROM raw_episodes r
      WHERE r.scope = ? AND r.chat_id = ? AND r.recalled = 0 AND r.rowid > ?
      ORDER BY r.rowid ASC
    `);
    const getPriorOverlap = db.prepare(`
      SELECT ${rawColumns()} FROM raw_episodes r
      WHERE r.scope = ? AND r.chat_id = ? AND r.recalled = 0 AND r.rowid <= ?
      ORDER BY r.rowid DESC LIMIT ?
    `);
    const getPendingEpisodesBefore = db.prepare(`
      SELECT id, end_ts AS endTs FROM episodes
      WHERE deleted = 0 AND scope_type = ? AND chat_id = ?
        AND salience_score >= 3 AND semantic_processed = 0 AND rowid <= ?
      ORDER BY end_ts ASC, rowid ASC
    `);
    const getPendingEpisodes = db.prepare(`
      SELECT id, end_ts AS endTs FROM episodes
      WHERE deleted = 0 AND scope_type = ? AND chat_id = ?
        AND salience_score >= 3 AND semantic_processed = 0
      ORDER BY end_ts ASC, rowid ASC
    `);
    const getReflectionCursor = db.prepare(`
      SELECT last_reflected_at AS lastReflectedAt, last_reflected_episode_rowid AS lastEpisodeRowid
      FROM reflection_cursors WHERE scope_type = ? AND chat_id = ?
    `);
    const getEpisodesForReflection = db.prepare(`
      SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
        event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
        start_ts AS startTs, end_ts AS endTs, topic, summary, outcome,
        salience_score AS salienceScore, semantic_processed AS semanticProcessed
      FROM episodes
      WHERE deleted = 0 AND scope_type = ? AND chat_id = ? AND rowid > ?
      ORDER BY end_ts ASC, rowid ASC
    `);

    const stats = {
      slicesProcessed: 0,
      episodesPersisted: 0,
      episodesLowSalience: 0,
      episodesHighSalience: 0,
      episodesDropped: 0,
      semanticProcessed: 0,
      semanticLlmCalls: 0,
      reflectionChunks: 0,
      vectorsIndexed: 0,
    };

    for (const chat of chats) {
      if (chat.collectEnabled !== 1) continue;
      const scope = chat.scope;
      const chatId = chat.chatId;
      const scopeType = scope === 'private' ? 'dm' : 'group';
      const policy = resolveWindowPolicy(scope, config.triggers);
      const cursorRow = getCursor.get(scope, chatId);
      const startRowid = cursorRow?.lastRowid ?? 0;

      // 1. 阶段一：历史切片与情景提炼
      const pendingRows = getPendingRaw.all(scope, chatId, startRowid);
      if (pendingRows.length > 0) {
        const priorOverlap = startRowid > 0 && policy.overlapMessages > 0
          ? getPriorOverlap.all(scope, chatId, startRowid, policy.overlapMessages).reverse()
          : [];
        const slices = sliceHistoricalRows(pendingRows, policy);
        let currentLastRowid = startRowid;
        let currentLastExtractAt = cursorRow?.lastExtractAt ?? 0;

        const stage1Concurrency = Math.max(1, Math.min(8, Math.floor(concurrency || 1)));
        const launchSlice = (idx) => {
          const slice = slices[idx];
          const overlap = idx === 0 && priorOverlap.length > 0 ? priorOverlap : slice.overlap;
          const batch = {
            cursor: { scope, chatId, lastRowid: 0, lastExtractAt: 0, epoch: 0 },
            newRows: slice.newRows,
            overlap,
          };
          return withRetry(
            `stage1 ${scope}/${chatId} slice ${idx + 1}/${slices.length}`,
            () => episodeProcessor.extractBatch(batch, {
              model: episodeModel,
              timeZone,
              signal,
              extractionImages: config.extractionImages,
            }),
            { signal, log },
          ).then(
            (drafts) => ({ ok: true, slice, overlap, drafts: drafts ?? [] }),
            (err) => ({ ok: false, err }),
          );
        };

        const inFlight = new Map();
        let nextLaunch = 0;
        const fillWindow = () => {
          while (nextLaunch < slices.length && inFlight.size < stage1Concurrency) {
            inFlight.set(nextLaunch, launchSlice(nextLaunch));
            nextLaunch += 1;
          }
        };
        fillWindow();

        for (let i = 0; i < slices.length; i += 1) {
          const outcome = await inFlight.get(i);
          inFlight.delete(i);
          if (!outcome.ok) {
            await Promise.allSettled([...inFlight.values()]);
            throw outcome.err;
          }
          const { slice, overlap, drafts } = outcome;
          const lastRow = slice.newRows[slice.newRows.length - 1];
          const committed = episodeProcessor.commitBatch(
            {
              cursor: { scope, chatId, lastRowid: currentLastRowid, lastExtractAt: currentLastExtractAt, epoch: 0 },
              newRows: slice.newRows,
              overlap,
            },
            drafts,
            { timeZone, now: lastRow.timestamp, skipConcurrencyCheck: true },
          );
          currentLastRowid = lastRow.rowid;
          currentLastExtractAt = lastRow.timestamp;
          stats.slicesProcessed += 1;
          stats.episodesPersisted += committed.persistedIds.length;
          stats.episodesLowSalience += committed.lowSalienceCount;
          stats.episodesHighSalience += committed.highSalienceCount;
          stats.episodesDropped += committed.droppedCount;
          if ((i + 1) % 10 === 0 || i + 1 === slices.length) {
            log(`[rebuild] ${scope}/${chatId}: 阶段一进度 ${i + 1}/${slices.length}（累计情景 ${stats.episodesPersisted}）`);
          }
          if (delayMs > 0) await sleep(delayMs);
          fillWindow();
        }
        log(`[rebuild] ${scope}/${chatId}: 阶段一完成 ${slices.length} 片`);
      }

      // 2 & 3. 按历史时间窗口交错推进阶段二（实时增量语义提炼）与阶段三（全局反思），
      // 避免全量先跑完阶段二导致早期反思窗口看到未来语义或已被晚期时钟过期的 tentative。
      const canEmbedForStage2 = !skipVectors
        && isEmbeddingEnabled(config.embedding)
        && isEmbeddingPermitted(
          config.embedding,
          config.collection?.allowExternalCloudModels ?? collectionDefaults.allowExternalCloudModels,
        );
      const stage2VecCache = new Map();
      const stage2VectorMatcher = canEmbedForStage2
        ? {
            activeGeneration: () => 0,
            async embedForMatch(texts, sig) {
              try {
                const missing = [];
                const missingSet = new Set();
                for (const t of texts) {
                  if (!stage2VecCache.has(t) && !missingSet.has(t)) {
                    missingSet.add(t);
                    missing.push(t);
                  }
                }
                if (missing.length > 0) {
                  const fresh = await embed(config.embedding, missing, sig);
                  for (let i = 0; i < missing.length; i += 1) {
                    if (fresh[i]) stage2VecCache.set(missing[i], fresh[i]);
                  }
                }
                const vectors = texts.map((t) => stage2VecCache.get(t));
                if (vectors.every(Boolean)) return { generation: 0, vectors };
              } catch {
                // 嵌入不可用时回退至字面 Dice 匹配
              }
              return undefined;
            },
          }
        : undefined;

      const runStage2Episode = async (ep) => {
        const res = await withRetry(
          `stage2 ${scope}/${chatId} ep=${ep.id}`,
          () => semanticProcessor.processEpisode(ep.id, {
            model: semanticModel,
            timeZone,
            signal,
            referenceNow: ep.endTs,
            botSelfId,
            ...(stage2VectorMatcher ? { vectorMatcher: stage2VectorMatcher } : {}),
          }),
          { signal, log },
        );
        if (res.processed) stats.semanticProcessed += 1;
        stats.semanticLlmCalls += res.llmCalls;
        if (stats.semanticProcessed > 0 && stats.semanticProcessed % 20 === 0) {
          log(`[rebuild] ${scope}/${chatId}: 阶段二累计完成 ${stats.semanticProcessed} 条高显著性情景`);
        }
        if (delayMs > 0) await sleep(delayMs);
      };

      if (reflectionCfg.enabled && reflectionModel.mode !== 'disabled') {
        const refCursor = getReflectionCursor.get(scopeType, chatId);
        const lastReflectedRowid = refCursor?.lastEpisodeRowid ?? 0;

        // 兜底补齐续跑时游标之前可能残留的未完成阶段二的高显著性情景
        if (lastReflectedRowid > 0) {
          const strayPending = getPendingEpisodesBefore.all(scopeType, chatId, lastReflectedRowid);
          for (const ep of strayPending) await runStage2Episode(ep);
        }

        const refEpisodes = getEpisodesForReflection.all(scopeType, chatId, lastReflectedRowid);
        const windows = groupByHistoricalWindows(
          refEpisodes,
          reflectionCfg.intervalDays * DAY_MS,
          refCursor?.lastReflectedAt ?? 0,
        );
        let chatStage2Count = 0;
        for (const win of windows) {
          for (const ep of win.episodes) {
            if (ep.salienceScore >= 3 && ep.semanticProcessed === 0) {
              await runStage2Episode(ep);
              chatStage2Count += 1;
            }
          }
          for (let offset = 0; offset < win.episodes.length; offset += reflectionCfg.maxEpisodesPerChunk) {
            const chunk = win.episodes.slice(offset, offset + reflectionCfg.maxEpisodesPerChunk);
            const cycleComplete = offset + reflectionCfg.maxEpisodesPerChunk >= win.episodes.length;
            await withRetry(
              `stage3 ${scope}/${chatId} chunk=${offset}`,
              () => reflectionProcessor.reflectChunk(scopeType, chatId, chunk, {
                model: reflectionModel,
                timeZone,
                signal,
                referenceNow: win.windowEnd,
                cycleComplete,
                botSelfId,
              }),
              { signal, log },
            );
            stats.reflectionChunks += 1;
            if (delayMs > 0) await sleep(delayMs);
          }
        }
        if (chatStage2Count > 0) {
          log(`[rebuild] ${scope}/${chatId}: 阶段二实时提炼完成 ${chatStage2Count} 条高显著性情景`);
        }
        if (windows.length > 0) {
          log(`[rebuild] ${scope}/${chatId}: 历史反思完成 ${windows.length} 个周期窗口`);
        }
      } else {
        const pendingEps = getPendingEpisodes.all(scopeType, chatId);
        for (const ep of pendingEps) await runStage2Episode(ep);
        if (pendingEps.length > 0) {
          log(`[rebuild] ${scope}/${chatId}: 阶段二实时提炼完成 ${pendingEps.length} 条高显著性情景`);
        }
      }
    }

    // 4. 补齐向量索引
    if (!skipVectors) {
      const vecStats = await syncAllVectors(db, config, signal);
      stats.vectorsIndexed = vecStats.indexed;
    }

    const summary = {
      episodesTotal: db.prepare('SELECT count(*) FROM episodes WHERE deleted = 0').pluck().get(),
      semanticByStatus: db.prepare('SELECT status, count(*) AS count FROM semantic_memories WHERE deleted = 0 GROUP BY status').all(),
      graphNodes: db.prepare('SELECT count(*) FROM semantic_graph_nodes').pluck().get(),
      graphEdges: db.prepare('SELECT count(*) FROM semantic_graph_edges WHERE deleted = 0').pluck().get(),
    };

    return {
      mode: resume ? 'resume' : 'apply',
      dbPath,
      botSelfId,
      schemaVersion: SCHEMA_VERSION,
      stats,
      summary,
    };
  } finally {
    db.close();
    if (config.embedding?.mode === 'custom_provider' && typeof config.embedding.dispose === 'function') {
      await config.embedding.dispose();
    }
  }
}

const isCli = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const { values } = parseArgs({
    options: {
      home: { type: 'string' },
      db: { type: 'string' },
      config: { type: 'string' },
      apply: { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'delay-ms': { type: 'string', default: '0' },
      concurrency: { type: 'string', default: '1' },
      'skip-vectors': { type: 'boolean', default: false },
      'bot-self-id': { type: 'string' },
    },
  });
  const result = await runRebuild({
    home: values.home,
    dbPath: values.db,
    configPath: values.config,
    apply: values.apply,
    resume: values.resume,
    force: values.force,
    delayMs: Number(values['delay-ms'] ?? 0),
    concurrency: Number(values.concurrency ?? 1),
    skipVectors: values['skip-vectors'],
    botSelfId: values['bot-self-id'],
    log: (msg) => console.error(msg),
  });
  console.log(JSON.stringify(result, null, 2));
}
