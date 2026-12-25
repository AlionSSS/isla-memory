import { extractionDefaults } from '../../config/config.js';
import type { Scope } from '../../types.js';
import type { PipelineResponse } from '../../webui/admin-contract.js';
import type { EngineInternals } from '../engine.js';

export function getPipelineStatus(internals: EngineInternals): PipelineResponse {
  const { db } = internals;
  const config = internals.getConfig();
  const dailyCap = config.triggers?.dailyMaxLlmCalls ?? extractionDefaults.dailyMaxLlmCalls;
  const usedToday = internals.quota.usedToday();

  const cursors = db
    .prepare<
      [],
      {
        scope: Scope;
        chatId: string;
        title: string | null;
        lastExtractedRowid: number;
        lastExtractAt: number;
        skippedCount: number;
        pendingRawRows: number;
        pendingEpisodes: number;
        lastReflectedAt: number;
        lastReflectedEpisodeRowid: number;
      }
    >(`
      SELECT
        c.scope,
        c.chat_id AS chatId,
        ct.title,
        c.last_extracted_rowid AS lastExtractedRowid,
        c.last_extract_at AS lastExtractAt,
        c.skipped_count AS skippedCount,
        (SELECT count(*) FROM raw_episodes r WHERE r.scope = c.scope AND r.chat_id = c.chat_id AND r.recalled = 0 AND r.rowid > c.last_extracted_rowid) AS pendingRawRows,
        (SELECT count(*) FROM episodes e WHERE e.deleted = 0 AND e.scope_type = CASE WHEN c.scope = 'private' THEN 'dm' ELSE 'group' END AND e.chat_id = c.chat_id AND e.semantic_processed = 0 AND e.salience_score >= 3) AS pendingEpisodes,
        coalesce(rc.last_reflected_at, 0) AS lastReflectedAt,
        coalesce(rc.last_reflected_episode_rowid, 0) AS lastReflectedEpisodeRowid
      FROM extraction_cursors c
      LEFT JOIN chat_titles ct ON c.scope = 'group' AND ct.group_id = c.chat_id
      LEFT JOIN reflection_cursors rc ON rc.scope_type = CASE WHEN c.scope = 'private' THEN 'dm' ELSE 'group' END AND rc.chat_id = c.chat_id
      ORDER BY pendingRawRows DESC, pendingEpisodes DESC, c.last_extract_at DESC
    `)
    .all();

  const vectorStatus = internals.vectorEngine.status();
  const extractionStatus = internals.extractionPipeline.status();
  return {
    quota: { usedToday, dailyMax: dailyCap },
    workers: {
      ...extractionStatus,
      vectors: vectorStatus.index,
      ann: vectorStatus.ann,
    },
    cursors,
  };
}

export async function triggerPipelineWorker(
  internals: EngineInternals,
  target: 'episode' | 'semantic' | 'reflection' | 'ann',
  options: { readonly bypassBudget?: boolean; readonly forceDue?: boolean } = {},
) {
  const controller = new AbortController();
  const opts = {
    ...(options.bypassBudget ? { bypassBudget: true } : {}),
    ...(options.forceDue ? { forceDue: true } : {}),
  };
  if (target === 'episode' || target === 'semantic' || target === 'reflection') {
    const result = await internals.extractionPipeline.runStage(
      target,
      controller.signal,
      Date.now(),
      target === 'reflection' ? { ...opts, forceDue: options.forceDue ?? true } : opts,
    );
    return { target, ran: result !== undefined, result: result ?? null };
  }
  const maintained = await internals.vectorEngine.maintain();
  if (!maintained) {
    return { target, ran: false, reason: 'disabled', result: null };
  }
  const ran = maintained.status === 'published' || maintained.status === 'current';
  return {
    target,
    ran,
    ...(ran ? {} : { reason: maintained.status }),
    result: { ...internals.vectorEngine.status().ann, maintainStatus: maintained.status },
  };
}
