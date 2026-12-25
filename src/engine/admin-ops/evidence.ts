import { extractionDefaults } from '../../config/config.js';
import type { RawEpisode, Scope, SemanticRecord } from '../../types.js';
import type { EvidenceInspection } from '../../webui/admin-contract.js';
import type { EngineInternals } from '../engine.js';

export function listRawMessages(
  internals: EngineInternals,
  query: {
    readonly scope?: Scope;
    readonly chatId?: string;
    readonly includeRecalled?: boolean;
    readonly q?: string;
    readonly offset?: number;
    readonly limit?: number;
  },
) {
  const limit = Math.min(Math.max(query.limit ?? 40, 1), 150);
  const offset = Math.max(query.offset ?? 0, 0);
  const predicates: string[] = [];
  const params: Array<string | number> = [];

  if (query.scope) {
    predicates.push('r.scope = ?');
    params.push(query.scope);
  }
  if (query.chatId) {
    predicates.push('r.chat_id = ?');
    params.push(query.chatId);
  }
  if (!query.includeRecalled) {
    predicates.push('r.recalled = 0');
  }
  const keyword = query.q?.trim();
  if (keyword) {
    predicates.push("(r.content LIKE ? ESCAPE '\\' OR r.display_name LIKE ? ESCAPE '\\')");
    const escaped = `%${keyword.replace(/[\\%_]/g, '\\$&')}%`;
    params.push(escaped, escaped);
  }

  const where = predicates.length > 0 ? `WHERE ${predicates.join(' AND ')}` : '';
  const total =
    internals.db
      .prepare<Array<string | number>, number>(`SELECT count(*) FROM raw_episodes r ${where}`)
      .pluck()
      .get(...params) ?? 0;

  const items = internals.db
    .prepare<
      Array<string | number>,
      Omit<RawEpisode, 'isSelf'> & {
        isSelf: number;
        recalled: number;
        imageCount: number;
        scope: Scope;
        chatId: string;
      }
    >(`
      SELECT r.scope, r.chat_id AS chatId, r.message_id AS messageId, r.user_id AS userId,
        r.display_name AS displayName, r.content, r.is_self AS isSelf, r.timestamp,
        r.sender_role AS senderRole, r.reply_to_id AS replyToId,
        r.event_type AS eventType, r.notice_event AS noticeEvent,
        r.recalled,
        (SELECT count(*) FROM raw_images ri WHERE ri.raw_rowid = r.rowid) AS imageCount
      FROM raw_episodes r
      ${where}
      ORDER BY r.timestamp DESC, r.rowid DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return {
    total,
    items: items.map((row) => ({
      ...row,
      isSelf: row.isSelf === 1,
      recalled: row.recalled === 1,
    })),
  };
}

export function inspectMemoryEvidence(internals: EngineInternals, targetId: string): EvidenceInspection | null {
  const { db, store } = internals;
  const ep = store.getEpisode(targetId);

  if (ep) {
    const rawRows = store.listEpisodeRawMessagesWithMeta(ep.id);
    const rawMessages = rawRows.map(({ rowid: _rowid, ...r }) => r);

    const rawScope = ep.scopeType === 'dm' ? 'private' : 'group';
    const anchorTs = rawRows.length > 0 ? rawRows[0]!.timestamp : ep.startTs;
    const anchorRowid = rawRows.length > 0 ? rawRows[0]!.rowid : Number.MAX_SAFE_INTEGER;
    const rawIdSet = new Set(rawRows.map((r) => r.messageId));

    const lookupSiblingEpisode = db.prepare<[string, string, string, string], { id: string; topic: string }>(`
      SELECT es.episode_id AS id, e.topic
      FROM episode_sources es
      JOIN episodes e ON e.id = es.episode_id
      WHERE es.scope = ? AND es.chat_id = ? AND es.message_id = ? AND e.deleted = 0 AND e.id != ?
      ORDER BY e.created_at DESC
      LIMIT 1
    `);

    const overlapLimit = Math.max(
      0,
      internals.getConfig().triggers?.extractOverlapMessages ?? extractionDefaults.extractOverlapMessages,
    );
    const contextMessages =
      overlapLimit === 0
        ? []
        : db
            .prepare<
              [string, string, number, number, number, number],
              Omit<RawEpisode, 'isSelf'> & { isSelf: number; recalled: number }
            >(`
              SELECT r.message_id AS messageId, r.user_id AS userId, r.display_name AS displayName,
                r.content, r.is_self AS isSelf, r.timestamp, r.sender_role AS senderRole,
                r.reply_to_id AS replyToId, r.event_type AS eventType, r.notice_event AS noticeEvent,
                r.recalled
              FROM raw_episodes r
              WHERE r.scope = ? AND r.chat_id = ? AND r.recalled = 0
                AND (r.timestamp < ? OR (r.timestamp = ? AND r.rowid < ?))
              ORDER BY r.timestamp DESC, r.rowid DESC
              LIMIT ?
            `)
            .all(rawScope, ep.chatId, anchorTs, anchorTs, anchorRowid, overlapLimit)
            .reverse()
            .filter((r) => !rawIdSet.has(r.messageId))
            .map((r) => ({
              ...r,
              isSelf: r.isSelf === 1,
              recalled: r.recalled === 1,
              linkedEpisode: lookupSiblingEpisode.get(rawScope, ep.chatId, r.messageId, ep.id) ?? null,
            }));

    const derivedSemantics = store.listEpisodeDerivedSemantics(ep.id);

    return {
      kind: 'episode' as const,
      episode: ep,
      rawMessages,
      contextMessages,
      derivedSemantics,
    };
  }

  const sem = store.getSemanticRecord(targetId);
  if (!sem) return null;

  const supportingEpisodes = store.listSemanticSupportingEpisodes(sem.id);
  const episodeIds = supportingEpisodes.map((e) => e.id);
  const rawMessages =
    episodeIds.length === 0
      ? []
      : db
          .prepare<[string], Omit<RawEpisode, 'isSelf'> & { isSelf: number; recalled: number }>(`
            SELECT DISTINCT r.message_id AS messageId, r.user_id AS userId, r.display_name AS displayName,
              r.content, r.is_self AS isSelf, r.timestamp, r.sender_role AS senderRole,
              r.reply_to_id AS replyToId, r.event_type AS eventType, r.notice_event AS noticeEvent,
              r.recalled
            FROM raw_episodes r
            JOIN episode_sources es
              ON es.scope = r.scope AND es.chat_id = r.chat_id AND es.message_id = r.message_id
            WHERE es.episode_id IN (SELECT value FROM json_each(?))
            ORDER BY r.timestamp ASC, r.rowid ASC
          `)
          .all(JSON.stringify(episodeIds))
          .map((r) => ({ ...r, isSelf: r.isSelf === 1, recalled: r.recalled === 1 }));

  const predecessors: SemanticRecord[] = [];
  let cursorPrev = sem.predecessorId;
  while (cursorPrev && predecessors.length < 10) {
    const prev = store.getSemanticRecord(cursorPrev);
    if (!prev) break;
    predecessors.push(prev);
    cursorPrev = prev.predecessorId;
  }
  const successors: SemanticRecord[] = [];
  let cursorNext = sem.supersededBy;
  while (cursorNext && successors.length < 10) {
    const next = store.getSemanticRecord(cursorNext);
    if (!next) break;
    successors.push(next);
    cursorNext = next.supersededBy;
  }

  return {
    kind: 'semantic' as const,
    semantic: sem,
    supportingEpisodes,
    rawMessages,
    versionChain: {
      predecessors,
      successors,
    },
  };
}

export function previewForget(
  internals: EngineInternals,
  params: {
    readonly scope: Scope;
    readonly chatId: string;
    readonly targetUserId?: string | null;
    readonly keyword: string;
  },
) {
  const kw = params.keyword.trim();
  if (!kw) throw new TypeError('keyword is required');
  return internals.invalidation.previewForget(params.scope, params.chatId, params.targetUserId ?? null, kw);
}

export function executeForget(
  internals: EngineInternals,
  params: {
    readonly scope: Scope;
    readonly chatId: string;
    readonly targetUserId?: string | null;
    readonly keyword: string;
  },
) {
  const kw = params.keyword.trim();
  if (!kw) throw new TypeError('keyword is required');
  return internals.invalidation.forget(params.scope, params.chatId, params.targetUserId ?? null, kw);
}
