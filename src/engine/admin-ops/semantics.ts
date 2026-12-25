import { defaultTimeZone, formatLocalDate } from '../../common/time-format.js';
import type {
  MemoryScopeType,
  Scope,
  SemanticCategory,
  SemanticFacet,
  SemanticRecord,
  SemanticStatus,
  UserProfileSubCategory,
} from '../../types.js';
import type { EngineInternals } from '../engine.js';

export interface ListSemanticsQuery {
  readonly scope?: Scope;
  readonly scopeType?: MemoryScopeType;
  readonly chatId?: string;
  readonly subjectId?: string;
  readonly category?: SemanticCategory;
  readonly subCategory?: UserProfileSubCategory;
  readonly status?: SemanticStatus;
  readonly origin?: 'auto' | 'manual';
  readonly editedOnly?: boolean;
  readonly q?: string;
  readonly sortBy?: 'last_supported_at' | 'created_at';
  readonly offset?: number;
  readonly limit?: number;
}

export function listSemantics(internals: EngineInternals, query: ListSemanticsQuery) {
  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
  const offset = Math.max(query.offset ?? 0, 0);
  const predicates = ['s.deleted = 0'];
  const params: Array<string | number> = [];

  if (query.scope === 'private') {
    predicates.push("s.scope_type = 'dm'");
  } else if (query.scope === 'group') {
    predicates.push("s.scope_type IN ('group', 'group_member')");
  }
  if (query.scopeType) {
    predicates.push('s.scope_type = ?');
    params.push(query.scopeType);
  }
  if (query.chatId) {
    predicates.push('s.chat_id = ?');
    params.push(query.chatId);
  }
  if (query.subjectId) {
    predicates.push('s.subject_id = ?');
    params.push(query.subjectId);
  }
  if (query.category) {
    predicates.push('s.category = ?');
    params.push(query.category);
  }
  if (query.subCategory) {
    predicates.push('s.sub_category = ?');
    params.push(query.subCategory);
  }
  if (query.status) {
    predicates.push('s.status = ?');
    params.push(query.status);
  }
  if (query.origin) {
    predicates.push('s.origin = ?');
    params.push(query.origin);
  }
  if (query.editedOnly) {
    predicates.push('s.edited_at IS NOT NULL');
  }
  const keyword = query.q?.trim();
  if (keyword) {
    predicates.push("s.content LIKE ? ESCAPE '\\'");
    params.push(`%${keyword.replace(/[\\%_]/g, '\\$&')}%`);
  }

  const where = predicates.join(' AND ');
  const orderBy =
    query.sortBy === 'created_at' ? 's.created_at DESC, s.rowid DESC' : 's.last_supported_at DESC, s.rowid DESC';
  const total =
    internals.db
      .prepare<Array<string | number>, number>(`SELECT count(*) FROM semantic_memories s WHERE ${where}`)
      .pluck()
      .get(...params) ?? 0;

  const items = internals.db
    .prepare<Array<string | number>, SemanticRecord & { chatTitle: string | null }>(`
      SELECT s.id, s.scope_type AS scopeType, s.chat_id AS chatId, s.subject_id AS subjectId,
        s.category, s.sub_category AS subCategory, s.facet, s.content, s.status, s.origin,
        s.temporal_type AS temporalType, s.valid_until AS validUntil,
        s.evidence_count AS evidenceCount, s.last_evidence_day AS lastEvidenceDay,
        s.tentative_expires_at AS tentativeExpiresAt, s.predecessor_id AS predecessorId,
        s.superseded_by AS supersededBy, s.recall_count AS recallCount,
        s.created_at AS createdAt, s.last_supported_at AS lastSupportedAt,
        s.edited_at AS editedAt, s.updated_at AS updatedAt,
        ct.title AS chatTitle
      FROM semantic_memories s
      LEFT JOIN chat_titles ct ON s.scope_type IN ('group', 'group_member') AND ct.group_id = s.chat_id
      WHERE ${where}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset);

  return { total, items };
}

export function createManualSemantic(
  internals: EngineInternals,
  input: {
    readonly scopeType: MemoryScopeType;
    readonly chatId: string;
    readonly subjectId?: string | null;
    readonly category: SemanticCategory;
    readonly subCategory?: UserProfileSubCategory | null;
    readonly facet?: SemanticFacet | null;
    readonly content: string;
  },
) {
  const now = Date.now();
  const tz = internals.getConfig().timeZone ?? defaultTimeZone;
  return internals.store.createManualSemantic({
    ...input,
    evidenceDay: formatLocalDate(now, tz),
    now,
  });
}

export function editSemantic(internals: EngineInternals, semanticId: string, content: string) {
  return internals.store.editSemantic(semanticId, content);
}

export function resolveTentativeSemantic(
  internals: EngineInternals,
  semanticId: string,
  decision: 'confirm' | 'expire',
) {
  return internals.store.resolveSemantic(semanticId, decision);
}
