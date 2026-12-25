import { statSync } from 'node:fs';
import { join } from 'node:path';
import { extractionDefaults } from '../../config/config.js';
import type { Scope } from '../../types.js';
import type {
  BotOverviewResponse,
  ChatSummary,
  SubjectSummary,
} from '../../webui/admin-contract.js';
import type { EngineInternals } from '../engine.js';

function readMetaMap(internals: EngineInternals): Record<string, string> {
  const rows = internals.db.prepare<[], { key: string; value: string }>('SELECT key, value FROM system_meta').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

function getDbFileStats(botDir: string | undefined): { dbBytes: number; walBytes: number } {
  if (!botDir) return { dbBytes: 0, walBytes: 0 };
  const safeSize = (path: string): number => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  };
  return {
    dbBytes: safeSize(join(botDir, 'memory.db')),
    walBytes: safeSize(join(botDir, 'memory.db-wal')),
  };
}

export function getBotOverview(internals: EngineInternals): BotOverviewResponse {
  const { db } = internals;
  const config = internals.getConfig();
  const meta = readMetaMap(internals);
  const { dbBytes, walBytes } = getDbFileStats(internals.botDir);

  const rawCounts = db
    .prepare<[], { total: number; recalled: number }>(`
      SELECT count(*) AS total, coalesce(sum(CASE WHEN recalled = 1 THEN 1 ELSE 0 END), 0) AS recalled
      FROM raw_episodes
    `)
    .get() ?? { total: 0, recalled: 0 };

  const retention = db
    .prepare<[], { rowCount: number; expiredThrough: number }>(`
      SELECT row_count AS rowCount, expired_through AS expiredThrough
      FROM raw_retention_state WHERE singleton = 1
    `)
    .get() ?? { rowCount: 0, expiredThrough: 0 };

  const epCounts = db
    .prepare<
      [],
      {
        total: number;
        pendingSemantic: number;
        lowSalience: number;
        edited: number;
      }
    >(`
      SELECT
        count(*) AS total,
        coalesce(sum(CASE WHEN semantic_processed = 0 AND salience_score >= 3 THEN 1 ELSE 0 END), 0) AS pendingSemantic,
        coalesce(sum(CASE WHEN salience_score < 3 THEN 1 ELSE 0 END), 0) AS lowSalience,
        coalesce(sum(CASE WHEN edited_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS edited
      FROM episodes WHERE deleted = 0
    `)
    .get() ?? { total: 0, pendingSemantic: 0, lowSalience: 0, edited: 0 };

  const semCounts = db
    .prepare<
      [],
      {
        confirmed: number;
        tentative: number;
        superseded: number;
        expired: number;
        edited: number;
        manual: number;
      }
    >(`
      SELECT
        coalesce(sum(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed,
        coalesce(sum(CASE WHEN status = 'tentative' THEN 1 ELSE 0 END), 0) AS tentative,
        coalesce(sum(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END), 0) AS superseded,
        coalesce(sum(CASE WHEN status = 'expired' THEN 1 ELSE 0 END), 0) AS expired,
        coalesce(sum(CASE WHEN edited_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS edited,
        coalesce(sum(CASE WHEN origin = 'manual' THEN 1 ELSE 0 END), 0) AS manual
      FROM semantic_memories WHERE deleted = 0
    `)
    .get() ?? { confirmed: 0, tentative: 0, superseded: 0, expired: 0, edited: 0, manual: 0 };

  const graphCounts = {
    semanticNodes: db.prepare<[], number>('SELECT count(*) FROM semantic_graph_nodes').pluck().get() ?? 0,
    semanticEdgesConfirmed:
      db
        .prepare<[], number>("SELECT count(*) FROM semantic_graph_edges WHERE deleted = 0 AND status = 'confirmed'")
        .pluck()
        .get() ?? 0,
    semanticEdgesTentative:
      db
        .prepare<[], number>("SELECT count(*) FROM semantic_graph_edges WHERE deleted = 0 AND status = 'tentative'")
        .pluck()
        .get() ?? 0,
    interactionNodes: db.prepare<[], number>('SELECT count(*) FROM graph_nodes').pluck().get() ?? 0,
    interactionEdges:
      db.prepare<[], number>('SELECT count(*) FROM graph_edges WHERE invalid_at IS NULL').pluck().get() ?? 0,
  };

  const cursorStats = db
    .prepare<
      [],
      {
        totalSkipped: number;
        lastExtractAt: number;
        pendingRawRows: number;
      }
    >(`
      SELECT
        coalesce(sum(c.skipped_count), 0) AS totalSkipped,
        coalesce(max(c.last_extract_at), 0) AS lastExtractAt,
        coalesce((
          SELECT count(*) FROM raw_episodes r
          JOIN extraction_cursors ec ON ec.scope = r.scope AND ec.chat_id = r.chat_id
          WHERE r.recalled = 0 AND r.rowid > ec.last_extracted_rowid
        ), 0) AS pendingRawRows
      FROM extraction_cursors c
    `)
    .get() ?? { totalSkipped: 0, lastExtractAt: 0, pendingRawRows: 0 };

  const dailyMax = config.triggers?.dailyMaxLlmCalls ?? extractionDefaults.dailyMaxLlmCalls;
  const usedToday = internals.quota.usedToday();
  const vecEngineStatus = internals.vectorEngine.status();
  const vectorStatus = vecEngineStatus.index;
  const annStatus = vecEngineStatus.ann ?? {
    enabled: false,
    degraded: false,
    consecutiveFailures: 0,
    activeFile: undefined,
    recoveryReason: 'disabled',
  };
  const overlayPressure = vecEngineStatus.overlayPressure;
  const shouldDeferDerivedWrites = vecEngineStatus.shouldDeferDerivedWrites;

  return {
    bot: internals.bot,
    storage: { dbBytes, walBytes, retention },
    counts: {
      rawEpisodes: rawCounts,
      episodes: epCounts,
      semantics: semCounts,
      graphs: graphCounts,
    },
    quota: {
      usedToday,
      dailyMax,
    },
    extraction: {
      ...cursorStats,
      workers: internals.extractionPipeline.status(),
    },
    vectors: {
      ...vectorStatus,
      sourceSeq: Number(meta.vector_source_seq ?? 0),
      journalSeq: Number(meta.vector_journal_seq ?? 0),
      journalActive: meta.vector_index_journal_active === '1',
      annCheckpoint: Number(meta.ann_index_checkpoint ?? 0),
      totalEntries: db.prepare<[], number>('SELECT count(*) FROM vector_entries WHERE active = 1').pluck().get() ?? 0,
      usearch: {
        loadMs: vecEngineStatus.usearch.loadMs ?? null,
        firstScanMs: vecEngineStatus.usearch.firstScanMs ?? null,
        loadFailed: Boolean(vecEngineStatus.usearch.loadFailed),
      },
      ann: annStatus,
      overlayPressure,
      shouldDeferDerivedWrites,
    },
  };
}

export function listChats(internals: EngineInternals): ChatSummary[] {
  const { db } = internals;
  const rows = db
    .prepare<
      [],
      {
        scope: Scope;
        chatId: string;
        title: string | null;
        rawCount: number;
        lastMessageAt: number;
        episodeCount: number;
        semanticCount: number;
        tentativeCount: number;
        collectEnabled: number;
        lastExtractAt: number;
        skippedCount: number;
        pendingRawRows: number;
        lastReflectedAt: number;
      }
    >(`
      WITH all_chats AS (
        SELECT scope, chat_id FROM raw_episodes
        UNION
        SELECT CASE WHEN scope_type = 'dm' THEN 'private' ELSE 'group' END AS scope, chat_id FROM episodes WHERE deleted = 0
        UNION
        SELECT CASE WHEN scope_type = 'dm' THEN 'private' ELSE 'group' END AS scope, chat_id FROM semantic_memories WHERE deleted = 0
        UNION
        SELECT scope, chat_id FROM chat_governance
      )
      SELECT
        ac.scope,
        ac.chat_id AS chatId,
        ct.title,
        (SELECT count(*) FROM raw_episodes r WHERE r.scope = ac.scope AND r.chat_id = ac.chat_id AND r.recalled = 0) AS rawCount,
        coalesce((SELECT max(r.timestamp) FROM raw_episodes r WHERE r.scope = ac.scope AND r.chat_id = ac.chat_id), 0) AS lastMessageAt,
        (SELECT count(*) FROM episodes e WHERE e.deleted = 0 AND e.chat_id = ac.chat_id AND e.scope_type = CASE WHEN ac.scope = 'private' THEN 'dm' ELSE 'group' END) AS episodeCount,
        (SELECT count(*) FROM semantic_memories s WHERE s.deleted = 0 AND s.status = 'confirmed' AND s.chat_id = ac.chat_id AND ((ac.scope = 'private' AND s.scope_type = 'dm') OR (ac.scope = 'group' AND s.scope_type IN ('group', 'group_member')))) AS semanticCount,
        (SELECT count(*) FROM semantic_memories s WHERE s.deleted = 0 AND s.status = 'tentative' AND s.chat_id = ac.chat_id AND ((ac.scope = 'private' AND s.scope_type = 'dm') OR (ac.scope = 'group' AND s.scope_type IN ('group', 'group_member')))) AS tentativeCount,
        coalesce((SELECT cg.collect_enabled FROM chat_governance cg WHERE cg.scope = ac.scope AND cg.chat_id = ac.chat_id), 1) AS collectEnabled,
        coalesce((SELECT ec.last_extract_at FROM extraction_cursors ec WHERE ec.scope = ac.scope AND ec.chat_id = ac.chat_id), 0) AS lastExtractAt,
        coalesce((SELECT ec.skipped_count FROM extraction_cursors ec WHERE ec.scope = ac.scope AND ec.chat_id = ac.chat_id), 0) AS skippedCount,
        coalesce((
          SELECT count(*) FROM raw_episodes r
          JOIN extraction_cursors ec ON ec.scope = r.scope AND ec.chat_id = r.chat_id
          WHERE r.scope = ac.scope AND r.chat_id = ac.chat_id AND r.recalled = 0 AND r.rowid > ec.last_extracted_rowid
        ), 0) AS pendingRawRows,
        coalesce((SELECT rc.last_reflected_at FROM reflection_cursors rc WHERE rc.scope_type = CASE WHEN ac.scope = 'private' THEN 'dm' ELSE 'group' END AND rc.chat_id = ac.chat_id), 0) AS lastReflectedAt
      FROM all_chats ac
      LEFT JOIN chat_titles ct ON ac.scope = 'group' AND ct.group_id = ac.chat_id
      ORDER BY lastMessageAt DESC, ac.scope ASC, ac.chat_id ASC
    `)
    .all();

  return rows.map((row) => ({
    ...row,
    collectEnabled: row.collectEnabled === 1,
  }));
}

export function listSubjects(internals: EngineInternals): SubjectSummary[] {
  return internals.db
    .prepare<
      [],
      {
        userId: string;
        displayName: string;
        semanticCount: number;
        tentativeCount: number;
        paused: number;
        dmSyncEnabled: number;
      }
    >(`
      WITH subjects AS (
        SELECT DISTINCT subject_id AS user_id FROM semantic_memories WHERE deleted = 0 AND subject_id IS NOT NULL
        UNION
        SELECT DISTINCT user_id FROM chat_members
      )
      SELECT
        s.user_id AS userId,
        coalesce((SELECT cm.display_name FROM chat_members cm WHERE cm.user_id = s.user_id ORDER BY cm.updated_at DESC LIMIT 1), s.user_id) AS displayName,
        (SELECT count(*) FROM semantic_memories sm WHERE sm.deleted = 0 AND sm.subject_id = s.user_id AND sm.status = 'confirmed') AS semanticCount,
        (SELECT count(*) FROM semantic_memories sm WHERE sm.deleted = 0 AND sm.subject_id = s.user_id AND sm.status = 'tentative') AS tentativeCount,
        coalesce((SELECT uo.paused FROM user_opt_out uo WHERE uo.user_id = s.user_id), 0) AS paused,
        coalesce((SELECT mds.enabled FROM member_dm_sync mds WHERE mds.user_id = s.user_id AND mds.group_id = '*'), 1) AS dmSyncEnabled
      FROM subjects s
      ORDER BY semanticCount DESC, s.user_id ASC
    `)
    .all()
    .map((row) => ({
      ...row,
      paused: row.paused === 1,
      dmSyncEnabled: row.dmSyncEnabled === 1,
    }));
}
