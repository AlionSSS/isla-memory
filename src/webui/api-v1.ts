import type { IncomingMessage, ServerResponse } from 'node:http';
import { executeImemCommand } from '../commands/imem.js';
import { AccessDeniedError } from '../common/access.js';
import { accountIdentity } from '../common/identity.js';
import { isCollectible } from '../config/config.js';
import type { BotRegistry } from '../engine/registry.js';
import { matchImemCommandText } from '../protocol/imem-command.js';
import { oneBotSegments } from '../protocol/onebot.js';
import { MAX_RECALL_LIMIT } from '../recall/turn-context.js';
import type {
  AccessRole,
  BotRegistration,
  IMemoryCoreEngine,
  OneBotV11Event,
  OneBotV11Segment,
  Scope,
  SenderRole,
} from '../types.js';
import type { HostTokenRecord, HostTokenStore } from './host-tokens.js';
import {
  type RecallMode,
  type TurnSession,
  TurnSessionError,
  type TurnSessionErrorCode,
  type TurnTriggerInput,
} from './turn-session.js';

export type { RecallMode };

export class ApiV1Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export interface AuthorizedBotResolution {
  readonly botId: string;
  readonly robot: BotRegistration;
  getEngine(): Promise<IMemoryCoreEngine>;
}

export interface ApiV1Context {
  readonly registry: BotRegistry;
  readonly hostTokens: HostTokenStore;
  readonly turnSession: TurnSession;
  readonly readJsonBody: <T extends Record<string, unknown>>(req: IncomingMessage) => Promise<T>;
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    payload: unknown,
    headers?: Record<string, string>,
  ) => void;
}

const TURN_ERROR_STATUS: Record<TurnSessionErrorCode, number> = {
  turn_not_found: 404,
  turn_invalidated: 409,
  turn_already_confirmed: 409,
  unknown_tool: 404,
  invalid_parameters: 400,
};

export function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

export function authenticateHostRequest(req: IncomingMessage, hostTokens: HostTokenStore): HostTokenRecord {
  const token = extractBearerToken(req);
  if (!token) {
    throw new ApiV1Error(401, 'unauthorized', 'Missing or invalid Authorization Bearer token', {
      'WWW-Authenticate': 'Bearer',
    });
  }
  const record = hostTokens.verifyToken(token);
  if (!record) {
    throw new ApiV1Error(401, 'unauthorized', 'Host token is invalid or disabled', {
      'WWW-Authenticate': 'Bearer',
    });
  }
  return record;
}

export function resolveAuthorizedBot(
  body: Record<string, unknown>,
  tokenRecord: HostTokenRecord,
  registry: BotRegistry,
  hostTokens: HostTokenStore,
): AuthorizedBotResolution {
  if ('botId' in body && body.botId !== undefined) {
    throw new ApiV1Error(
      400,
      'invalid_parameters',
      'botId is not accepted in /api/v1/* requests; specify bot: { platform, accountId } instead',
    );
  }
  const rawBot = body.bot;
  if (!rawBot || typeof rawBot !== 'object' || Array.isArray(rawBot)) {
    throw new ApiV1Error(400, 'invalid_parameters', 'bot: { platform, accountId } is required');
  }
  const { platform, accountId } = rawBot as { platform?: unknown; accountId?: unknown };
  if (typeof platform !== 'string' || typeof accountId !== 'string') {
    throw new ApiV1Error(400, 'invalid_parameters', 'bot.platform and bot.accountId must be strings');
  }
  let normalized: { platform: string; accountId: string };
  try {
    normalized = accountIdentity({ platform, accountId });
  } catch (error) {
    throw new ApiV1Error(
      400,
      'invalid_parameters',
      error instanceof Error ? error.message : 'Invalid bot identity',
    );
  }

  const robot = registry.findRobotByAccount(normalized);
  if (!robot) {
    throw new ApiV1Error(
      404,
      'bot_not_found',
      `No registered robot for ${normalized.platform}:${normalized.accountId}`,
    );
  }
  if (!hostTokens.isBotAllowed(tokenRecord, robot.botId)) {
    throw new ApiV1Error(
      403,
      'bot_forbidden',
      `Host token "${tokenRecord.name}" is not authorized for bot "${robot.botId}"`,
    );
  }

  return {
    botId: robot.botId,
    robot,
    getEngine: () => registry.getEngine({ platform: robot.platform, accountId: robot.accountId }),
  };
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
    throw new ApiV1Error(400, 'invalid_parameters', `${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new ApiV1Error(400, 'invalid_parameters', `${field} must be 1..128 characters`);
  }
  return trimmed;
}

function parseChat(raw: unknown): { chatId: string; chatType: Scope } {
  if (!isPlainObject(raw)) {
    throw new ApiV1Error(400, 'invalid_parameters', 'chat: { chatId, chatType } is required');
  }
  const chatId = requireIdString(raw.chatId, 'chat.chatId');
  const chatType = raw.chatType;
  if (chatType !== 'group' && chatType !== 'private') {
    throw new ApiV1Error(400, 'invalid_parameters', 'chat.chatType must be "group" or "private"');
  }
  return { chatId, chatType };
}

function mapAccessRole(raw: unknown): AccessRole {
  if (raw === undefined || raw === null || raw === '') return 'user';
  if (typeof raw !== 'string') {
    throw new ApiV1Error(400, 'invalid_parameters', 'requester.role must be a string');
  }
  switch (raw) {
    case 'bot_owner':
      return 'bot_owner';
    case 'group_admin':
    case 'admin':
    case 'owner':
      return 'group_admin';
    case 'user':
    case 'member':
      return 'user';
    default:
      throw new ApiV1Error(400, 'invalid_parameters', `Unsupported requester.role: ${raw}`);
  }
}

function parseRequester(raw: unknown): { userId: string; role: AccessRole } {
  if (!isPlainObject(raw)) {
    throw new ApiV1Error(400, 'invalid_parameters', 'requester: { userId, role } is required');
  }
  return {
    userId: requireIdString(raw.userId, 'requester.userId'),
    role: mapAccessRole(raw.role),
  };
}

function parseRecallMode(raw: unknown): RecallMode {
  if (raw === undefined || raw === null) return 'turn_profile';
  if (raw === 'session_only' || raw === 'turn_profile' || raw === 'auto_recall') return raw;
  throw new ApiV1Error(400, 'invalid_parameters', 'recallMode must be "session_only", "turn_profile", or "auto_recall"');
}

function parseOptionalBudgetMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > 60_000) {
    throw new ApiV1Error(400, 'invalid_parameters', 'budgetMs must be a number between 1 and 60000');
  }
  return Math.floor(raw);
}

function parseOptionalRecallLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_RECALL_LIMIT) {
    throw new ApiV1Error(400, 'invalid_parameters', `recallLimit must be an integer between 1 and ${MAX_RECALL_LIMIT}`);
  }
  return raw;
}

function parseTimestamp(raw: unknown, field: string): number {
  if (raw === undefined || raw === null) return Date.now();
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ApiV1Error(400, 'invalid_parameters', `${field} must be a positive Unix timestamp`);
  }
  const ts = Math.floor(raw);
  if (ts <= 0 || !Number.isSafeInteger(ts)) {
    throw new ApiV1Error(400, 'invalid_parameters', `${field} must be a positive Unix timestamp`);
  }
  const ms = ts < 100_000_000_000 ? ts * 1_000 : ts;
  if (!Number.isSafeInteger(ms)) {
    throw new ApiV1Error(400, 'invalid_parameters', `${field} must be a positive Unix timestamp`);
  }
  return ms;
}

function parseTriggerEvent(raw: unknown, fallbackSenderId: string): TurnTriggerInput {
  if (!isPlainObject(raw)) {
    throw new ApiV1Error(400, 'invalid_parameters', 'triggerEvent is required');
  }
  const messageId = requireIdString(raw.messageId, 'triggerEvent.messageId');
  const senderId = raw.senderId === undefined || raw.senderId === null
    ? fallbackSenderId
    : requireIdString(raw.senderId, 'triggerEvent.senderId');
  const senderName = typeof raw.senderName === 'string' && raw.senderName.trim()
    ? raw.senderName.trim()
    : undefined;
  let senderRole: SenderRole | undefined;
  if (raw.senderRole !== undefined && raw.senderRole !== null) {
    if (raw.senderRole === 'owner' || raw.senderRole === 'admin' || raw.senderRole === 'member') {
      senderRole = raw.senderRole;
    } else {
      throw new ApiV1Error(400, 'invalid_parameters', 'triggerEvent.senderRole must be "owner", "admin", or "member"');
    }
  }
  const groupName = typeof raw.groupName === 'string' && raw.groupName.trim()
    ? raw.groupName.trim()
    : undefined;
  const content = raw.content === undefined || raw.content === null
    ? ''
    : typeof raw.content === 'string'
      ? raw.content
      : (() => {
          throw new ApiV1Error(400, 'invalid_parameters', 'triggerEvent.content must be a string');
        })();
  const timestamp = parseTimestamp(raw.timestamp, 'triggerEvent.timestamp');

  let messagePayload: NonNullable<OneBotV11Event['message']>;
  if (Array.isArray(raw.segments) && raw.segments.length > 0) {
    const segments: OneBotV11Segment[] = raw.segments.map((seg) => {
      if (!isPlainObject(seg) || typeof seg.type !== 'string' || !isPlainObject(seg.data)) {
        throw new ApiV1Error(400, 'invalid_parameters', 'triggerEvent.segments must contain valid OneBot segments');
      }
      return { type: seg.type, data: seg.data };
    });
    messagePayload = segments;
  } else {
    const prefixSegments: OneBotV11Segment[] = [];
    if (raw.replyToMessageId !== undefined && raw.replyToMessageId !== null && raw.replyToMessageId !== '') {
      prefixSegments.push({
        type: 'reply',
        data: { id: requireIdString(raw.replyToMessageId, 'triggerEvent.replyToMessageId') },
      });
    }
    if (raw.mentions !== undefined && raw.mentions !== null) {
      if (!Array.isArray(raw.mentions)) {
        throw new ApiV1Error(400, 'invalid_parameters', 'triggerEvent.mentions must be an array');
      }
      for (const item of raw.mentions) {
        prefixSegments.push({ type: 'at', data: { qq: requireIdString(item, 'triggerEvent.mentions[]') } });
      }
    }
    if (content.includes('[CQ:')) {
      messagePayload = prefixSegments.length > 0
        ? [...prefixSegments, ...(oneBotSegments(content) ?? [])]
        : content;
    } else {
      const segments = content
        ? [...prefixSegments, { type: 'text', data: { text: content } } satisfies OneBotV11Segment]
        : prefixSegments;
      messagePayload = segments.length > 0 ? segments : content;
    }
  }

  return {
    messageId,
    senderId,
    ...(senderName !== undefined ? { senderName } : {}),
    ...(senderRole !== undefined ? { senderRole } : {}),
    ...(groupName !== undefined ? { groupName } : {}),
    timestamp,
    messagePayload,
  };
}

function botAccessCheck(tokenRecord: HostTokenRecord, hostTokens: HostTokenStore) {
  return {
    assertBotAllowed(botId: string) {
      if (!hostTokens.isBotAllowed(tokenRecord, botId)) {
        throw new ApiV1Error(
          403,
          'bot_forbidden',
          `Host token "${tokenRecord.name}" is not authorized for bot "${botId}"`,
        );
      }
    },
  };
}

export function createApiV1Handler(ctx: ApiV1Context) {
  return async function handleApiV1(
    req: IncomingMessage,
    res: ServerResponse,
    apiPath: string,
  ): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const tokenRecord = authenticateHostRequest(req, ctx.hostTokens);
      const checkBot = botAccessCheck(tokenRecord, ctx.hostTokens);

      if (apiPath === '/health' && method === 'GET') {
        ctx.sendJson(res, 200, {
          ok: true,
          token: {
            id: tokenRecord.id,
            name: tokenRecord.name,
            botIds: tokenRecord.botIds === '*' ? '*' : [...tokenRecord.botIds],
          },
        });
        return;
      }

      if (apiPath === '/health' && method === 'POST') {
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const resolved = resolveAuthorizedBot(body, tokenRecord, ctx.registry, ctx.hostTokens);
        ctx.sendJson(res, 200, {
          ok: true,
          bot: {
            botId: resolved.botId,
            platform: resolved.robot.platform,
            accountId: resolved.robot.accountId,
          },
        });
        return;
      }

      if (apiPath === '/session-context' && method === 'POST') {
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const resolved = resolveAuthorizedBot(body, tokenRecord, ctx.registry, ctx.hostTokens);
        const chat = parseChat(body.chat);
        const requester = parseRequester(body.requester);
        const effectiveConfig = ctx.registry.getEffectiveConfig(resolved.botId);
        if (!isCollectible(effectiveConfig, chat.chatType, chat.chatId)) {
          ctx.sendJson(res, 200, { sessionContext: null });
          return;
        }
        const engine = await resolved.getEngine();
        const accessContext = ctx.registry.createAccessContext(
          { platform: resolved.robot.platform, accountId: resolved.robot.accountId },
          {
            requesterId: requester.userId,
            role: requester.role,
            capabilities: ['read_memory'],
            messageType: chat.chatType,
            chatId: chat.chatId,
          },
        );
        const sessionContext = await engine.getSessionContext(accessContext);
        ctx.sendJson(res, 200, { sessionContext });
        return;
      }

      if (apiPath === '/turns/open' && method === 'POST') {
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const resolved = resolveAuthorizedBot(body, tokenRecord, ctx.registry, ctx.hostTokens);
        const chat = parseChat(body.chat);
        const requester = parseRequester(body.requester);
        const recallMode = parseRecallMode(body.recallMode);
        const budgetMs = parseOptionalBudgetMs(body.budgetMs);
        const recallLimit = parseOptionalRecallLimit(body.recallLimit);
        const trigger = parseTriggerEvent(body.triggerEvent, requester.userId);
        const result = await ctx.turnSession.openTurn({
          botId: resolved.botId,
          bot: { platform: resolved.robot.platform, accountId: resolved.robot.accountId },
          chat,
          requester,
          recallMode,
          ...(budgetMs !== undefined ? { budgetMs } : {}),
          ...(recallLimit !== undefined ? { recallLimit } : {}),
          trigger,
        });
        if (result.skipped) {
          ctx.sendJson(res, 200, result);
          return;
        }
        ctx.sendJson(res, 200, {
          turnId: result.turnId,
          expiresAt: result.expiresAt,
          context: result.context,
          tools: result.tools,
        });
        return;
      }

      const toolMatch = /^\/turns\/([^/]+)\/tools\/([^/]+)$/.exec(apiPath);
      if (toolMatch && method === 'POST') {
        const turnId = decodeURIComponent(toolMatch[1]!);
        const toolName = decodeURIComponent(toolMatch[2]!);
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const rawArgs = body.args === undefined ? {} : body.args;
        const result = await ctx.turnSession.runTool(turnId, toolName, rawArgs, checkBot);
        ctx.sendJson(res, 200, { result });
        return;
      }

      const confirmMatch = /^\/turns\/([^/]+)\/confirm$/.exec(apiPath);
      if (confirmMatch && method === 'POST') {
        const turnId = decodeURIComponent(confirmMatch[1]!);
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const messageId = requireIdString(body.messageId, 'messageId');
        if (typeof body.content !== 'string') {
          throw new ApiV1Error(400, 'invalid_parameters', 'content must be a string');
        }
        const timestamp = parseTimestamp(body.timestamp, 'timestamp');
        const botName = typeof body.botName === 'string' && body.botName.trim() ? body.botName.trim() : undefined;
        const persistResult = await ctx.turnSession.confirmReply(
          turnId,
          {
            messageId,
            content: body.content,
            timestamp,
            ...(botName !== undefined ? { botName } : {}),
          },
          checkBot,
        );
        ctx.sendJson(res, 200, {
          ok: true,
          persisted: persistResult.persisted,
          ...(persistResult.duplicate ? { duplicate: true } : {}),
        });
        return;
      }

      const closeMatch = /^\/turns\/([^/]+)\/close$/.exec(apiPath);
      if (closeMatch && method === 'POST') {
        const turnId = decodeURIComponent(closeMatch[1]!);
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'closed';
        const closed = ctx.turnSession.closeTurn(turnId, reason, checkBot);
        ctx.sendJson(res, 200, { ok: true, closed });
        return;
      }

      if (apiPath === '/replies' && method === 'POST') {
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const resolved = resolveAuthorizedBot(body, tokenRecord, ctx.registry, ctx.hostTokens);
        const chat = parseChat(body.chat);
        const messageId = requireIdString(body.messageId, 'messageId');
        if (typeof body.content !== 'string') {
          throw new ApiV1Error(400, 'invalid_parameters', 'content must be a string');
        }
        const timestamp = parseTimestamp(body.timestamp, 'timestamp');
        const botName = typeof body.botName === 'string' && body.botName.trim() ? body.botName.trim() : undefined;
        const engine = await resolved.getEngine();
        const persistResult = await engine.recordBotReply({
          messageType: chat.chatType,
          chatId: chat.chatId,
          messageId,
          content: body.content,
          timestamp,
          ...(botName !== undefined ? { botName } : {}),
        });
        ctx.sendJson(res, 200, {
          ok: true,
          persisted: persistResult.persisted,
          ...(persistResult.duplicate ? { duplicate: true } : {}),
        });
        return;
      }

      if (apiPath === '/commands' && method === 'POST') {
        const body = await ctx.readJsonBody<Record<string, unknown>>(req);
        const resolved = resolveAuthorizedBot(body, tokenRecord, ctx.registry, ctx.hostTokens);
        const chat = parseChat(body.chat);
        const requester = parseRequester(body.requester);
        if (typeof body.rawText !== 'string') {
          throw new ApiV1Error(400, 'invalid_parameters', 'rawText must be a string');
        }
        if (body.isMentioned !== undefined && typeof body.isMentioned !== 'boolean') {
          throw new ApiV1Error(400, 'invalid_parameters', 'isMentioned must be a boolean');
        }
        const isMentioned = body.isMentioned ?? false;
        const matched =
          requester.userId === resolved.robot.accountId
            ? undefined
            : matchImemCommandText({ rawText: body.rawText, chatType: chat.chatType, isMentioned });
        if (!matched) {
          ctx.sendJson(res, 200, { handled: false, invalidatesTurns: false });
          return;
        }

        const engine = await resolved.getEngine();
        const accessContext = ctx.registry.createAccessContext(
          { platform: resolved.robot.platform, accountId: resolved.robot.accountId },
          {
            requesterId: requester.userId,
            chatId: chat.chatId,
            messageType: chat.chatType,
            role: requester.role,
            capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
          },
        );
        const result = await executeImemCommand({
          engine,
          accessContext,
          chatType: chat.chatType,
          rawText: body.rawText,
          isMentioned,
          matched,
        });
        ctx.sendJson(res, 200, result);
        return;
      }

      throw new ApiV1Error(404, 'not_found', `Unknown API v1 endpoint: ${apiPath}`);
    } catch (error) {
      if (error instanceof ApiV1Error) {
        ctx.sendJson(
          res,
          error.status,
          { error: { code: error.code, message: error.message } },
          error.headers,
        );
        return;
      }
      if (error instanceof TurnSessionError) {
        ctx.sendJson(res, TURN_ERROR_STATUS[error.code], {
          error: { code: error.code, message: error.message },
        });
        return;
      }
      if (error instanceof AccessDeniedError) {
        ctx.sendJson(res, 403, {
          error: { code: 'forbidden', message: error.message },
        });
        return;
      }
      if (error instanceof TypeError || error instanceof RangeError) {
        ctx.sendJson(res, 400, {
          error: { code: 'invalid_parameters', message: error.message },
        });
        return;
      }
      if (error && typeof error === 'object' && 'status' in error && 'code' in error) {
        const httpLike = error as { status: number; code: string; message?: string };
        ctx.sendJson(res, httpLike.status, {
          error: { code: httpLike.code, message: httpLike.message ?? 'Request error' },
        });
        return;
      }
      ctx.sendJson(res, 500, {
        error: {
          code: 'internal_error',
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  };
}
