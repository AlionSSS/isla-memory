import type Database from 'better-sqlite3';
import { withAbort } from '../common/async.js';
import { defaultTimeZone, formatLocalDate } from '../common/time-format.js';
import { invokeModel } from '../llm/model.js';
import { createMemoryStore, DAY_MS, groundSemanticScope } from '../storage/memory-store.js';
import type { MemoryStore } from '../storage/memory-store.js';
import type {
  EpisodeScopeType, ExtractorConfig, MemoryScopeType,
  SemanticCategory, SemanticFacet, SemanticTemporalType, UserProfileSubCategory,
} from '../types.js';
import { buildEpisodePromptView } from './model-parse.js';
import { makeGlobalReflectionRequest, parseGlobalReflection } from './reflection-model.js';
import type { ReflectionSemanticView } from './reflection-model.js';

export interface ReflectionEpisodeRow {
  readonly rowid: number;
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: string;
  readonly salienceScore: number;
}

export interface ReflectChunkOptions {
  readonly model: Exclude<ExtractorConfig, { mode: 'disabled' }>;
  readonly timeZone?: string;
  readonly signal: AbortSignal;
  /** Reference timestamp for expiry checks & cursor updates (historical replay passes window end). */
  readonly referenceNow?: number;
  /** Whether this chunk finishes the current reflection cycle (updates `last_reflected_at`). */
  readonly cycleComplete?: boolean;
  readonly botSelfId?: string;
  readonly takeBudget?: () => boolean;
}

export interface ReflectChunkStats {
  readonly reflected: boolean;
  readonly episodeCount: number;
  readonly newSemanticsCount: number;
  readonly promotedCount: number;
  readonly expiredTentativeCount: number;
  readonly mergedCount: number;
  readonly expiredTransientCount: number;
}

interface ActiveSemanticRow {
  readonly id: string;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly facet: SemanticFacet | null;
  readonly subjectId: string | null;
  readonly content: string;
  readonly status: 'confirmed' | 'tentative';
  readonly temporalType: SemanticTemporalType;
  readonly validUntil: number | null;
  readonly evidenceCount: number;
  readonly lastEvidenceDay: string | null;
  readonly editedAt: number | null;
}

export function createReflectionProcessor(db: Database.Database, sharedStore?: MemoryStore) {
  const store = sharedStore ?? createMemoryStore(db);

  const listLiveEpisodeIds = db.prepare<[string], string>(`
    SELECT id FROM episodes WHERE deleted = 0 AND id IN (SELECT value FROM json_each(?))
  `).pluck();
  const listChatTentativeSemantics = db.prepare<{
    scopeType: EpisodeScopeType;
    chatId: string;
    createdRefNow: number;
    expiryRefNow: number;
  }, ActiveSemanticRow>(`
    SELECT id, scope_type AS scopeType, chat_id AS chatId, category, sub_category AS subCategory,
      facet, subject_id AS subjectId, content, status, temporal_type AS temporalType,
      valid_until AS validUntil, evidence_count AS evidenceCount,
      last_evidence_day AS lastEvidenceDay, edited_at AS editedAt
    FROM semantic_memories
    WHERE deleted = 0
      AND chat_id = @chatId
      AND ((@scopeType = 'dm' AND scope_type = 'dm')
        OR (@scopeType = 'group' AND scope_type IN ('group', 'group_member')))
      AND status = 'tentative'
      AND created_at <= @createdRefNow
      AND (tentative_expires_at IS NULL OR tentative_expires_at > @expiryRefNow)
      AND (temporal_type <> 'transient' OR valid_until IS NULL OR valid_until > @expiryRefNow)
    ORDER BY last_supported_at DESC
    LIMIT 100
  `);
  const listChatConfirmedSemantics = db.prepare<{
    scopeType: EpisodeScopeType;
    chatId: string;
    createdRefNow: number;
    expiryRefNow: number;
  }, ActiveSemanticRow>(`
    SELECT id, scope_type AS scopeType, chat_id AS chatId, category, sub_category AS subCategory,
      facet, subject_id AS subjectId, content, status, temporal_type AS temporalType,
      valid_until AS validUntil, evidence_count AS evidenceCount,
      last_evidence_day AS lastEvidenceDay, edited_at AS editedAt
    FROM semantic_memories
    WHERE deleted = 0
      AND chat_id = @chatId
      AND ((@scopeType = 'dm' AND scope_type = 'dm')
        OR (@scopeType = 'group' AND scope_type IN ('group', 'group_member')))
      AND status = 'confirmed'
      AND created_at <= @createdRefNow
      AND (temporal_type <> 'transient' OR valid_until IS NULL OR valid_until > @expiryRefNow)
    ORDER BY last_supported_at DESC
    LIMIT 200
  `);
  const upsertCursor = db.prepare<{
    scopeType: EpisodeScopeType;
    chatId: string;
    lastReflectedAt: number;
    lastEpisodeRowid: number;
    updatedAt: number;
  }>(`
    INSERT INTO reflection_cursors(scope_type, chat_id, last_reflected_at, last_reflected_episode_rowid, updated_at)
    VALUES (@scopeType, @chatId, @lastReflectedAt, @lastEpisodeRowid, @updatedAt)
    ON CONFLICT(scope_type, chat_id) DO UPDATE SET
      last_reflected_at = CASE WHEN @lastReflectedAt > 0 THEN @lastReflectedAt ELSE reflection_cursors.last_reflected_at END,
      last_reflected_episode_rowid = MAX(reflection_cursors.last_reflected_episode_rowid, excluded.last_reflected_episode_rowid),
      updated_at = excluded.updated_at
  `);

  function toSemanticView(row: ActiveSemanticRow): ReflectionSemanticView {
    return {
      id: row.id,
      category: row.category,
      subCategory: row.subCategory,
      facet: row.facet,
      subjectId: row.subjectId,
      content: row.content,
      status: row.status,
      temporalType: row.temporalType,
      validUntil: row.validUntil,
      evidenceCount: row.evidenceCount,
      lastEvidenceDay: row.lastEvidenceDay,
      locked: row.editedAt !== null,
    };
  }

  async function reflectChunk(
    scopeType: EpisodeScopeType,
    chatId: string,
    episodes: readonly ReflectionEpisodeRow[],
    options: ReflectChunkOptions,
  ): Promise<ReflectChunkStats> {
    const empty: ReflectChunkStats = {
      reflected: false,
      episodeCount: 0,
      newSemanticsCount: 0,
      promotedCount: 0,
      expiredTentativeCount: 0,
      mergedCount: 0,
      expiredTransientCount: 0,
    };
    if (episodes.length === 0) return empty;

    const timeZone = options.timeZone ?? defaultTimeZone;
    const referenceNow = options.referenceNow ?? Date.now();
    const earliestEpisodeEndTs = Math.min(...episodes.map((ep) => ep.endTs));
    const preSweepNow = Math.min(earliestEpisodeEndTs, referenceNow);

    // Only sweep items that already expired before the earliest episode in this window,
    // so in-window evidence still gets a chance to promote/adjudicate before final sweep.
    store.sweepExpired(preSweepNow);

    const queryParams = { scopeType, chatId, createdRefNow: referenceNow, expiryRefNow: preSweepNow };
    const tentativeRows = listChatTentativeSemantics.all(queryParams);
    const confirmedRows = listChatConfirmedSemantics.all(queryParams);
    const tentativeViews = tentativeRows.map(toSemanticView);
    const confirmedViews = confirmedRows.map(toSemanticView);
    const episodeViews = episodes.map((ep) => buildEpisodePromptView(store, ep));

    if (options.takeBudget && !options.takeBudget()) return empty;
    const request = makeGlobalReflectionRequest({
      scopeType,
      chatId,
      timeZone,
      episodes: episodeViews,
      tentativeSemantics: tentativeViews,
      confirmedSemantics: confirmedViews,
      signal: options.signal,
      ...(options.botSelfId ? { botSelfId: options.botSelfId } : {}),
    });
    const rawOutput = await withAbort(invokeModel(options.model, request), options.signal);
    const plan = parseGlobalReflection(rawOutput, timeZone, { scopeType });

    const episodeMap = new Map<string, ReflectionEpisodeRow>();
    const epParticipantsMap = new Map<string, Set<string>>();
    const validUsers = new Set<string>();
    if (scopeType === 'dm') {
      validUsers.add(chatId);
    } else {
      for (const uid of store.listChatMemberIds('group', chatId)) validUsers.add(uid);
    }
    for (const ep of episodes) {
      episodeMap.set(ep.id, ep);
      const partSet = new Set<string>();
      if (scopeType === 'dm') {
        partSet.add(chatId);
      } else {
        for (const uid of store.listEpisodeParticipants(ep.id)) {
          partSet.add(uid);
          validUsers.add(uid);
        }
      }
      if (options.botSelfId) partSet.add(options.botSelfId);
      epParticipantsMap.set(ep.id, partSet);
    }
    if (options.botSelfId) validUsers.add(options.botSelfId);

    const tentativeMap = new Map(tentativeRows.map((t) => [t.id, t]));
    const confirmedIds = new Set(confirmedViews.map((c) => c.id));

    const commitTx = db.transaction((): ReflectChunkStats => {
      if (store.isChatPaused(scopeType, chatId)) return empty;

      const liveEpisodeIds = new Set(
        listLiveEpisodeIds.all(JSON.stringify(episodes.map((ep) => ep.id))),
      );

      let newSemanticsCount = 0;
      let promotedCount = 0;
      let expiredTentativeCount = 0;
      let mergedCount = 0;
      let expiredTransientCount = 0;

      // 1. Mine cross-day patterns into new semantic memories.
      for (const item of plan.newSemantics) {
        const cited = item.sourceEpisodeIds
          .filter((id) => liveEpisodeIds.has(id))
          .map((id) => episodeMap.get(id))
          .filter((ep): ep is ReflectionEpisodeRow => ep !== undefined);
        if (cited.length === 0) continue;

        const grounded = groundSemanticScope({
          episodeScopeType: scopeType,
          chatId,
          category: item.category,
          subjectId: item.subjectId,
          profileUsers: validUsers,
          chatUsers: validUsers,
          ...(options.botSelfId ? { botSelfId: options.botSelfId } : {}),
        });
        if (!grounded) continue;

        const citedForInsert = grounded.scopeType === 'group_member'
          ? cited.filter((ep) => epParticipantsMap.get(ep.id)?.has(grounded.subjectId!))
          : cited;
        if (citedForInsert.length === 0) continue;

        const episodeLinks = citedForInsert.map((ep) => ({
          id: ep.id,
          evidenceDay: formatLocalDate(ep.endTs, timeZone),
          endTs: ep.endTs,
        }));
        const res = store.insertSemantic({
          scopeType: grounded.scopeType,
          chatId,
          subjectId: grounded.subjectId,
          category: item.category,
          subCategory: item.subCategory,
          facet: item.facet,
          content: item.statement,
          certainty: item.certainty,
          temporalType: item.temporalType,
          validUntil: item.validUntil,
          episodeIds: episodeLinks,
          now: referenceNow,
        });
        if (res.applied) newSemanticsCount += 1;
      }

      // 2. Adjudicate tentative items (still enforcing cross-day debounce on promotion).
      for (const dec of plan.tentativeDecisions) {
        const tentRow = tentativeMap.get(dec.id);
        if (!tentRow) continue;
        if (dec.action === 'expire') {
          if (store.expireSemantic(dec.id, referenceNow, { expectedStatus: 'tentative' })) {
            expiredTentativeCount += 1;
          }
        } else if (dec.action === 'promote') {
          let promoted = false;
          for (const epId of dec.additionalEpisodeIds) {
            if (!liveEpisodeIds.has(epId)) continue;
            const ep = episodeMap.get(epId);
            if (!ep) continue;
            if (
              tentRow.scopeType === 'group_member'
              && (!tentRow.subjectId || !epParticipantsMap.get(epId)?.has(tentRow.subjectId))
            ) {
              continue;
            }
            const res = store.reinforceSemantic(
              dec.id,
              ep.id,
              ep.endTs,
              formatLocalDate(ep.endTs, timeZone),
              referenceNow,
            );
            if (res.promoted) promoted = true;
          }
          if (promoted) promotedCount += 1;
        }
      }

      // 3. Consolidate duplicate confirmed semantics (hard-rejecting any `edited_at` locked row).
      for (const merge of plan.merges) {
        if (merge.supersededIds.some((id) => !confirmedIds.has(id))) continue;

        const grounded = groundSemanticScope({
          episodeScopeType: scopeType,
          chatId,
          category: merge.category,
          subjectId: merge.subjectId,
          profileUsers: validUsers,
          chatUsers: validUsers,
          ...(options.botSelfId ? { botSelfId: options.botSelfId } : {}),
        });
        if (!grounded) continue;

        const res = store.mergeSemantics(merge.supersededIds, {
          scopeType: grounded.scopeType,
          chatId,
          subjectId: grounded.subjectId,
          category: merge.category,
          subCategory: merge.subCategory,
          facet: merge.facet,
          content: merge.mergedContent,
          certainty: 'explicit',
          temporalType: merge.temporalType,
          validUntil: merge.validUntil,
          episodeIds: [],
          now: referenceNow,
        });
        if (res.applied) mergedCount += 1;
      }

      // 4. Expire obsolete transient items (respecting `edited_at` lock).
      for (const id of plan.expireTransientIds) {
        if (!confirmedIds.has(id)) continue;
        if (store.expireSemantic(id, referenceNow, { requireTransient: true, expectedStatus: 'confirmed' })) {
          expiredTransientCount += 1;
        }
      }

      store.sweepExpired(referenceNow);

      const maxRowid = Math.max(...episodes.map((ep) => ep.rowid));
      upsertCursor.run({
        scopeType,
        chatId,
        lastReflectedAt: options.cycleComplete === false ? 0 : referenceNow,
        lastEpisodeRowid: maxRowid,
        updatedAt: referenceNow,
      });

      return {
        reflected: true,
        episodeCount: episodes.length,
        newSemanticsCount,
        promotedCount,
        expiredTentativeCount,
        mergedCount,
        expiredTransientCount,
      };
    });

    return commitTx();
  }

  return {
    reflectChunk,
    sweepExpired: store.sweepExpired,
  };
}

export interface DueReflectionChat {
  readonly key: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly lastEpisodeRowid: number;
}

export function createReflectionBatchSelector(db: Database.Database) {
  const listActiveChats = db.prepare<[], {
    scopeType: EpisodeScopeType;
    chatId: string;
    lastReflectedAt: number;
    lastEpisodeRowid: number;
    oldestEpisodeEndTs: number;
  }>(`
    SELECT e.scope_type AS scopeType, e.chat_id AS chatId,
      coalesce(rc.last_reflected_at, 0) AS lastReflectedAt,
      coalesce(rc.last_reflected_episode_rowid, 0) AS lastEpisodeRowid,
      min(e.end_ts) AS oldestEpisodeEndTs
    FROM episodes e
    LEFT JOIN reflection_cursors rc
      ON rc.scope_type = e.scope_type AND rc.chat_id = e.chat_id
    LEFT JOIN chat_governance g
      ON g.scope = CASE e.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END
     AND g.chat_id = e.chat_id
    WHERE e.deleted = 0
      AND coalesce(g.collect_enabled, 1) = 1
      AND e.rowid > coalesce(rc.last_reflected_episode_rowid, 0)
      AND (e.semantic_processed = 1 OR e.salience_score < 3)
      AND e.rowid < coalesce((
        SELECT min(u.rowid) FROM episodes u
        WHERE u.deleted = 0 AND u.scope_type = e.scope_type AND u.chat_id = e.chat_id
          AND u.rowid > coalesce(rc.last_reflected_episode_rowid, 0)
          AND u.semantic_processed = 0
          AND u.salience_score >= 3
      ), 9223372036854775807)
    GROUP BY e.scope_type, e.chat_id
    ORDER BY coalesce(rc.last_reflected_at, 0) ASC, e.scope_type, e.chat_id
  `);

  const selectChunk = db.prepare<{
    scopeType: EpisodeScopeType;
    chatId: string;
    afterRowid: number;
    limit: number;
  }, ReflectionEpisodeRow>(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome,
      salience_score AS salienceScore
    FROM episodes
    WHERE deleted = 0 AND scope_type = @scopeType AND chat_id = @chatId
      AND rowid > @afterRowid
      AND (semantic_processed = 1 OR salience_score < 3)
      AND rowid < coalesce((
        SELECT min(u.rowid) FROM episodes u
        WHERE u.deleted = 0 AND u.scope_type = @scopeType AND u.chat_id = @chatId
          AND u.rowid > @afterRowid AND u.semantic_processed = 0 AND u.salience_score >= 3
      ), 9223372036854775807)
    ORDER BY rowid ASC
    LIMIT @limit
  `);

  const keyOf = (scopeType: EpisodeScopeType, chatId: string) => `${scopeType}:${chatId}`;

  function choose(
    policy: { readonly intervalDays: number },
    now: number,
    isReady: (key: string) => boolean,
    forceDue: boolean,
  ): DueReflectionChat | undefined {
    const intervalMs = policy.intervalDays * DAY_MS;
    const chosen = listActiveChats.all().find((chat) => {
      const key = keyOf(chat.scopeType, chat.chatId);
      if (forceDue) return isReady(key);
      const due = chat.lastReflectedAt > 0
        ? now - chat.lastReflectedAt >= intervalMs
        : chat.lastEpisodeRowid > 0
          ? true
          : now - chat.oldestEpisodeEndTs >= intervalMs;
      return due && isReady(key);
    });
    if (!chosen) return undefined;
    return {
      key: keyOf(chosen.scopeType, chosen.chatId),
      scopeType: chosen.scopeType,
      chatId: chosen.chatId,
      lastEpisodeRowid: chosen.lastEpisodeRowid,
    };
  }

  function fetchChunk(
    chat: DueReflectionChat,
    maxEpisodesPerChunk: number,
  ): { readonly chunk: readonly ReflectionEpisodeRow[]; readonly hasMore: boolean } | undefined {
    // Fetch maxEpisodesPerChunk + 1 so we know whether more chunks remain for this chat.
    const rows = selectChunk.all({
      scopeType: chat.scopeType,
      chatId: chat.chatId,
      afterRowid: chat.lastEpisodeRowid,
      limit: maxEpisodesPerChunk + 1,
    });
    if (rows.length === 0) return undefined;
    const hasMore = rows.length > maxEpisodesPerChunk;
    return {
      chunk: hasMore ? rows.slice(0, maxEpisodesPerChunk) : rows,
      hasMore,
    };
  }

  return { choose, fetchChunk };
}
