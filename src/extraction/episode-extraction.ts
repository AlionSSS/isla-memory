import type Database from 'better-sqlite3';
import { withAbort } from '../common/async.js';
import { defaultTimeZone, formatLocalDate, parseCalendarDate } from '../common/time-format.js';
import { extractionDefaults, extractionImageDefaults } from '../config/config.js';
import { invokeModel } from '../llm/model.js';
import { createReplyLookup, renderCompactJsonl } from '../protocol/jsonl.js';
import type { JsonlInputRow, ReplyLookup } from '../protocol/jsonl.js';
import { createMemoryStore } from '../storage/memory-store.js';
import type { MemoryStore } from '../storage/memory-store.js';
import { rawColumns } from '../storage/raw-rows.js';
import type { RawRow } from '../storage/raw-rows.js';
import type {
  EpisodeScopeType, ExtractionImageConfig, ExtractionTriggers, ExtractorConfig,
  ExtractorImage, ExtractorMediaType, MemoryCoreConfig, Scope,
} from '../types.js';
import { makeEpisodeRequest, parseEpisodeExtraction } from './episode-model.js';
import type { EpisodeDraft } from './episode-model.js';

export type { EpisodeDraft };

export interface EpisodeCursor {
  readonly scope: Scope;
  readonly chatId: string;
  readonly lastRowid: number;
  readonly lastExtractAt: number;
  readonly epoch: number;
}

export interface EpisodeBatch {
  readonly cursor: EpisodeCursor;
  readonly newRows: readonly RawRow[];
  readonly overlap: readonly RawRow[];
}

export interface WindowPolicy {
  readonly msgThreshold: number;
  readonly idleTimeoutMs: number;
  readonly maxBatchMessages: number;
  readonly overlapMessages: number;
  readonly cooldownMs: number;
  readonly recallGracePeriodMs: number;
}

export interface HistoricalSlice {
  readonly newRows: readonly RawRow[];
  readonly overlap: readonly RawRow[];
}

export interface ExtractEpisodeOptions {
  readonly model: Exclude<ExtractorConfig, { mode: 'disabled' }>;
  readonly timeZone?: string | undefined;
  readonly signal: AbortSignal;
  readonly extractionImages?: ExtractionImageConfig | undefined;
  readonly lookupReply?: ReplyLookup | undefined;
  readonly botSelfId?: string | undefined;
  readonly botName?: string | undefined;
  /** Optional shared quota check right before the LLM call (returns false to skip). */
  readonly takeBudget?: (() => boolean) | undefined;
}

export interface CommitEpisodeOptions {
  readonly timeZone?: string;
  readonly now?: number;
  readonly lookupReply?: ReplyLookup;
  /** Skip optimistic concurrency checks (used by single-writer offline backfill). */
  readonly skipConcurrencyCheck?: boolean;
}

export interface CommitEpisodeStats {
  readonly committed: boolean;
  readonly persistedIds: readonly string[];
  readonly lowSalienceCount: number;
  readonly highSalienceCount: number;
  readonly droppedCount: number;
}

export interface EpisodeProcessor {
  extractBatch(batch: EpisodeBatch, options: ExtractEpisodeOptions): Promise<EpisodeDraft[] | undefined>;
  commitBatch(batch: EpisodeBatch, drafts: readonly EpisodeDraft[], options?: CommitEpisodeOptions): CommitEpisodeStats;
}

/** Resolves the differentiated Stage 1 windowing policy for DM (`private`) vs Group (`group`). */
export function resolveWindowPolicy(scope: Scope, triggers?: ExtractionTriggers): WindowPolicy {
  const merged = { ...extractionDefaults, ...triggers };
  if (scope === 'group') {
    return {
      msgThreshold: merged.groupMsgThreshold,
      idleTimeoutMs: merged.groupIdleTimeoutMs,
      maxBatchMessages: merged.groupMaxBatchMessages,
      overlapMessages: merged.extractOverlapMessages,
      cooldownMs: merged.minGroupExtractCooldownMs,
      recallGracePeriodMs: merged.recallGracePeriodMs,
    };
  }
  return {
    msgThreshold: merged.privateTurnThreshold,
    idleTimeoutMs: merged.privateIdleTimeoutMs,
    maxBatchMessages: merged.privateMaxBatchMessages,
    overlapMessages: merged.extractOverlapMessages,
    cooldownMs: 0,
    recallGracePeriodMs: merged.recallGracePeriodMs,
  };
}

/**
 * Pure historical-timestamp slicer for offline backfill (`scripts/rebuild-memory.mjs`).
 * Never reads `Date.now()`: splits strictly by adjacent message timestamp gaps (`idleTimeoutMs`)
 * or batch size ceilings (`msgThreshold` / `maxBatchMessages`), carrying the tail `overlapMessages`
 * of the preceding slice as read-only overlap context.
 */
export function sliceHistoricalRows<T extends { readonly timestamp: number }>(
  rows: readonly T[],
  policy: Pick<WindowPolicy, 'msgThreshold' | 'idleTimeoutMs' | 'maxBatchMessages' | 'overlapMessages'>,
): { readonly newRows: readonly T[]; readonly overlap: readonly T[] }[] {
  if (rows.length === 0) return [];
  const slices: { readonly newRows: readonly T[]; readonly overlap: readonly T[] }[] = [];
  const maxSize = Math.max(1, Math.min(policy.msgThreshold, policy.maxBatchMessages));
  let start = 0;

  while (start < rows.length) {
    let end = start + 1;
    while (end < rows.length && end - start < maxSize) {
      const gap = rows[end]!.timestamp - rows[end - 1]!.timestamp;
      if (gap >= policy.idleTimeoutMs) break;
      end += 1;
    }
    const overlapStart = Math.max(0, start - policy.overlapMessages);
    slices.push({
      overlap: policy.overlapMessages > 0 ? rows.slice(overlapStart, start) : [],
      newRows: rows.slice(start, end),
    });
    start = end;
  }

  return slices;
}

function toEpisodeScope(scope: Scope): EpisodeScopeType {
  return scope === 'private' ? 'dm' : 'group';
}

function toJsonlRow(row: RawRow, isContext: boolean): JsonlInputRow {
  return {
    rowid: row.rowid,
    messageId: row.messageId,
    scope: row.scope,
    chatId: row.chatId,
    userId: row.userId,
    displayName: row.displayName,
    content: row.content,
    isSelf: row.isSelf === 1,
    timestamp: row.timestamp,
    senderRole: row.senderRole ?? null,
    replyToId: row.replyToId ?? null,
    eventType: row.eventType ?? 'msg',
    noticeEvent: row.noticeEvent ?? null,
    isContext,
  };
}

/**
 * Validates cited sourceMessageIds against the batch dependency set, tolerating a dropped
 * leading '-' on negative OneBot int32 message IDs when the negated ID is present in the batch.
 */
function resolveSourceMessageIds(
  sourceMessageIds: readonly string[],
  knownIds: { has(id: string): boolean },
): string[] {
  const resolvedIds: string[] = [];
  const seen = new Set<string>();
  for (const messageId of sourceMessageIds) {
    let resolved = messageId;
    if (!knownIds.has(resolved)) {
      const neg = !resolved.startsWith('-') ? `-${resolved}` : '';
      if (neg && knownIds.has(neg)) {
        resolved = neg;
      } else {
        throw new Error(`Episode extractor cited unknown messageId: ${messageId}`);
      }
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      resolvedIds.push(resolved);
    }
  }
  return resolvedIds;
}

function resolveDateRange(
  draft: EpisodeDraft,
  startTs: number,
  endTs: number,
  timeZone: string,
): { start: string; end: string } {
  const defaultStart = formatLocalDate(startTs, timeZone);
  const defaultEnd = formatLocalDate(endTs, timeZone);
  const parsedStart = parseCalendarDate(draft.eventDateStart);
  const parsedEnd = parseCalendarDate(draft.eventDateEnd);

  let start = parsedStart ?? defaultStart;
  let end = parsedEnd ?? (parsedStart !== null ? parsedStart : defaultEnd);
  if (start > end) {
    const tmp = start;
    start = end;
    end = tmp;
  }
  return { start, end };
}

function collectGroundedParticipants(
  draft: EpisodeDraft,
  sourceRows: readonly RawRow[],
  dependencies: readonly RawRow[],
  lookupReply: ReplyLookup,
): string[] {
  const knownReplyUserIds = new Set<string>();
  const byMsgId = new Map<string, RawRow>();
  for (const row of dependencies) {
    byMsgId.set(row.messageId, row);
  }
  for (const row of dependencies) {
    if (!row.replyToId) continue;
    const local = byMsgId.get(row.replyToId);
    if (local) {
      if (local.userId) knownReplyUserIds.add(local.userId);
    } else {
      const external = lookupReply(row.scope, row.chatId, row.replyToId);
      if (external?.userId) knownReplyUserIds.add(external.userId);
    }
  }

  const grounded = new Set<string>();
  // Include every speaker/actor from the cited source messages (including bot itself when it participates).
  for (const row of sourceRows) {
    if (row.userId) grounded.add(row.userId);
  }
  // Keep model-listed participants when grounded in batch speakers, mentions, or reply targets.
  for (const userId of draft.participantIds) {
    if (!userId) continue;
    const evidenced = knownReplyUserIds.has(userId) || dependencies.some(
      (row) => row.userId === userId || row.content.includes(userId),
    );
    if (evidenced) grounded.add(userId);
  }
  return [...grounded];
}

/**
 * Reusable Stage 1 processor shared by the online worker and offline backfill (`scripts/rebuild-memory.mjs`).
 * Exposes `extractBatch` + `commitBatch` separately so offline backfill can pipeline concurrent LLM calls
 * while committing slices strictly in cursor order.
 */
export function createEpisodeProcessor(db: Database.Database, sharedStore?: MemoryStore): EpisodeProcessor {
  const store = sharedStore ?? createMemoryStore(db);
  const batchImages = db.prepare<[string], {
    rawRowid: number;
    messageId: string;
    mediaType: ExtractorMediaType;
    sha256: string;
    data: Buffer;
  }>(`
    SELECT i.raw_rowid AS rawRowid, r.message_id AS messageId, i.media_type AS mediaType, i.sha256, i.data
    FROM raw_images i
    JOIN raw_episodes r ON r.rowid = i.raw_rowid
    WHERE i.raw_rowid IN (SELECT value FROM json_each(?))
    ORDER BY i.raw_rowid, i.ordinal
  `);
  const getState = db.prepare<[Scope, string], { rowid: number; epoch: number; enabled: number }>(`
    SELECT c.last_extracted_rowid AS rowid, coalesce(g.governance_epoch, 0) AS epoch,
      coalesce(g.collect_enabled, 1) AS enabled
    FROM extraction_cursors c
    LEFT JOIN chat_governance g USING (scope, chat_id)
    WHERE c.scope = ? AND c.chat_id = ?
  `);
  const countReady = db.prepare<[Scope, string, string], number>(`
    SELECT count(*) FROM raw_episodes r
    WHERE r.scope = ? AND r.chat_id = ? AND r.recalled = 0
      AND r.rowid IN (SELECT value FROM json_each(?))
  `).pluck();
  const isForgotten = db.prepare(`
    SELECT 1 FROM forget_tombstones t
    WHERE t.scope = @scope AND t.chat_id = @chatId
      AND (t.target_user_id IS NULL OR t.target_user_id = @userId)
      AND (t.through_rowid >= @rowid OR t.created_at >= @timestamp)
      AND contains_keyword(@content, t.keyword)
    LIMIT 1
  `);
  const advanceCursor = db.prepare<[number, number, number, number, Scope, string]>(`
    UPDATE extraction_cursors
    SET last_extracted_rowid = ?, last_extract_at = ?, skipped_count = skipped_count + ?, updated_at = ?
    WHERE scope = ? AND chat_id = ?
  `);
  const ensureCursor = db.prepare<[Scope, string, number]>(`
    INSERT INTO extraction_cursors(scope, chat_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(scope, chat_id) DO NOTHING
  `);
  const defaultReplyLookup = createReplyLookup(db);

  function loadBatchImages(
    batch: EpisodeBatch,
    imageConfig?: ExtractionImageConfig,
  ): { images: ExtractorImage[]; imageCounts: Map<number, number> } {
    const limits = { ...extractionImageDefaults, ...imageConfig };
    const imageCounts = new Map<number, number>();
    if (!limits.enabled || limits.maxPerBatch <= 0) return { images: [], imageCounts };
    const rowids = [...batch.overlap, ...batch.newRows].map(({ rowid }) => rowid);
    if (rowids.length === 0) return { images: [], imageCounts };
    const selected = batchImages.all(JSON.stringify(rowids)).slice(-limits.maxPerBatch);
    const images: ExtractorImage[] = [];
    for (const row of selected) {
      imageCounts.set(row.rawRowid, (imageCounts.get(row.rawRowid) ?? 0) + 1);
      images.push({
        messageId: row.messageId,
        mediaType: row.mediaType,
        sha256: row.sha256,
        data: row.data,
      });
    }
    return { images, imageCounts };
  }

  async function extractBatch(
    batch: EpisodeBatch,
    options: ExtractEpisodeOptions,
  ): Promise<EpisodeDraft[] | undefined> {
    const timeZone = options.timeZone ?? defaultTimeZone;
    const lookupReply = options.lookupReply ?? defaultReplyLookup;
    const { images, imageCounts } = loadBatchImages(batch, options.extractionImages);
    const jsonlRows: JsonlInputRow[] = [
      ...batch.overlap.map((row) => toJsonlRow(row, true)),
      ...batch.newRows.map((row) => toJsonlRow(row, false)),
    ];
    const jsonl = renderCompactJsonl(jsonlRows, {
      timeZone,
      imageCounts,
      lookupReply,
    });
    const request = makeEpisodeRequest({
      scope: batch.cursor.scope,
      jsonl,
      timeZone,
      signal: options.signal,
      images,
      botSelfId: options.botSelfId,
      botName: options.botName,
    });
    if (options.takeBudget && !options.takeBudget()) return undefined;
    const completion = await withAbort(invokeModel(options.model, request), options.signal);
    if (options.signal.aborted) return undefined;
    const parsed = parseEpisodeExtraction(completion);
    const depIds = new Set<string>();
    for (const row of batch.overlap) depIds.add(row.messageId);
    for (const row of batch.newRows) depIds.add(row.messageId);
    return parsed.map((draft) => ({
      ...draft,
      sourceMessageIds: resolveSourceMessageIds(draft.sourceMessageIds, depIds),
    }));
  }

  const commitTx = db.transaction((
    batch: EpisodeBatch,
    drafts: readonly EpisodeDraft[],
    options: CommitEpisodeOptions,
  ): CommitEpisodeStats => {
    const { scope, chatId, lastRowid, epoch } = batch.cursor;
    const dependencies = [...batch.overlap, ...batch.newRows];
    if (batch.newRows.length === 0) {
      return { committed: false, persistedIds: [], lowSalienceCount: 0, highSalienceCount: 0, droppedCount: 0 };
    }
    if (!options.skipConcurrencyCheck) {
      const state = getState.get(scope, chatId);
      if (
        !state?.enabled ||
        state.rowid !== lastRowid ||
        state.epoch !== epoch ||
        countReady.get(scope, chatId, JSON.stringify(dependencies.map((row) => row.rowid))) !== dependencies.length
      ) {
        return { committed: false, persistedIds: [], lowSalienceCount: 0, highSalienceCount: 0, droppedCount: 0 };
      }
    }

    const timeZone = options.timeZone ?? defaultTimeZone;
    const now = options.now ?? Date.now();
    const lookupReply = options.lookupReply ?? defaultReplyLookup;

    const newById = new Map<string, RawRow>();
    for (const row of batch.newRows) newById.set(row.messageId, row);
    const depById = new Map<string, RawRow>();
    for (const row of dependencies) depById.set(row.messageId, row);

    const persistedIds: string[] = [];
    let lowSalienceCount = 0;
    let highSalienceCount = 0;
    let droppedCount = 0;

    for (const draft of drafts) {
      // Any fabricated ID outside the batch fails the whole batch so the cursor does not advance.
      const resolvedIds = resolveSourceMessageIds(draft.sourceMessageIds, depById);
      // Enforce non-ctx provenance: filter out read-only overlap IDs.
      const sourceRows: RawRow[] = [];
      for (const messageId of resolvedIds) {
        const row = newById.get(messageId);
        if (row !== undefined) sourceRows.push(row);
      }
      if (sourceRows.length === 0) {
        droppedCount += 1;
        continue;
      }
      // Require at least one non-bot message (or notice event, which has isSelf = 0).
      if (!sourceRows.some((row) => row.isSelf === 0)) {
        droppedCount += 1;
        continue;
      }
      // 3-tier noise gate: 0 = pure noise, drop without persisting.
      if (draft.salienceScore <= 0) {
        droppedCount += 1;
        continue;
      }
      // Respect explicit forget tombstones against both topic and summary.
      const combinedText = `${draft.topic}\n${draft.summary}`;
      if (sourceRows.some((row) => isForgotten.get({
        scope,
        chatId,
        userId: row.userId,
        rowid: row.rowid,
        timestamp: row.timestamp,
        content: combinedText,
      }))) {
        droppedCount += 1;
        continue;
      }

      const startTs = Math.min(...sourceRows.map((row) => row.timestamp));
      const endTs = Math.max(...sourceRows.map((row) => row.timestamp));
      const dates = resolveDateRange(draft, startTs, endTs, timeZone);
      const participants = collectGroundedParticipants(draft, sourceRows, dependencies, lookupReply);

      const scopeType = toEpisodeScope(scope);
      // 1-2: persist for search & weekly reflection, do NOT queue for real-time semantic extraction.
      // 3-5: persist and queue for real-time semantic extraction (semantic_processed = 0).
      const semanticProcessed = draft.salienceScore >= 3 ? 0 : 1;

      const { id: episodeId } = store.insertEpisode({
        scope,
        scopeType,
        chatId,
        eventDateStart: dates.start,
        eventDateEnd: dates.end,
        startTs,
        endTs,
        topic: draft.topic,
        summary: draft.summary,
        outcome: draft.outcome,
        salienceScore: draft.salienceScore,
        semanticProcessed,
        sourceMessageIds: sourceRows.map((row) => row.messageId),
        participantIds: participants,
        now,
      });

      persistedIds.push(episodeId);
      if (semanticProcessed === 0) highSalienceCount += 1;
      else lowSalienceCount += 1;
    }

    const skippedIncrement = persistedIds.length === 0 ? Math.max(1, droppedCount) : droppedCount;
    if (options.skipConcurrencyCheck) ensureCursor.run(scope, chatId, now);
    advanceCursor.run(batch.newRows.at(-1)!.rowid, now, skippedIncrement, now, scope, chatId);

    return {
      committed: true,
      persistedIds,
      lowSalienceCount,
      highSalienceCount,
      droppedCount,
    };
  });

  return {
    extractBatch,
    commitBatch(batch, drafts, options = {}) {
      return commitTx(batch, drafts, options);
    },
  };
}

export function createEpisodeBatchSelector(db: Database.Database) {
  const cursors = db.prepare<[], EpisodeCursor>(`
    SELECT c.scope, c.chat_id AS chatId, c.last_extracted_rowid AS lastRowid,
      c.last_extract_at AS lastExtractAt, coalesce(g.governance_epoch, 0) AS epoch
    FROM extraction_cursors c
    LEFT JOIN chat_governance g USING (scope, chat_id)
    WHERE coalesce(g.collect_enabled, 1) = 1 AND EXISTS (
      SELECT 1 FROM raw_episodes r
      WHERE r.scope = c.scope AND r.chat_id = c.chat_id
        AND r.rowid > c.last_extracted_rowid AND r.recalled = 0
    )
    ORDER BY c.updated_at, c.scope, c.chat_id
  `);
  const selectPending = db.prepare<[Scope, string, number, number], RawRow>(`
    SELECT ${rawColumns()} FROM raw_episodes r
    WHERE r.scope = ? AND r.chat_id = ? AND r.rowid > ? AND r.recalled = 0
    ORDER BY r.rowid LIMIT ?
  `);
  const selectOverlap = db.prepare<[Scope, string, number, number, number], RawRow>(`
    SELECT ${rawColumns()} FROM raw_episodes r
    WHERE r.scope = ? AND r.chat_id = ? AND r.rowid <= ? AND r.timestamp <= ? AND r.recalled = 0
    ORDER BY r.rowid DESC LIMIT ?
  `);
  const selectLastActivity = db.prepare<[Scope, string], number | null>(`
    SELECT max(timestamp) FROM raw_episodes r
    WHERE r.scope = ? AND r.chat_id = ? AND r.recalled = 0
  `).pluck();
  const keyOf = ({ scope, chatId }: EpisodeCursor) => JSON.stringify([scope, chatId]);

  function selectOnlineBatch(
    cursor: EpisodeCursor,
    policy: WindowPolicy,
    now: number,
  ): EpisodeBatch | undefined {
    const { scope, chatId, lastRowid, lastExtractAt } = cursor;
    if (policy.cooldownMs > 0 && lastExtractAt !== 0 && now - lastExtractAt < policy.cooldownMs) {
      return undefined;
    }
    const cutoff = now - policy.recallGracePeriodMs;
    const rows = selectPending.all(scope, chatId, lastRowid, policy.maxBatchMessages);
    const blockedIndex = rows.findIndex(({ timestamp }) => timestamp > cutoff);
    const newRows = blockedIndex === -1 ? rows : rows.slice(0, blockedIndex);
    if (newRows.length === 0) return undefined;

    const thresholdReached = newRows.length >= policy.msgThreshold || newRows.length >= policy.maxBatchMessages;
    const lastActivityTs = selectLastActivity.get(scope, chatId) ?? now;
    const idleReached = now - lastActivityTs >= policy.idleTimeoutMs;
    if (!thresholdReached && !idleReached) return undefined;

    const overlap = policy.overlapMessages > 0
      ? selectOverlap.all(scope, chatId, lastRowid, cutoff, policy.overlapMessages).reverse()
      : [];
    return { cursor, newRows, overlap };
  }

  function choose(config: MemoryCoreConfig, now: number, isReady: (key: string) => boolean): EpisodeBatch | undefined {
    for (const cursor of cursors.iterate()) {
      if (!isReady(keyOf(cursor))) continue;
      const policy = resolveWindowPolicy(cursor.scope, config.triggers);
      const batch = selectOnlineBatch(cursor, policy, now);
      if (batch !== undefined) return batch;
    }
    return undefined;
  }

  return { choose, keyOf };
}
