import type Database from 'better-sqlite3';
import { AccessDeniedError } from '../common/access.js';
import type { AccessAuthority, BotAccess, SourceVisibilityChecker } from '../common/access.js';
import { EngineClosedError } from '../common/errors.js';
import { createAdmin } from './admin.js';
import { createVectorEngine } from '../vectors/index.js';
import type { AnnEvaluationHandle, AnnIndexInternalOptions, VectorEngine } from '../vectors/index.js';
import { isCollectible, mergeConfig } from '../config/config.js';
import { captureImages, collectImageSources } from '../extraction/extraction-images.js';
import type { CapturedImage } from '../extraction/extraction-images.js';
import { createExtractionPipeline } from '../extraction/pipeline.js';
import type { ExtractionPipeline } from '../extraction/pipeline.js';
import { createDailyLlmQuota } from '../llm/daily-quota.js';
import { accountIdentity, accountKey, id, scope, unixMs } from '../common/identity.js';
import { createInvalidation } from '../storage/invalidation.js';
import { createMemoryStore } from '../storage/memory-store.js';
import { normalizeEvent, renderMessage, renderNotice } from '../protocol/onebot.js';
import type { NormalizedEvent } from '../protocol/onebot.js';
import { createRecall } from '../recall/index.js';
import { createRawRetention } from '../storage/raw-retention.js';
import { asEpisode, rawColumns } from '../storage/raw-rows.js';
import type { RawRow } from '../storage/raw-rows.js';
import { isRerankerEnabled, rerankerIdentity } from '../recall/reranker.js';
import { createSocialGraph } from '../social/social-graph.js';
import { resultLimit } from '../common/text.js';
import type { EmbeddingProvider } from '../llm/embedding.js';
import type { DailyLlmQuota } from '../llm/daily-quota.js';
import type {
  AccessContext,
  BotReplyInput,
  FetchRecentEpisodesOptions,
  IMemoryCoreEngine,
  IReranker,
  MemoryCoreConfig,
  NoticeEventType,
  OneBotV11Event,
  PersistResult,
  RawEventType,
  ReplySource,
  ResolvedBotIdentity,
  Scope,
  SenderRole,
} from '../types.js';

export { EngineClosedError };

export interface EngineInternals {
  readonly bot: ResolvedBotIdentity;
  readonly botDir: string | undefined;
  readonly db: Database.Database;
  readonly store: ReturnType<typeof createMemoryStore>;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly vectorEngine: VectorEngine;
  readonly quota: DailyLlmQuota;
  readonly extractionPipeline: ExtractionPipeline;
  readonly invalidation: ReturnType<typeof createInvalidation>;
  readonly recall: ReturnType<typeof createRecall>;
  readonly applyResolvedConfig: (config: MemoryCoreConfig) => void;
  readonly ingestNormalizedEvent: (
    normalized: NormalizedEvent,
    options?: { readonly groupName?: string; readonly collectibleChecked?: boolean },
  ) => Promise<PersistResult>;
  readonly touch: () => void;
}

interface EpisodeInput {
  scope: Scope;
  chatId: string;
  messageId: string;
  userId: string;
  displayName: string;
  isSelf: boolean;
  timestamp: number;
  senderRole?: SenderRole | null;
  replyToId?: string | null;
  eventType?: RawEventType;
  noticeEvent?: NoticeEventType | null;
}

const episodeIdLimit = 24;

/** Extraction images are a bounded cache, not an archive: keep the newest batch-sized copies only. */
const extractionImageLimits = { maxImages: 4, maxBytes: 1_048_576, timeoutMs: 15_000 } as const;
const maxStoredExtractionImages = 2_000;

export function createEngine(params: {
  bot: ResolvedBotIdentity;
  db: Database.Database;
  botDir?: string;
  authority: AccessAuthority;
  getConfig: () => MemoryCoreConfig;
  saveConfig: (config: MemoryCoreConfig) => void;
  touch: () => void;
  shutdown: () => void | Promise<void>;
  tryAcquireBuildSlot?: () => (() => void) | undefined;
  annOptions?: AnnIndexInternalOptions;
  onAnnCreated?: (ann: AnnEvaluationHandle) => void;
  onProviderRetired?: (provider: EmbeddingProvider) => void;
  onRerankerRetired?: (reranker: IReranker) => void;
  onInvalidated?: (reason: string) => void;
}): { engine: IMemoryCoreEngine; internals: EngineInternals; stopWorker: () => Promise<void> | undefined } {
  const { bot, db, authority, getConfig, saveConfig, touch, shutdown } = params;
  const invalidation = createInvalidation(db, params.onInvalidated);
  const closingController = new AbortController();
  let rerankerEpoch = new AbortController();
  const graph = createSocialGraph(db, bot.accountId, invalidation.revokeGraph);
  const access = authority.forBot({
    bot,
    db,
    onPolicyChange: () => invalidation.advanceEpoch(),
  });
  const retention = createRawRetention(db, getConfig);
  const quota = createDailyLlmQuota(db);
  const vectorEngine = createVectorEngine({
    db,
    access,
    getConfig,
    ...(params.botDir ? { botDir: params.botDir } : {}),
    ...(params.tryAcquireBuildSlot ? { tryAcquireBuildSlot: params.tryAcquireBuildSlot } : {}),
    ...(params.annOptions ? { annOptions: params.annOptions } : {}),
    ...(params.onAnnCreated ? { onAnnCreated: params.onAnnCreated } : {}),
    ...(params.onProviderRetired ? { onProviderRetired: params.onProviderRetired } : {}),
  });
  const store = createMemoryStore(db, {
    onEpochDirty: () => invalidation.advanceEpoch(),
    onSourceRevoked: (kind, sourceId) => invalidation.revokeSource(kind, sourceId),
    onVectorsDirty: () => vectorEngine.kick(),
  });
  const extractionPipeline = createExtractionPipeline({
    db,
    getConfig,
    store,
    quota,
    botSelfId: bot.accountId,
    sweepRaw: retention.sweep,
    vectors: vectorEngine,
  });

  const blocked = db.prepare<[Scope, string, string]>(`
    SELECT 1 WHERE EXISTS (
      SELECT 1 FROM chat_governance WHERE scope = ? AND chat_id = ? AND collect_enabled = 0
    ) OR EXISTS (SELECT 1 FROM user_opt_out WHERE user_id = ? AND paused = 1)`);
  const blockedForTrigger = db.prepare<[Scope, string, string, string]>(`
    SELECT 1 WHERE EXISTS (
      SELECT 1 FROM chat_governance WHERE scope = ? AND chat_id = ? AND collect_enabled = 0
    ) OR EXISTS (SELECT 1 FROM user_opt_out WHERE user_id IN (?, ?) AND paused = 1)`);
  const rawRecalled = db.prepare<[Scope, string, string], { recalled: number }>(
    'SELECT recalled FROM raw_episodes WHERE scope = ? AND chat_id = ? AND message_id = ?',
  );

  const findMember = db.prepare<[Scope, string, string], string>(`
    SELECT display_name FROM chat_members WHERE scope = ? AND chat_id = ? AND user_id = ?`).pluck();
  const findReply = db.prepare<[Scope, string, string], string>(`
    SELECT display_name FROM raw_episodes WHERE scope = ? AND chat_id = ? AND message_id = ? AND recalled = 0`).pluck();
  const exists = db.prepare<[Scope, string, string]>(`
    SELECT 1 FROM raw_episodes WHERE scope = ? AND chat_id = ? AND message_id = ?`);
  const wasRecalled = db.prepare<[Scope, string, string]>(`
    SELECT 1 FROM recalled_messages WHERE scope = ? AND chat_id = ? AND message_id = ?`);
  const insert = db.prepare(`
    INSERT INTO raw_episodes(
      scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp,
      sender_role, reply_to_id, event_type, notice_event
    )
    VALUES(
      @scope, @chatId, @messageId, @userId, @displayName, @content, @isSelf, @timestamp,
      @senderRole, @replyToId, @eventType, @noticeEvent
    )
    ON CONFLICT(scope, chat_id, message_id) DO NOTHING`);
  const upsertMember = db.prepare(`
    INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at)
    VALUES(@scope, @chatId, @userId, @displayName, @timestamp)
    ON CONFLICT(scope, chat_id, user_id) DO UPDATE SET
      display_name = excluded.display_name, updated_at = excluded.updated_at
    WHERE excluded.updated_at >= chat_members.updated_at`);
  const ensureCursor = db.prepare<[Scope, string, number]>(`
    INSERT INTO extraction_cursors(scope, chat_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(scope, chat_id) DO NOTHING`);
  const upsertTitle = db.prepare<[string, string, number]>(`
    INSERT INTO chat_titles(group_id, title, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
    WHERE chat_titles.title <> excluded.title`);
  const forgottenIngress = db.prepare(`SELECT 1 FROM forget_tombstones WHERE scope = @scope AND chat_id = @chatId
    AND (target_user_id IS NULL OR target_user_id = @userId) AND created_at >= @timestamp AND contains_keyword(@content, keyword) LIMIT 1`);
  const addSource = db.prepare(`INSERT INTO reply_sources VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertImage = db.prepare(`INSERT INTO raw_images(raw_rowid, ordinal, media_type, bytes, sha256, data)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const countImages = db.prepare<[], number>('SELECT count(*) FROM raw_images').pluck();
  const pruneImages = db.prepare<[number]>(`DELETE FROM raw_images WHERE raw_rowid IN (
    SELECT raw_rowid FROM raw_images GROUP BY raw_rowid ORDER BY raw_rowid LIMIT ?)`);
  const liveRaw = db.prepare(`SELECT 1 FROM raw_episodes WHERE scope = ? AND chat_id = ? AND message_id = ? AND recalled = 0`);
  const rawById = db.prepare<[Scope, string, string], RawRow>(`SELECT ${rawColumns()} FROM raw_episodes r
    WHERE scope = ? AND chat_id = ? AND message_id = ? AND recalled = 0`);
  const recentRaw = db.prepare<[Scope, string, number], RawRow>(`SELECT ${rawColumns()} FROM raw_episodes r
    WHERE scope = ? AND chat_id = ? AND recalled = 0 ORDER BY timestamp DESC, rowid DESC LIMIT ?`);

  const recall = createRecall({
    db,
    access,
    getConfig,
    graph,
    vectorRetrieval: vectorEngine,
    rawEpisodes: {
      sweep: () => { retention.sweep(); },
      byIds: (ctx, messageIds) => {
        const requested = new Set(Array.from(messageIds, value => id(value, 'messageId')));
        return [...requested].flatMap(messageId => {
          const row = rawById.get(ctx.messageType, ctx.chatId, messageId);
          return row ? [asEpisode(row)] : [];
        });
      },
      recent: (ctx, limit) => recentRaw.all(ctx.messageType, ctx.chatId, resultLimit(limit, 20)).map(asEpisode),
    },
    getClosingSignal: () => closingController.signal,
    getRerankerEpochSignal: () => rerankerEpoch.signal,
  });

  const persist = db.transaction((episode: EpisodeInput, content: () => string, tracked?: {
    sources: readonly ReplySource[]; valid(now: number): boolean;
  }, protocolMessage?: OneBotV11Event['message'], images?: readonly CapturedImage[], pokeTargetId?: string, collectibleChecked = false): PersistResult => {
    const { scope, chatId, messageId, userId } = episode;
    if ((!collectibleChecked && !isCollectible(getConfig(), scope, chatId)) || blocked.get(scope, chatId, userId)) {
      return { persisted: false };
    }
    const now = Date.now();
    const cutoff = retention.sweep(now);
    if (wasRecalled.get(scope, chatId, messageId) || exists.get(scope, chatId, messageId) || retention.hasReceipt(scope, chatId, messageId)) {
      return { persisted: false, duplicate: true };
    }
    if (tracked && !tracked.valid(now)) {
      invalidation.rejectReply(scope, chatId, messageId);
      return { persisted: false };
    }
    if (episode.timestamp <= cutoff) return { persisted: false };
    const row = {
      ...episode,
      isSelf: Number(episode.isSelf),
      content: content(),
      senderRole: episode.senderRole ?? null,
      replyToId: episode.replyToId ?? null,
      eventType: episode.eventType ?? 'msg',
      noticeEvent: episode.noticeEvent ?? null,
    };
    if (forgottenIngress.get(row)) return { persisted: false };
    const inserted = insert.run(row);
    if (!inserted.changes) {
      return { persisted: false, duplicate: true };
    }
    if (!retention.trimAfterInsert(now, inserted.lastInsertRowid)) return { persisted: false };
    if (images !== undefined && images.length > 0) {
      images.forEach((image, ordinal) => {
        insertImage.run(inserted.lastInsertRowid, ordinal, image.mediaType, image.data.byteLength,
          image.sha256, image.data);
      });
      while ((countImages.get() ?? 0) > maxStoredExtractionImages) pruneImages.run(1);
    }
    for (const source of tracked?.sources ?? []) {
      const local = source.kind === 'raw' || source.kind === 'graph';
      addSource.run(scope, chatId, messageId, source.kind, local ? scope : '', local ? chatId : '', source.id);
    }
    if (row.eventType === 'msg') {
      upsertMember.run(episode);
    }
    const invalidatesTurns = scope === 'group' && !episode.isSelf && (
      (row.eventType === 'msg' && protocolMessage !== undefined && graph.observe(inserted.lastInsertRowid, protocolMessage, now)) ||
      (row.eventType === 'notice' && row.noticeEvent === 'poke' && pokeTargetId !== undefined &&
        graph.observePoke(inserted.lastInsertRowid, pokeTargetId, now))
    );
    ensureCursor.run(scope, chatId, now);
    return { persisted: true, ...(invalidatesTurns && { invalidatesTurns: true as const }) };
  });

  function recordBotReply(reply: BotReplyInput, tracked?: Parameters<typeof persist>[2]) {
    touch();
    const config = getConfig();
    if (config.outboundSource === 'message_sent') return { persisted: false };
    if (typeof reply.content !== 'string') throw new TypeError('Expected outbound text');
    return persist({
      scope: scope(reply.messageType), chatId: id(reply.chatId, 'chatId'),
      messageId: id(reply.messageId, 'messageId'), userId: bot.accountId,
      displayName: typeof reply.botName === 'string' && reply.botName.trim() ? reply.botName
        : config.botName ?? bot.accountId,
      isSelf: true, timestamp: unixMs(reply.timestamp),
    }, () => reply.content, tracked);
  }

  function applyResolvedConfig(config: MemoryCoreConfig): void {
    const prevConfig = getConfig();
    const prevReranker = isRerankerEnabled(prevConfig.reranker) ? prevConfig.reranker : undefined;
    db.pragma(`synchronous = ${config.sqliteSynchronous ?? 'NORMAL'}`);
    saveConfig(config);
    invalidation.advanceEpoch('config_updated');
    const nextReranker = isRerankerEnabled(config.reranker) ? config.reranker : undefined;
    const prevRerankerId = prevReranker ? (rerankerIdentity(prevReranker) ?? prevReranker) : undefined;
    const nextRerankerId = nextReranker ? (rerankerIdentity(nextReranker) ?? nextReranker) : undefined;
    if (prevRerankerId !== nextRerankerId) {
      rerankerEpoch.abort();
      rerankerEpoch = new AbortController();
      if (prevReranker) params.onRerankerRetired?.(prevReranker);
    }
    extractionPipeline.reconfigure();
    vectorEngine.reconfigure();
    retention.applyLimits();
  }

  async function ingestNormalizedEvent(
    normalized: NormalizedEvent,
    options?: { readonly groupName?: string; readonly collectibleChecked?: boolean },
  ): Promise<PersistResult> {
    touch();
    const { scope, chatId, messageId } = normalized;
    const collectibleChecked = options?.collectibleChecked === true;
    if (scope === 'group') {
      const title = typeof options?.groupName === 'string' ? options.groupName.trim() : '';
      if (title !== '' && title.length <= 128) upsertTitle.run(chatId, title, Date.now());
    }
    if (normalized.kind === 'recall') {
      return invalidation.recall(scope, chatId, messageId, isCollectible(getConfig(), scope, chatId));
    }
    if (normalized.kind === 'notice') {
      const config = getConfig();
      const isSelf = normalized.isSelf ?? false;
      const displayName = isSelf
        ? config.botName ?? bot.accountId
        : findMember.get(scope, chatId, normalized.userId) ?? normalized.userId;
      return persist({
        scope,
        chatId,
        messageId,
        userId: normalized.userId,
        displayName,
        isSelf,
        timestamp: normalized.timestamp,
        senderRole: null,
        replyToId: null,
        eventType: 'notice',
        noticeEvent: normalized.noticeEvent,
      }, () => renderNotice(normalized, (target) => findMember.get(scope, chatId, target), {
        selfId: bot.accountId,
        ...(config.botName === undefined ? {} : { selfName: config.botName }),
      }), undefined, undefined, undefined, normalized.noticeEvent === 'poke' ? normalized.targetId : undefined, collectibleChecked);
    }
    const config = getConfig();
    const images = config.extractionImages?.enabled === true && (collectibleChecked || isCollectible(config, scope, chatId))
      ? await captureImages(collectImageSources(normalized.segments), extractionImageLimits)
      : [];
    const episode = normalized.isSelf && config.botName !== undefined
      ? { ...normalized, displayName: config.botName }
      : normalized;
    return persist(episode, () => renderMessage(episode.segments, bot.accountId, {
      member: (target) => findMember.get(scope, chatId, target),
      replyAuthor: (target) => findReply.get(scope, chatId, target),
      ...(config.botName === undefined ? {} : { selfName: config.botName }),
    }), undefined, normalized.segments, images, undefined, collectibleChecked);
  }

  const engine: IMemoryCoreEngine = {
    bot,
    admin: createAdmin({ db, store, access, touch, invalidation, getConfig, sweepRaw: retention.sweep }),
    async handleOneBotEvent(event: OneBotV11Event) {
      touch();
      const identity = accountIdentity({ platform: event.platform, accountId: id(event.self_id, 'self_id') });
      if (accountKey(identity) !== accountKey(bot)) throw new AccessDeniedError();
      const normalized = normalizeEvent(event, bot.accountId, getConfig().outboundSource === 'message_sent');
      if (normalized === undefined) return { persisted: false };
      const groupName = typeof event.group_name === 'string' ? event.group_name : undefined;
      return ingestNormalizedEvent(normalized, groupName === undefined ? undefined : { groupName });
    },
    async ingestTriggerEvent(input) {
      touch();
      const chatScope = scope(input.chat.chatType);
      const chatId = id(input.chat.chatId, 'chatId');
      const messageId = id(input.messageId, 'messageId');
      const senderId = id(input.senderId, 'senderId');
      const requesterId = id(input.requesterId, 'requesterId');
      if (!isCollectible(getConfig(), chatScope, chatId)) {
        return { status: 'filtered' };
      }
      if (blockedForTrigger.get(chatScope, chatId, senderId, requesterId)) {
        return { status: 'blocked' };
      }
      const triggerOneBotEvent: OneBotV11Event = {
        platform: bot.platform,
        self_id: bot.accountId,
        post_type: 'message',
        message_type: chatScope,
        time: input.timestamp,
        message_id: messageId,
        user_id: senderId,
        ...(chatScope === 'group' ? { group_id: chatId } : {}),
        ...(input.groupName ? { group_name: input.groupName } : {}),
        sender: {
          user_id: senderId,
          ...(input.senderName ? { nickname: input.senderName } : {}),
          ...(input.senderRole ? { role: input.senderRole } : {}),
        },
        message: input.messagePayload,
      };
      const ingestResult = await engine.handleOneBotEvent(triggerOneBotEvent);
      if (ingestResult.persisted) {
        return { status: 'persisted' };
      }
      if (ingestResult.duplicate) {
        const rawRow = rawRecalled.get(chatScope, chatId, messageId);
        if (wasRecalled.get(chatScope, chatId, messageId) || rawRow?.recalled === 1) {
          return { status: 'recalled' };
        }
        return rawRow ? { status: 'duplicate_live' } : { status: 'filtered' };
      }
      return { status: 'filtered' };
    },
    async recordBotReply(reply) { return recordBotReply(reply); },
    beginTrackedReply(ctx, sourceMessageId, { maxReceipts = 1 } = {}) {
      touch();
      access.authorize(ctx, 'read_raw_episode');
      if (!Number.isInteger(maxReceipts) || maxReceipts < 1 || maxReceipts > 16) throw new TypeError('Invalid receipt limit');
      // Build memory-table visibility guards lazily so callers holding only `read_raw_episode`
      // can track raw reply sources without being rejected for lacking `read_memory`.
      let checkMemorySource: SourceVisibilityChecker | undefined;
      const getMemorySourceChecker = () => (checkMemorySource ??= access.createSourceVisibilityChecker(ctx));
      const epoch = invalidation.epoch();
      const sources = new Map<string, ReplySource>();
      let overflow = false;
      const confirmedIds = new Set<string>();
      const tracker = {
        addSources(batch: readonly ReplySource[]) {
          if (confirmedIds.size) throw new Error('Reply is already confirmed');
          for (const source of batch) {
            const kind = source.kind;
            if (
              kind !== 'raw' && kind !== 'episode' && kind !== 'semantic'
              && kind !== 'semantic_edge' && kind !== 'graph'
            ) {
              throw new TypeError('Invalid reply source kind');
            }
            const ref = id(source.id, 'source ID');
            const key = `${kind}:${ref}`;
            if (sources.has(key)) continue;
            if (sources.size >= 512) { overflow = true; break; }
            sources.set(key, { kind, id: ref });
          }
        },
        async confirm(reply: BotReplyInput) {
          if (reply.messageType !== ctx.messageType || reply.chatId !== ctx.chatId) throw new AccessDeniedError();
          const messageId = id(reply.messageId, 'messageId');
          if (!confirmedIds.has(messageId) && confirmedIds.size >= maxReceipts) throw new AccessDeniedError();
          confirmedIds.add(messageId);
          const refs = [...sources.values()];
          return recordBotReply(reply, {
            sources: refs,
            valid: (now) => !overflow && invalidation.epoch() === epoch && refs.every((source) => {
              switch (source.kind) {
                case 'raw':
                  return Boolean(liveRaw.get(ctx.messageType, ctx.chatId, source.id));
                case 'episode':
                case 'semantic':
                case 'semantic_edge':
                  return getMemorySourceChecker()(source.kind, source.id, now);
                case 'graph':
                  return ctx.messageType === 'group' && access.isChatReadable(ctx) && graph.isLive(ctx.chatId, source.id, now);
              }
            }),
          });
        },
      };
      tracker.addSources([{ kind: 'raw', id: sourceMessageId }]);
      return Object.freeze(tracker);
    },
    async fetchRecentEpisodes(ctx: AccessContext, options: FetchRecentEpisodesOptions = {}) {
      touch();
      authority.authorize(bot, ctx, 'read_raw_episode');
      retention.sweep();
      const predicates = ['scope = ?', 'chat_id = ?', 'recalled = 0'];
      const values: (string | number)[] = [ctx.messageType, ctx.chatId];
      if (options.targetUserId !== undefined) {
        predicates.push('user_id = ?');
        values.push(id(options.targetUserId, 'targetUserId'));
      }
      if (options.targetUserName !== undefined) {
        if (typeof options.targetUserName !== 'string') throw new TypeError('Expected targetUserName string');
        predicates.push('display_name = ?');
        values.push(options.targetUserName);
      }
      if (options.beforeTimestamp !== undefined) {
        predicates.push('timestamp < ?');
        values.push(unixMs(options.beforeTimestamp));
      }
      const rows = db.prepare<(string | number)[], RawRow>(`SELECT ${rawColumns()} FROM raw_episodes r
        WHERE ${predicates.join(' AND ')} ORDER BY timestamp DESC, rowid DESC LIMIT ?
      `).all(...values, resultLimit(options.limit, 20));
      return rows.map(asEpisode);
    },
    async fetchEpisodesByIds(ctx, messageIds) {
      touch();
      authority.authorize(bot, ctx, 'read_raw_episode');
      if (!Array.isArray(messageIds) || messageIds.length > episodeIdLimit) {
        throw new TypeError(`Expected at most ${episodeIdLimit} message IDs`);
      }
      const requested = new Set(Array.from(messageIds, value => id(value, 'messageId')));
      retention.sweep();
      return [...requested].flatMap(messageId => {
        const row = rawById.get(ctx.messageType, ctx.chatId, messageId);
        return row ? [asEpisode(row)] : [];
      });
    },
    async getSessionContext(ctx) {
      touch();
      return recall.getSessionContext(ctx);
    },
    async prepareTurnContext(ctx, options) {
      touch();
      return recall.prepareTurnContext(ctx, options);
    },
    async searchMemory(ctx, options) {
      touch();
      return recall.searchMemory(ctx, options);
    },
    async getUserProfile(ctx, options) {
      touch();
      return recall.getUserProfile(ctx, options);
    },
    async inspectSocialContext(ctx, options) {
      touch();
      return recall.inspectSocialContext(ctx, options);
    },
    async getGroupInteractions(ctx) {
      touch();
      return recall.getGroupInteractions(ctx);
    },
    async getGroupTopology(ctx, options) {
      touch();
      return recall.getGroupTopology(ctx, options);
    },
    async updateConfig(ctx: AccessContext, patch: MemoryCoreConfig) {
      touch();
      authority.authorize(bot, ctx, 'write_governance');
      if (ctx.role !== 'bot_owner') throw new AccessDeniedError();
      const config = mergeConfig(getConfig(), patch);
      applyResolvedConfig(config);
    },
    async shutdown() { await shutdown(); },
  };
  const frozenEngine = Object.freeze(engine);
  const internals: EngineInternals = {
    bot,
    botDir: params.botDir,
    db,
    store,
    access,
    getConfig,
    vectorEngine,
    quota,
    extractionPipeline,
    invalidation,
    recall,
    applyResolvedConfig,
    ingestNormalizedEvent,
    touch,
  };
  const stopRetention = retention.start();
  const stopWorker = () => {
    closingController.abort();
    rerankerEpoch.abort();
    stopRetention();
    extractionPipeline.stop();
    return vectorEngine.stop();
  };
  try {
    vectorEngine.reconfigure();
    extractionPipeline.start();
  } catch (error) {
    void stopWorker();
    throw error;
  }
  return { engine: frozenEngine, internals, stopWorker };
}
