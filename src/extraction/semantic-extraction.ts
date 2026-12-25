import type Database from 'better-sqlite3';
import { withAbort } from '../common/async.js';
import { FACET_META } from '../common/facet-meta.js';
import { foldDedupe, foldKey, segmentForIndex } from '../common/text.js';
import { defaultTimeZone, formatLocalDate } from '../common/time-format.js';
import { invokeModel } from '../llm/model.js';
import { dotInt8, int8Norm } from '../vectors/index.js';
import { canonicalNodeKey, createMemoryStore, groundSemanticScope } from '../storage/memory-store.js';
import type { MemoryStore } from '../storage/memory-store.js';
import type {
  EpisodeScopeType, ExtractorConfig, MemoryScopeType,
  SemanticCategory, SemanticFacet, SemanticGraphRelationType, SemanticStatus, UserProfileSubCategory,
} from '../types.js';
import { buildEpisodePromptView, groundEpisodeUsers } from './model-parse.js';
import {
  makeSemanticExtractRequest, makeSemanticResolveRequest,
  parseSemanticExtract, parseSemanticResolve,
} from './semantic-model.js';
import type {
  ExistingGraphEdgeHit, GraphExtractCandidate, PendingGraphResolve,
  PendingSemanticResolve, SemanticExtractCandidate, SimilarSemanticHit,
} from './semantic-model.js';

const CONTEXT_WINDOW_LIMIT = 2;
const CONTEXT_MAX_GAP_MS = 45 * 60 * 1000;
const MATCH_LEXICAL_THRESHOLD = 0.35;
const MATCH_VECTOR_THRESHOLD = 0.72;
const MATCH_TOP_K = 5;
const MULTI_ANCHOR_FACET_LIMIT = 5;
const MAX_UNEMBEDDED_MATCH_ROWS = 64;

const MULTI_ANCHOR_FACETS: ReadonlySet<SemanticFacet> = new Set(['alias', 'external_account']);

const EXCLUSIVE_GRAPH_RELATIONS = new Set<SemanticGraphRelationType>([
  'REPORTS_TO', 'HAS_ROLE', 'OWNS', 'PART_OF',
]);

export interface SemanticVectorMatcher {
  readonly activeGeneration: () => number | undefined;
  readonly embedForMatch: (
    texts: readonly string[],
    signal: AbortSignal,
  ) => Promise<{ readonly generation: number; readonly vectors: readonly Buffer[] } | undefined>;
}

export interface ProcessEpisodeOptions {
  readonly model: Exclude<ExtractorConfig, { mode: 'disabled' }>;
  readonly timeZone?: string;
  readonly signal: AbortSignal;
  /** Reference timestamp for expiry sweeps (offline backfill passes `episode.endTs`). */
  readonly referenceNow?: number;
  /** Optional bot selfId to filter out self-targeted profiles/User nodes. */
  readonly botSelfId?: string;
  /** Optional shared quota check before each LLM call (omitted by offline backfill). */
  readonly takeBudget?: () => boolean;
  /** Optional vector matcher for semantic cosine similarity during Stage 2 Top-5 lookup. */
  readonly vectorMatcher?: SemanticVectorMatcher;
}

export interface ProcessEpisodeStats {
  readonly processed: boolean;
  readonly llmCalls: number;
  readonly fastPathAdded: number;
  readonly resolvedAdded: number;
  readonly updated: number;
  readonly reinforced: number;
  readonly promoted: number;
  readonly graphAdded: number;
  readonly graphReinforced: number;
  readonly graphUpdated: number;
}

interface EpisodeDbRow {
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
  readonly semanticProcessed: number;
  readonly deleted: number;
}

interface NormalizedSemanticItem {
  readonly candidate: SemanticExtractCandidate;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId: string | null;
}

interface RawSemanticMatchRow {
  readonly id: string;
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly facet: SemanticFacet | null;
  readonly content: string;
  readonly contentSegmented: string;
  readonly status: SemanticStatus;
  readonly editedAt: number | null;
  readonly evidenceCount: number;
  readonly lastEvidenceDay: string | null;
  readonly lastSupportedAt: number;
  readonly vec: Buffer | null;
}

interface ResolvedSemanticItem {
  readonly candidate: SemanticExtractCandidate;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId: string | null;
  readonly similar: readonly SimilarSemanticHit[];
}

interface ResolvedGraphItem {
  readonly candidate: GraphExtractCandidate;
  readonly exactMatch?: ExistingGraphEdgeHit;
  readonly conflicts: readonly ExistingGraphEdgeHit[];
}

function tokenizeSegmented(segmented: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of segmented.toLowerCase().split(/\s+/u)) {
    if (part.length > 0) tokens.add(part);
  }
  return tokens;
}

/**
 * Computes lexical similarity in [0, 1] combining exact normalized match,
 * segmented word-level Dice coefficient, and character bigram Dice for short CJK phrases.
 */
function lexicalSimilarity(textA: string, segmentedA: string, textB: string, segmentedB: string): number {
  const normA = foldDedupe(textA);
  const normB = foldDedupe(textB);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = tokenizeSegmented(segmentedA);
  const setB = tokenizeSegmented(segmentedB);
  let wordDice = 0;
  if (setA.size > 0 && setB.size > 0) {
    let overlap = 0;
    for (const tok of setA) {
      if (setB.has(tok)) overlap += 1;
    }
    wordDice = (2 * overlap) / (setA.size + setB.size);
  }

  // Character bigram Dice catches near-duplicate Chinese phrasings where Intl.Segmenter splits differently.
  const bigrams = (s: string): Set<string> => {
    const compact = s.replace(/\s+/gu, '');
    const chars = [...compact];
    const out = new Set<string>();
    if (chars.length === 1) {
      out.add(chars[0]!);
      return out;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      out.add(chars[i]! + chars[i + 1]!);
    }
    return out;
  };
  const bgA = bigrams(normA);
  const bgB = bigrams(normB);
  let bigramDice = 0;
  if (bgA.size > 0 && bgB.size > 0) {
    let overlap = 0;
    for (const bg of bgA) {
      if (bgB.has(bg)) overlap += 1;
    }
    bigramDice = (2 * overlap) / (bgA.size + bgB.size);
  }

  return Math.max(wordDice, bigramDice);
}

export function createSemanticProcessor(db: Database.Database, sharedStore?: MemoryStore) {
  const store = sharedStore ?? createMemoryStore(db);

  const getEpisode = db.prepare<[string], EpisodeDbRow>(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome,
      salience_score AS salienceScore, semantic_processed AS semanticProcessed, deleted
    FROM episodes WHERE id = ?
  `);
  const getRecentContext = db.prepare<[EpisodeScopeType, string, number, number, number, number, number], EpisodeDbRow>(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome,
      salience_score AS salienceScore, semantic_processed AS semanticProcessed, deleted
    FROM episodes
    WHERE deleted = 0 AND scope_type = ? AND chat_id = ?
      AND (end_ts < ? OR (end_ts = ? AND rowid < ?))
      AND end_ts >= ?
    ORDER BY end_ts DESC, rowid DESC
    LIMIT ?
  `);
  const queryProfileRows = db.prepare<{
    scopeType: MemoryScopeType;
    chatId: string;
    subjectId: string;
    refNow: number;
    generation: number;
  }, RawSemanticMatchRow>(`
    SELECT sm.id, sm.category, sm.sub_category AS subCategory, sm.facet, sm.content,
      sm.content_segmented AS contentSegmented, sm.status, sm.edited_at AS editedAt,
      sm.evidence_count AS evidenceCount, sm.last_evidence_day AS lastEvidenceDay,
      sm.last_supported_at AS lastSupportedAt, mv.vec
    FROM semantic_memories sm
    LEFT JOIN vector_entries ve ON ve.target_type = 'semantic' AND ve.target_id = sm.id
    LEFT JOIN memory_vectors mv ON mv.vec_id = ve.vec_id AND mv.generation = @generation
    WHERE sm.deleted = 0
      AND sm.scope_type = @scopeType
      AND sm.chat_id = @chatId
      AND sm.category = 'user_profile'
      AND sm.subject_id = @subjectId
      AND sm.status IN ('confirmed', 'tentative')
      AND (sm.status <> 'tentative' OR sm.tentative_expires_at IS NULL OR sm.tentative_expires_at > @refNow)
      AND (sm.temporal_type <> 'transient' OR sm.valid_until IS NULL OR sm.valid_until > @refNow)
  `);
  const queryNonProfileRows = db.prepare<{
    scopeType: MemoryScopeType;
    chatId: string;
    category: SemanticCategory;
    refNow: number;
    generation: number;
  }, RawSemanticMatchRow>(`
    SELECT sm.id, sm.category, sm.sub_category AS subCategory, sm.facet, sm.content,
      sm.content_segmented AS contentSegmented, sm.status, sm.edited_at AS editedAt,
      sm.evidence_count AS evidenceCount, sm.last_evidence_day AS lastEvidenceDay,
      sm.last_supported_at AS lastSupportedAt, mv.vec
    FROM semantic_memories sm
    LEFT JOIN vector_entries ve ON ve.target_type = 'semantic' AND ve.target_id = sm.id
    LEFT JOIN memory_vectors mv ON mv.vec_id = ve.vec_id AND mv.generation = @generation
    WHERE sm.deleted = 0
      AND sm.scope_type = @scopeType
      AND sm.chat_id = @chatId
      AND sm.category = @category
      AND sm.status IN ('confirmed', 'tentative')
      AND (sm.status <> 'tentative' OR sm.tentative_expires_at IS NULL OR sm.tentative_expires_at > @refNow)
      AND (sm.temporal_type <> 'transient' OR sm.valid_until IS NULL OR sm.valid_until > @refNow)
  `);
  const findGraphNodeId = db.prepare<[EpisodeScopeType, string, string, string], string>(`
    SELECT id FROM semantic_graph_nodes
    WHERE scope_type = ? AND chat_id = ? AND node_type = ? AND canonical_key = ?
  `).pluck();
  const queryGraphEdgesBySource = db.prepare<{
    scopeType: EpisodeScopeType;
    chatId: string;
    sourceNodeId: string;
    relationType: SemanticGraphRelationType;
    refNow: number;
  }, ExistingGraphEdgeHit>(`
    SELECT e.id, e.source_node_id AS sourceNodeId, sn.name AS sourceName,
      e.relation_type AS relationType, e.label,
      e.target_node_id AS targetNodeId, tn.name AS targetName,
      e.status, e.evidence_count AS evidenceCount, e.last_evidence_day AS lastEvidenceDay
    FROM semantic_graph_edges e
    JOIN semantic_graph_nodes sn ON sn.id = e.source_node_id
    JOIN semantic_graph_nodes tn ON tn.id = e.target_node_id
    WHERE e.deleted = 0
      AND e.scope_type = @scopeType
      AND e.chat_id = @chatId
      AND e.source_node_id = @sourceNodeId
      AND e.relation_type = @relationType
      AND e.status IN ('confirmed', 'tentative')
      AND (e.status <> 'tentative' OR e.tentative_expires_at IS NULL OR e.tentative_expires_at > @refNow)
  `);
  const markProcessed = db.prepare<[string]>(`
    UPDATE episodes SET semantic_processed = 1 WHERE id = ?
  `);

  function loadSliceRows(item: NormalizedSemanticItem, refNow: number, generation: number): readonly RawSemanticMatchRow[] {
    if (item.candidate.category === 'user_profile' && item.subjectId !== null) {
      return queryProfileRows.all({
        scopeType: item.scopeType,
        chatId: item.chatId,
        subjectId: item.subjectId,
        refNow,
        generation,
      });
    }
    return queryNonProfileRows.all({
      scopeType: item.scopeType,
      chatId: item.chatId,
      category: item.candidate.category,
      refNow,
      generation,
    });
  }

  function sliceKeyOf(item: NormalizedSemanticItem): string {
    return item.candidate.category === 'user_profile' && item.subjectId !== null
      ? `${item.scopeType}\0${item.chatId}\0user_profile\0${item.subjectId}`
      : `${item.scopeType}\0${item.chatId}\0${item.candidate.category}`;
  }

  async function matchSemantics(
    items: readonly NormalizedSemanticItem[],
    referenceNow: number,
    vectorMatcher: SemanticVectorMatcher | undefined,
    signal: AbortSignal,
  ): Promise<ResolvedSemanticItem[]> {
    if (items.length === 0) return [];

    const activeGen = vectorMatcher?.activeGeneration();
    const useVectors = activeGen !== undefined && activeGen >= 0;
    const queryGen = useVectors ? activeGen : 0;

    // Load each distinct slice once, collecting rows without a persisted vector for on-the-fly embedding.
    const sliceRows = new Map<string, readonly RawSemanticMatchRow[]>();
    const sliceSample = new Map<string, NormalizedSemanticItem>();
    const seenUnembeddedId = new Set<string>();
    const unembedded: Array<{ readonly id: string; readonly content: string }> = [];

    for (const item of items) {
      const key = sliceKeyOf(item);
      if (sliceRows.has(key)) continue;
      const rows = loadSliceRows(item, referenceNow, queryGen);
      sliceRows.set(key, rows);
      sliceSample.set(key, item);
      if (useVectors && unembedded.length < MAX_UNEMBEDDED_MATCH_ROWS) {
        for (const row of rows) {
          if (row.vec !== null || seenUnembeddedId.has(row.id)) continue;
          seenUnembeddedId.add(row.id);
          unembedded.push({ id: row.id, content: row.content });
          if (unembedded.length >= MAX_UNEMBEDDED_MATCH_ROWS) break;
        }
      }
    }

    let candidateVectors: readonly Buffer[] | undefined;
    let extraVectors: Map<string, Buffer> | undefined;
    if (useVectors && vectorMatcher) {
      const texts = [
        ...items.map((item) => item.candidate.statement),
        ...unembedded.map((row) => row.content),
      ];
      const embedded = await vectorMatcher.embedForMatch(texts, signal);
      if (embedded && embedded.vectors.length === texts.length) {
        candidateVectors = embedded.vectors.slice(0, items.length);
        if (unembedded.length > 0) {
          extraVectors = new Map<string, Buffer>();
          for (let i = 0; i < unembedded.length; i += 1) {
            extraVectors.set(unembedded[i]!.id, embedded.vectors[items.length + i]!);
          }
        }
        // Rare race: active vector generation advanced mid-embed; reload affected slices once for the new generation.
        if (embedded.generation !== activeGen) {
          for (const [key, sample] of sliceSample.entries()) {
            sliceRows.set(key, loadSliceRows(sample, referenceNow, embedded.generation));
          }
        }
      }
    }

    return items.map((item, idx) => {
      const rows = sliceRows.get(sliceKeyOf(item)) ?? [];
      if (rows.length === 0) {
        return {
          candidate: item.candidate,
          scopeType: item.scopeType,
          chatId: item.chatId,
          subjectId: item.subjectId,
          similar: [],
        };
      }

      const candSegmented = segmentForIndex(item.candidate.statement);
      const queryVec = candidateVectors?.[idx];
      const queryNorm = queryVec && queryVec.length > 0 ? int8Norm(queryVec) : 0;

      const candFacet = item.candidate.facet;
      const isSingleFacet = candFacet !== null && FACET_META[candFacet].cardinality === 'single';
      const isMultiAnchorFacet = candFacet !== null && MULTI_ANCHOR_FACETS.has(candFacet);

      const singleFacetHits: SimilarSemanticHit[] = [];
      const multiAnchorHits: SimilarSemanticHit[] = [];
      const regularHits: SimilarSemanticHit[] = [];
      for (const row of rows) {
        if (row.status !== 'confirmed' && row.status !== 'tentative') continue;
        const lex = lexicalSimilarity(item.candidate.statement, candSegmented, row.content, row.contentSegmented);
        let cos = 0;
        const rowVec = row.vec ?? extraVectors?.get(row.id) ?? null;
        if (queryVec && queryNorm > 0 && rowVec && rowVec.length === queryVec.length) {
          const denom = queryNorm * int8Norm(rowVec);
          if (denom > 0) cos = dotInt8(queryVec, rowVec) / denom;
        }
        const hit: SimilarSemanticHit = {
          id: row.id,
          category: row.category,
          subCategory: row.subCategory,
          facet: row.facet,
          content: row.content,
          status: row.status,
          locked: row.editedAt !== null,
          evidenceCount: row.evidenceCount,
          lastEvidenceDay: row.lastEvidenceDay,
          lastSupportedAt: row.lastSupportedAt,
          similarity: Math.max(lex, cos),
        };
        // Single-value facet direct pass: bypass lexical/vector thresholds and keep ahead of MATCH_TOP_K.
        if (isSingleFacet && row.facet === candFacet) {
          singleFacetHits.push(hit);
          continue;
        }
        const passesThreshold = lex >= MATCH_LEXICAL_THRESHOLD || cos >= MATCH_VECTOR_THRESHOLD;
        if (isMultiAnchorFacet && row.facet === candFacet) {
          multiAnchorHits.push(hit);
          if (!passesThreshold) continue;
        } else if (!passesThreshold) {
          continue;
        }
        regularHits.push(hit);
      }

      const sortBySim = (a: SimilarSemanticHit, b: SimilarSemanticHit) =>
        b.similarity - a.similarity || b.lastSupportedAt - a.lastSupportedAt;

      singleFacetHits.sort(sortBySim);
      regularHits.sort(sortBySim);

      let similar: SimilarSemanticHit[];
      if (isSingleFacet && singleFacetHits.length > 0) {
        const remaining = Math.max(0, MATCH_TOP_K - singleFacetHits.length);
        similar = [...singleFacetHits, ...regularHits.slice(0, remaining)];
      } else if (isMultiAnchorFacet && multiAnchorHits.length > 0) {
        const recentAnchors = [...multiAnchorHits]
          .sort((a, b) => b.lastSupportedAt - a.lastSupportedAt || b.similarity - a.similarity)
          .slice(0, MULTI_ANCHOR_FACET_LIMIT);
        const topRegular = regularHits.slice(0, MATCH_TOP_K);
        const seen = new Set<string>(topRegular.map((h) => h.id));
        similar = [...topRegular];
        for (const anchor of recentAnchors) {
          if (!seen.has(anchor.id)) {
            seen.add(anchor.id);
            similar.push(anchor);
          }
        }
      } else {
        similar = regularHits.slice(0, MATCH_TOP_K);
      }

      return {
        candidate: item.candidate,
        scopeType: item.scopeType,
        chatId: item.chatId,
        subjectId: item.subjectId,
        similar,
      };
    });
  }

  function matchGraphEdge(
    scopeType: EpisodeScopeType,
    chatId: string,
    edge: GraphExtractCandidate,
    srcKey: string,
    tgtKey: string,
    referenceNow: number,
  ): { readonly exactMatch?: ExistingGraphEdgeHit; readonly conflicts: readonly ExistingGraphEdgeHit[] } {
    const srcNodeId = findGraphNodeId.get(scopeType, chatId, edge.source.type, srcKey);
    if (!srcNodeId) return { conflicts: [] };

    const existing = queryGraphEdgesBySource.all({
      scopeType,
      chatId,
      sourceNodeId: srcNodeId,
      relationType: edge.relationType,
      refNow: referenceNow,
    });
    if (existing.length === 0) return { conflicts: [] };

    const tgtNodeId = findGraphNodeId.get(scopeType, chatId, edge.target.type, tgtKey) ?? '';
    const normLabel = foldDedupe(edge.label);
    const exactMatch = existing.find(
      (e) => e.targetNodeId === tgtNodeId && foldDedupe(e.label) === normLabel,
    );
    if (exactMatch) return { exactMatch, conflicts: [] };

    const conflicts = existing.filter((e) => {
      if (e.targetNodeId === tgtNodeId) return true;
      return EXCLUSIVE_GRAPH_RELATIONS.has(edge.relationType);
    });
    return { conflicts: conflicts.slice(0, MATCH_TOP_K) };
  }

  async function processEpisode(episodeId: string, options: ProcessEpisodeOptions): Promise<ProcessEpisodeStats> {
    const empty: ProcessEpisodeStats = {
      processed: false,
      llmCalls: 0,
      fastPathAdded: 0,
      resolvedAdded: 0,
      updated: 0,
      reinforced: 0,
      promoted: 0,
      graphAdded: 0,
      graphReinforced: 0,
      graphUpdated: 0,
    };

    const ep = getEpisode.get(episodeId);
    if (!ep || ep.deleted === 1 || ep.semanticProcessed === 1) return empty;

    const timeZone = options.timeZone ?? defaultTimeZone;
    // Anchor matching & expiry sweeps to the episode timestamp by default so backlog replay
    // never prematurely expires tentative/transient records before matching earlier episodes.
    const referenceNow = options.referenceNow ?? ep.endTs;
    const evidenceDay = formatLocalDate(ep.endTs, timeZone);

    // Sweep expired tentative/transient records before matching so stale items cannot pollute Resolve.
    store.sweepExpired(referenceNow);

    const contextRows = getRecentContext.all(
      ep.scopeType, ep.chatId, ep.endTs, ep.endTs, ep.rowid, ep.startTs - CONTEXT_MAX_GAP_MS, CONTEXT_WINDOW_LIMIT,
    ).reverse();
    const targetView = buildEpisodePromptView(store, ep);
    const contextViews = contextRows.map((row) => buildEpisodePromptView(store, row));
    const { participantUsers, chatUsers } = groundEpisodeUsers(store, ep, options.botSelfId);
    const validGraphUsers = new Set(chatUsers);
    if (options.botSelfId) validGraphUsers.add(options.botSelfId);

    if (options.takeBudget && !options.takeBudget()) return empty;
    const extractReq = makeSemanticExtractRequest({
      scopeType: ep.scopeType,
      chatId: ep.chatId,
      targetEpisode: targetView,
      contextEpisodes: contextViews,
      timeZone,
      signal: options.signal,
      ...(options.botSelfId ? { botSelfId: options.botSelfId } : {}),
    });
    const extractRaw = await withAbort(invokeModel(options.model, extractReq), options.signal);
    const extracted = parseSemanticExtract(extractRaw, timeZone, { scopeType: ep.scopeType });
    let llmCalls = 1;

    // Normalize, ground, and deduplicate intra-episode semantic candidates.
    const normalizedSemantics: NormalizedSemanticItem[] = [];
    const seenSemanticKeys = new Set<string>();
    for (const cand of extracted.semantics) {
      const grounded = groundSemanticScope({
        episodeScopeType: ep.scopeType,
        chatId: ep.chatId,
        category: cand.category,
        subjectId: cand.subjectId,
        profileUsers: participantUsers,
        chatUsers,
        ...(options.botSelfId ? { botSelfId: options.botSelfId } : {}),
      });
      if (!grounded) continue;
      const { scopeType, subjectId } = grounded;
      const dedupeKey = `${scopeType}\0${ep.chatId}\0${subjectId ?? ''}\0${cand.category}\0${cand.subCategory ?? ''}\0${foldKey(cand.statement)}`;
      if (seenSemanticKeys.has(dedupeKey)) continue;
      seenSemanticKeys.add(dedupeKey);
      normalizedSemantics.push({
        candidate: cand,
        scopeType,
        chatId: ep.chatId,
        subjectId,
      });
    }

    const groundedSemantics = await matchSemantics(
      normalizedSemantics,
      referenceNow,
      options.vectorMatcher,
      options.signal,
    );

    // Normalize, ground, and deduplicate intra-episode graph edge candidates.
    const groundedGraphs: ResolvedGraphItem[] = [];
    const seenGraphKeys = new Set<string>();
    for (const edge of extracted.graphEdges) {
      const checkNode = (node: GraphExtractCandidate['source']): boolean => {
        if (node.type === 'User') return validGraphUsers.has(node.key);
        if (node.type === 'Group') return ep.scopeType === 'group' && node.key === ep.chatId;
        return node.key.length > 0 && node.name.length > 0;
      };
      if (!checkNode(edge.source) || !checkNode(edge.target)) continue;
      const normalizeNode = (node: GraphExtractCandidate['source']): GraphExtractCandidate['source'] => (
        node.type === 'User' && options.botSelfId && node.key === options.botSelfId
          ? { ...node, name: 'self' }
          : node
      );
      const normalizedEdge: GraphExtractCandidate = {
        ...edge,
        source: normalizeNode(edge.source),
        target: normalizeNode(edge.target),
      };
      const srcKey = canonicalNodeKey(normalizedEdge.source.type, normalizedEdge.source.key);
      const tgtKey = canonicalNodeKey(normalizedEdge.target.type, normalizedEdge.target.key);
      if (normalizedEdge.source.type === normalizedEdge.target.type && srcKey === tgtKey) continue;
      const graphDedupeKey = `${normalizedEdge.source.type}\0${srcKey}\0${normalizedEdge.relationType}\0${foldKey(normalizedEdge.label)}\0${normalizedEdge.target.type}\0${tgtKey}`;
      if (seenGraphKeys.has(graphDedupeKey)) continue;
      seenGraphKeys.add(graphDedupeKey);

      const match = matchGraphEdge(ep.scopeType, ep.chatId, normalizedEdge, srcKey, tgtKey, referenceNow);
      groundedGraphs.push({
        candidate: normalizedEdge,
        ...(match.exactMatch === undefined ? {} : { exactMatch: match.exactMatch }),
        conflicts: match.conflicts,
      });
    }

    // Split fast-path vs conditional batched Resolve.
    const pendingSemantics: PendingSemanticResolve[] = [];
    const pendingGraphs: PendingGraphResolve[] = [];
    groundedSemantics.forEach((item, index) => {
      if (item.similar.length > 0) {
        pendingSemantics.push({ index, candidate: item.candidate, existing: item.similar });
      }
    });
    groundedGraphs.forEach((item, index) => {
      if (!item.exactMatch && item.conflicts.length > 0) {
        pendingGraphs.push({ index, candidate: item.candidate, conflicts: item.conflicts });
      }
    });

    const semanticDecisionMap = new Map<number, ReturnType<typeof parseSemanticResolve>['semanticDecisions'][number]>();
    const graphDecisionMap = new Map<number, ReturnType<typeof parseSemanticResolve>['graphDecisions'][number]>();

    if (pendingSemantics.length > 0 || pendingGraphs.length > 0) {
      if (options.takeBudget && !options.takeBudget()) {
        // Quota exhausted before Resolve; leave episode unprocessed for the next cycle.
        return { ...empty, llmCalls };
      }
      const resolveReq = makeSemanticResolveRequest({
        scopeType: ep.scopeType,
        chatId: ep.chatId,
        episodeSummary: ep.summary,
        pendingSemantics,
        pendingGraphs,
        signal: options.signal,
      });
      const resolveRaw = await withAbort(invokeModel(options.model, resolveReq), options.signal);
      const resolved = parseSemanticResolve(resolveRaw);
      llmCalls += 1;
      for (const dec of resolved.semanticDecisions) semanticDecisionMap.set(dec.index, dec);
      for (const dec of resolved.graphDecisions) graphDecisionMap.set(dec.index, dec);
    }

    // Commit everything atomically inside one transaction.
    const commitTx = db.transaction((): ProcessEpisodeStats => {
      const currentEp = getEpisode.get(episodeId);
      if (!currentEp || currentEp.deleted === 1 || currentEp.semanticProcessed === 1) {
        return { ...empty, llmCalls };
      }
      if (store.isChatPaused(ep.scopeType, ep.chatId)) {
        return { ...empty, llmCalls };
      }

      let fastPathAdded = 0;
      let resolvedAdded = 0;
      let updated = 0;
      let reinforced = 0;
      let promoted = 0;
      let graphAdded = 0;
      let graphReinforced = 0;
      let graphUpdated = 0;

      const epLink = [{ id: ep.id, evidenceDay, endTs: ep.endTs }];

      for (const [index, item] of groundedSemantics.entries()) {
        if (item.similar.length === 0) {
          const res = store.insertSemantic({
            scopeType: item.scopeType,
            chatId: item.chatId,
            subjectId: item.subjectId,
            category: item.candidate.category,
            subCategory: item.candidate.subCategory,
            facet: item.candidate.facet,
            content: item.candidate.statement,
            certainty: item.candidate.certainty,
            temporalType: item.candidate.temporalType,
            validUntil: item.candidate.validUntil,
            episodeIds: epLink,
            now: referenceNow,
          });
          if (res.applied) fastPathAdded += 1;
          continue;
        }

        const decision = semanticDecisionMap.get(index);
        if (!decision || decision.action === 'NOOP') continue;
        const allowedTargets = new Set(item.similar.map((s) => s.id));

        if (decision.action === 'ADD') {
          const nextContent = decision.content ?? item.candidate.statement;
          const res = store.insertSemantic({
            scopeType: item.scopeType,
            chatId: item.chatId,
            subjectId: item.subjectId,
            category: item.candidate.category,
            subCategory: item.candidate.subCategory,
            facet: item.candidate.facet,
            content: nextContent,
            certainty: item.candidate.certainty,
            temporalType: item.candidate.temporalType,
            validUntil: item.candidate.validUntil,
            episodeIds: epLink,
            now: referenceNow,
          });
          if (res.applied) resolvedAdded += 1;
        } else if (decision.action === 'REINFORCE' && decision.targetId && allowedTargets.has(decision.targetId)) {
          const res = store.reinforceSemantic(decision.targetId, ep.id, ep.endTs, evidenceDay, referenceNow);
          if (res.found) {
            reinforced += 1;
            if (res.promoted) promoted += 1;
          }
        } else if (decision.action === 'UPDATE' && decision.targetId && allowedTargets.has(decision.targetId)) {
          const nextContent = decision.content ?? item.candidate.statement;
          const res = store.supersedeSemantic(decision.targetId, {
            scopeType: item.scopeType,
            chatId: item.chatId,
            subjectId: item.subjectId,
            category: item.candidate.category,
            subCategory: item.candidate.subCategory,
            facet: item.candidate.facet,
            content: nextContent,
            certainty: item.candidate.certainty,
            temporalType: item.candidate.temporalType,
            validUntil: item.candidate.validUntil,
            episodeIds: epLink,
            now: referenceNow,
          });
          if (res.applied) updated += 1;
        }
      }

      for (const [index, item] of groundedGraphs.entries()) {
        if (item.exactMatch) {
          const res = store.reinforceGraphEdge(item.exactMatch.id, ep.id, ep.endTs, evidenceDay, referenceNow);
          if (res.found) {
            graphReinforced += 1;
            if (res.promoted) promoted += 1;
          }
          continue;
        }

        const ensureNodes = () => {
          const sourceNodeId = store.upsertGraphNode({
            scopeType: ep.scopeType,
            chatId: ep.chatId,
            nodeType: item.candidate.source.type,
            canonicalKey: item.candidate.source.key,
            name: item.candidate.source.name,
          }, referenceNow);
          const targetNodeId = store.upsertGraphNode({
            scopeType: ep.scopeType,
            chatId: ep.chatId,
            nodeType: item.candidate.target.type,
            canonicalKey: item.candidate.target.key,
            name: item.candidate.target.name,
          }, referenceNow);
          return { sourceNodeId, targetNodeId };
        };

        if (item.conflicts.length === 0) {
          const { sourceNodeId, targetNodeId } = ensureNodes();
          store.insertGraphEdge({
            scopeType: ep.scopeType,
            chatId: ep.chatId,
            sourceNodeId,
            relationType: item.candidate.relationType,
            label: item.candidate.label,
            targetNodeId,
            certainty: item.candidate.certainty,
            episodeId: ep.id,
            episodeEndTs: ep.endTs,
            evidenceDay,
            now: referenceNow,
          });
          graphAdded += 1;
          continue;
        }

        const decision = graphDecisionMap.get(index);
        if (!decision || decision.action === 'NOOP') continue;
        const allowedTargets = new Set(item.conflicts.map((c) => c.id));

        if (decision.action === 'ADD') {
          const { sourceNodeId, targetNodeId } = ensureNodes();
          store.insertGraphEdge({
            scopeType: ep.scopeType,
            chatId: ep.chatId,
            sourceNodeId,
            relationType: item.candidate.relationType,
            label: decision.label ?? item.candidate.label,
            targetNodeId,
            certainty: item.candidate.certainty,
            episodeId: ep.id,
            episodeEndTs: ep.endTs,
            evidenceDay,
            now: referenceNow,
          });
          graphAdded += 1;
        } else if (decision.action === 'REINFORCE' && decision.targetId && allowedTargets.has(decision.targetId)) {
          const res = store.reinforceGraphEdge(decision.targetId, ep.id, ep.endTs, evidenceDay, referenceNow);
          if (res.found) {
            graphReinforced += 1;
            if (res.promoted) promoted += 1;
          }
        } else if (decision.action === 'UPDATE' && decision.targetId && allowedTargets.has(decision.targetId)) {
          const { sourceNodeId, targetNodeId } = ensureNodes();
          const res = store.supersedeGraphEdge(decision.targetId, {
            scopeType: ep.scopeType,
            chatId: ep.chatId,
            sourceNodeId,
            relationType: item.candidate.relationType,
            label: decision.label ?? item.candidate.label,
            targetNodeId,
            certainty: item.candidate.certainty,
            episodeId: ep.id,
            episodeEndTs: ep.endTs,
            evidenceDay,
            now: referenceNow,
          });
          if (res.applied) graphUpdated += 1;
        }
      }

      markProcessed.run(ep.id);
      return {
        processed: true,
        llmCalls,
        fastPathAdded,
        resolvedAdded,
        updated,
        reinforced,
        promoted,
        graphAdded,
        graphReinforced,
        graphUpdated,
      };
    });

    return commitTx();
  }

  return {
    processEpisode,
    sweepExpired: store.sweepExpired,
  };
}

export interface PendingSemanticEpisode {
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
}

export function createSemanticBatchSelector(db: Database.Database) {
  const pendingEpisodes = db.prepare<[], PendingSemanticEpisode>(`
    SELECT e.id, e.scope_type AS scopeType, e.chat_id AS chatId
    FROM episodes e
    LEFT JOIN chat_governance g
      ON g.scope = CASE e.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END
     AND g.chat_id = e.chat_id
    WHERE e.deleted = 0
      AND e.semantic_processed = 0
      AND e.salience_score >= 3
      AND coalesce(g.collect_enabled, 1) = 1
    ORDER BY e.end_ts ASC, e.rowid ASC
    LIMIT 16
  `);

  function choose(isReady: (key: string) => boolean): PendingSemanticEpisode | undefined {
    return pendingEpisodes.all().find((row) => isReady(row.id));
  }

  return { choose };
}
