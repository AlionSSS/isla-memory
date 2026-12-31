import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import { defaultRrfK } from '../config/config.js';
import { evidenceOverlap, evidenceTerms, evidenceWeight, foldKey, ftsQuery, validateQuery } from '../common/text.js';
import { defaultTimeZone, formatLocalDate, localDayEndMs, localDayStartMs, parseCalendarDate } from '../common/time-format.js';
import { defaultRerankerCandidateLimit, isRerankerEnabled, rerankCandidates } from './reranker.js';
import { EngineClosedError } from '../common/errors.js';
import { formatSourceLabel } from './profile-recall.js';
import type { VectorTargetType } from '../storage/memory-store.js';
import type { VectorRetrieval, VectorRetrievalRoute } from '../vectors/index.js';
import type {
  AccessContext,
  EpisodeScopeType,
  MemoryCoreConfig,
  MemoryScopeType,
  ReplySource,
  ResolvedBotIdentity,
  SearchMemoryItem,
  SearchMemoryOptions,
  SearchMemoryResult,
  SemanticCategory,
  UserProfileSubCategory,
} from '../types.js';

export const MAX_RETRIEVAL_QUERIES = 10;
const MIN_LIMIT = 1;
const MAX_LIMIT = 15;
const MAX_INTERNAL_LIMIT = 30;
const DEFAULT_LIMIT = 5;
const COOCCURRENCE_BONUS = 0.25;
const DAY_MS = 86_400_000;
/**
 * A vector match must clear `evidenceGate.minVectorCosine` (0.50 by default) to be admitted at all.
 * Dropping the context window in favour of an explicit query requires a clearly stronger anchor,
 * so the two thresholds stay separate: 0.50 = "plausible", 0.55 = "the turn is about this".
 * Calibrated on the gray snapshot: referential filler ("按你说的那样做就行吗？") tops out at 0.00,
 * real questions land at 0.56-0.78.
 */
const ANCHOR_GATE_MIN_COSINE = 0.55;
/**
 * Default share of the query's evidence weight a candidate must cover once `evidenceGate` is set.
 * Weighted coverage replaces the old "two overlapping terms" count so that one real term plus a
 * single-character fragment no longer passes, while short queries stay reachable.
 * Calibrated on the gray snapshot (23 queries): 0.70 lifts P@20 0.759 -> 0.896 with R@20 0.872 -> 0.934.
 */
export const DEFAULT_MIN_LEXICAL_COVERAGE = 0.7;
/**
 * Upper bound on the weight a candidate must cover. Sentence-length keyword lists (the
 * `auto_recall` plan passes whole questions) keep the historical two-point floor instead of
 * demanding near-total overlap, which would starve the reranker pool.
 */
const LEXICAL_WEIGHT_FLOOR = 2;

interface EpisodeCandidateRow {
  readonly rowid: number;
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly endTs: number;
  readonly topic: string;
  readonly summary: string;
  readonly salienceScore: number;
}

interface SemanticCandidateRow {
  readonly rowid: number;
  readonly id: string;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly content: string;
  readonly lastSupportedAt: number;
  readonly validUntil: number | null;
}

interface FusedCandidate {
  readonly key: string;
  readonly targetType: VectorTargetType;
  readonly id: string;
  readonly textForRerank: string;
  readonly timestamp: number;
  readonly salienceScore: number;
  readonly episode?: EpisodeCandidateRow;
  readonly semantic?: SemanticCandidateRow;
  rrfScore: number;
  /** RRF contributed by anchor queries only; this is the score that survives once the gate closes. */
  anchorRrfScore: number;
  /** Best cosine seen from an anchor query; 0 when the candidate was never reached by anchor vectors. */
  anchorBestCosine: number;
  /** Anchor queries that matched this candidate, deduplicated across the FTS and vector channels. */
  readonly anchorKeywords: Set<number>;
  readonly matchedKeywords: Set<number>;
  ftsBestRank?: number;
  ftsRrfScore: number;
  vectorBestRank?: number;
  vectorBestCosine?: number;
  vectorRrfScore: number;
}

export interface DiagnosticRecallBreakdown {
  readonly id: string;
  readonly type: 'episodic' | 'semantic';
  readonly ftsBestRank: number | null;
  readonly ftsRrfScore: number;
  readonly vectorBestRank: number | null;
  readonly vectorBestCosine: number | null;
  readonly vectorRrfScore: number;
  readonly rrfScore: number;
  readonly cooccurrenceBoost: number;
  readonly recencyFactor: number;
  readonly salienceFactor: number;
  readonly stage1Score: number;
  readonly rerankScore: number | null;
  readonly finalScore: number;
  readonly matchedKeywordCount: number;
}

export interface DiagnosticFilteredCandidate {
  readonly id: string;
  readonly type: 'semantic';
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly status: string;
  readonly content: string;
  readonly reason: 'tentative_observation' | 'expired_transient' | 'cross_scope_ungranted' | 'excluded' | 'chat_paused';
}

export interface DiagnosticSearchResult extends SearchMemoryResult {
  readonly diagnostics: {
    readonly retrievalMode: 'hybrid' | 'fts';
    readonly vectorRoute: VectorRetrievalRoute | 'fts_only';
    readonly vectorCandidateCount: number;
    readonly vectorGeneration: number | null;
    readonly annReason: string | null;
    readonly rerankerUsed: boolean;
    readonly anchorGateTriggered: boolean;
    readonly chatReadable: boolean;
    readonly breakdowns: readonly DiagnosticRecallBreakdown[];
    readonly filteredCandidates: readonly DiagnosticFilteredCandidate[];
  };
}

const VALID_MEMORY_TYPES = new Set<'episodic' | 'semantic'>(['episodic', 'semantic']);
const VALID_CATEGORIES = new Set<SemanticCategory>(['user_profile', 'group_context', 'domain_fact']);

function normalizeKeywords(raw: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_RETRIEVAL_QUERIES) {
    throw new TypeError(`keywords must be an array of 1..${MAX_RETRIEVAL_QUERIES} non-empty strings`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    validateQuery(item);
    const trimmed = item.trim();
    if (!trimmed) throw new TypeError('keywords must not contain empty strings');
    const key = foldKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  if (result.length === 0) throw new TypeError('keywords must contain at least one searchable term');
  return result;
}

function normalizeDateRange(
  range: SearchMemoryOptions['dateRange'],
): { readonly startDate?: string; readonly endDate?: string } | undefined {
  if (range === undefined) return undefined;
  if (range === null || typeof range !== 'object' || Array.isArray(range)) {
    throw new TypeError('Invalid dateRange');
  }
  let startDate: string | undefined;
  let endDate: string | undefined;
  if (range.startDate !== undefined) {
    const parsed = parseCalendarDate(range.startDate);
    if (parsed === null) throw new TypeError('Invalid dateRange.startDate (expected YYYY-MM-DD)');
    startDate = parsed;
  }
  if (range.endDate !== undefined) {
    const parsed = parseCalendarDate(range.endDate);
    if (parsed === null) throw new TypeError('Invalid dateRange.endDate (expected YYYY-MM-DD)');
    endDate = parsed;
  }
  if (startDate !== undefined && endDate !== undefined && startDate > endDate) {
    throw new RangeError('dateRange.startDate must not be after dateRange.endDate');
  }
  if (startDate === undefined && endDate === undefined) return undefined;
  return {
    ...(startDate === undefined ? {} : { startDate }),
    ...(endDate === undefined ? {} : { endDate }),
  };
}

function matchesDateRange(
  dateStart: string,
  dateEnd: string,
  range: { readonly startDate?: string; readonly endDate?: string } | undefined,
): boolean {
  if (!range) return true;
  if (range.startDate !== undefined && dateEnd < range.startDate) return false;
  if (range.endDate !== undefined && dateStart > range.endDate) return false;
  return true;
}

export function createMemorySearch(params: {
  readonly db: Database.Database;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly vectorRetrieval: VectorRetrieval;
  readonly getClosingSignal: () => AbortSignal;
  readonly getRerankerEpochSignal: () => AbortSignal;
}) {
  const { db, access, getConfig, vectorRetrieval } = params;

  const incrementSemanticRecall = db.prepare<[string]>(
    'UPDATE semantic_memories SET recall_count = recall_count + 1 WHERE id = ? AND deleted = 0',
  );

  function ftsSearchEpisodes(
    ctx: AccessContext,
    keyword: string,
    depth: number,
    dateRange: { readonly startDate?: string; readonly endDate?: string } | undefined,
    lexicalCoverage: number | undefined,
  ): EpisodeCandidateRow[] {
    const terms = lexicalCoverage === undefined ? undefined : evidenceTerms(keyword, 32);
    const match = terms ? ftsQuery([...terms].join(' ')) : ftsQuery(keyword);
    if (!match) return [];
    const visible = access.episodesWhere(ctx, 'e');
    const predicates = [`episodes_fts MATCH ?`, `(${visible.sql})`];
    const values: (string | number)[] = [match, ...visible.params];
    if (dateRange?.startDate !== undefined) {
      predicates.push('e.event_date_end >= ?');
      values.push(dateRange.startDate);
    }
    if (dateRange?.endDate !== undefined) {
      predicates.push('e.event_date_start <= ?');
      values.push(dateRange.endDate);
    }
    const stmt = db.prepare<(string | number)[], EpisodeCandidateRow>(`
      SELECT e.rowid, e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
        e.event_date_start AS eventDateStart, e.event_date_end AS eventDateEnd,
        e.end_ts AS endTs, e.topic, e.summary, e.salience_score AS salienceScore
      FROM episodes_fts
      JOIN episodes e ON e.rowid = episodes_fts.rowid
      WHERE ${predicates.join(' AND ')}
      ORDER BY -bm25(episodes_fts) DESC, e.end_ts DESC, e.rowid DESC
      ${terms ? '' : 'LIMIT ?'}
    `);
    if (!terms || lexicalCoverage === undefined) return stmt.all(...values, depth);
    const need = Math.min(lexicalCoverage * evidenceWeight(terms), LEXICAL_WEIGHT_FLOOR);
    const rows: EpisodeCandidateRow[] = [];
    for (const row of stmt.iterate(...values)) {
      const overlap = evidenceOverlap(terms, `${row.topic} ${row.summary}`);
      if (overlap >= need && rows.push(row) >= depth) break;
    }
    return rows;
  }

  function ftsSearchSemantics(
    ctx: AccessContext,
    keyword: string,
    depth: number,
    now: number,
    tz: string,
    categories: readonly SemanticCategory[] | undefined,
    dateRange: { readonly startDate?: string; readonly endDate?: string } | undefined,
    lexicalCoverage: number | undefined,
  ): SemanticCandidateRow[] {
    const terms = lexicalCoverage === undefined ? undefined : evidenceTerms(keyword, 32);
    const match = terms ? ftsQuery([...terms].join(' ')) : ftsQuery(keyword);
    if (!match) return [];
    const visible = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const predicates = [`semantic_fts MATCH ?`, `(${visible.sql})`];
    const values: (string | number)[] = [match, ...visible.params];
    if (categories && categories.length > 0) {
      predicates.push(`s.category IN (SELECT value FROM json_each(?))`);
      values.push(JSON.stringify(categories));
    }
    const needJsFilter = terms !== undefined || dateRange !== undefined;
    const stmt = db.prepare<(string | number)[], SemanticCandidateRow>(`
      SELECT s.rowid, s.id, s.scope_type AS scopeType, s.chat_id AS chatId,
        s.category, s.sub_category AS subCategory, s.content,
        s.last_supported_at AS lastSupportedAt, s.valid_until AS validUntil
      FROM semantic_fts
      JOIN semantic_memories s ON s.rowid = semantic_fts.rowid
      WHERE ${predicates.join(' AND ')}
      ORDER BY -bm25(semantic_fts) DESC, s.last_supported_at DESC, s.rowid DESC
      ${needJsFilter ? '' : 'LIMIT ?'}
    `);
    if (!needJsFilter) return stmt.all(...values, depth);
    const gate = terms === undefined || lexicalCoverage === undefined
      ? undefined
      : { terms, need: Math.min(lexicalCoverage * evidenceWeight(terms), LEXICAL_WEIGHT_FLOOR) };
    const rows: SemanticCandidateRow[] = [];
    for (const row of stmt.iterate(...values)) {
      if (dateRange) {
        const day = formatLocalDate(row.lastSupportedAt, tz);
        if (!matchesDateRange(day, day, dateRange)) continue;
      }
      if (gate !== undefined && evidenceOverlap(gate.terms, row.content) < gate.need) continue;
      if (rows.push(row) >= depth) break;
    }
    return rows;
  }

  function hydrateEpisodes(ctx: AccessContext, ids: readonly string[]): Map<string, EpisodeCandidateRow> {
    if (ids.length === 0) return new Map();
    const visible = access.episodesWhere(ctx, 'e');
    const rows = db.prepare<(string | number)[], EpisodeCandidateRow>(`
      SELECT e.rowid, e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
        e.event_date_start AS eventDateStart, e.event_date_end AS eventDateEnd,
        e.end_ts AS endTs, e.topic, e.summary, e.salience_score AS salienceScore
      FROM episodes e
      WHERE (${visible.sql}) AND e.id IN (SELECT value FROM json_each(?))
    `).all(...visible.params, JSON.stringify(ids));
    return new Map(rows.map((row) => [row.id, row]));
  }

  function hydrateSemantics(
    ctx: AccessContext,
    ids: readonly string[],
    now: number,
    categories: readonly SemanticCategory[] | undefined,
  ): Map<string, SemanticCandidateRow> {
    if (ids.length === 0) return new Map();
    const visible = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const predicates = [`(${visible.sql})`, `s.id IN (SELECT value FROM json_each(?))`];
    const values: (string | number)[] = [...visible.params, JSON.stringify(ids)];
    if (categories && categories.length > 0) {
      predicates.push(`s.category IN (SELECT value FROM json_each(?))`);
      values.push(JSON.stringify(categories));
    }
    const rows = db.prepare<(string | number)[], SemanticCandidateRow>(`
      SELECT s.rowid, s.id, s.scope_type AS scopeType, s.chat_id AS chatId,
        s.category, s.sub_category AS subCategory, s.content,
        s.last_supported_at AS lastSupportedAt, s.valid_until AS validUntil
      FROM semantic_memories s
      WHERE ${predicates.join(' AND ')}
    `).all(...values);
    return new Map(rows.map((row) => [row.id, row]));
  }

  function inspectFilteredSemantics(
    ctx: AccessContext,
    keywords: readonly string[],
    now: number,
    categories: readonly SemanticCategory[] | undefined,
    visibleIds: ReadonlySet<string>,
  ): DiagnosticFilteredCandidate[] {
    return access.explainFilteredSemantics(ctx, {
      keywords,
      now,
      ...(categories === undefined ? {} : { categories }),
      visibleIds,
    });
  }

  /** Internal-only controls. Never part of the model tool contract. */
  async function searchMemory(ctx: AccessContext, options: SearchMemoryOptions): Promise<SearchMemoryResult> {
    return searchRanked(ctx, options);
  }

  async function searchRanked(
    ctx: AccessContext,
    options: SearchMemoryOptions,
    controls?: {
      readonly weights?: readonly number[];
      readonly anchors?: readonly number[];
    },
  ): Promise<SearchMemoryResult> {
    const result = await searchRankedInternal(ctx, options, controls, false, false, MAX_INTERNAL_LIMIT);
    return { items: result.items, sources: result.sources };
  }

  async function diagnosticSearch(
    ctx: AccessContext,
    options: SearchMemoryOptions & { readonly inspectFiltered?: boolean },
  ): Promise<DiagnosticSearchResult> {
    return searchRankedInternal(ctx, options, undefined, true, options.inspectFiltered !== false);
  }

  async function searchRankedInternal(
    ctx: AccessContext,
    options: SearchMemoryOptions,
    controls?: {
      /** One positive weight per normalized keyword; omitted entries default to 1. */
      readonly weights?: readonly number[];
      /**
       * Query indexes that must drive the answer (current sentence, quote, @mention). When one of
       * them lands a strong vector match, candidates reached only through the other queries are
       * dropped, so a context window full of small talk cannot outvote the actual question.
       */
      readonly anchors?: readonly number[];
    },
    diagnostic = false,
    inspectFiltered = false,
    maxLimit = MAX_LIMIT,
  ): Promise<DiagnosticSearchResult> {
    access.authorize(ctx, 'read_memory');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Invalid searchMemory options');
    }
    const keywords = normalizeKeywords(options.keywords);
    const weights = controls?.weights;
    if (
      weights !== undefined
      && (!Array.isArray(weights) || weights.length !== keywords.length
        || weights.some((item) => typeof item !== 'number' || !Number.isFinite(item) || item <= 0 || item > 2))
    ) {
      throw new TypeError('Invalid query weights');
    }
    const weightAt = (index: number) => weights?.[index] ?? 1;
    const anchorIndexes = new Set(controls?.anchors ?? []);
    const memoryTypes = options.memoryTypes ?? ['episodic', 'semantic'];
    if (
      !Array.isArray(memoryTypes) || memoryTypes.length === 0
      || memoryTypes.some((t) => !VALID_MEMORY_TYPES.has(t))
    ) {
      throw new TypeError('memoryTypes must be a non-empty subset of ["episodic", "semantic"]');
    }
    const categories = options.categories;
    if (
      categories !== undefined
      && (!Array.isArray(categories) || categories.length === 0 || categories.some((c) => !VALID_CATEGORIES.has(c)))
    ) {
      throw new TypeError('Invalid categories filter');
    }
    const dateRange = normalizeDateRange(options.dateRange);
    const limit = options.limit ?? DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < MIN_LIMIT || limit > maxLimit) {
      throw new RangeError(`limit must be an integer between ${MIN_LIMIT} and ${maxLimit}`);
    }
    const retrievalMode = options.retrievalMode ?? 'hybrid';
    if (retrievalMode !== 'hybrid' && retrievalMode !== 'fts') {
      throw new TypeError('retrievalMode must be "hybrid" or "fts"');
    }
    const minVectorCosine = options.evidenceGate?.minVectorCosine;
    if (
      options.evidenceGate !== undefined
      && (typeof minVectorCosine !== 'number' || !Number.isFinite(minVectorCosine) || minVectorCosine <= 0 || minVectorCosine > 1)
    ) {
      throw new RangeError('minVectorCosine must be greater than 0 and at most 1');
    }
    const minLexicalCoverage = options.evidenceGate === undefined
      ? undefined
      : options.evidenceGate.minLexicalCoverage ?? DEFAULT_MIN_LEXICAL_COVERAGE;
    if (
      minLexicalCoverage !== undefined
      && (typeof minLexicalCoverage !== 'number' || !Number.isFinite(minLexicalCoverage) || minLexicalCoverage <= 0 || minLexicalCoverage > 1)
    ) {
      throw new RangeError('minLexicalCoverage must be greater than 0 and at most 1');
    }

    const signal = options.signal;
    signal?.throwIfAborted();

    if (!access.isChatReadable(ctx)) {
      return {
        items: [],
        sources: [],
        diagnostics: {
          retrievalMode,
          vectorRoute: retrievalMode === 'fts' ? 'fts_only' : 'empty',
          vectorCandidateCount: 0,
          vectorGeneration: null,
          annReason: null,
          rerankerUsed: false,
          anchorGateTriggered: false,
          chatReadable: false,
          breakdowns: [],
          filteredCandidates: [],
        },
      };
    }

    const includeEpisodic = memoryTypes.includes('episodic');
    const includeSemantic = memoryTypes.includes('semantic');
    const targetTypes: VectorTargetType[] = [
      ...(includeEpisodic ? ['episode' as const] : []),
      ...(includeSemantic ? ['semantic' as const] : []),
    ];

    const config = getConfig();
    const tz = config.timeZone ?? defaultTimeZone;
    const rrfK = config.retrieval?.rrfK ?? defaultRrfK;
    const rerankerConfig = config.reranker;
    const activeReranker = isRerankerEnabled(rerankerConfig) ? rerankerConfig : undefined;
    const stage1Limit = activeReranker
      ? Math.max(limit, activeReranker.candidateLimit ?? defaultRerankerCandidateLimit)
      : limit;
    const perQueryDepth = Math.max(stage1Limit * 2, 15);

    const now = Date.now();
    const semanticTimestampRange = dateRange
      ? {
          ...(dateRange.startDate === undefined ? {} : { minTs: localDayStartMs(dateRange.startDate, tz) }),
          ...(dateRange.endDate === undefined ? {} : { maxTs: localDayEndMs(dateRange.endDate, tz) }),
        }
      : undefined;
    const vectorFilters = {
      ...(categories === undefined ? {} : { categories }),
      ...(dateRange === undefined ? {} : { episodeDateRange: dateRange }),
      ...(semanticTimestampRange === undefined ? {} : { semanticTimestampRange }),
    };

    const closingSignal = params.getClosingSignal();
    const retrievalSignal = signal ? AbortSignal.any([signal, closingSignal]) : closingSignal;
    const vectorDiag = retrievalMode === 'hybrid'
      ? await vectorRetrieval.searchWithDiagnostics(ctx, keywords, {
          targetTypes,
          depth: perQueryDepth,
          now,
          excludeExpired: true,
          filters: vectorFilters,
          ...(minVectorCosine === undefined ? {} : { minCosine: minVectorCosine }),
          signal: retrievalSignal,
        })
      : undefined;
    const perKeywordHits = vectorDiag?.hits ?? [];
    signal?.throwIfAborted();
    if (closingSignal.aborted) throw new EngineClosedError();

    // 1. Collect FTS5 + Vector candidate lists per keyword.
    const fused = new Map<string, FusedCandidate>();

    const addEpisode = (
      row: EpisodeCandidateRow,
      kwIndex: number,
      rankIndex: number,
      weight: number,
      channel: 'fts' | 'vector',
      anchor = false,
      anchorCosine = 0,
      vectorCosine?: number,
    ) => {
      const key = `episode:${row.id}`;
      const delta = weight / (rrfK + 1 + rankIndex);
      const prior = fused.get(key);
      if (prior) {
        prior.rrfScore += delta;
        prior.matchedKeywords.add(kwIndex);
        if (channel === 'fts') {
          prior.ftsRrfScore += delta;
          if (prior.ftsBestRank === undefined || rankIndex + 1 < prior.ftsBestRank) {
            prior.ftsBestRank = rankIndex + 1;
          }
        } else {
          prior.vectorRrfScore += delta;
          if (prior.vectorBestRank === undefined || rankIndex + 1 < prior.vectorBestRank) {
            prior.vectorBestRank = rankIndex + 1;
          }
          if (vectorCosine !== undefined && (prior.vectorBestCosine === undefined || vectorCosine > prior.vectorBestCosine)) {
            prior.vectorBestCosine = vectorCosine;
          }
        }
        if (anchor) {
          prior.anchorRrfScore += delta;
          prior.anchorKeywords.add(kwIndex);
        }
        if (anchorCosine > prior.anchorBestCosine) prior.anchorBestCosine = anchorCosine;
      } else {
        fused.set(key, {
          key,
          targetType: 'episode',
          id: row.id,
          textForRerank: `${row.topic}：${row.summary}`,
          timestamp: row.endTs,
          salienceScore: row.salienceScore,
          episode: row,
          rrfScore: delta,
          anchorRrfScore: anchor ? delta : 0,
          anchorBestCosine: anchorCosine,
          anchorKeywords: new Set(anchor ? [kwIndex] : []),
          matchedKeywords: new Set([kwIndex]),
          ftsRrfScore: channel === 'fts' ? delta : 0,
          ...(channel === 'fts' ? { ftsBestRank: rankIndex + 1 } : {}),
          vectorRrfScore: channel === 'vector' ? delta : 0,
          ...(channel === 'vector' ? { vectorBestRank: rankIndex + 1 } : {}),
          ...(channel === 'vector' && vectorCosine !== undefined ? { vectorBestCosine: vectorCosine } : {}),
        });
      }
    };

    const addSemantic = (
      row: SemanticCandidateRow,
      kwIndex: number,
      rankIndex: number,
      weight: number,
      channel: 'fts' | 'vector',
      anchor = false,
      anchorCosine = 0,
      vectorCosine?: number,
    ) => {
      const key = `semantic:${row.id}`;
      const delta = weight / (rrfK + 1 + rankIndex);
      const prior = fused.get(key);
      if (prior) {
        prior.rrfScore += delta;
        prior.matchedKeywords.add(kwIndex);
        if (channel === 'fts') {
          prior.ftsRrfScore += delta;
          if (prior.ftsBestRank === undefined || rankIndex + 1 < prior.ftsBestRank) {
            prior.ftsBestRank = rankIndex + 1;
          }
        } else {
          prior.vectorRrfScore += delta;
          if (prior.vectorBestRank === undefined || rankIndex + 1 < prior.vectorBestRank) {
            prior.vectorBestRank = rankIndex + 1;
          }
          if (vectorCosine !== undefined && (prior.vectorBestCosine === undefined || vectorCosine > prior.vectorBestCosine)) {
            prior.vectorBestCosine = vectorCosine;
          }
        }
        if (anchor) {
          prior.anchorRrfScore += delta;
          prior.anchorKeywords.add(kwIndex);
        }
        if (anchorCosine > prior.anchorBestCosine) prior.anchorBestCosine = anchorCosine;
      } else {
        fused.set(key, {
          key,
          targetType: 'semantic',
          id: row.id,
          textForRerank: row.content,
          timestamp: row.lastSupportedAt,
          salienceScore: 3,
          semantic: row,
          rrfScore: delta,
          anchorRrfScore: anchor ? delta : 0,
          anchorBestCosine: anchorCosine,
          anchorKeywords: new Set(anchor ? [kwIndex] : []),
          matchedKeywords: new Set([kwIndex]),
          ftsRrfScore: channel === 'fts' ? delta : 0,
          ...(channel === 'fts' ? { ftsBestRank: rankIndex + 1 } : {}),
          vectorRrfScore: channel === 'vector' ? delta : 0,
          ...(channel === 'vector' ? { vectorBestRank: rankIndex + 1 } : {}),
          ...(channel === 'vector' && vectorCosine !== undefined ? { vectorBestCosine: vectorCosine } : {}),
        });
      }
    };

    for (const [kwIndex, keyword] of keywords.entries()) {
      const weight = weightAt(kwIndex);
      const isAnchor = anchorIndexes.has(kwIndex);
      if (includeEpisodic) {
        const epRows = ftsSearchEpisodes(ctx, keyword, perQueryDepth, dateRange, minLexicalCoverage);
        epRows.forEach((row, rankIndex) => addEpisode(row, kwIndex, rankIndex, weight, 'fts', isAnchor));
      }
      if (includeSemantic) {
        const semRows = ftsSearchSemantics(ctx, keyword, perQueryDepth, now, tz, categories, dateRange, minLexicalCoverage);
        semRows.forEach((row, rankIndex) => addSemantic(row, kwIndex, rankIndex, weight, 'fts', isAnchor));
      }
    }

    if (perKeywordHits.length > 0) {
      const epIds = new Set<string>();
      const semIds = new Set<string>();
      for (const hits of perKeywordHits) {
        for (const hit of hits) {
          if (hit.targetType === 'episode') epIds.add(hit.targetId);
          else semIds.add(hit.targetId);
        }
      }

      const hydratedEpisodes = hydrateEpisodes(ctx, [...epIds]);
      const hydratedSemantics = hydrateSemantics(ctx, [...semIds], now, categories);

      perKeywordHits.forEach((hits, kwIndex) => {
        const isAnchor = anchorIndexes.has(kwIndex);
        let epRank = 0;
        let semRank = 0;
        for (const hit of hits) {
          const anchorCosine = isAnchor ? hit.score : 0;
          if (hit.targetType === 'episode') {
            const row = hydratedEpisodes.get(hit.targetId);
            if (!row || !matchesDateRange(row.eventDateStart, row.eventDateEnd, dateRange)) continue;
            addEpisode(row, kwIndex, epRank++, weightAt(kwIndex), 'vector', isAnchor, anchorCosine, hit.score);
          } else {
            const row = hydratedSemantics.get(hit.targetId);
            if (!row) continue;
            if (dateRange) {
              const day = formatLocalDate(row.lastSupportedAt, tz);
              if (!matchesDateRange(day, day, dateRange)) continue;
            }
            addSemantic(row, kwIndex, semRank++, weightAt(kwIndex), 'vector', isAnchor, anchorCosine, hit.score);
          }
        }
      });
    }

    // 2. Final Stage-1 score: RRF * multi-keyword co-occurrence boost * gentle recency & salience.
    const scored = [...fused.values()].map((candidate) => {
      const ageDays = Math.max(0, (now - candidate.timestamp) / DAY_MS);
      const recency = 0.9 + 0.1 * Math.exp(-0.01 * ageDays);
      const salience = candidate.targetType === 'episode'
        ? 0.95 + 0.025 * (candidate.salienceScore - 1)
        : 1;
      const cooccurrenceBoost = 1 + COOCCURRENCE_BONUS * Math.max(0, candidate.matchedKeywords.size - 1);
      const anchorCooccurrence = 1 + COOCCURRENCE_BONUS * Math.max(0, candidate.anchorKeywords.size - 1);
      const stage1Score = candidate.rrfScore * cooccurrenceBoost * recency * salience;
      return {
        candidate,
        score: stage1Score,
        stage1Score,
        cooccurrenceBoost,
        recency,
        salience,
        rerankScore: undefined as number | undefined,
        anchorScore: candidate.anchorRrfScore * anchorCooccurrence * recency * salience,
      };
    }).sort((a, b) => b.score - a.score || b.candidate.timestamp - a.candidate.timestamp || a.candidate.id.localeCompare(b.candidate.id));

    let ranked = scored;
    let anchorGateTriggered = false;
    if (anchorIndexes.size > 0) {
      const anchored = scored.filter((entry) => entry.candidate.anchorKeywords.size > 0);
      if (anchored.some((entry) => entry.candidate.anchorBestCosine >= ANCHOR_GATE_MIN_COSINE)) {
        anchorGateTriggered = true;
        ranked = anchored
          .map((entry) => ({ ...entry, score: entry.anchorScore, stage1Score: entry.anchorScore }))
          .sort((a, b) => b.score - a.score || b.candidate.timestamp - a.candidate.timestamp || a.candidate.id.localeCompare(b.candidate.id));
      }
    }

    let selected = ranked.slice(0, stage1Limit);
    let rerankerUsed = false;

    // 3. Optional Reranker (fail-closed per ADR-0005).
    if (activeReranker && selected.length > 0) {
      const rerankScores = await rerankCandidates(activeReranker, {
        queries: keywords,
        candidates: selected.map(({ candidate, score }) => ({
          id: candidate.key,
          content: candidate.textForRerank,
          baseScore: score,
        })),
        topK: limit,
      }, {
        engineClosing: params.getClosingSignal(),
        rerankerEpoch: params.getRerankerEpochSignal(),
        ...(signal ? { caller: signal } : {}),
      });
      signal?.throwIfAborted();
      if (params.getClosingSignal().aborted) throw new EngineClosedError();
      if (rerankScores) {
        rerankerUsed = true;
        selected = selected
          .map((entry, idx) => ({ ...entry, idx, rerankScore: rerankScores.get(entry.candidate.key) }))
          .sort((a, b) => {
            const aHas = a.rerankScore !== undefined;
            const bHas = b.rerankScore !== undefined;
            if (aHas !== bHas) return Number(bHas) - Number(aHas);
            if (aHas && bHas && a.rerankScore !== b.rerankScore) return b.rerankScore! - a.rerankScore!;
            return a.idx - b.idx;
          })
          .map((entry) => ({ ...entry, score: entry.rerankScore ?? entry.score }));
      }
      if (!access.isChatReadable(ctx)) {
        return {
          items: [],
          sources: [],
          diagnostics: {
            retrievalMode,
            vectorRoute: retrievalMode === 'fts' ? 'fts_only' : (vectorDiag?.route ?? 'empty'),
            vectorCandidateCount: vectorDiag?.candidateCount ?? 0,
            vectorGeneration: vectorDiag?.generation ?? null,
            annReason: vectorDiag?.annReason ?? null,
            rerankerUsed,
            anchorGateTriggered,
            chatReadable: false,
            breakdowns: [],
            filteredCandidates: [],
          },
        };
      }
      const liveEpisodes = hydrateEpisodes(
        ctx,
        selected.filter((e) => e.candidate.targetType === 'episode').map((e) => e.candidate.id),
      );
      const liveSemantics = hydrateSemantics(
        ctx,
        selected.filter((e) => e.candidate.targetType === 'semantic').map((e) => e.candidate.id),
        Date.now(),
        categories,
      );
      selected = selected.flatMap((entry): typeof selected => {
        const { candidate } = entry;
        if (candidate.targetType === 'episode') {
          const fresh = liveEpisodes.get(candidate.id);
          if (!fresh || !matchesDateRange(fresh.eventDateStart, fresh.eventDateEnd, dateRange)) return [];
          return [{ ...entry, candidate: { ...candidate, episode: fresh } }];
        }
        const fresh = liveSemantics.get(candidate.id);
        if (!fresh) return [];
        if (dateRange) {
          const day = formatLocalDate(fresh.lastSupportedAt, tz);
          if (!matchesDateRange(day, day, dateRange)) return [];
        }
        return [{ ...entry, candidate: { ...candidate, semantic: fresh } }];
      });
    }

    const finalTop = selected.slice(0, limit);
    const items: SearchMemoryItem[] = [];
    const sources: ReplySource[] = [];
    const breakdowns: DiagnosticRecallBreakdown[] = [];
    const visibleSemanticIds = new Set<string>();

    const touchRecall = db.transaction((ids: readonly string[]) => {
      for (const semId of ids) incrementSemanticRecall.run(semId);
    });
    const touchedSemanticIds: string[] = [];

    for (const entry of finalTop) {
      const { candidate, score } = entry;
      if (candidate.targetType === 'episode' && candidate.episode) {
        const ep = candidate.episode;
        items.push({
          id: ep.id,
          type: 'episodic',
          date: ep.eventDateStart,
          ...(ep.eventDateEnd !== ep.eventDateStart ? { dateEnd: ep.eventDateEnd } : {}),
          source: formatSourceLabel(ctx, ep.scopeType, ep.chatId),
          topic: ep.topic,
          content: ep.summary,
          score,
        });
        sources.push({ kind: 'episode', id: ep.id });
      } else if (candidate.targetType === 'semantic' && candidate.semantic) {
        const sem = candidate.semantic;
        visibleSemanticIds.add(sem.id);
        touchedSemanticIds.push(sem.id);
        items.push({
          id: sem.id,
          type: 'semantic',
          category: sem.category,
          ...(sem.subCategory !== null ? { subCategory: sem.subCategory } : {}),
          updated: formatLocalDate(sem.lastSupportedAt, tz),
          source: formatSourceLabel(ctx, sem.scopeType, sem.chatId),
          content: sem.content,
          score,
        });
        sources.push({ kind: 'semantic', id: sem.id });
      }
      if (diagnostic) {
        breakdowns.push({
          id: candidate.id,
          type: candidate.targetType === 'episode' ? 'episodic' : 'semantic',
          ftsBestRank: candidate.ftsBestRank ?? null,
          ftsRrfScore: candidate.ftsRrfScore,
          vectorBestRank: candidate.vectorBestRank ?? null,
          vectorBestCosine: candidate.vectorBestCosine ?? null,
          vectorRrfScore: candidate.vectorRrfScore,
          rrfScore: candidate.rrfScore,
          cooccurrenceBoost: entry.cooccurrenceBoost,
          recencyFactor: entry.recency,
          salienceFactor: entry.salience,
          stage1Score: entry.stage1Score,
          rerankScore: entry.rerankScore ?? null,
          finalScore: score,
          matchedKeywordCount: candidate.matchedKeywords.size,
        });
      }
    }

    if (!diagnostic && touchedSemanticIds.length > 0) touchRecall(touchedSemanticIds);

    const filteredCandidates = diagnostic && inspectFiltered && includeSemantic
      ? inspectFilteredSemantics(ctx, keywords, now, categories, visibleSemanticIds)
      : [];

    return {
      items,
      sources,
      diagnostics: {
        retrievalMode,
        vectorRoute: retrievalMode === 'fts' ? 'fts_only' : (vectorDiag?.route ?? 'empty'),
        vectorCandidateCount: vectorDiag?.candidateCount ?? 0,
        vectorGeneration: vectorDiag?.generation ?? null,
        annReason: vectorDiag?.annReason ?? null,
        rerankerUsed,
        anchorGateTriggered,
        chatReadable: true,
        breakdowns,
        filteredCandidates,
      },
    };
  }

  return { searchMemory, searchRanked, diagnosticSearch };
}
