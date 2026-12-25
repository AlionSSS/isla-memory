import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SqlPredicate } from '../common/access.js';
import { foldDedupe, segmentForIndex } from '../common/text.js';
import { FACET_META } from '../common/facet-meta.js';
import type {
  EpisodeOutcome,
  EpisodeRecord,
  EpisodeScopeType,
  MemoryScopeType,
  RawEpisode,
  Scope,
  SemanticCategory,
  SemanticCertainty,
  SemanticFacet,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SemanticOrigin,
  SemanticRecord,
  SemanticStatus,
  SemanticTemporalType,
  UserProfileSubCategory,
} from '../types.js';
import { asEpisode, rawColumns } from './raw-rows.js';
import type { RawRow } from './raw-rows.js';

export const DAY_MS = 86_400_000;
export const TENTATIVE_TTL_MS = 30 * DAY_MS;

export type VectorTargetType = 'episode' | 'semantic';

export interface VectorEntryInput {
  readonly targetType: VectorTargetType;
  readonly targetId: string;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId?: string | null;
  readonly validUntil?: number | null;
  readonly active?: boolean;
}

export interface MemoryStoreHooks {
  readonly onEpochDirty?: () => void;
  readonly onSourceRevoked?: (kind: 'episode' | 'semantic', id: string) => void;
  readonly onVectorsDirty?: () => void;
}

export interface InsertEpisodeInput {
  readonly scope: Scope;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: EpisodeOutcome;
  readonly salienceScore: number;
  readonly semanticProcessed: number;
  readonly sourceMessageIds: readonly string[];
  readonly participantIds: readonly string[];
  readonly now: number;
}

export interface EditEpisodePatch {
  readonly topic?: string;
  readonly summary?: string;
  readonly outcome?: EpisodeOutcome;
  readonly salienceScore?: number;
  readonly reextractSemantic?: boolean;
}

export interface InsertSemanticInput {
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId: string | null;
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly facet?: SemanticFacet | null;
  readonly content: string;
  readonly certainty: SemanticCertainty;
  readonly temporalType: SemanticTemporalType;
  readonly validUntil: number | null;
  readonly episodeIds: readonly { readonly id: string; readonly evidenceDay: string; readonly endTs: number }[];
  readonly now: number;
  readonly predecessorId?: string | null;
  /** Optional explicit status override (e.g. reflection promotion when >= 2 distinct days). */
  readonly statusOverride?: 'confirmed' | 'tentative';
}

export type InsertSemanticResult =
  | { readonly applied: true; readonly id: string; readonly status: 'confirmed' | 'tentative' }
  | { readonly applied: false; readonly reason: 'tombstoned' };

export interface InsertManualProfileInput {
  readonly scopeType: 'dm' | 'group_member';
  readonly chatId: string;
  readonly subjectId: string;
  readonly subCategory: UserProfileSubCategory;
  readonly facet?: SemanticFacet | null;
  readonly content: string;
  readonly evidenceDay: string;
  readonly now: number;
}

export interface CreateManualSemanticInput {
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId?: string | null;
  readonly category: SemanticCategory;
  readonly subCategory?: UserProfileSubCategory | null;
  readonly facet?: SemanticFacet | null;
  readonly content: string;
  readonly evidenceDay: string;
  readonly now?: number;
}

export interface GroundSemanticScopeInput {
  readonly episodeScopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly category: SemanticCategory;
  readonly subjectId: string | null;
  /** Valid `user_profile` subjects in a group chat (strict episode participants + optional botSelfId). */
  readonly profileUsers: ReadonlySet<string>;
  /** Valid non-profile subjects in a group chat (chat members + participants + optional botSelfId). */
  readonly chatUsers: ReadonlySet<string>;
  /** Optional bot selfId allowed as a `user_profile` subject in both DM and group scenes. */
  readonly botSelfId?: string;
}

export interface GroundedSemanticScope {
  readonly scopeType: MemoryScopeType;
  readonly subjectId: string | null;
}

export interface EpisodePromptSource {
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: string;
  readonly salienceScore: number;
}

export interface ReinforceSemanticResult {
  readonly found: boolean;
  readonly promoted: boolean;
  readonly evidenceCount: number;
  readonly status: SemanticStatus | null;
}

export interface SupersedeSemanticResult {
  readonly applied: boolean;
  readonly reason?: 'not_found' | 'locked' | 'mismatch' | 'tombstoned';
  readonly newId?: string;
}

export interface MergeSemanticsResult {
  readonly applied: boolean;
  readonly reason?: 'empty' | 'not_found' | 'locked' | 'mismatch' | 'tombstoned';
  readonly newId?: string;
}

export interface ExpireSemanticOptions {
  readonly requireTransient?: boolean;
  readonly expectedStatus?: 'tentative' | 'confirmed';
}

export interface GraphNodeInput {
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly nodeType: SemanticGraphNodeType;
  readonly canonicalKey: string;
  readonly name: string;
}

export interface UpsertGraphEdgeInput {
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly sourceNodeId: string;
  readonly relationType: SemanticGraphRelationType;
  readonly label: string;
  readonly targetNodeId: string;
  readonly certainty: SemanticCertainty;
  readonly episodeId: string;
  readonly episodeEndTs: number;
  readonly evidenceDay: string;
  readonly now: number;
}

export interface SweepExpiredResult {
  readonly expiredTentativeSemantics: number;
  readonly expiredTransientSemantics: number;
  readonly expiredTentativeEdges: number;
}

export interface EpisodeRawMessageRow extends RawEpisode {
  readonly rowid: number;
  readonly recalled: boolean;
}

const VALID_SEMANTIC_CATEGORIES = new Set<SemanticCategory>(['user_profile', 'group_context', 'domain_fact']);
const VALID_SUB_CATEGORIES = new Set<UserProfileSubCategory>(['identity', 'personal_fact', 'preference']);
const VALID_EPISODE_OUTCOMES = new Set<EpisodeOutcome>(['resolved', 'ongoing', 'open_question', 'casual']);

interface EpisodeDbRow {
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: EpisodeOutcome;
  readonly salienceScore: number;
  readonly semanticProcessed: number;
  readonly editedAt: number | null;
  readonly createdAt: number;
}

const SEMANTIC_RECORD_COLUMNS = `
  s.id, s.scope_type AS scopeType, s.chat_id AS chatId, s.subject_id AS subjectId,
  s.category, s.sub_category AS subCategory, s.facet, s.content, s.status, s.origin,
  s.temporal_type AS temporalType, s.valid_until AS validUntil,
  s.evidence_count AS evidenceCount, s.last_evidence_day AS lastEvidenceDay,
  s.tentative_expires_at AS tentativeExpiresAt, s.predecessor_id AS predecessorId,
  s.superseded_by AS supersededBy, s.recall_count AS recallCount,
  s.created_at AS createdAt, s.last_supported_at AS lastSupportedAt,
  s.edited_at AS editedAt, s.updated_at AS updatedAt
`;

const EPISODE_RECORD_COLUMNS = `
  e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
  e.event_date_start AS eventDateStart, e.event_date_end AS eventDateEnd,
  e.start_ts AS startTs, e.end_ts AS endTs, e.topic, e.summary, e.outcome,
  e.salience_score AS salienceScore, e.semantic_processed AS semanticProcessed,
  e.edited_at AS editedAt, e.created_at AS createdAt
`;

function toEpisodeRecord(row: EpisodeDbRow): EpisodeRecord {
  return {
    id: row.id,
    scopeType: row.scopeType,
    chatId: row.chatId,
    eventDateStart: row.eventDateStart,
    eventDateEnd: row.eventDateEnd,
    startTs: row.startTs,
    endTs: row.endTs,
    topic: row.topic,
    summary: row.summary,
    outcome: row.outcome,
    salienceScore: row.salienceScore,
    semanticProcessed: row.semanticProcessed === 1,
    editedAt: row.editedAt ?? null,
    createdAt: row.createdAt,
  };
}

/** Normalizes a node's canonical key according to its type (`User`/`Group` keep exact IDs). */
export function canonicalNodeKey(nodeType: SemanticGraphNodeType, rawKeyOrName: string): string {
  if (nodeType === 'User' || nodeType === 'Group') return rawKeyOrName.trim();
  return foldDedupe(rawKeyOrName) || rawKeyOrName.trim().toLowerCase();
}

/** Converts a memory or episode scope type to the raw `private`/`group` scope used by governance and tombstone tables. */
export function toRawScope(scopeType: MemoryScopeType): Scope {
  return scopeType === 'dm' ? 'private' : 'group';
}

/** Resolves three-tier `MemoryScopeType` and grounds `subjectId` for a semantic candidate or reflection item. */
export function groundSemanticScope(input: GroundSemanticScopeInput): GroundedSemanticScope | null {
  if (input.category === 'group_context' && input.episodeScopeType !== 'group') {
    return null;
  }
  if (input.category === 'user_profile') {
    if (input.episodeScopeType === 'dm') {
      if (input.botSelfId && input.subjectId === input.botSelfId) {
        return { scopeType: 'dm', subjectId: input.botSelfId };
      }
      if (input.subjectId !== null && input.subjectId !== input.chatId) return null;
      return { scopeType: 'dm', subjectId: input.chatId };
    }
    if (!input.subjectId || !input.profileUsers.has(input.subjectId)) return null;
    return { scopeType: 'group_member', subjectId: input.subjectId };
  }
  let subjectId = input.subjectId;
  if (subjectId !== null && input.episodeScopeType === 'group' && !input.chatUsers.has(subjectId)) {
    subjectId = null;
  }
  return { scopeType: input.episodeScopeType, subjectId };
}

function assertValidSemanticScope(
  scopeType: MemoryScopeType,
  category: SemanticCategory,
  subjectId: string | null,
): void {
  if (category === 'group_context' && scopeType !== 'group') {
    throw new TypeError(`Invalid semantic scope: group_context requires scopeType "group" (got "${scopeType}")`);
  }
  if (category === 'user_profile') {
    if (scopeType !== 'dm' && scopeType !== 'group_member') {
      throw new TypeError(`Invalid semantic scope: user_profile requires scopeType "dm" or "group_member" (got "${scopeType}")`);
    }
    if (!subjectId) {
      throw new TypeError('Invalid semantic scope: user_profile requires a non-null subjectId');
    }
    return;
  }
  if (scopeType === 'group_member') {
    throw new TypeError(`Invalid semantic scope: ${category} cannot use scopeType "group_member"`);
  }
}

function validateManualFacet(
  scopeType: MemoryScopeType,
  category: SemanticCategory,
  subCategory: UserProfileSubCategory | null,
  facet: SemanticFacet | null | undefined,
): SemanticFacet | null {
  if (facet === undefined || facet === null) return null;
  const meta = FACET_META[facet];
  if (!meta) {
    throw new TypeError(`Invalid facet: ${String(facet)}`);
  }
  if (meta.category !== category) {
    throw new TypeError(`Facet "${facet}" requires category "${meta.category}" (got "${category}")`);
  }
  if (meta.subCategory !== subCategory) {
    throw new TypeError(`Facet "${facet}" requires subCategory "${meta.subCategory}" (got "${String(subCategory)}")`);
  }
  if (facet === 'group_role' && scopeType !== 'group_member') {
    throw new TypeError('Facet "group_role" requires scopeType "group_member"');
  }
  return facet;
}

export type MemoryStore = ReturnType<typeof createMemoryStore>;

export function createMemoryStore(db: Database.Database, hooks: MemoryStoreHooks = {}) {
  const ensureVectorStmt = db.prepare<[string, string, string, string, string | null, number | null, number], number>(`
    INSERT INTO vector_entries(target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(target_type, target_id) DO UPDATE SET
      scope_type = excluded.scope_type,
      chat_id = excluded.chat_id,
      subject_id = excluded.subject_id,
      valid_until = excluded.valid_until,
      active = excluded.active
    RETURNING vec_id
  `).pluck();

  function ensureVectorEntry(entry: VectorEntryInput): number {
    const vecId = ensureVectorStmt.get(
      entry.targetType,
      entry.targetId,
      entry.scopeType,
      entry.chatId,
      entry.subjectId ?? null,
      entry.validUntil ?? null,
      entry.active === false ? 0 : 1,
    );
    if (vecId === undefined) throw new Error(`Failed to allocate vec_id for ${entry.targetType}:${entry.targetId}`);
    return vecId;
  }

  // --- Episodes ---
  const insertEpisodeStmt = db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end,
      start_ts, end_ts, topic, summary, summary_segmented,
      outcome, salience_score, semantic_processed, created_at, deleted
    ) VALUES (
      @id, @scopeType, @chatId, @eventDateStart, @eventDateEnd,
      @startTs, @endTs, @topic, @summary, @summarySegmented,
      @outcome, @salienceScore, @semanticProcessed, @createdAt, 0
    )
  `);
  const insertEpisodeSourceStmt = db.prepare<[string, Scope, string, string]>(`
    INSERT OR IGNORE INTO episode_sources(episode_id, scope, chat_id, message_id) VALUES (?, ?, ?, ?)
  `);
  const insertEpisodeParticipantStmt = db.prepare<[string, string]>(`
    INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)
  `);
  const getEpisodeStmt = db.prepare<[string], EpisodeDbRow>(`
    SELECT ${EPISODE_RECORD_COLUMNS}
    FROM episodes e
    WHERE e.id = ? AND e.deleted = 0
  `);
  const updateEpisodeEditStmt = db.prepare(`
    UPDATE episodes
    SET topic = @topic, summary = @summary, summary_segmented = @summarySegmented,
        outcome = @outcome, salience_score = @salienceScore,
        semantic_processed = @semanticProcessed, edited_at = @editedAt
    WHERE id = @id AND deleted = 0
  `);
  const markEpisodeReextractStmt = db.prepare<[string]>(`
    UPDATE episodes SET semantic_processed = 0 WHERE id = ? AND deleted = 0 AND salience_score >= 3
  `);

  // --- Semantics ---
  const insertSem = db.prepare(`
    INSERT INTO semantic_memories(
      id, scope_type, chat_id, subject_id, category, sub_category, facet,
      content, content_segmented, status, origin, temporal_type, valid_until,
      evidence_count, last_evidence_day, tentative_expires_at,
      predecessor_id, superseded_by, recall_count,
      created_at, last_supported_at, edited_at, updated_at, deleted
    ) VALUES (
      @id, @scopeType, @chatId, @subjectId, @category, @subCategory, @facet,
      @content, @contentSegmented, @status, @origin, @temporalType, @validUntil,
      @evidenceCount, @lastEvidenceDay, @tentativeExpiresAt,
      @predecessorId, NULL, 0,
      @createdAt, @lastSupportedAt, NULL, @updatedAt, 0
    )
  `);
  const insertSemSource = db.prepare<[string, string, string]>(`
    INSERT OR IGNORE INTO semantic_sources(semantic_id, episode_id, evidence_day)
    VALUES (?, ?, ?)
  `);
  const copySemSources = db.prepare<[string, string]>(`
    INSERT OR IGNORE INTO semantic_sources(semantic_id, episode_id, evidence_day)
    SELECT ?, episode_id, evidence_day FROM semantic_sources WHERE semantic_id = ?
  `);
  const copySemExclusions = db.prepare<[string, string]>(`
    INSERT OR IGNORE INTO semantic_exclusions(semantic_id, target_group_id, created_at)
    SELECT ?, target_group_id, created_at FROM semantic_exclusions WHERE semantic_id = ?
  `);
  const getSem = db.prepare<[string], {
    id: string;
    scopeType: MemoryScopeType;
    chatId: string;
    subjectId: string | null;
    category: SemanticCategory;
    subCategory: UserProfileSubCategory | null;
    facet: SemanticFacet | null;
    content: string;
    status: SemanticStatus;
    origin: SemanticOrigin;
    temporalType: SemanticTemporalType;
    validUntil: number | null;
    evidenceCount: number;
    lastEvidenceDay: string | null;
    tentativeExpiresAt: number | null;
    lastSupportedAt: number;
    editedAt: number | null;
    deleted: number;
  }>(`
    SELECT id, scope_type AS scopeType, chat_id AS chatId, subject_id AS subjectId,
      category, sub_category AS subCategory, facet, content, status, origin,
      temporal_type AS temporalType, valid_until AS validUntil,
      evidence_count AS evidenceCount, last_evidence_day AS lastEvidenceDay,
      tentative_expires_at AS tentativeExpiresAt, last_supported_at AS lastSupportedAt,
      edited_at AS editedAt, deleted
    FROM semantic_memories WHERE id = ?
  `);
  const getSemRecordStmt = db.prepare<[string], SemanticRecord>(`
    SELECT ${SEMANTIC_RECORD_COLUMNS}
    FROM semantic_memories s
    WHERE s.id = ? AND s.deleted = 0
  `);
  const countDistinctSemDays = db.prepare<[string], number>(`
    SELECT COUNT(DISTINCT ss.evidence_day)
    FROM semantic_sources ss
    JOIN episodes e ON e.id = ss.episode_id
    WHERE ss.semantic_id = ? AND e.deleted = 0
  `).pluck();
  const updateSemReinforce = db.prepare(`
    UPDATE semantic_memories
    SET status = @status,
        evidence_count = @evidenceCount,
        last_evidence_day = @lastEvidenceDay,
        tentative_expires_at = @tentativeExpiresAt,
        last_supported_at = @lastSupportedAt,
        updated_at = @updatedAt
    WHERE id = @id
  `);
  const markSemStatus = db.prepare<[SemanticStatus, number, string]>(`
    UPDATE semantic_memories SET status = ?, updated_at = ? WHERE id = ? AND deleted = 0
  `);
  const markSemConfirmed = db.prepare<[number, string]>(`
    UPDATE semantic_memories
    SET status = 'confirmed', tentative_expires_at = NULL, updated_at = ?
    WHERE id = ? AND deleted = 0 AND status = 'tentative'
  `);
  const markSemSuperseded = db.prepare<[string, number, string]>(`
    UPDATE semantic_memories
    SET status = 'superseded', superseded_by = ?, tentative_expires_at = NULL, updated_at = ?
    WHERE id = ? AND deleted = 0 AND edited_at IS NULL
  `);

  const insertManualSem = db.prepare(`
    INSERT INTO semantic_memories(
      id, scope_type, chat_id, subject_id, category, sub_category, facet,
      content, content_segmented, status, origin, temporal_type, valid_until,
      evidence_count, last_evidence_day, tentative_expires_at,
      predecessor_id, superseded_by, recall_count,
      created_at, last_supported_at, edited_at, updated_at, deleted
    ) VALUES (
      @id, @scopeType, @chatId, @subjectId, @category, @subCategory, @facet,
      @content, @contentSegmented, 'confirmed', 'manual', 'permanent', NULL,
      1, @evidenceDay, NULL,
      NULL, NULL, 0,
      @now, @now, @now, @now, 0
    )
  `);
  const updateManualProfileSem = db.prepare(`
    UPDATE semantic_memories
    SET content = @content, content_segmented = @contentSegmented,
        temporal_type = 'permanent', valid_until = NULL,
        edited_at = @now, last_supported_at = @now, updated_at = @now
    WHERE id = @id AND subject_id = @subjectId AND category = 'user_profile' AND deleted = 0 AND status = 'confirmed'
      AND (valid_until IS NULL OR valid_until > @now)
  `);
  const updateOperatorEditSem = db.prepare(`
    UPDATE semantic_memories
    SET content = @content, content_segmented = @contentSegmented,
        temporal_type = 'permanent', valid_until = NULL,
        edited_at = @now, last_supported_at = @now, updated_at = @now
    WHERE id = @id AND deleted = 0
  `);
  const softDeleteManualSem = db.prepare<[number, string, string]>(`
    UPDATE semantic_memories
    SET deleted = 1, content = '', content_segmented = '', updated_at = ?
    WHERE id = ? AND subject_id = ? AND category = 'user_profile' AND deleted = 0
  `);

  const hasForgetTombstone = db.prepare<{
    scope: Scope;
    chatId: string;
    target: string | null;
    episodeEndTs: number;
    content: string;
  }, number>(`
    SELECT 1 FROM forget_tombstones
    WHERE scope = @scope AND chat_id = @chatId
      AND (@scope = 'private' OR target_user_id IS NULL OR @target IS NULL OR target_user_id = @target)
      AND created_at >= @episodeEndTs
      AND contains_keyword(@content, keyword)
    LIMIT 1
  `).pluck();

  // --- Provenance & Chat Metadata Reads ---
  const getEpisodeParticipants = db.prepare<[string], string>(`
    SELECT user_id FROM episode_participants WHERE episode_id = ? ORDER BY user_id
  `).pluck();
  const getMemberName = db.prepare<[string, string, string], string>(`
    SELECT display_name FROM chat_members WHERE scope = ? AND chat_id = ? AND user_id = ?
  `).pluck();
  const listChatMembers = db.prepare<[string, string], string>(`
    SELECT user_id FROM chat_members WHERE scope = ? AND chat_id = ?
  `).pluck();
  const getChatPaused = db.prepare<[string, string], number>(`
    SELECT 1 FROM chat_governance WHERE scope = ? AND chat_id = ? AND collect_enabled = 0
  `).pluck();

  const listEpisodeRawAllStmt = db.prepare<[string], RawRow & { rowid: number; recalled: number }>(`
    SELECT r.rowid AS rowid, ${rawColumns()}, r.recalled
    FROM raw_episodes r
    JOIN episode_sources es
      ON es.scope = r.scope AND es.chat_id = r.chat_id AND es.message_id = r.message_id
    WHERE es.episode_id = ?
    ORDER BY r.timestamp ASC, r.rowid ASC
  `);
  const listEpisodeRawLiveStmt = db.prepare<[string], RawRow>(`
    SELECT ${rawColumns()}
    FROM raw_episodes r
    JOIN episode_sources es
      ON es.scope = r.scope AND es.chat_id = r.chat_id AND es.message_id = r.message_id
    WHERE es.episode_id = ? AND r.recalled = 0
    ORDER BY r.timestamp ASC, r.rowid ASC
  `);
  const listEpisodesRawLiveStmt = db.prepare<[string], RawRow>(`
    SELECT DISTINCT ${rawColumns()}
    FROM raw_episodes r
    JOIN episode_sources es
      ON es.scope = r.scope AND es.chat_id = r.chat_id AND es.message_id = r.message_id
    WHERE es.episode_id IN (SELECT value FROM json_each(?)) AND r.recalled = 0
    ORDER BY r.timestamp ASC, r.rowid ASC
  `);
  const listSemanticEpisodesStmt = db.prepare<[string], EpisodeDbRow>(`
    SELECT ${EPISODE_RECORD_COLUMNS}
    FROM semantic_sources ss
    JOIN episodes e ON e.id = ss.episode_id
    WHERE ss.semantic_id = ? AND e.deleted = 0
    ORDER BY e.end_ts DESC, e.rowid DESC
  `);
  const listDerivedSemanticsStmt = db.prepare<[string], SemanticRecord>(`
    SELECT ${SEMANTIC_RECORD_COLUMNS}
    FROM semantic_sources ss
    JOIN semantic_memories s ON s.id = ss.semantic_id
    WHERE ss.episode_id = ? AND s.deleted = 0
    ORDER BY s.created_at DESC
  `);

  // --- Semantic Graph ---
  const upsertNode = db.prepare<[string, EpisodeScopeType, string, SemanticGraphNodeType, string, string, number], string>(`
    INSERT INTO semantic_graph_nodes(id, scope_type, chat_id, node_type, canonical_key, name, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_type, chat_id, node_type, canonical_key) DO UPDATE SET
      name = excluded.name,
      updated_at = CASE WHEN excluded.updated_at >= semantic_graph_nodes.updated_at THEN excluded.updated_at ELSE semantic_graph_nodes.updated_at END
    RETURNING id
  `).pluck();
  const getEdge = db.prepare<[string], {
    id: string;
    scopeType: EpisodeScopeType;
    chatId: string;
    sourceNodeId: string;
    relationType: SemanticGraphRelationType;
    label: string;
    targetNodeId: string;
    status: SemanticStatus;
    evidenceCount: number;
    lastEvidenceDay: string | null;
    tentativeExpiresAt: number | null;
    lastSupportedAt: number;
    deleted: number;
  }>(`
    SELECT id, scope_type AS scopeType, chat_id AS chatId,
      source_node_id AS sourceNodeId, relation_type AS relationType, label,
      target_node_id AS targetNodeId, status, evidence_count AS evidenceCount,
      last_evidence_day AS lastEvidenceDay, tentative_expires_at AS tentativeExpiresAt,
      last_supported_at AS lastSupportedAt, deleted
    FROM semantic_graph_edges WHERE id = ?
  `);
  const insertEdge = db.prepare(`
    INSERT INTO semantic_graph_edges(
      id, scope_type, chat_id, source_node_id, relation_type, label, target_node_id,
      status, evidence_count, last_evidence_day, tentative_expires_at,
      superseded_by, created_at, last_supported_at, updated_at, deleted
    ) VALUES (
      @id, @scopeType, @chatId, @sourceNodeId, @relationType, @label, @targetNodeId,
      @status, @evidenceCount, @lastEvidenceDay, @tentativeExpiresAt,
      NULL, @createdAt, @lastSupportedAt, @updatedAt, 0
    )
  `);
  const insertEdgeSource = db.prepare<[string, string]>(`
    INSERT OR IGNORE INTO semantic_graph_edge_sources(edge_id, episode_id) VALUES (?, ?)
  `);
  const updateEdgeReinforce = db.prepare(`
    UPDATE semantic_graph_edges
    SET status = @status,
        evidence_count = @evidenceCount,
        last_evidence_day = @lastEvidenceDay,
        tentative_expires_at = @tentativeExpiresAt,
        last_supported_at = @lastSupportedAt,
        updated_at = @updatedAt
    WHERE id = @id
  `);
  const markEdgeStatus = db.prepare<[SemanticStatus, number, string]>(`
    UPDATE semantic_graph_edges SET status = ?, updated_at = ? WHERE id = ? AND deleted = 0
  `);
  const markEdgeSuperseded = db.prepare<[string, number, string]>(`
    UPDATE semantic_graph_edges
    SET status = 'superseded', superseded_by = ?, tentative_expires_at = NULL, updated_at = ?
    WHERE id = ? AND deleted = 0
  `);

  const sweepTentativeSem = db.prepare<[number, number]>(`
    UPDATE semantic_memories
    SET status = 'expired', updated_at = ?
    WHERE deleted = 0 AND status = 'tentative' AND edited_at IS NULL
      AND tentative_expires_at IS NOT NULL AND tentative_expires_at <= ?
  `);
  const sweepTransientSem = db.prepare<[number, number]>(`
    UPDATE semantic_memories
    SET status = 'expired', updated_at = ?
    WHERE deleted = 0 AND status = 'confirmed' AND temporal_type = 'transient' AND edited_at IS NULL
      AND valid_until IS NOT NULL AND valid_until <= ?
  `);
  const sweepTentativeEdges = db.prepare<[number, number]>(`
    UPDATE semantic_graph_edges
    SET status = 'expired', updated_at = ?
    WHERE deleted = 0 AND status = 'tentative'
      AND tentative_expires_at IS NOT NULL AND tentative_expires_at <= ?
  `);

  function isTombstoned(
    scopeType: MemoryScopeType,
    chatId: string,
    subjectId: string | null,
    evidenceTs: number,
    content: string,
  ): boolean {
    return hasForgetTombstone.get({
      scope: toRawScope(scopeType),
      chatId,
      target: subjectId,
      episodeEndTs: evidenceTs,
      content,
    }) !== undefined;
  }

  function insertEpisode(input: InsertEpisodeInput): { readonly id: string; readonly vecId: number } {
    const id = `ep_${randomUUID()}`;
    insertEpisodeStmt.run({
      id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      eventDateStart: input.eventDateStart,
      eventDateEnd: input.eventDateEnd,
      startTs: input.startTs,
      endTs: input.endTs,
      topic: input.topic,
      summary: input.summary,
      summarySegmented: segmentForIndex(`${input.topic} ${input.summary}`),
      outcome: input.outcome,
      salienceScore: input.salienceScore,
      semanticProcessed: input.semanticProcessed,
      createdAt: input.now,
    });
    for (const messageId of input.sourceMessageIds) {
      insertEpisodeSourceStmt.run(id, input.scope, input.chatId, messageId);
    }
    for (const userId of input.participantIds) {
      insertEpisodeParticipantStmt.run(id, userId);
    }
    const vecId = ensureVectorEntry({
      targetType: 'episode',
      targetId: id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      subjectId: null,
      validUntil: null,
      active: true,
    });
    return { id, vecId };
  }

  function editEpisode(episodeId: string, patch: EditEpisodePatch, now = Date.now()): EpisodeRecord | null {
    const existing = getEpisodeStmt.get(episodeId);
    if (!existing) return null;

    const nextTopic = patch.topic !== undefined ? patch.topic.trim() : existing.topic;
    const nextSummary = patch.summary !== undefined ? patch.summary.trim() : existing.summary;
    if (!nextTopic || nextTopic.length > 120) throw new RangeError('topic must be 1..120 characters');
    if (!nextSummary || nextSummary.length > 4000) throw new RangeError('summary must be 1..4000 characters');

    const nextOutcome = patch.outcome ?? existing.outcome;
    if (!VALID_EPISODE_OUTCOMES.has(nextOutcome)) throw new TypeError('Invalid outcome');

    const nextSalience = patch.salienceScore ?? existing.salienceScore;
    if (!Number.isInteger(nextSalience) || nextSalience < 1 || nextSalience > 5) {
      throw new RangeError('salienceScore must be an integer between 1 and 5');
    }

    const nextProcessed = nextSalience < 3
      ? 1
      : patch.reextractSemantic === true
        ? 0
        : existing.semanticProcessed;
    const segmented = segmentForIndex(`${nextTopic} ${nextSummary}`);

    db.transaction(() => {
      updateEpisodeEditStmt.run({
        id: episodeId,
        topic: nextTopic,
        summary: nextSummary,
        summarySegmented: segmented,
        outcome: nextOutcome,
        salienceScore: nextSalience,
        semanticProcessed: nextProcessed,
        editedAt: now,
      });
      hooks.onEpochDirty?.();
    })();
    hooks.onVectorsDirty?.();

    const updated = getEpisodeStmt.get(episodeId);
    return updated ? toEpisodeRecord(updated) : null;
  }

  function reextractEpisode(episodeId: string): boolean {
    return markEpisodeReextractStmt.run(episodeId).changes > 0;
  }

  function insertSemanticRow(input: InsertSemanticInput): { id: string; status: 'confirmed' | 'tentative' } {
    const id = `sm_${randomUUID()}`;
    const distinctDays = new Set(input.episodeIds.map((e) => e.evidenceDay));
    const latestEpisodeTs = input.episodeIds.length > 0
      ? Math.max(...input.episodeIds.map((e) => e.endTs))
      : input.now;
    const latestDay = input.episodeIds.length > 0
      ? [...input.episodeIds].sort((a, b) => a.endTs - b.endTs).at(-1)!.evidenceDay
      : null;
    const evidenceCount = Math.max(1, distinctDays.size);
    const status: 'confirmed' | 'tentative' = input.statusOverride ?? (
      input.certainty === 'explicit' || evidenceCount >= 2
        ? 'confirmed'
        : 'tentative'
    );
    const tentativeExpiresAt = status === 'tentative' ? latestEpisodeTs + TENTATIVE_TTL_MS : null;

    insertSem.run({
      id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      subjectId: input.subjectId,
      category: input.category,
      subCategory: input.category === 'user_profile' ? input.subCategory : null,
      facet: input.facet ?? null,
      content: input.content,
      contentSegmented: segmentForIndex(input.content),
      status,
      origin: 'auto',
      temporalType: input.temporalType,
      validUntil: input.temporalType === 'transient' ? input.validUntil : null,
      evidenceCount,
      lastEvidenceDay: latestDay,
      tentativeExpiresAt,
      predecessorId: input.predecessorId ?? null,
      createdAt: input.now,
      lastSupportedAt: latestEpisodeTs,
      updatedAt: input.now,
    });

    for (const ep of input.episodeIds) {
      insertSemSource.run(id, ep.id, ep.evidenceDay);
    }

    ensureVectorEntry({
      targetType: 'semantic',
      targetId: id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      subjectId: input.subjectId,
      validUntil: input.temporalType === 'transient' ? input.validUntil : null,
      active: status === 'confirmed',
    });

    return { id, status };
  }

  function insertSemantic(input: InsertSemanticInput): InsertSemanticResult {
    assertValidSemanticScope(input.scopeType, input.category, input.subjectId);
    const latestEpisodeTs = input.episodeIds.length > 0
      ? Math.max(...input.episodeIds.map((e) => e.endTs))
      : input.now;
    if (isTombstoned(input.scopeType, input.chatId, input.subjectId, latestEpisodeTs, input.content)) {
      return { applied: false, reason: 'tombstoned' };
    }
    const created = insertSemanticRow(input);
    return { applied: true, id: created.id, status: created.status };
  }

  const insertManualProfileTx = db.transaction((input: InsertManualProfileInput): { id: string } => {
    assertValidSemanticScope(input.scopeType, 'user_profile', input.subjectId);
    const facet = validateManualFacet(input.scopeType, 'user_profile', input.subCategory, input.facet);
    const id = `sm_${randomUUID()}`;
    insertManualSem.run({
      id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      subjectId: input.subjectId,
      category: 'user_profile',
      subCategory: input.subCategory,
      facet,
      content: input.content,
      contentSegmented: segmentForIndex(input.content),
      evidenceDay: input.evidenceDay,
      now: input.now,
    });
    ensureVectorEntry({
      targetType: 'semantic',
      targetId: id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      subjectId: input.subjectId,
      validUntil: null,
      active: true,
    });
    hooks.onEpochDirty?.();
    return { id };
  });

  function insertManualProfile(input: InsertManualProfileInput): { id: string } {
    const result = insertManualProfileTx(input);
    hooks.onVectorsDirty?.();
    return result;
  }

  const createManualSemanticTx = db.transaction((input: CreateManualSemanticInput): string => {
    const content = input.content.trim();
    if (!content || content.length > 2000) throw new RangeError('content must be 1..2000 characters');
    if (!VALID_SEMANTIC_CATEGORIES.has(input.category)) throw new TypeError('Invalid category');

    const chatId = input.chatId.trim();
    if (!chatId) throw new TypeError('chatId is required');

    let subjectId = input.subjectId?.trim() || null;
    if (input.scopeType === 'dm' && input.category === 'user_profile' && !subjectId) {
      subjectId = chatId;
    }
    assertValidSemanticScope(input.scopeType, input.category, subjectId);

    const subCategory = input.category === 'user_profile' ? (input.subCategory ?? 'personal_fact') : null;
    if (subCategory !== null && !VALID_SUB_CATEGORIES.has(subCategory)) {
      throw new TypeError('Invalid subCategory');
    }
    const facet = validateManualFacet(input.scopeType, input.category, subCategory, input.facet);

    const now = input.now ?? Date.now();
    const id = `sm_${randomUUID()}`;
    insertManualSem.run({
      id,
      scopeType: input.scopeType,
      chatId,
      subjectId,
      category: input.category,
      subCategory,
      facet,
      content,
      contentSegmented: segmentForIndex(content),
      evidenceDay: input.evidenceDay,
      now,
    });
    ensureVectorEntry({
      targetType: 'semantic',
      targetId: id,
      scopeType: input.scopeType,
      chatId,
      subjectId,
      validUntil: null,
      active: true,
    });
    hooks.onEpochDirty?.();
    return id;
  });

  function createManualSemantic(input: CreateManualSemanticInput): SemanticRecord {
    const id = createManualSemanticTx(input);
    hooks.onVectorsDirty?.();
    return getSemRecordStmt.get(id)!;
  }

  function updateManualProfile(semanticId: string, subjectId: string, content: string, now = Date.now()): boolean {
    const changed = db.transaction(() => {
      const result = updateManualProfileSem.run({
        id: semanticId,
        subjectId,
        content,
        contentSegmented: segmentForIndex(content),
        now,
      });
      if (result.changes > 0) {
        hooks.onSourceRevoked?.('semantic', semanticId);
        hooks.onEpochDirty?.();
      }
      return result.changes > 0;
    })();
    if (changed) hooks.onVectorsDirty?.();
    return changed;
  }

  function editSemantic(semanticId: string, content: string, now = Date.now()): SemanticRecord | null {
    const clean = content.trim();
    if (!clean || clean.length > 2000) throw new RangeError('content must be 1..2000 characters');
    const changed = db.transaction(() => {
      const result = updateOperatorEditSem.run({
        id: semanticId,
        content: clean,
        contentSegmented: segmentForIndex(clean),
        now,
      });
      if (result.changes > 0) {
        hooks.onSourceRevoked?.('semantic', semanticId);
        hooks.onEpochDirty?.();
      }
      return result.changes > 0;
    })();
    if (!changed) return null;
    hooks.onVectorsDirty?.();
    return getSemRecordStmt.get(semanticId) ?? null;
  }

  function resolveSemantic(
    semanticId: string,
    decision: 'confirm' | 'expire',
    now = Date.now(),
  ): SemanticRecord | null {
    const changed = db.transaction(() => {
      const row = getSem.get(semanticId);
      if (!row || row.deleted === 1) return false;
      if (decision === 'confirm') {
        if (row.status !== 'tentative') return false;
        const res = markSemConfirmed.run(now, semanticId);
        if (res.changes > 0) hooks.onEpochDirty?.();
        return res.changes > 0;
      }
      if (row.status !== 'tentative' && row.status !== 'confirmed') return false;
      const res = markSemStatus.run('expired', now, semanticId);
      if (res.changes > 0) {
        hooks.onSourceRevoked?.('semantic', semanticId);
        hooks.onEpochDirty?.();
      }
      return res.changes > 0;
    })();
    if (!changed) return null;
    if (decision === 'confirm') hooks.onVectorsDirty?.();
    return getSemRecordStmt.get(semanticId) ?? null;
  }

  function removeManualProfile(semanticId: string, subjectId: string, now = Date.now()): boolean {
    return softDeleteManualSem.run(now, semanticId, subjectId).changes > 0;
  }

  function reinforceSemantic(
    semanticId: string,
    episodeId: string,
    episodeEndTs: number,
    evidenceDay: string,
    now: number,
  ): ReinforceSemanticResult {
    const row = getSem.get(semanticId);
    if (!row || row.deleted === 1 || row.status === 'superseded' || row.status === 'expired') {
      return { found: false, promoted: false, evidenceCount: 0, status: row?.status ?? null };
    }
    if (row.status === 'tentative' && row.tentativeExpiresAt !== null && episodeEndTs > row.tentativeExpiresAt) {
      markSemStatus.run('expired', now, semanticId);
      return { found: false, promoted: false, evidenceCount: row.evidenceCount, status: 'expired' };
    }

    const linked = insertSemSource.run(semanticId, episodeId, evidenceDay).changes > 0;
    const distinctDays = countDistinctSemDays.get(semanticId) ?? 0;

    // Cross-local-calendar-day debounce (or >= 24h elapsed between independent episodes).
    const isCrossDay = linked && (
      (row.lastEvidenceDay !== null && evidenceDay !== row.lastEvidenceDay) ||
      Math.abs(episodeEndTs - row.lastSupportedAt) >= DAY_MS
    );
    const nextEvidenceCount = isCrossDay
      ? Math.max(distinctDays, row.evidenceCount + 1)
      : Math.max(distinctDays, row.evidenceCount);

    const promoted = row.status === 'tentative' && nextEvidenceCount >= 2;
    const nextStatus: SemanticStatus = promoted ? 'confirmed' : row.status;
    const nextLastSupportedAt = Math.max(row.lastSupportedAt, episodeEndTs);
    const nextLastEvidenceDay = row.lastEvidenceDay === null || evidenceDay > row.lastEvidenceDay
      ? evidenceDay
      : row.lastEvidenceDay;

    updateSemReinforce.run({
      id: semanticId,
      status: nextStatus,
      evidenceCount: nextEvidenceCount,
      lastEvidenceDay: nextLastEvidenceDay,
      tentativeExpiresAt: nextStatus === 'tentative' ? row.tentativeExpiresAt : null,
      lastSupportedAt: nextLastSupportedAt,
      updatedAt: now,
    });

    return {
      found: true,
      promoted,
      evidenceCount: nextEvidenceCount,
      status: nextStatus,
    };
  }

  function supersedeSemantic(oldId: string, nextInput: Omit<InsertSemanticInput, 'predecessorId'>): SupersedeSemanticResult {
    assertValidSemanticScope(nextInput.scopeType, nextInput.category, nextInput.subjectId);
    const existing = getSem.get(oldId);
    if (!existing || existing.deleted === 1 || existing.status === 'superseded' || existing.status === 'expired') {
      return { applied: false, reason: 'not_found' };
    }
    if (existing.editedAt !== null) {
      return { applied: false, reason: 'locked' };
    }
    if (
      existing.scopeType !== nextInput.scopeType
      || existing.chatId !== nextInput.chatId
      || existing.category !== nextInput.category
      || existing.subjectId !== nextInput.subjectId
    ) {
      return { applied: false, reason: 'mismatch' };
    }
    const created = insertSemantic({ ...nextInput, predecessorId: oldId });
    if (!created.applied) {
      return { applied: false, reason: created.reason };
    }
    copySemExclusions.run(created.id, oldId);
    markSemSuperseded.run(created.id, nextInput.now, oldId);
    return { applied: true, newId: created.id };
  }

  function mergeSemantics(
    oldIds: readonly string[],
    mergedInput: Omit<InsertSemanticInput, 'predecessorId'>,
  ): MergeSemanticsResult {
    assertValidSemanticScope(mergedInput.scopeType, mergedInput.category, mergedInput.subjectId);
    const uniqueIds = [...new Set(oldIds)];
    if (uniqueIds.length < 2) return { applied: false, reason: 'empty' };
    const rows = uniqueIds.map((id) => getSem.get(id));
    for (const row of rows) {
      if (!row || row.deleted === 1 || row.status !== 'confirmed') {
        return { applied: false, reason: 'not_found' };
      }
      if (row.editedAt !== null) {
        return { applied: false, reason: 'locked' };
      }
      if (
        row.scopeType !== mergedInput.scopeType
        || row.chatId !== mergedInput.chatId
        || row.category !== mergedInput.category
        || row.subjectId !== mergedInput.subjectId
      ) {
        return { applied: false, reason: 'mismatch' };
      }
    }

    const latestSupport = Math.max(
      ...rows.map((r) => r!.lastSupportedAt),
      ...mergedInput.episodeIds.map((e) => e.endTs),
    );
    if (isTombstoned(mergedInput.scopeType, mergedInput.chatId, mergedInput.subjectId, latestSupport, mergedInput.content)) {
      return { applied: false, reason: 'tombstoned' };
    }
    const created = insertSemanticRow({
      ...mergedInput,
      predecessorId: uniqueIds[0]!,
      statusOverride: 'confirmed',
    });
    for (const oldId of uniqueIds) {
      copySemSources.run(created.id, oldId);
      copySemExclusions.run(created.id, oldId);
      markSemSuperseded.run(created.id, mergedInput.now, oldId);
    }
    const distinctDays = Math.max(1, countDistinctSemDays.get(created.id) ?? 1);
    updateSemReinforce.run({
      id: created.id,
      status: 'confirmed',
      evidenceCount: distinctDays,
      lastEvidenceDay: rows.map((r) => r!.lastEvidenceDay).filter(Boolean).sort().at(-1) ?? null,
      tentativeExpiresAt: null,
      lastSupportedAt: latestSupport,
      updatedAt: mergedInput.now,
    });
    return { applied: true, newId: created.id };
  }

  function expireSemantic(
    semanticId: string,
    now: number,
    optionsOrRequireTransient: boolean | ExpireSemanticOptions = false,
  ): boolean {
    const opts: ExpireSemanticOptions = typeof optionsOrRequireTransient === 'boolean'
      ? { requireTransient: optionsOrRequireTransient }
      : optionsOrRequireTransient;
    const row = getSem.get(semanticId);
    if (!row || row.deleted === 1 || row.editedAt !== null) return false;
    if (row.status !== 'tentative' && row.status !== 'confirmed') return false;
    if (opts.expectedStatus !== undefined && row.status !== opts.expectedStatus) return false;
    if (opts.requireTransient && row.temporalType !== 'transient') return false;
    markSemStatus.run('expired', now, semanticId);
    return true;
  }

  function upsertGraphNode(input: GraphNodeInput, now: number): string {
    const key = canonicalNodeKey(input.nodeType, input.canonicalKey);
    const candidateId = `sgn_${randomUUID()}`;
    return upsertNode.get(candidateId, input.scopeType, input.chatId, input.nodeType, key, input.name, now)!;
  }

  function insertGraphEdge(input: UpsertGraphEdgeInput): { id: string; status: 'confirmed' | 'tentative' } {
    const id = `sge_${randomUUID()}`;
    const status: 'confirmed' | 'tentative' = input.certainty === 'explicit' ? 'confirmed' : 'tentative';
    const tentativeExpiresAt = status === 'tentative' ? input.episodeEndTs + TENTATIVE_TTL_MS : null;
    insertEdge.run({
      id,
      scopeType: input.scopeType,
      chatId: input.chatId,
      sourceNodeId: input.sourceNodeId,
      relationType: input.relationType,
      label: input.label,
      targetNodeId: input.targetNodeId,
      status,
      evidenceCount: 1,
      lastEvidenceDay: input.evidenceDay,
      tentativeExpiresAt,
      createdAt: input.now,
      lastSupportedAt: input.episodeEndTs,
      updatedAt: input.now,
    });
    insertEdgeSource.run(id, input.episodeId);
    return { id, status };
  }

  function reinforceGraphEdge(
    edgeId: string,
    episodeId: string,
    episodeEndTs: number,
    evidenceDay: string,
    now: number,
  ): ReinforceSemanticResult {
    const row = getEdge.get(edgeId);
    if (!row || row.deleted === 1 || row.status === 'superseded' || row.status === 'expired') {
      return { found: false, promoted: false, evidenceCount: 0, status: row?.status ?? null };
    }
    if (row.status === 'tentative' && row.tentativeExpiresAt !== null && episodeEndTs > row.tentativeExpiresAt) {
      markEdgeStatus.run('expired', now, edgeId);
      return { found: false, promoted: false, evidenceCount: row.evidenceCount, status: 'expired' };
    }
    const linked = insertEdgeSource.run(edgeId, episodeId).changes > 0;
    const isCrossDay = linked && (
      (row.lastEvidenceDay !== null && evidenceDay !== row.lastEvidenceDay) ||
      Math.abs(episodeEndTs - row.lastSupportedAt) >= DAY_MS
    );
    const nextEvidenceCount = isCrossDay ? row.evidenceCount + 1 : row.evidenceCount;
    const promoted = row.status === 'tentative' && nextEvidenceCount >= 2;
    const nextStatus: SemanticStatus = promoted ? 'confirmed' : row.status;
    const nextLastEvidenceDay = row.lastEvidenceDay === null || evidenceDay > row.lastEvidenceDay
      ? evidenceDay
      : row.lastEvidenceDay;

    updateEdgeReinforce.run({
      id: edgeId,
      status: nextStatus,
      evidenceCount: nextEvidenceCount,
      lastEvidenceDay: nextLastEvidenceDay,
      tentativeExpiresAt: nextStatus === 'tentative' ? row.tentativeExpiresAt : null,
      lastSupportedAt: Math.max(row.lastSupportedAt, episodeEndTs),
      updatedAt: now,
    });

    return {
      found: true,
      promoted,
      evidenceCount: nextEvidenceCount,
      status: nextStatus,
    };
  }

  function supersedeGraphEdge(oldEdgeId: string, nextInput: UpsertGraphEdgeInput): { applied: boolean; newId?: string } {
    const existing = getEdge.get(oldEdgeId);
    if (!existing || existing.deleted === 1 || existing.status === 'superseded' || existing.status === 'expired') {
      return { applied: false };
    }
    const created = insertGraphEdge(nextInput);
    markEdgeSuperseded.run(created.id, nextInput.now, oldEdgeId);
    return { applied: true, newId: created.id };
  }

  function sweepExpired(referenceNow: number): SweepExpiredResult {
    const expiredTentativeSemantics = sweepTentativeSem.run(referenceNow, referenceNow).changes;
    const expiredTransientSemantics = sweepTransientSem.run(referenceNow, referenceNow).changes;
    const expiredTentativeEdges = sweepTentativeEdges.run(referenceNow, referenceNow).changes;
    return { expiredTentativeSemantics, expiredTransientSemantics, expiredTentativeEdges };
  }

  // --- Provenance reads ---
  function getEpisode(episodeId: string): EpisodeRecord | null {
    const row = getEpisodeStmt.get(episodeId);
    return row ? toEpisodeRecord(row) : null;
  }

  function getVisibleEpisode(episodeId: string, epVis: SqlPredicate): EpisodeRecord | null {
    const row = db.prepare<(string | number)[], EpisodeDbRow>(`
      SELECT ${EPISODE_RECORD_COLUMNS}
      FROM episodes e
      WHERE e.id = ? AND (${epVis.sql})
    `).get(episodeId, ...epVis.params);
    return row ? toEpisodeRecord(row) : null;
  }

  function getVisibleSemantic(semanticId: string, semVis: SqlPredicate): SemanticRecord | null {
    return db.prepare<(string | number)[], SemanticRecord>(`
      SELECT ${SEMANTIC_RECORD_COLUMNS}
      FROM semantic_memories s
      WHERE s.id = ? AND (${semVis.sql})
    `).get(semanticId, ...semVis.params) ?? null;
  }

  function listEpisodeRawMessages(episodeId: string): RawEpisode[] {
    return listEpisodeRawLiveStmt.all(episodeId).map(asEpisode);
  }

  function listEpisodeRawMessagesWithMeta(episodeId: string): EpisodeRawMessageRow[] {
    return listEpisodeRawAllStmt.all(episodeId).map((row) => ({
      ...asEpisode(row),
      rowid: row.rowid,
      recalled: row.recalled === 1,
    }));
  }

  function listEpisodesRawMessages(episodeIds: readonly string[]): RawEpisode[] {
    if (episodeIds.length === 0) return [];
    return listEpisodesRawLiveStmt.all(JSON.stringify(episodeIds)).map(asEpisode);
  }

  function listSemanticSupportingEpisodes(semanticId: string, epVis?: SqlPredicate): EpisodeRecord[] {
    if (!epVis) {
      return listSemanticEpisodesStmt.all(semanticId).map(toEpisodeRecord);
    }
    return db.prepare<(string | number)[], EpisodeDbRow>(`
      SELECT ${EPISODE_RECORD_COLUMNS}
      FROM semantic_sources ss
      JOIN episodes e ON e.id = ss.episode_id
      WHERE ss.semantic_id = ? AND (${epVis.sql})
      ORDER BY e.end_ts DESC, e.rowid DESC
    `).all(semanticId, ...epVis.params).map(toEpisodeRecord);
  }

  function listEpisodeDerivedSemantics(episodeId: string): SemanticRecord[] {
    return listDerivedSemanticsStmt.all(episodeId);
  }

  function isChatPaused(scopeType: EpisodeScopeType, chatId: string): boolean {
    return getChatPaused.get(toRawScope(scopeType), chatId) !== undefined;
  }

  return {
    ensureVectorEntry,
    insertEpisode,
    editEpisode,
    reextractEpisode,
    getEpisode,
    getVisibleEpisode,
    getSemantic: (id: string) => getSem.get(id),
    getSemanticRecord: (id: string) => getSemRecordStmt.get(id) ?? null,
    getVisibleSemantic,
    insertSemantic,
    insertManualProfile,
    createManualSemantic,
    updateManualProfile,
    editSemantic,
    resolveSemantic,
    removeManualProfile,
    reinforceSemantic,
    supersedeSemantic,
    mergeSemantics,
    expireSemantic,
    upsertGraphNode,
    insertGraphEdge,
    reinforceGraphEdge,
    supersedeGraphEdge,
    sweepExpired,
    listEpisodeRawMessages,
    listEpisodeRawMessagesWithMeta,
    listEpisodesRawMessages,
    listSemanticSupportingEpisodes,
    listEpisodeDerivedSemantics,
    listEpisodeParticipants: (episodeId: string) => getEpisodeParticipants.all(episodeId),
    getChatMemberName: (scopeType: EpisodeScopeType, chatId: string, userId: string) =>
      getMemberName.get(toRawScope(scopeType), chatId, userId),
    listChatMemberIds: (scopeType: EpisodeScopeType, chatId: string) =>
      listChatMembers.all(toRawScope(scopeType), chatId),
    isChatPaused,
  };
}
