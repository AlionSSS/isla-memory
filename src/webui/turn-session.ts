import { randomUUID } from 'node:crypto';
import { formatInstant } from '../common/time-format.js';
import { isCollectible } from '../config/config.js';
import type { BotRegistry } from '../engine/registry.js';
import { MAX_RETRIEVAL_QUERIES } from '../recall/search.js';
import { DEFAULT_RECALL_LIMIT, MAX_RECALL_LIMIT, recallEvidenceGate } from '../recall/turn-context.js';
import type {
  AccessContext,
  AccessRole,
  BotIdentity,
  GroupProfileScope,
  IMemoryCoreEngine,
  MemoryCoreConfig,
  OneBotV11Event,
  Scope,
  SearchMemoryItem,
  SenderRole,
  TrackedBotReply,
  UserProfileView,
} from '../types.js';

export const DEFAULT_TURN_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_TURN_SWEEP_INTERVAL_MS = 60 * 1000;
export const DEFAULT_TURN_CLOSE_GRACE_MS = 5_000;
export const DEFAULT_MAX_TURNS = 1024;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const GROUP_TOOLS = Object.freeze([
  'search_memory',
  'get_user_profile',
  'inspect_social_context',
  'fetch_recent_messages',
] as const);
const PRIVATE_TOOLS = Object.freeze(['search_memory', 'get_user_profile', 'fetch_recent_messages'] as const);

export type RecallMode = 'session_only' | 'turn_profile' | 'auto_recall';

export type TurnSessionErrorCode =
  'turn_not_found' | 'turn_invalidated' | 'turn_already_confirmed' | 'unknown_tool' | 'invalid_parameters';

export class TurnSessionError extends Error {
  constructor(
    readonly code: TurnSessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TurnSessionError';
  }
}

export interface TurnTriggerInput {
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly senderRole?: SenderRole;
  readonly groupName?: string;
  readonly timestamp: number;
  readonly messagePayload: NonNullable<OneBotV11Event['message']>;
}

export interface OpenTurnRequest {
  readonly botId: string;
  readonly bot: BotIdentity;
  readonly chat: { readonly chatId: string; readonly chatType: Scope };
  readonly requester: { readonly userId: string; readonly role: AccessRole };
  readonly recallMode: RecallMode;
  readonly budgetMs?: number;
  readonly recallLimit?: number;
  readonly trigger: TurnTriggerInput;
}

export type OpenTurnResult =
  | {
      readonly skipped: true;
      readonly turnId: null;
      readonly expiresAt: null;
      readonly context: null;
      readonly tools: readonly string[];
    }
  | {
      readonly skipped: false;
      readonly turnId: string;
      readonly expiresAt: string;
      readonly context: {
        readonly profiles: readonly UserProfileView[];
        readonly memoryCandidates: readonly SearchMemoryItem[];
        readonly participantProfilesTruncated?: true;
      } | null;
      readonly tools: readonly string[];
    };

export interface ConfirmTurnReplyInput {
  readonly messageId: string;
  readonly content: string;
  readonly timestamp: number;
  readonly botName?: string;
}

export interface ConfirmTurnReplyResult {
  readonly persisted: boolean;
  readonly duplicate?: true;
}

export interface TurnAccessCheck {
  readonly assertBotAllowed?: (botId: string) => void;
}

export interface TurnSessionOptions {
  readonly registry: BotRegistry;
  readonly getEffectiveConfig?: (botId: string) => MemoryCoreConfig;
  readonly ttlMs?: number;
  readonly sweepIntervalMs?: number;
  readonly closeGraceMs?: number;
  readonly maxTurns?: number;
  readonly now?: () => number;
  readonly onBotInvalidated?: (botId: string, reason: string) => void;
}

export interface TurnSession {
  openTurn(input: OpenTurnRequest): Promise<OpenTurnResult>;
  runTool(turnId: string, toolName: string, args: unknown, check?: TurnAccessCheck): Promise<unknown>;
  confirmReply(turnId: string, input: ConfirmTurnReplyInput, check?: TurnAccessCheck): Promise<ConfirmTurnReplyResult>;
  closeTurn(turnId: string, reason?: string, check?: TurnAccessCheck): boolean;
  invalidateByBot(botId: string, reason?: string): number;
  sweep(): number;
  size(): number;
  dispose(): void;
}

interface TurnEntry {
  readonly turnId: string;
  readonly botId: string;
  readonly chat: { readonly chatId: string; readonly chatType: Scope };
  readonly accessContext: AccessContext;
  readonly trackedReply: TrackedBotReply;
  readonly engine: IMemoryCoreEngine;
  readonly lifecycle: AbortController;
  readonly createdAt: number;
  readonly expiresAt: number;
  invalidated: boolean;
  invalidatedReason?: string;
  invalidatedAt?: number;
  closedAt?: number;
  closeReason?: string;
  closeGraceExpiresAt?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireIdString(value: unknown, field: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value !== 'string') {
    throw new TurnSessionError('invalid_parameters', `${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new TurnSessionError('invalid_parameters', `${field} must be 1..128 characters`);
  }
  return trimmed;
}

function argumentsFor(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new TurnSessionError('invalid_parameters', 'Invalid memory tool arguments');
  }
  return value;
}

function boundedLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TurnSessionError('invalid_parameters', `limit must be an integer between 1 and ${max}`);
  }
  return value;
}

function formatScore(score: number): number {
  return Number(score.toFixed(4));
}

function formatSearchItem(item: SearchMemoryItem): SearchMemoryItem {
  if (item.type === 'episodic') {
    return {
      id: item.id,
      type: item.type,
      date: item.date,
      ...(item.dateEnd && item.dateEnd !== item.date ? { dateEnd: item.dateEnd } : {}),
      source: item.source,
      topic: item.topic,
      content: item.content,
      score: formatScore(item.score),
    };
  }
  return {
    id: item.id,
    type: item.type,
    category: item.category,
    ...(item.subCategory ? { subCategory: item.subCategory } : {}),
    updated: item.updated,
    source: item.source,
    content: item.content,
    score: formatScore(item.score),
  };
}

const withProfileSource = (source: string | undefined) => (source === undefined ? {} : { source });

function formatProfileView(view: UserProfileView) {
  return {
    userId: view.userId,
    name: view.name,
    identity: view.identity.map(({ id, source, content }) => ({ id, ...withProfileSource(source), content })),
    personalFacts: view.personalFacts.map(({ id, source, content }) => ({ id, ...withProfileSource(source), content })),
    preferences: view.preferences.map(({ id, source, content }) => ({ id, ...withProfileSource(source), content })),
    relations: view.relations.map(({ relation, label, target, source }) => ({
      relation,
      label,
      target,
      ...withProfileSource(source),
    })),
  };
}

function formatGroupScope(scope: GroupProfileScope) {
  return {
    groupId: scope.groupId,
    name: scope.name,
    itemCount: scope.itemCount,
    lastSupportedAt: formatInstant(scope.lastSupportedAt),
  };
}

function addSourcesOrConflict(turn: TurnEntry, sources: Parameters<TurnEntry['trackedReply']['addSources']>[0]): void {
  if (turn.invalidated) {
    throw new TurnSessionError('turn_invalidated', 'The turn has been invalidated by a recall or governance action.');
  }
  try {
    turn.trackedReply.addSources(sources);
  } catch (error) {
    if (error instanceof Error && error.message === 'Reply is already confirmed') {
      throw new TurnSessionError('turn_already_confirmed', 'Cannot add sources after reply confirmation');
    }
    throw error;
  }
}

export function createTurnSession(options: TurnSessionOptions): TurnSession {
  const { registry, getEffectiveConfig } = options;
  const ttlMs = options.ttlMs ?? DEFAULT_TURN_TTL_MS;
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_TURN_SWEEP_INTERVAL_MS;
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_TURN_CLOSE_GRACE_MS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isFinite(closeGraceMs) || closeGraceMs < 0) {
    throw new RangeError('closeGraceMs must be a non-negative finite number');
  }
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new RangeError('maxTurns must be a positive integer');
  }
  const now = options.now ?? (() => Date.now());
  const turns = new Map<string, TurnEntry>();

  function evict(turnId: string, reason: string): boolean {
    const entry = turns.get(turnId);
    if (!entry) return false;
    turns.delete(turnId);
    if (!entry.lifecycle.signal.aborted) {
      entry.lifecycle.abort(reason);
    }
    return true;
  }

  function expirationReason(entry: TurnEntry): string {
    return entry.closedAt !== undefined ? (entry.closeReason ?? 'closed') : 'expired';
  }

  function isExpired(entry: TurnEntry, current: number): boolean {
    if (current >= entry.expiresAt) return true;
    return entry.closeGraceExpiresAt !== undefined && current >= entry.closeGraceExpiresAt;
  }

  function sweep(): number {
    const current = now();
    let evicted = 0;
    for (const [turnId, entry] of turns) {
      if (isExpired(entry, current)) {
        if (evict(turnId, expirationReason(entry))) evicted += 1;
      }
    }
    return evicted;
  }

  function ensureCapacity(): void {
    if (turns.size < maxTurns) return;
    sweep();
    if (turns.size >= maxTurns) {
      for (const [turnId, entry] of turns) {
        if (entry.invalidated) {
          evict(turnId, entry.invalidatedReason ?? 'invalidated');
          if (turns.size < maxTurns) break;
        }
      }
    }
    if (turns.size >= maxTurns) {
      for (const [turnId, entry] of turns) {
        if (entry.closedAt !== undefined) {
          evict(turnId, entry.closeReason ?? 'closed');
          if (turns.size < maxTurns) break;
        }
      }
    }
    if (turns.size >= maxTurns) {
      for (const turnId of turns.keys()) {
        evict(turnId, 'capacity_evicted');
        if (turns.size < maxTurns) break;
      }
    }
  }

  function getEntry(turnId: string): TurnEntry | undefined {
    const entry = turns.get(turnId);
    if (!entry) return undefined;
    if (isExpired(entry, now())) {
      evict(turnId, expirationReason(entry));
      return undefined;
    }
    return entry;
  }

  function requireTurn(
    turnId: string,
    check?: TurnAccessCheck,
    opts: { readonly allowClosed?: boolean } = {},
  ): TurnEntry {
    const entry = getEntry(turnId);
    if (!entry) {
      throw new TurnSessionError('turn_not_found', `Turn "${turnId}" does not exist or has expired`);
    }
    check?.assertBotAllowed?.(entry.botId);
    if (entry.invalidated) {
      throw new TurnSessionError('turn_invalidated', 'The turn has been invalidated by a recall or governance action.');
    }
    if (!opts.allowClosed && entry.closedAt !== undefined) {
      throw new TurnSessionError('turn_not_found', `Turn "${turnId}" has already closed`);
    }
    return entry;
  }

  function invalidateByBot(botId: string, reason = 'invalidation'): number {
    const current = now();
    let count = 0;
    for (const entry of turns.values()) {
      if (entry.botId !== botId || entry.invalidated) continue;
      entry.invalidated = true;
      entry.invalidatedReason = reason;
      entry.invalidatedAt = current;
      delete entry.closeGraceExpiresAt;
      if (!entry.lifecycle.signal.aborted) {
        entry.lifecycle.abort(reason);
      }
      count += 1;
    }
    return count;
  }

  function closeTurnInternal(turnId: string, reason = 'closed', check?: TurnAccessCheck): boolean {
    const entry = getEntry(turnId);
    if (!entry) return false;
    check?.assertBotAllowed?.(entry.botId);
    const current = now();
    if (reason === 'open_failed') {
      return evict(turnId, reason);
    }
    if (reason === 'invalidated') {
      const wasClosed = entry.closedAt !== undefined;
      entry.invalidated = true;
      entry.invalidatedReason ??= 'invalidated';
      entry.invalidatedAt ??= current;
      delete entry.closeGraceExpiresAt;
      entry.closedAt ??= current;
      entry.closeReason = reason;
      if (!entry.lifecycle.signal.aborted) {
        entry.lifecycle.abort(reason);
      }
      return !wasClosed;
    }
    if (entry.invalidated) {
      if (entry.closedAt !== undefined) return false;
      entry.closedAt = current;
      entry.closeReason = reason;
      delete entry.closeGraceExpiresAt;
      if (!entry.lifecycle.signal.aborted) {
        entry.lifecycle.abort(reason);
      }
      return true;
    }
    if (entry.closedAt !== undefined) return false;
    if (!entry.lifecycle.signal.aborted) {
      entry.lifecycle.abort(reason);
    }
    if (closeGraceMs <= 0) {
      return evict(turnId, reason);
    }
    entry.closedAt = current;
    entry.closeReason = reason;
    entry.closeGraceExpiresAt = Math.min(entry.expiresAt, current + closeGraceMs);
    return true;
  }

  const unsubscribeInvalidation = registry.onBotInvalidated((botId, reason) => {
    invalidateByBot(botId, reason);
    options.onBotInvalidated?.(botId, reason);
  });

  const timer =
    sweepIntervalMs > 0
      ? setInterval(() => {
          sweep();
        }, sweepIntervalMs)
      : undefined;
  timer?.unref?.();

  return {
    async openTurn(input: OpenTurnRequest): Promise<OpenTurnResult> {
      const skippedResult: OpenTurnResult = {
        skipped: true,
        turnId: null,
        expiresAt: null,
        context: null,
        tools: [],
      };
      if (
        getEffectiveConfig &&
        !isCollectible(getEffectiveConfig(input.botId), input.chat.chatType, input.chat.chatId)
      ) {
        return skippedResult;
      }

      const engine = await registry.getEngine(input.bot);
      const ingestResult = await engine.ingestTriggerEvent({
        chat: input.chat,
        requesterId: input.requester.userId,
        messageId: input.trigger.messageId,
        senderId: input.trigger.senderId,
        ...(input.trigger.senderName !== undefined ? { senderName: input.trigger.senderName } : {}),
        ...(input.trigger.senderRole !== undefined ? { senderRole: input.trigger.senderRole } : {}),
        ...(input.trigger.groupName !== undefined ? { groupName: input.trigger.groupName } : {}),
        timestamp: input.trigger.timestamp,
        messagePayload: input.trigger.messagePayload,
      });

      if (ingestResult.status === 'recalled') {
        throw new TurnSessionError('turn_invalidated', 'The turn trigger message has been recalled.');
      }
      if (ingestResult.status === 'blocked' || ingestResult.status === 'filtered') {
        return skippedResult;
      }

      const accessContext = registry.createAccessContext(input.bot, {
        requesterId: input.requester.userId,
        role: input.requester.role,
        capabilities: ['read_memory', 'read_raw_episode'],
        messageType: input.chat.chatType,
        chatId: input.chat.chatId,
      });
      const trackedReply = engine.beginTrackedReply(accessContext, input.trigger.messageId, { maxReceipts: 16 });

      ensureCapacity();
      const createdAt = now();
      const turnId = `turn_${randomUUID().replace(/-/g, '')}`;
      const entry: TurnEntry = {
        turnId,
        botId: input.botId,
        chat: { chatId: input.chat.chatId, chatType: input.chat.chatType },
        accessContext,
        trackedReply,
        engine,
        lifecycle: new AbortController(),
        createdAt,
        expiresAt: createdAt + ttlMs,
        invalidated: false,
      };
      turns.set(turnId, entry);

      let context: {
        readonly profiles: readonly UserProfileView[];
        readonly memoryCandidates: readonly SearchMemoryItem[];
        readonly participantProfilesTruncated?: true;
      } | null = null;

      try {
        if (input.recallMode !== 'session_only') {
          const recallLimit = boundedLimit(input.recallLimit, DEFAULT_RECALL_LIMIT, MAX_RECALL_LIMIT);
          const prepared = await engine.prepareTurnContext(accessContext, {
            mode: input.recallMode,
            turn: { messageId: input.trigger.messageId, message: input.trigger.messagePayload },
            ...(input.budgetMs !== undefined ? { budgetMs: input.budgetMs } : {}),
            recallLimit,
            signal: entry.lifecycle.signal,
          });
          if (entry.invalidated) {
            throw new TurnSessionError(
              'turn_invalidated',
              'The turn has been invalidated by a recall or governance action.',
            );
          }
          addSourcesOrConflict(entry, prepared.sources);
          context = {
            profiles: prepared.profiles,
            memoryCandidates: prepared.memoryCandidates.map(formatSearchItem),
            ...(prepared.participantProfilesTruncated ? { participantProfilesTruncated: true } : {}),
          };
        }
      } catch (error) {
        if (!entry.invalidated) {
          closeTurnInternal(turnId, 'open_failed');
        }
        throw error;
      }

      const tools = input.chat.chatType === 'group' ? [...GROUP_TOOLS] : [...PRIVATE_TOOLS];
      return {
        skipped: false,
        turnId: entry.turnId,
        expiresAt: new Date(entry.expiresAt).toISOString(),
        context,
        tools,
      };
    },

    async runTool(turnId: string, toolName: string, argsInput: unknown, check?: TurnAccessCheck): Promise<unknown> {
      const turn = requireTurn(turnId, check);
      const accessCtx = turn.accessContext;

      if (toolName === 'search_memory') {
        const args = argumentsFor(argsInput, ['keywords', 'memory_types', 'date_range', 'limit']);
        const raw = args.keywords;
        if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_RETRIEVAL_QUERIES) {
          throw new TurnSessionError('invalid_parameters', `keywords must contain 1..${MAX_RETRIEVAL_QUERIES} strings`);
        }
        const keywords = Array.from(raw, (text) => {
          if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
            throw new TurnSessionError('invalid_parameters', 'Invalid keyword text');
          }
          return text;
        });
        let memoryTypes: ('episodic' | 'semantic')[] | undefined;
        if (args.memory_types !== undefined) {
          if (!Array.isArray(args.memory_types) || args.memory_types.length < 1 || args.memory_types.length > 2) {
            throw new TurnSessionError('invalid_parameters', 'Invalid memory_types');
          }
          memoryTypes = args.memory_types.map((item) => {
            if (item !== 'episodic' && item !== 'semantic') {
              throw new TurnSessionError('invalid_parameters', 'Invalid memory_types');
            }
            return item;
          });
        }
        let dateRange: { startDate?: string; endDate?: string } | undefined;
        if (args.date_range !== undefined) {
          const dr = argumentsFor(args.date_range, ['start_date', 'end_date']);
          const startDate = dr.start_date;
          const endDate = dr.end_date;
          if (startDate !== undefined && (typeof startDate !== 'string' || !DATE_PATTERN.test(startDate))) {
            throw new TurnSessionError('invalid_parameters', 'Invalid start_date');
          }
          if (endDate !== undefined && (typeof endDate !== 'string' || !DATE_PATTERN.test(endDate))) {
            throw new TurnSessionError('invalid_parameters', 'Invalid end_date');
          }
          dateRange = { ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) };
        }
        const searchRes = await turn.engine.searchMemory(accessCtx, {
          keywords,
          ...(memoryTypes ? { memoryTypes } : {}),
          ...(dateRange ? { dateRange } : {}),
          limit: boundedLimit(args.limit, DEFAULT_RECALL_LIMIT, MAX_RECALL_LIMIT),
          evidenceGate: recallEvidenceGate,
          signal: turn.lifecycle.signal,
        });
        addSourcesOrConflict(turn, searchRes.sources);
        return { items: searchRes.items.map(formatSearchItem) };
      }

      if (toolName === 'get_user_profile') {
        if (accessCtx.messageType === 'group') {
          const args = argumentsFor(argsInput, ['user_ids']);
          const raw = args.user_ids;
          if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) {
            throw new TurnSessionError('invalid_parameters', 'user_ids must contain 1..10 user ID strings');
          }
          const userIds = Array.from(raw, (uid) => requireIdString(uid, 'user_ids[]'));
          const profileRes = await turn.engine.getUserProfile(accessCtx, { userIds });
          addSourcesOrConflict(turn, profileRes.sources);
          return { profiles: profileRes.profiles.map(formatProfileView) };
        }
        const args = argumentsFor(argsInput, ['group_id']);
        const groupId = args.group_id === undefined ? undefined : requireIdString(args.group_id, 'group_id');
        const profileRes = await turn.engine.getUserProfile(
          accessCtx,
          groupId === undefined ? {} : { scopes: { groupId } },
        );
        addSourcesOrConflict(turn, profileRes.sources);
        return {
          profiles: profileRes.profiles.map(formatProfileView),
          ...(profileRes.groupScopes ? { groupScopes: profileRes.groupScopes.map(formatGroupScope) } : {}),
        };
      }

      if (toolName === 'inspect_social_context') {
        if (accessCtx.messageType !== 'group') {
          throw new TurnSessionError('invalid_parameters', 'inspect_social_context is only available in group chats');
        }
        const args = argumentsFor(argsInput, ['user_id', 'entity']);
        const userId = args.user_id === undefined ? undefined : requireIdString(args.user_id, 'user_id');
        let entity: string | undefined;
        if (args.entity !== undefined) {
          if (typeof args.entity !== 'string' || !args.entity.trim() || args.entity.length > 128) {
            throw new TurnSessionError('invalid_parameters', 'Invalid entity');
          }
          entity = args.entity.trim();
        }
        const social = await turn.engine.inspectSocialContext(accessCtx, {
          ...(userId !== undefined ? { userId } : {}),
          ...(entity !== undefined ? { entity } : {}),
        });
        addSourcesOrConflict(turn, social.sources);
        return {
          semanticRelations: social.semanticRelations,
          interactions: social.interactions,
          note: social.note,
          ...(social.truncated ? { truncated: true } : {}),
        };
      }

      if (toolName === 'fetch_recent_messages') {
        const args = argumentsFor(argsInput, ['limit']);
        const messages = await turn.engine.fetchRecentEpisodes(accessCtx, {
          limit: boundedLimit(args.limit, 10, 20),
        });
        addSourcesOrConflict(
          turn,
          messages.map(({ messageId }) => ({ kind: 'raw', id: messageId })),
        );
        return messages.map(({ messageId, displayName, content, timestamp, isSelf }) => ({
          messageId,
          displayName,
          content,
          time: formatInstant(timestamp),
          isSelf,
        }));
      }

      throw new TurnSessionError('unknown_tool', `Unknown memory tool: ${toolName}`);
    },

    async confirmReply(
      turnId: string,
      input: ConfirmTurnReplyInput,
      check?: TurnAccessCheck,
    ): Promise<ConfirmTurnReplyResult> {
      const turn = requireTurn(turnId, check, { allowClosed: true });
      const persistResult = await turn.trackedReply.confirm({
        messageType: turn.chat.chatType,
        chatId: turn.chat.chatId,
        messageId: input.messageId,
        content: input.content,
        timestamp: input.timestamp,
        ...(input.botName !== undefined ? { botName: input.botName } : {}),
      });
      return {
        persisted: persistResult.persisted,
        ...(persistResult.duplicate ? { duplicate: true } : {}),
      };
    },

    closeTurn: closeTurnInternal,
    invalidateByBot,
    sweep,

    size(): number {
      return turns.size;
    },

    dispose(): void {
      unsubscribeInvalidation();
      if (timer) clearInterval(timer);
      for (const entry of turns.values()) {
        if (!entry.lifecycle.signal.aborted) {
          entry.lifecycle.abort('disposed');
        }
      }
      turns.clear();
    },
  };
}
