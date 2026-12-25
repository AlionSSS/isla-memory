import type { EpisodeOutcome, EpisodeRecord, EpisodeScopeType } from '../../types.js';
import type { EngineInternals } from '../engine.js';

export interface ListEpisodesQuery {
  readonly scopeType?: EpisodeScopeType;
  readonly chatId?: string;
  readonly outcome?: EpisodeOutcome;
  readonly salienceMin?: number;
  readonly salienceMax?: number;
  readonly semanticProcessed?: boolean;
  readonly editedOnly?: boolean;
  readonly q?: string;
  readonly sortBy?: 'end_ts' | 'created_at';
  readonly offset?: number;
  readonly limit?: number;
}

export function listEpisodes(internals: EngineInternals, query: ListEpisodesQuery) {
  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
  const offset = Math.max(query.offset ?? 0, 0);
  const predicates = ['e.deleted = 0'];
  const params: Array<string | number> = [];

  if (query.scopeType) {
    predicates.push('e.scope_type = ?');
    params.push(query.scopeType);
  }
  if (query.chatId) {
    predicates.push('e.chat_id = ?');
    params.push(query.chatId);
  }
  if (query.outcome) {
    predicates.push('e.outcome = ?');
    params.push(query.outcome);
  }
  if (query.salienceMin !== undefined) {
    predicates.push('e.salience_score >= ?');
    params.push(query.salienceMin);
  }
  if (query.salienceMax !== undefined) {
    predicates.push('e.salience_score <= ?');
    params.push(query.salienceMax);
  }
  if (query.semanticProcessed !== undefined) {
    predicates.push('e.semantic_processed = ?');
    params.push(query.semanticProcessed ? 1 : 0);
  }
  if (query.editedOnly) {
    predicates.push('e.edited_at IS NOT NULL');
  }
  const keyword = query.q?.trim();
  if (keyword) {
    predicates.push("(e.topic LIKE ? ESCAPE '\\' OR e.summary LIKE ? ESCAPE '\\')");
    const escaped = `%${keyword.replace(/[\\%_]/g, '\\$&')}%`;
    params.push(escaped, escaped);
  }

  const where = predicates.join(' AND ');
  const orderBy = query.sortBy === 'created_at' ? 'e.created_at DESC, e.rowid DESC' : 'e.end_ts DESC, e.rowid DESC';
  const total =
    internals.db
      .prepare<Array<string | number>, number>(`SELECT count(*) FROM episodes e WHERE ${where}`)
      .pluck()
      .get(...params) ?? 0;

  const rows = internals.db
    .prepare<
      Array<string | number>,
      Omit<EpisodeRecord, 'semanticProcessed'> & { semanticProcessed: number; chatTitle: string | null }
    >(`
      SELECT e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
        e.event_date_start AS eventDateStart, e.event_date_end AS eventDateEnd,
        e.start_ts AS startTs, e.end_ts AS endTs, e.topic, e.summary,
        e.outcome, e.salience_score AS salienceScore,
        e.semantic_processed AS semanticProcessed, e.edited_at AS editedAt,
        e.created_at AS createdAt,
        ct.title AS chatTitle
      FROM episodes e
      LEFT JOIN chat_titles ct ON e.scope_type = 'group' AND ct.group_id = e.chat_id
      WHERE ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return {
    total,
    items: rows.map((r) => ({ ...r, semanticProcessed: r.semanticProcessed === 1 })),
  };
}

export function editEpisode(
  internals: EngineInternals,
  episodeId: string,
  patch: {
    readonly topic?: string;
    readonly summary?: string;
    readonly outcome?: EpisodeOutcome;
    readonly salienceScore?: number;
    readonly reextractSemantic?: boolean;
  },
) {
  return internals.store.editEpisode(episodeId, patch);
}

export function reextractEpisode(internals: EngineInternals, episodeId: string) {
  return { queued: internals.store.reextractEpisode(episodeId) };
}
